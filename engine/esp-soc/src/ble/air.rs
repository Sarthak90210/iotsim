//! Multi-board BLE air hub and HCI controller adapter for board-to-board links.
//!
//! Wraps the single-peer `Controller` so non-radio commands and the laptop panel's virtual
//! central stay intact while advertising, scanning, multiple connections, ACL fragmentation with
//! Number Of Completed Packets flow control, connection-interval timing, supervision timeouts, and
//! HCI encryption handshakes run over a shared deterministic bench air.
use super::{
    opcodes::*,
    peer::ACL_TO_GUEST_MAX,
    word, Controller, HciController, Link, LinkAction, LinkError, LinkEvent, ACL_DATA_MAX, HANDLE,
};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::Rc;

/// Maximum simultaneous connections (local laptop link plus remote board links) per controller.
pub const MAX_CONNECTIONS: usize = 8;
const FILTER_ACCEPT_LIST_SIZE: usize = 8;
const MAX_SCAN_QUEUE: usize = 48;
/// LE features reported to both hosts: LE Encryption (bit 0) and LL Privacy (bit 6).
const LE_FEATURES: u8 = 0x41;

/// Advertising parameters and payload snapshot exported to the shared air.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdvSnapshot {
    pub enabled: bool,
    pub interval_min: u16,
    pub adv_type: u8,
    pub addr_type: u8,
    pub addr: [u8; 6],
    pub peer_addr_type: u8,
    pub peer_addr: [u8; 6],
    pub data: Vec<u8>,
    pub scan_rsp: Vec<u8>,
}

impl Default for AdvSnapshot {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_min: 0x0800,
            adv_type: 0,
            addr_type: 0,
            addr: [0; 6],
            peer_addr_type: 0,
            peer_addr: [0; 6],
            data: Vec::new(),
            scan_rsp: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScanConfig {
    pub active: bool,
    pub filter_duplicates: bool,
    pub addr_type: u8,
    pub addr: [u8; 6],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InitParams {
    pub filter_policy: u8,
    pub peer_addr_type: u8,
    pub peer_addr: [u8; 6],
    pub own_addr_type: u8,
    pub own_addr: [u8; 6],
    pub interval_min: u16,
    pub interval_max: u16,
    pub latency: u16,
    pub supervision_timeout: u16,
    pub accept_list: Vec<(u8, [u8; 6])>,
}

/// Outbound event from a board's controller to the shared `Air`.
#[derive(Debug)]
enum AirEvent {
    Adv(AdvSnapshot),
    Scan(Option<ScanConfig>),
    Init(Option<InitParams>),
    Data { link_id: u64, cid: u16, pdu: Vec<u8>, frags: u16 },
    Disconnect { link_id: u64, reason: u8 },
    ConnUpdate { link_id: u64, interval: u16, latency: u16, timeout: u16 },
    EncReq { link_id: u64, rand: [u8; 8], ediv: [u8; 2], ltk: [u8; 16] },
    EncReply { link_id: u64, ltk: Option<[u8; 16]> },
}

/// Inbound event from the shared `Air` to a board's controller.
#[derive(Debug)]
enum AirAction {
    AdvReport { kind: u8, addr_type: u8, addr: [u8; 6], data: Vec<u8>, rssi: i8 },
    Connected {
        link_id: u64,
        role: u8,
        peer_addr_type: u8,
        peer_addr: [u8; 6],
        interval: u16,
        latency: u16,
        timeout: u16,
        rssi: i8,
    },
    Disconnected { link_id: u64, reason: u8 },
    Data { link_id: u64, cid: u16, pdu: Vec<u8> },
    Completed { link_id: u64, frags: u16 },
    Rssi { link_id: u64, rssi: i8 },
    ConnUpdated { link_id: u64, interval: u16, latency: u16, timeout: u16 },
    LtkRequest { link_id: u64, rand: [u8; 8], ediv: [u8; 2] },
    Encrypted { link_id: u64, status: u8 },
}

/// Shared mailbox between one board's `AirController` and the bench's `Air`.
#[derive(Default)]
struct AirPort {
    epoch: u64,
    local_connected: bool,
    adv_enabled: bool,
    total_conns: usize,
    to_air: VecDeque<AirEvent>,
    from_air: VecDeque<AirAction>,
    unread_by_link: BTreeMap<u64, usize>,
    queued_events: usize,
    peers: BTreeMap<u64, String>,
}

/// Handle held by `Air` (and `ble_bench`) to inspect or drive one board's mailbox.
#[derive(Clone)]
pub struct AirEndpoint {
    pub bd_addr: [u8; 6],
    port: Rc<RefCell<AirPort>>,
}

impl AirEndpoint {
    pub fn is_busy(&self) -> bool { !self.port.borrow().peers.is_empty() }
    pub fn peer_ids(&self) -> Vec<String> { self.port.borrow().peers.values().cloned().collect() }
    pub fn is_advertising(&self) -> bool { self.port.borrow().adv_enabled }
    pub fn epoch(&self) -> u64 { self.port.borrow().epoch }
}

fn rand_seed(bd_addr: [u8; 6]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in bd_addr {
        h = (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3);
    }
    if h == 0 { 0x3253_5045_424c_4531 } else { h }
}

fn acl_packets(len: usize) -> usize { (len + 4).div_ceil(ACL_DATA_MAX) }

#[derive(Default)]
struct AdvState {
    enabled: bool,
    interval_min: u16,
    adv_type: u8,
    own_addr_type: u8,
    peer_addr_type: u8,
    peer_addr: [u8; 6],
    data: Vec<u8>,
    scan_rsp: Vec<u8>,
}

#[derive(Clone, Copy, Default)]
struct ScanParams {
    active: bool,
    own_addr_type: u8,
}

struct RemoteConn {
    link_id: u64,
    role: u8,
    rssi: i8,
    encrypted: bool,
    ltk_pending: bool,
    fragments: Vec<u8>,
    frag_count: u16,
    withheld: u16,
}

enum PacketTag {
    Plain,
    LocalAcl,
    RemoteAcl(u64),
}

/// Multi-connection HCI controller adapter attached to a board's `Session` when on a bench.
pub struct AirController {
    inner: Controller,
    inner_link: Link,
    link: Link,
    bd_addr: [u8; 6],
    random_addr: [u8; 6],
    random: u64,
    port: Rc<RefCell<AirPort>>,
    packets: VecDeque<(PacketTag, Vec<u8>)>,
    local_connected: bool,
    local_unread: usize,
    adv: AdvState,
    scan_params: ScanParams,
    scanning: bool,
    initiating: bool,
    accept_list: Vec<(u8, [u8; 6])>,
    conns: BTreeMap<u16, RemoteConn>,
    by_link: BTreeMap<u64, u16>,
    cycles: u64,
}

impl AirController {
    pub fn new(link: Link, bd_addr: [u8; 6]) -> (Self, AirEndpoint) {
        let inner_link = Link::default();
        let port = Rc::new(RefCell::new(AirPort { epoch: 1, ..Default::default() }));
        let endpoint = AirEndpoint { bd_addr, port: port.clone() };
        let ctrl = Self {
            inner: Controller::new(inner_link.clone()),
            inner_link,
            link,
            bd_addr,
            random_addr: [0; 6],
            random: rand_seed(bd_addr),
            port,
            packets: VecDeque::new(),
            local_connected: false,
            local_unread: 0,
            adv: AdvState::default(),
            scan_params: ScanParams::default(),
            scanning: false,
            initiating: false,
            accept_list: Vec::new(),
            conns: BTreeMap::new(),
            by_link: BTreeMap::new(),
            cycles: 0,
        };
        (ctrl, endpoint)
    }

    fn own_addr(&self, own_addr_type: u8) -> (u8, [u8; 6]) {
        if own_addr_type & 1 == 1 { (1, self.random_addr) } else { (0, self.bd_addr) }
    }

    fn adv_snapshot(&self) -> AdvSnapshot {
        let (addr_type, addr) = self.own_addr(self.adv.own_addr_type);
        AdvSnapshot {
            enabled: self.adv.enabled,
            interval_min: self.adv.interval_min,
            adv_type: self.adv.adv_type,
            addr_type,
            addr,
            peer_addr_type: self.adv.peer_addr_type,
            peer_addr: self.adv.peer_addr,
            data: self.adv.data.clone(),
            scan_rsp: self.adv.scan_rsp.clone(),
        }
    }

    fn sync_port(&self) {
        let mut p = self.port.borrow_mut();
        p.local_connected = self.local_connected;
        p.adv_enabled = self.adv.enabled;
        p.total_conns = self.conns.len() + usize::from(self.local_connected);
        p.queued_events = self.packets.len();
    }

    fn push_event(&mut self, event: u8, data: &[u8]) {
        let mut p = Vec::with_capacity(3 + data.len());
        p.extend_from_slice(&[4, event, data.len() as u8]);
        p.extend_from_slice(data);
        self.packets.push_back((PacketTag::Plain, p));
    }

    fn complete(&mut self, op: u16, response: &[u8]) {
        let mut p = Vec::with_capacity(3 + response.len());
        p.extend_from_slice(&[1, op as u8, (op >> 8) as u8]);
        p.extend_from_slice(response);
        self.event_complete(&p);
    }

    fn event_complete(&mut self, data: &[u8]) { self.push_event(0x0e, data); }

    fn status(&mut self, op: u16, status: u8) {
        self.push_event(0x0f, &[status, 1, op as u8, (op >> 8) as u8]);
    }

    fn completed(&mut self, handle: u16, count: u16) {
        if count > 0 {
            self.push_event(0x13, &[1, handle as u8, (handle >> 8) as u8, count as u8, (count >> 8) as u8]);
        }
    }

    fn le_conn_complete(
        &mut self,
        status: u8,
        handle: u16,
        role: u8,
        peer_addr_type: u8,
        peer_addr: [u8; 6],
        interval: u16,
        latency: u16,
        timeout: u16,
    ) {
        let mut e = Vec::with_capacity(19);
        e.extend_from_slice(&[1, status]);
        e.extend_from_slice(&handle.to_le_bytes());
        e.extend_from_slice(&[role, peer_addr_type]);
        e.extend_from_slice(&peer_addr);
        e.extend_from_slice(&interval.to_le_bytes());
        e.extend_from_slice(&latency.to_le_bytes());
        e.extend_from_slice(&timeout.to_le_bytes());
        e.push(0);
        self.push_event(0x3e, &e);
    }

    fn l2cap_to_guest(&mut self, handle: u16, link_id: u64, cid: u16, pdu: &[u8]) {
        let mut data = Vec::with_capacity(pdu.len() + 4);
        data.extend_from_slice(&(pdu.len() as u16).to_le_bytes());
        data.extend_from_slice(&cid.to_le_bytes());
        data.extend_from_slice(pdu);
        let mut added = 0usize;
        for (i, part) in data.chunks(ACL_DATA_MAX).enumerate() {
            let flags = handle | if i == 0 { 0x2000 } else { 0x1000 };
            let mut p = Vec::with_capacity(5 + part.len());
            p.push(2);
            p.extend_from_slice(&flags.to_le_bytes());
            p.extend_from_slice(&(part.len() as u16).to_le_bytes());
            p.extend_from_slice(part);
            self.packets.push_back((PacketTag::RemoteAcl(link_id), p));
            added += 1;
        }
        *self.port.borrow_mut().unread_by_link.entry(link_id).or_default() += added;
    }

    fn alloc_handle(&self) -> Option<u16> {
        let local = self.local_connected.then_some(HANDLE);
        (1..=0x0eff).find(|h| !self.conns.contains_key(h) && local != Some(*h))
    }

    fn disable_inner_adv(&mut self) {
        self.inner.send_h4(&[1, LE_SET_ADVERTISING_ENABLE as u8, (LE_SET_ADVERTISING_ENABLE >> 8) as u8, 1, 0]);
        // Drop the synthetic Command Complete while keeping any non-matching events.
        let mut skipped = false;
        while let Some(p) = self.inner.poll_h4() {
            if !skipped && p.len() >= 6 && p[0] == 4 && p[1] == 0x0e && word(&p[4..6]) == LE_SET_ADVERTISING_ENABLE {
                skipped = true;
                continue;
            }
            let tag = if p.first() == Some(&2) { PacketTag::LocalAcl } else { PacketTag::Plain };
            if matches!(tag, PacketTag::LocalAcl) { self.local_unread += 1; }
            self.packets.push_back((tag, p));
        }
        self.link.borrow_mut().to_peer.push_back(LinkEvent::AdvertisingStopped);
    }

    fn drain_inner(&mut self) {
        let peer_busy = self.link.borrow().peer_busy;
        self.inner_link.borrow_mut().peer_busy = peer_busy;
        // Forward non-scan events from inner Controller to the session's Peer.
        while let Some(ev) = self.inner_link.borrow_mut().to_peer.pop_front() {
            match ev {
                LinkEvent::Scan(_) => continue,
                LinkEvent::Connected(_) => {
                    self.local_connected = true;
                    if self.adv.enabled {
                        self.adv.enabled = false;
                        self.port.borrow_mut().to_air.push_back(AirEvent::Adv(self.adv_snapshot()));
                    }
                    self.link.borrow_mut().to_peer.push_back(ev);
                }
                LinkEvent::Disconnected => {
                    self.local_connected = false;
                    self.link.borrow_mut().to_peer.push_back(ev);
                }
                other => self.link.borrow_mut().to_peer.push_back(other),
            }
        }
        // Drain inner's outgoing H4 packets unless the local ACL queue is full.
        while self.local_unread < ACL_TO_GUEST_MAX {
            let Some(p) = self.inner.poll_h4() else { break };
            let tag = if p.first() == Some(&2) {
                self.local_unread += 1;
                PacketTag::LocalAcl
            } else {
                PacketTag::Plain
            };
            self.packets.push_back((tag, p));
        }
        let inner_unread = self.inner_link.borrow().guest_unread;
        self.link.borrow_mut().guest_unread = inner_unread + self.local_unread;
        self.sync_port();
    }

    fn forward_to_inner(&mut self, op: u16, params: &[u8]) {
        let mut p = Vec::with_capacity(4 + params.len());
        p.extend_from_slice(&[1, op as u8, (op >> 8) as u8, params.len() as u8]);
        p.extend_from_slice(params);
        self.inner.send_h4(&p);
        self.drain_inner();
    }

    fn handle_cmd(&mut self, op: u16, p: &[u8]) {
        let expected = match op {
            RESET
            | READ_BD_ADDR
            | READ_LOCAL_COMMANDS
            | LE_READ_LOCAL_FEATURES
            | LE_READ_SUPPORTED_STATES
            | LE_RAND
            | LE_CREATE_CONNECTION_CANCEL
            | LE_CLEAR_FILTER_ACCEPT_LIST => Some(0),
            LE_SET_ADVERTISING_ENABLE => Some(1),
            LE_SET_SCAN_ENABLE
            | LE_READ_CHANNEL_MAP
            | LE_READ_REMOTE_FEATURES
            | READ_REMOTE_VERSION
            | READ_RSSI
            | LE_LTK_REQUEST_NEG_REPLY => Some(2),
            DISCONNECT => Some(3),
            LE_SET_RANDOM_ADDRESS => Some(6),
            LE_SET_SCAN_PARAMETERS | LE_ADD_FILTER_ACCEPT_LIST | LE_REMOVE_FILTER_ACCEPT_LIST => Some(7),
            LE_CONNECTION_UPDATE => Some(14),
            LE_SET_ADVERTISING_PARAMETERS => Some(15),
            LE_LTK_REQUEST_REPLY => Some(18),
            LE_CREATE_CONNECTION => Some(25),
            LE_ENABLE_ENCRYPTION => Some(28),
            LE_SET_ADVERTISING_DATA | LE_SET_SCAN_RESPONSE_DATA => Some(32),
            HOST_COMPLETED_PACKETS => p.first().map(|n| 1 + 4 * *n as usize),
            _ => None,
        };
        if expected.is_some_and(|n| n != p.len()) || (op == HOST_COMPLETED_PACKETS && p.is_empty()) {
            self.complete(op, &[0x12]);
            return;
        }
        match op {
            RESET => {
                self.reset_state(true);
                self.forward_to_inner(op, p);
            }
            READ_BD_ADDR => {
                let mut r = [0u8; 7];
                r[1..].copy_from_slice(&self.bd_addr);
                self.complete(op, &r);
            }
            READ_LOCAL_COMMANDS => {
                self.drain_inner();
                self.inner.send_h4(&[1, op as u8, (op >> 8) as u8, 0]);
                while let Some(mut resp) = self.inner.poll_h4() {
                    // Advertise LE Start Encryption (0x2019), LTK Request Reply (0x201a) & Neg Reply (0x201b).
                    if resp.len() > 7 + 28 && resp[0] == 4 && resp[1] == 0x0e && word(&resp[4..6]) == READ_LOCAL_COMMANDS {
                        resp[7 + 28] |= 0x07;
                    }
                    let tag = if resp.first() == Some(&2) { self.local_unread += 1; PacketTag::LocalAcl } else { PacketTag::Plain };
                    self.packets.push_back((tag, resp));
                }
                self.drain_inner();
            }
            LE_READ_LOCAL_FEATURES => self.complete(op, &[0, LE_FEATURES, 0, 0, 0, 0, 0, 0, 0]),
            LE_READ_SUPPORTED_STATES => {
                // All Core 4.0/4.1 combined LE states (bits 0..41).
                self.complete(op, &[0, 0xff, 0xff, 0xff, 0xff, 0xff, 0x03, 0, 0]);
            }
            LE_RAND => {
                self.random ^= self.random << 13;
                self.random ^= self.random >> 7;
                self.random ^= self.random << 17;
                let mut r = [0u8; 9];
                r[1..].copy_from_slice(&self.random.to_le_bytes());
                self.complete(op, &r);
            }
            LE_SET_RANDOM_ADDRESS => {
                self.random_addr.copy_from_slice(p);
                self.complete(op, &[0]);
                if self.adv.enabled && self.adv.own_addr_type & 1 == 1 {
                    let snap = self.adv_snapshot();
                    self.port.borrow_mut().to_air.push_back(AirEvent::Adv(snap));
                }
            }
            LE_SET_ADVERTISING_PARAMETERS => {
                let adv_type = p[4];
                let own_addr_type = p[5];
                let peer_addr_type = p[6];
                if adv_type > 4 || own_addr_type > 3 || peer_addr_type > 1 {
                    self.complete(op, &[0x12]);
                    return;
                }
                self.adv.interval_min = word(&p[0..2]);
                self.adv.adv_type = adv_type;
                self.adv.own_addr_type = own_addr_type;
                self.adv.peer_addr_type = peer_addr_type;
                self.adv.peer_addr.copy_from_slice(&p[7..13]);
                self.complete(op, &[0]);
                if self.adv.enabled {
                    let snap = self.adv_snapshot();
                    self.port.borrow_mut().to_air.push_back(AirEvent::Adv(snap));
                }
            }
            LE_SET_ADVERTISING_DATA | LE_SET_SCAN_RESPONSE_DATA => {
                if p[0] > 31 {
                    self.complete(op, &[0x12]);
                    return;
                }
                let data = p[1..1 + p[0] as usize].to_vec();
                if op == LE_SET_ADVERTISING_DATA {
                    self.adv.data = data;
                } else {
                    self.adv.scan_rsp = data;
                }
                self.forward_to_inner(op, p);
                if self.adv.enabled {
                    let snap = self.adv_snapshot();
                    self.port.borrow_mut().to_air.push_back(AirEvent::Adv(snap));
                }
            }
            LE_SET_ADVERTISING_ENABLE => {
                if p[0] > 1 {
                    self.complete(op, &[0x12]);
                    return;
                }
                self.adv.enabled = p[0] == 1;
                self.forward_to_inner(op, p);
                let snap = self.adv_snapshot();
                self.port.borrow_mut().to_air.push_back(AirEvent::Adv(snap));
            }
            LE_SET_SCAN_PARAMETERS => {
                if p[0] > 1 || p[5] > 3 || p[6] > 3 {
                    self.complete(op, &[0x12]);
                    return;
                }
                self.scan_params = ScanParams { active: p[0] == 1, own_addr_type: p[5] };
                self.complete(op, &[0]);
            }
            LE_SET_SCAN_ENABLE => {
                if p[0] > 1 || p[1] > 1 {
                    self.complete(op, &[0x12]);
                    return;
                }
                self.scanning = p[0] == 1;
                let scan = if self.scanning {
                    let (addr_type, addr) = self.own_addr(self.scan_params.own_addr_type);
                    Some(ScanConfig {
                        active: self.scan_params.active,
                        filter_duplicates: p[1] == 1,
                        addr_type,
                        addr,
                    })
                } else {
                    None
                };
                self.port.borrow_mut().to_air.push_back(AirEvent::Scan(scan));
                self.complete(op, &[0]);
            }
            LE_CLEAR_FILTER_ACCEPT_LIST => {
                self.accept_list.clear();
                self.complete(op, &[0]);
            }
            LE_ADD_FILTER_ACCEPT_LIST => {
                if p[0] > 1 {
                    self.complete(op, &[0x12]);
                    return;
                }
                let entry = (p[0], p[1..7].try_into().unwrap());
                if !self.accept_list.contains(&entry) {
                    if self.accept_list.len() >= FILTER_ACCEPT_LIST_SIZE {
                        self.complete(op, &[0x07]);
                        return;
                    }
                    self.accept_list.push(entry);
                }
                self.complete(op, &[0]);
            }
            LE_REMOVE_FILTER_ACCEPT_LIST => {
                if p[0] > 1 {
                    self.complete(op, &[0x12]);
                    return;
                }
                let entry = (p[0], p[1..7].try_into().unwrap());
                if let Some(i) = self.accept_list.iter().position(|e| *e == entry) {
                    self.accept_list.remove(i);
                    self.complete(op, &[0]);
                } else {
                    self.complete(op, &[0x02]);
                }
            }
            LE_CREATE_CONNECTION => {
                let (filter_policy, peer_addr_type, own_addr_type) = (p[4], p[5], p[12]);
                let interval_min = word(&p[13..15]);
                let interval_max = word(&p[15..17]);
                let latency = word(&p[17..19]);
                let supervision_timeout = word(&p[19..21]);
                if filter_policy > 1
                    || peer_addr_type > 3
                    || own_addr_type > 3
                    || interval_min < 6
                    || interval_min > interval_max
                    || interval_max > 3200
                    || latency > 499
                    || !(10..=3200).contains(&supervision_timeout)
                {
                    self.status(op, 0x12);
                    return;
                }
                if self.initiating {
                    self.status(op, 0x0c);
                    return;
                }
                if self.conns.len() + usize::from(self.local_connected) >= MAX_CONNECTIONS {
                    self.status(op, 0x09);
                    return;
                }
                let peer_addr: [u8; 6] = p[6..12].try_into().unwrap();
                let (own_type, own_addr) = self.own_addr(own_addr_type);
                self.initiating = true;
                self.status(op, 0);
                self.port.borrow_mut().to_air.push_back(AirEvent::Init(Some(InitParams {
                    filter_policy,
                    peer_addr_type: peer_addr_type & 1,
                    peer_addr,
                    own_addr_type: own_type,
                    own_addr,
                    interval_min,
                    interval_max,
                    latency,
                    supervision_timeout,
                    accept_list: self.accept_list.clone(),
                })));
            }
            LE_CREATE_CONNECTION_CANCEL => {
                if self.initiating {
                    self.initiating = false;
                    self.port.borrow_mut().to_air.push_back(AirEvent::Init(None));
                    self.complete(op, &[0]);
                    self.le_conn_complete(0x02, 0, 0, 0, [0; 6], 0, 0, 0);
                } else {
                    self.complete(op, &[0x0c]);
                }
            }
            DISCONNECT => {
                let handle = word(&p[0..2]);
                if let Some(conn) = self.conns.get(&handle) {
                    let link_id = conn.link_id;
                    self.status(op, 0);
                    self.port.borrow_mut().to_air.push_back(AirEvent::Disconnect { link_id, reason: p[2] });
                } else if self.local_connected && handle == HANDLE {
                    self.forward_to_inner(op, p);
                } else {
                    self.status(op, 0x02);
                }
            }
            LE_CONNECTION_UPDATE => {
                let handle = word(&p[0..2]);
                if let Some(conn) = self.conns.get(&handle) {
                    let (min, max, latency, timeout) = (word(&p[2..4]), word(&p[4..6]), word(&p[6..8]), word(&p[8..10]));
                    if min < 6 || min > max || max > 3200 || latency > 499 || !(10..=3200).contains(&timeout) {
                        self.status(op, 0x12);
                        return;
                    }
                    let link_id = conn.link_id;
                    self.status(op, 0);
                    self.port.borrow_mut().to_air.push_back(AirEvent::ConnUpdate { link_id, interval: min, latency, timeout });
                } else if self.local_connected && handle == HANDLE {
                    self.forward_to_inner(op, p);
                } else {
                    self.status(op, 0x02);
                }
            }
            LE_READ_CHANNEL_MAP => {
                let handle = word(p);
                if self.conns.contains_key(&handle) || (self.local_connected && handle == HANDLE) {
                    self.complete(op, &[0, p[0], p[1], 0xff, 0xff, 0xff, 0xff, 0x1f]);
                } else {
                    self.complete(op, &[0x02, p[0], p[1], 0, 0, 0, 0, 0]);
                }
            }
            LE_READ_REMOTE_FEATURES => {
                let handle = word(p);
                if self.conns.contains_key(&handle) {
                    self.status(op, 0);
                    self.push_event(0x3e, &[4, 0, p[0], p[1], LE_FEATURES, 0, 0, 0, 0, 0, 0, 0]);
                } else if self.local_connected && handle == HANDLE {
                    self.forward_to_inner(op, p);
                } else {
                    self.status(op, 0x02);
                }
            }
            READ_REMOTE_VERSION => {
                let handle = word(p);
                if self.conns.contains_key(&handle) {
                    self.status(op, 0);
                    self.push_event(0x0c, &[0, p[0], p[1], 8, 0xff, 0xff, 0, 0]);
                } else if self.local_connected && handle == HANDLE {
                    self.forward_to_inner(op, p);
                } else {
                    self.status(op, 0x02);
                }
            }
            READ_RSSI => {
                let handle = word(p);
                if let Some(conn) = self.conns.get(&handle) {
                    self.complete(op, &[0, p[0], p[1], conn.rssi as u8]);
                } else if self.local_connected && handle == HANDLE {
                    self.forward_to_inner(op, p);
                } else {
                    self.complete(op, &[0x02, p[0], p[1], 0]);
                }
            }
            LE_ENABLE_ENCRYPTION => {
                let handle = word(&p[0..2]);
                if let Some(conn) = self.conns.get(&handle) {
                    if conn.role != 0 {
                        self.status(op, 0x0c);
                        return;
                    }
                    let link_id = conn.link_id;
                    let rand: [u8; 8] = p[2..10].try_into().unwrap();
                    let ediv: [u8; 2] = p[10..12].try_into().unwrap();
                    let ltk: [u8; 16] = p[12..28].try_into().unwrap();
                    self.status(op, 0);
                    self.port.borrow_mut().to_air.push_back(AirEvent::EncReq { link_id, rand, ediv, ltk });
                } else if self.local_connected && handle == HANDLE {
                    self.status(op, 0);
                    self.push_event(0x08, &[0x06, p[0], p[1], 0]);
                } else {
                    self.status(op, 0x02);
                }
            }
            LE_LTK_REQUEST_REPLY => {
                let handle = word(&p[0..2]);
                if let Some(conn) = self.conns.get_mut(&handle) {
                    if !conn.ltk_pending {
                        self.complete(op, &[0x0c, p[0], p[1]]);
                        return;
                    }
                    conn.ltk_pending = false;
                    let link_id = conn.link_id;
                    let ltk: [u8; 16] = p[2..18].try_into().unwrap();
                    self.complete(op, &[0, p[0], p[1]]);
                    self.port.borrow_mut().to_air.push_back(AirEvent::EncReply { link_id, ltk: Some(ltk) });
                } else {
                    self.complete(op, &[0x02, p[0], p[1]]);
                }
            }
            LE_LTK_REQUEST_NEG_REPLY => {
                let handle = word(&p[0..2]);
                if let Some(conn) = self.conns.get_mut(&handle) {
                    if !conn.ltk_pending {
                        self.complete(op, &[0x0c, p[0], p[1]]);
                        return;
                    }
                    conn.ltk_pending = false;
                    let link_id = conn.link_id;
                    self.complete(op, &[0, p[0], p[1]]);
                    self.port.borrow_mut().to_air.push_back(AirEvent::EncReply { link_id, ltk: None });
                } else {
                    self.complete(op, &[0x02, p[0], p[1]]);
                }
            }
            HOST_COMPLETED_PACKETS => {}
            _ => self.forward_to_inner(op, p),
        }
        self.sync_port();
    }

    fn handle_acl(&mut self, packet: &[u8]) {
        let header = word(&packet[1..]);
        let handle = header & 0x0fff;
        if packet.len() != 5 + word(&packet[3..]) as usize {
            self.link.borrow_mut().to_peer.push_back(LinkEvent::Invalid(LinkError::AclLength));
            return;
        }
        if let Some(conn) = self.conns.get_mut(&handle) {
            let boundary = (header >> 12) & 3;
            if boundary == 0 || boundary == 2 {
                conn.fragments.clear();
                conn.frag_count = 0;
            } else if boundary != 1 || conn.fragments.is_empty() {
                self.link.borrow_mut().to_peer.push_back(LinkEvent::Invalid(LinkError::AclContinuation));
                return;
            }
            conn.fragments.extend_from_slice(&packet[5..]);
            conn.frag_count = conn.frag_count.saturating_add(1);
            if conn.fragments.len() < 4 {
                return;
            }
            let l2cap_len = word(&conn.fragments) as usize;
            if l2cap_len == 0 || l2cap_len > 517 || conn.fragments.len() > l2cap_len + 4 {
                let frags = std::mem::take(&mut conn.frag_count);
                conn.fragments.clear();
                self.link.borrow_mut().to_peer.push_back(LinkEvent::Invalid(LinkError::L2capLength));
                self.completed(handle, frags);
                return;
            }
            if conn.fragments.len() < l2cap_len + 4 {
                return;
            }
            let cid = word(&conn.fragments[2..4]);
            let pdu = conn.fragments[4..].to_vec();
            let frags = std::mem::take(&mut conn.frag_count);
            conn.fragments.clear();
            conn.withheld = conn.withheld.saturating_add(frags);
            let link_id = conn.link_id;
            self.port.borrow_mut().to_air.push_back(AirEvent::Data { link_id, cid, pdu, frags });
        } else if self.local_connected && handle == HANDLE {
            self.inner.send_h4(packet);
            self.drain_inner();
        } else {
            self.link.borrow_mut().to_peer.push_back(LinkEvent::Invalid(LinkError::AclLength));
        }
    }

    fn apply_air_action(&mut self, action: AirAction) {
        match action {
            AirAction::AdvReport { kind, addr_type, addr, data, rssi } => {
                if !self.scanning || self.packets.len() >= MAX_SCAN_QUEUE {
                    return;
                }
                let mut e = Vec::with_capacity(12 + data.len());
                e.extend_from_slice(&[2, 1, kind, addr_type]);
                e.extend_from_slice(&addr);
                e.push(data.len() as u8);
                e.extend_from_slice(&data);
                e.push(rssi as u8);
                self.push_event(0x3e, &e);
            }
            AirAction::Connected { link_id, role, peer_addr_type, peer_addr, interval, latency, timeout, rssi } => {
                if role == 1 && self.local_connected {
                    self.port.borrow_mut().to_air.push_back(AirEvent::Disconnect { link_id, reason: 0x0c });
                    return;
                }
                let Some(handle) = self.alloc_handle() else {
                    self.port.borrow_mut().to_air.push_back(AirEvent::Disconnect { link_id, reason: 0x09 });
                    return;
                };
                if role == 0 {
                    self.initiating = false;
                } else if self.adv.enabled {
                    self.adv.enabled = false;
                    self.disable_inner_adv();
                }
                self.conns.insert(
                    handle,
                    RemoteConn {
                        link_id,
                        role,
                        rssi,
                        encrypted: false,
                        ltk_pending: false,
                        fragments: Vec::new(),
                        frag_count: 0,
                        withheld: 0,
                    },
                );
                self.by_link.insert(link_id, handle);
                self.le_conn_complete(0, handle, role, peer_addr_type, peer_addr, interval, latency, timeout);
            }
            AirAction::Disconnected { link_id, reason } => {
                if let Some(handle) = self.by_link.remove(&link_id) {
                    self.conns.remove(&handle);
                    self.port.borrow_mut().unread_by_link.remove(&link_id);
                    // Unacknowledged packets on this handle are flushed by Disconnection Complete.
                    self.push_event(0x05, &[0, handle as u8, (handle >> 8) as u8, reason]);
                }
            }
            AirAction::Data { link_id, cid, pdu } => {
                if let Some(&handle) = self.by_link.get(&link_id) {
                    self.l2cap_to_guest(handle, link_id, cid, &pdu);
                }
            }
            AirAction::Completed { link_id, frags } => {
                if let Some(&handle) = self.by_link.get(&link_id) {
                    let count = if let Some(conn) = self.conns.get_mut(&handle) {
                        let c = conn.withheld.min(frags);
                        conn.withheld -= c;
                        c
                    } else {
                        0
                    };
                    self.completed(handle, count);
                }
            }
            AirAction::Rssi { link_id, rssi } => {
                if let Some(handle) = self.by_link.get(&link_id).copied() {
                    if let Some(conn) = self.conns.get_mut(&handle) {
                        conn.rssi = rssi;
                    }
                }
            }
            AirAction::ConnUpdated { link_id, interval, latency, timeout } => {
                if let Some(&handle) = self.by_link.get(&link_id) {
                    let mut e = Vec::with_capacity(10);
                    e.extend_from_slice(&[3, 0]);
                    e.extend_from_slice(&handle.to_le_bytes());
                    e.extend_from_slice(&interval.to_le_bytes());
                    e.extend_from_slice(&latency.to_le_bytes());
                    e.extend_from_slice(&timeout.to_le_bytes());
                    self.push_event(0x3e, &e);
                }
            }
            AirAction::LtkRequest { link_id, rand, ediv } => {
                if let Some(&handle) = self.by_link.get(&link_id) {
                    if let Some(conn) = self.conns.get_mut(&handle) {
                        conn.ltk_pending = true;
                        let mut e = Vec::with_capacity(13);
                        e.push(5);
                        e.extend_from_slice(&handle.to_le_bytes());
                        e.extend_from_slice(&rand);
                        e.extend_from_slice(&ediv);
                        self.push_event(0x3e, &e);
                    }
                }
            }
            AirAction::Encrypted { link_id, status } => {
                if let Some(&handle) = self.by_link.get(&link_id) {
                    let was_enc = if let Some(conn) = self.conns.get_mut(&handle) {
                        let prev = conn.encrypted;
                        if status == 0 {
                            conn.encrypted = true;
                        }
                        prev
                    } else {
                        return;
                    };
                    if was_enc {
                        self.push_event(0x30, &[status, handle as u8, (handle >> 8) as u8]);
                    } else {
                        let enabled = u8::from(status == 0);
                        self.push_event(0x08, &[status, handle as u8, (handle >> 8) as u8, enabled]);
                    }
                }
            }
        }
    }

    fn reset_state(&mut self, keep_inner_reset_cmd: bool) {
        self.adv = AdvState::default();
        self.scan_params = ScanParams::default();
        self.scanning = false;
        self.initiating = false;
        self.accept_list.clear();
        self.conns.clear();
        self.by_link.clear();
        self.packets.clear();
        self.local_connected = false;
        self.local_unread = 0;
        let mut p = self.port.borrow_mut();
        p.epoch = p.epoch.wrapping_add(1);
        p.local_connected = false;
        p.adv_enabled = false;
        p.total_conns = 0;
        p.to_air.clear();
        p.from_air.clear();
        p.unread_by_link.clear();
        p.queued_events = 0;
        p.peers.clear();
        if !keep_inner_reset_cmd {
            self.inner.reset();
            self.link.borrow_mut().guest_unread = 0;
        }
    }
}

impl HciController for AirController {
    fn send_h4(&mut self, packet: &[u8]) {
        match packet.first() {
            Some(1) if packet.len() >= 4 => {
                let op = word(&packet[1..]);
                if packet.len() != 4 + packet[3] as usize {
                    self.complete(op, &[0x12]);
                    return;
                }
                self.handle_cmd(op, &packet[4..]);
            }
            Some(2) if packet.len() >= 5 => self.handle_acl(packet),
            _ => self.link.borrow_mut().to_peer.push_back(LinkEvent::Invalid(LinkError::H4)),
        }
    }

    fn poll_h4(&mut self) -> Option<Vec<u8>> {
        self.drain_inner();
        let (tag, packet) = self.packets.pop_front()?;
        match tag {
            PacketTag::Plain => {}
            PacketTag::LocalAcl => {
                self.local_unread = self.local_unread.saturating_sub(1);
                let mut l = self.link.borrow_mut();
                l.guest_unread = l.guest_unread.saturating_sub(1);
            }
            PacketTag::RemoteAcl(link_id) => {
                let mut p = self.port.borrow_mut();
                if let Some(u) = p.unread_by_link.get_mut(&link_id) {
                    *u = u.saturating_sub(1);
                }
            }
        }
        self.sync_port();
        Some(packet)
    }

    fn reset(&mut self) {
        self.reset_state(false);
        self.cycles = 0;
    }

    fn advance_to(&mut self, cycles: u64) {
        self.cycles = cycles;
        // Forward laptop actions from Peer to inner Controller when free.
        loop {
            let action = self.link.borrow_mut().to_controller.pop_front();
            let Some(action) = action else { break };
            match action {
                LinkAction::Connect => {
                    if self.adv.enabled && !self.local_connected && self.conns.is_empty() {
                        self.inner_link.borrow_mut().to_controller.push_back(LinkAction::Connect);
                    }
                }
                LinkAction::Advertisement(..) => {}
                other => self.inner_link.borrow_mut().to_controller.push_back(other),
            }
        }
        self.inner.advance_to(cycles);
        self.drain_inner();
        loop {
            let action = self.port.borrow_mut().from_air.pop_front();
            let Some(action) = action else { break };
            self.apply_air_action(action);
        }
        self.sync_port();
    }

    fn next_deadline(&self) -> Option<u64> {
        let has_air = !self.port.borrow().from_air.is_empty();
        let has_local = !self.link.borrow().to_controller.is_empty();
        (has_air || has_local || self.inner.next_deadline().is_some()).then_some(self.cycles)
    }
}

struct BoardAir {
    endpoint: AirEndpoint,
    epoch: u64,
    adv: AdvSnapshot,
    next_adv_us: u64,
    scan: Option<(ScanConfig, BTreeSet<(u8, [u8; 6])>)>,
    init: Option<InitParams>,
}

enum CtrlFrame {
    Disconnect { reason: u8 },
    ConnUpdate { interval: u16, latency: u16, timeout: u16 },
    EncReq { rand: [u8; 8], ediv: [u8; 2], ltk: [u8; 16] },
    EncReply { ltk: Option<[u8; 16]> },
}

struct DataFrame {
    cid: u16,
    pdu: Vec<u8>,
    frags: u16,
}

struct LinkSide {
    id: String,
    endpoint: AirEndpoint,
    epoch: u64,
    alive: bool,
    last_ok_us: u64,
    rssi: i8,
    ctrl_out: VecDeque<CtrlFrame>,
    data_out: VecDeque<DataFrame>,
}

struct AirLink {
    a: LinkSide, // central
    b: LinkSide, // peripheral
    interval_us: u64,
    timeout_us: u64,
    next_event_us: u64,
    pending_enc_ltk: Option<[u8; 16]>,
}

impl AirLink {
    fn side_mut(&mut self, from_id: &str) -> Option<&mut LinkSide> {
        if self.a.id == from_id { Some(&mut self.a) } else if self.b.id == from_id { Some(&mut self.b) } else { None }
    }
}

/// Deterministic multi-board BLE air driven on a single microsecond clock.
#[derive(Default)]
pub struct Air {
    boards: BTreeMap<String, BoardAir>,
    links: BTreeMap<u64, AirLink>,
    next_link_id: u64,
}

impl Air {
    pub fn is_empty(&self) -> bool { self.boards.is_empty() && self.links.is_empty() }
    pub fn clear(&mut self) { self.boards.clear(); self.links.clear(); }

    pub fn register(&mut self, id: String, endpoint: AirEndpoint) {
        let epoch = endpoint.epoch();
        // a board that replaces another with its name does not take over its connections
        self.drop_board_links(&id);
        self.boards.insert(
            id,
            BoardAir {
                endpoint,
                epoch,
                adv: AdvSnapshot::default(),
                next_adv_us: 0,
                scan: None,
                init: None,
            },
        );
    }

    pub fn is_busy(&self, id: &str) -> bool { self.boards.get(id).is_some_and(|b| b.endpoint.is_busy()) }
    pub fn busy_peers(&self, id: &str) -> Vec<String> {
        self.boards.get(id).map_or_else(Vec::new, |b| b.endpoint.peer_ids())
    }

    fn push_action(ep: &AirEndpoint, action: AirAction) { ep.port.borrow_mut().from_air.push_back(action); }

    fn mark_side_dead(&mut self, link_id: u64, id: &str) {
        if let Some(link) = self.links.get_mut(&link_id) {
            let side = if link.a.id == id { &mut link.a } else if link.b.id == id { &mut link.b } else { return };
            side.alive = false;
            side.endpoint.port.borrow_mut().peers.remove(&link_id);
        }
    }

    fn drop_board_links(&mut self, id: &str) {
        let ids: Vec<u64> = self.links.iter().filter(|(_, l)| l.a.id == id || l.b.id == id).map(|(k, _)| *k).collect();
        for lid in ids { self.mark_side_dead(lid, id); }
    }

    /// Advance the shared BLE air to `now_us`. `live` lists `(board_id, radio_on)` for every
    /// currently powered board present on the bench; boards omitted or with `radio_on == false`
    /// stop advertising/scanning and cause their peers to hit supervision timeout.
    pub fn step(
        &mut self,
        now_us: u64,
        live: &[(String, bool)],
        hear: &mut dyn FnMut(&str, &str) -> Option<i8>,
    ) {
        let live_map: BTreeMap<&str, bool> = live.iter().map(|(id, on)| (id.as_str(), *on)).collect();
        // Remove boards that left the bench or lost power; their peers time out naturally.
        let gone: Vec<String> = self.boards.keys().filter(|id| !live_map.contains_key(id.as_str())).cloned().collect();
        for id in gone {
            self.drop_board_links(&id);
            self.boards.remove(&id);
        }

        // Detect controller resets/replacements and drain outbound AirEvents from every live board.
        let ids: Vec<String> = self.boards.keys().cloned().collect();
        let mut reset_ids = Vec::new();
        for id in &ids {
            let board = self.boards.get_mut(id).unwrap();
            let cur_epoch = board.endpoint.epoch();
            if cur_epoch != board.epoch {
                board.epoch = cur_epoch;
                board.adv = AdvSnapshot::default();
                board.scan = None;
                board.init = None;
                reset_ids.push(id.clone());
            }
            let events: Vec<AirEvent> = board.endpoint.port.borrow_mut().to_air.drain(..).collect();
            for ev in events {
                match ev {
                    AirEvent::Adv(adv) => {
                        let restart = (adv.enabled && !board.adv.enabled)
                            || adv.data != board.adv.data
                            || adv.scan_rsp != board.adv.scan_rsp
                            || adv.addr != board.adv.addr
                            || adv.addr_type != board.adv.addr_type;
                        board.adv = adv;
                        if restart { board.next_adv_us = now_us; }
                    }
                    AirEvent::Scan(sc) => {
                        board.scan = sc.map(|cfg| (cfg, BTreeSet::new()));
                    }
                    AirEvent::Init(init) => {
                        board.init = init;
                    }
                    AirEvent::Data { link_id, cid, pdu, frags } => {
                        if let Some(link) = self.links.get_mut(&link_id) {
                            if let Some(side) = link.side_mut(id) {
                                if side.alive && side.epoch == cur_epoch {
                                    side.data_out.push_back(DataFrame { cid, pdu, frags });
                                }
                            }
                        }
                    }
                    AirEvent::Disconnect { link_id, reason } => {
                        if let Some(link) = self.links.get_mut(&link_id) {
                            if let Some(side) = link.side_mut(id) {
                                if side.alive && side.epoch == cur_epoch {
                                    side.ctrl_out.push_back(CtrlFrame::Disconnect { reason });
                                }
                            }
                        }
                    }
                    AirEvent::ConnUpdate { link_id, interval, latency, timeout } => {
                        if let Some(link) = self.links.get_mut(&link_id) {
                            if let Some(side) = link.side_mut(id) {
                                if side.alive && side.epoch == cur_epoch {
                                    side.ctrl_out.push_back(CtrlFrame::ConnUpdate { interval, latency, timeout });
                                }
                            }
                        }
                    }
                    AirEvent::EncReq { link_id, rand, ediv, ltk } => {
                        if let Some(link) = self.links.get_mut(&link_id) {
                            if link.a.id == *id && link.a.alive && link.a.epoch == cur_epoch {
                                link.a.ctrl_out.push_back(CtrlFrame::EncReq { rand, ediv, ltk });
                            }
                        }
                    }
                    AirEvent::EncReply { link_id, ltk } => {
                        if let Some(link) = self.links.get_mut(&link_id) {
                            if link.b.id == *id && link.b.alive && link.b.epoch == cur_epoch {
                                link.b.ctrl_out.push_back(CtrlFrame::EncReply { ltk });
                            }
                        }
                    }
                }
            }
        }
        for id in reset_ids { self.drop_board_links(&id); }

        // Process advertising events: deliver scan reports and match initiators.
        for adv_id in &ids {
            if !live_map.get(adv_id.as_str()).copied().unwrap_or(false) { continue; }
            let adv = {
                let b = self.boards.get_mut(adv_id).unwrap();
                if !b.adv.enabled || now_us < b.next_adv_us { continue; }
                let interval_us = u64::from(b.adv.interval_min.clamp(0x0020, 0x4000)) * 625;
                b.next_adv_us = now_us + interval_us;
                b.adv.clone()
            };
            let (report_kind, connectable, scannable) = match adv.adv_type {
                0 => (0u8, true, true),
                1 | 4 => (1, true, false),
                2 => (2, false, true),
                _ => (3, false, false),
            };
            let directed = matches!(adv.adv_type, 1 | 4);
            let adv_key = (adv.addr_type, adv.addr);

            // Scan reports to all other live scanning boards in range.
            for scan_id in &ids {
                if scan_id == adv_id || !live_map.get(scan_id.as_str()).copied().unwrap_or(false) { continue; }
                let sc = self.boards.get(scan_id).unwrap();
                let Some((cfg, seen)) = sc.scan.as_ref() else { continue };
                if directed && (adv.peer_addr_type & 1, adv.peer_addr) != (cfg.addr_type, cfg.addr) { continue; }
                if cfg.filter_duplicates && seen.contains(&adv_key) { continue; }
                if sc.endpoint.port.borrow().queued_events >= MAX_SCAN_QUEUE { continue; }
                let Some(rssi) = hear(adv_id, scan_id) else { continue };
                let ep = sc.endpoint.clone();
                let active = cfg.active;
                let filter_dup = cfg.filter_duplicates;
                Self::push_action(&ep, AirAction::AdvReport {
                    kind: report_kind, addr_type: adv.addr_type, addr: adv.addr, data: adv.data.clone(), rssi,
                });
                if active && scannable {
                    Self::push_action(&ep, AirAction::AdvReport {
                        kind: 4, addr_type: adv.addr_type, addr: adv.addr, data: adv.scan_rsp.clone(), rssi,
                    });
                }
                if filter_dup {
                    self.boards.get_mut(scan_id).unwrap().scan.as_mut().unwrap().1.insert(adv_key);
                }
            }

            // Connectable advertisers match waiting initiators.
            if !connectable { continue; }
            let adv_ep = self.boards[adv_id].endpoint.clone();
            {
                let ap = adv_ep.port.borrow();
                if ap.local_connected || ap.total_conns >= MAX_CONNECTIONS { continue; }
            }
            let mut matched: Option<(String, InitParams, i8, i8)> = None;
            for init_id in &ids {
                if init_id == adv_id || !live_map.get(init_id.as_str()).copied().unwrap_or(false) { continue; }
                let ib = &self.boards[init_id];
                let Some(init) = ib.init.as_ref() else { continue };
                if directed && (adv.peer_addr_type & 1, adv.peer_addr) != (init.own_addr_type, init.own_addr) { continue; }
                let target_ok = if init.filter_policy == 0 {
                    (init.peer_addr_type & 1, init.peer_addr) == adv_key
                } else {
                    init.accept_list.contains(&adv_key)
                };
                if !target_ok { continue; }
                let ip = ib.endpoint.port.borrow();
                if ip.total_conns >= MAX_CONNECTIONS || ip.peers.values().any(|p| p == adv_id) { continue; }
                drop(ip);
                let (Some(rssi_at_c), Some(rssi_at_p)) = (hear(adv_id, init_id), hear(init_id, adv_id)) else { continue };
                matched = Some((init_id.clone(), init.clone(), rssi_at_c, rssi_at_p));
                break;
            }
            if let Some((init_id, init, rssi_at_c, rssi_at_p)) = matched {
                let link_id = self.next_link_id;
                self.next_link_id += 1;
                let interval = init.interval_min.clamp(6, init.interval_max.clamp(6, 3200));
                let interval_us = u64::from(interval) * 1250;
                let timeout_us = u64::from(init.supervision_timeout.max(10)) * 10_000;
                let init_ep = self.boards[&init_id].endpoint.clone();
                let adv_epoch = self.boards[adv_id].epoch;
                let init_epoch = self.boards[&init_id].epoch;
                self.boards.get_mut(adv_id).unwrap().adv.enabled = false;
                self.boards.get_mut(&init_id).unwrap().init = None;
                init_ep.port.borrow_mut().peers.insert(link_id, adv_id.clone());
                adv_ep.port.borrow_mut().peers.insert(link_id, init_id.clone());
                Self::push_action(&init_ep, AirAction::Connected {
                    link_id,
                    role: 0,
                    peer_addr_type: adv.addr_type,
                    peer_addr: adv.addr,
                    interval,
                    latency: init.latency,
                    timeout: init.supervision_timeout,
                    rssi: rssi_at_c,
                });
                Self::push_action(&adv_ep, AirAction::Connected {
                    link_id,
                    role: 1,
                    peer_addr_type: init.own_addr_type,
                    peer_addr: init.own_addr,
                    interval,
                    latency: init.latency,
                    timeout: init.supervision_timeout,
                    rssi: rssi_at_p,
                });
                self.links.insert(
                    link_id,
                    AirLink {
                        a: LinkSide {
                            id: init_id,
                            endpoint: init_ep,
                            epoch: init_epoch,
                            alive: true,
                            last_ok_us: now_us,
                            rssi: rssi_at_c,
                            ctrl_out: VecDeque::new(),
                            data_out: VecDeque::new(),
                        },
                        b: LinkSide {
                            id: adv_id.clone(),
                            endpoint: adv_ep,
                            epoch: adv_epoch,
                            alive: true,
                            last_ok_us: now_us,
                            rssi: rssi_at_p,
                            ctrl_out: VecDeque::new(),
                            data_out: VecDeque::new(),
                        },
                        interval_us,
                        timeout_us,
                        next_event_us: now_us + interval_us,
                        pending_enc_ltk: None,
                    },
                );
            }
        }

        // Advance active links at their connection-event anchor points.
        let link_ids: Vec<u64> = self.links.keys().copied().collect();
        let mut finished = Vec::new();
        for link_id in link_ids {
            let link = self.links.get_mut(&link_id).unwrap();
            if now_us < link.next_event_us { continue; }
            let next = link.next_event_us.saturating_add(link.interval_us);
            link.next_event_us = if next <= now_us { now_us + link.interval_us } else { next };

            let a_on = link.a.alive && live_map.get(link.a.id.as_str()).copied().unwrap_or(false) && link.a.endpoint.epoch() == link.a.epoch;
            let b_on = link.b.alive && live_map.get(link.b.id.as_str()).copied().unwrap_or(false) && link.b.endpoint.epoch() == link.b.epoch;
            let heard = if a_on && b_on {
                match (hear(&link.a.id, &link.b.id), hear(&link.b.id, &link.a.id)) {
                    (Some(r_b), Some(r_a)) => Some((r_a, r_b)),
                    _ => None,
                }
            } else {
                None
            };

            if let Some((r_a, r_b)) = heard {
                link.a.last_ok_us = now_us;
                link.b.last_ok_us = now_us;
                if r_a != link.a.rssi {
                    link.a.rssi = r_a;
                    Self::push_action(&link.a.endpoint, AirAction::Rssi { link_id, rssi: r_a });
                }
                if r_b != link.b.rssi {
                    link.b.rssi = r_b;
                    Self::push_action(&link.b.endpoint, AirAction::Rssi { link_id, rssi: r_b });
                }

                // Control frames (disconnect, conn update, encryption handshake).
                let mut closed = false;
                for from_a in [true, false] {
                    while let Some(ctrl) = if from_a { link.a.ctrl_out.pop_front() } else { link.b.ctrl_out.pop_front() } {
                        match ctrl {
                            CtrlFrame::Disconnect { reason } => {
                                let (local, remote) = if from_a { (&mut link.a, &mut link.b) } else { (&mut link.b, &mut link.a) };
                                local.alive = false;
                                remote.alive = false;
                                local.endpoint.port.borrow_mut().peers.remove(&link_id);
                                remote.endpoint.port.borrow_mut().peers.remove(&link_id);
                                // Core 5.4 Vol 4 Part E 7.1.6: 0x16 locally, requested reason remotely.
                                Self::push_action(&local.endpoint, AirAction::Disconnected { link_id, reason: 0x16 });
                                Self::push_action(&remote.endpoint, AirAction::Disconnected { link_id, reason });
                                closed = true;
                                break;
                            }
                            CtrlFrame::ConnUpdate { interval, latency, timeout } => {
                                link.interval_us = u64::from(interval) * 1250;
                                link.timeout_us = u64::from(timeout) * 10_000;
                                link.next_event_us = now_us + link.interval_us;
                                let ev = AirAction::ConnUpdated { link_id, interval, latency, timeout };
                                Self::push_action(&link.a.endpoint, ev);
                                Self::push_action(&link.b.endpoint, AirAction::ConnUpdated { link_id, interval, latency, timeout });
                            }
                            CtrlFrame::EncReq { rand, ediv, ltk } => {
                                link.pending_enc_ltk = Some(ltk);
                                Self::push_action(&link.b.endpoint, AirAction::LtkRequest { link_id, rand, ediv });
                            }
                            CtrlFrame::EncReply { ltk } => {
                                let expected = link.pending_enc_ltk.take();
                                match (expected, ltk) {
                                    (Some(exp), Some(got)) if exp == got => {
                                        Self::push_action(&link.a.endpoint, AirAction::Encrypted { link_id, status: 0 });
                                        Self::push_action(&link.b.endpoint, AirAction::Encrypted { link_id, status: 0 });
                                    }
                                    (Some(_), Some(_)) => {
                                        // Mismatched LTK -> MIC failure terminates both sides (Core 5.4 Vol 6 Part B 5.1.3.1).
                                        link.a.alive = false;
                                        link.b.alive = false;
                                        link.a.endpoint.port.borrow_mut().peers.remove(&link_id);
                                        link.b.endpoint.port.borrow_mut().peers.remove(&link_id);
                                        Self::push_action(&link.a.endpoint, AirAction::Disconnected { link_id, reason: 0x3d });
                                        Self::push_action(&link.b.endpoint, AirAction::Disconnected { link_id, reason: 0x3d });
                                        closed = true;
                                        break;
                                    }
                                    (Some(_), None) => {
                                        Self::push_action(&link.a.endpoint, AirAction::Encrypted { link_id, status: 0x06 });
                                    }
                                    (None, _) => {}
                                }
                            }
                        }
                    }
                    if closed { break; }
                }
                if closed {
                    finished.push(link_id);
                    continue;
                }

                // Data PDUs in both directions, respecting per-link unread flow control.
                for from_a in [true, false] {
                    let (src, dst) = if from_a { (&mut link.a, &mut link.b) } else { (&mut link.b, &mut link.a) };
                    let mut sent = 0usize;
                    while sent < 4 {
                        let Some(front) = src.data_out.front() else { break };
                        let need = acl_packets(front.pdu.len());
                        let unread = dst.endpoint.port.borrow().unread_by_link.get(&link_id).copied().unwrap_or(0);
                        if unread + need > ACL_TO_GUEST_MAX { break; }
                        let frame = src.data_out.pop_front().unwrap();
                        Self::push_action(&dst.endpoint, AirAction::Data { link_id, cid: frame.cid, pdu: frame.pdu });
                        Self::push_action(&src.endpoint, AirAction::Completed { link_id, frags: frame.frags });
                        sent += 1;
                    }
                }
            } else {
                // Allow a local host to finish HCI Disconnect even if its peer vanished or moved out of range.
                for side in [&mut link.a, &mut link.b] {
                    if !side.alive { continue; }
                    let on = live_map.get(side.id.as_str()).copied().unwrap_or(false) && side.endpoint.epoch() == side.epoch;
                    if on && side.ctrl_out.iter().any(|c| matches!(c, CtrlFrame::Disconnect { .. })) {
                        side.alive = false;
                        side.endpoint.port.borrow_mut().peers.remove(&link_id);
                        Self::push_action(&side.endpoint, AirAction::Disconnected { link_id, reason: 0x16 });
                    }
                }
                // Check supervision timeout independently for each surviving side.
                for side in [&mut link.a, &mut link.b] {
                    if !side.alive { continue; }
                    let on = live_map.get(side.id.as_str()).copied().unwrap_or(false) && side.endpoint.epoch() == side.epoch;
                    if on && now_us.saturating_sub(side.last_ok_us) >= link.timeout_us {
                        side.alive = false;
                        side.endpoint.port.borrow_mut().peers.remove(&link_id);
                        Self::push_action(&side.endpoint, AirAction::Disconnected { link_id, reason: 0x08 });
                    }
                }
            }

            if !link.a.alive && !link.b.alive {
                finished.push(link_id);
            }
        }
        for lid in finished { self.links.remove(&lid); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ble::peer::Session;

    const ADDR_A: [u8; 6] = [0x02, 0x01, 0x28, 0x6f, 0x24, 0x02];
    const ADDR_B: [u8; 6] = [0x02, 0x02, 0x18, 0x85, 0x34, 0x02];
    const ADDR_C: [u8; 6] = [0x02, 0x03, 0xf9, 0x55, 0x60, 0x02];

    fn hci(s: &mut Session, op: u16, p: &[u8]) {
        let mut pkt = vec![1, op as u8, (op >> 8) as u8, p.len() as u8];
        pkt.extend_from_slice(p);
        s.send(&pkt);
    }

    fn drain(s: &mut Session) -> Vec<Vec<u8>> { std::iter::from_fn(|| s.pop_packet()).collect() }

    fn start_adv(s: &mut Session, name: &[u8], rsp: &[u8]) {
        let mut adv = [0u8; 32];
        adv[0] = (name.len() + 5) as u8;
        adv[1..6].copy_from_slice(&[2, 1, 6, name.len() as u8 + 1, 9]);
        adv[6..6 + name.len()].copy_from_slice(name);
        hci(s, LE_SET_ADVERTISING_DATA, &adv);
        let mut sr = [0u8; 32];
        sr[0] = rsp.len() as u8;
        sr[1..1 + rsp.len()].copy_from_slice(rsp);
        hci(s, LE_SET_SCAN_RESPONSE_DATA, &sr);
        hci(s, LE_SET_ADVERTISING_PARAMETERS, &[0x20, 0, 0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0]);
        hci(s, LE_SET_ADVERTISING_ENABLE, &[1]);
        drain(s);
    }

    fn start_scan(s: &mut Session, active: bool, filter_dup: bool) {
        hci(s, LE_SET_SCAN_PARAMETERS, &[u8::from(active), 0x10, 0, 0x10, 0, 0, 0]);
        hci(s, LE_SET_SCAN_ENABLE, &[1, u8::from(filter_dup)]);
        drain(s);
    }

    fn connect_cmd(s: &mut Session, peer_addr_type: u8, peer_addr: [u8; 6], interval: u16, timeout: u16) {
        let mut p = [0u8; 25];
        p[5] = peer_addr_type;
        p[6..12].copy_from_slice(&peer_addr);
        p[13..15].copy_from_slice(&interval.to_le_bytes());
        p[15..17].copy_from_slice(&interval.to_le_bytes());
        p[19..21].copy_from_slice(&timeout.to_le_bytes());
        hci(s, LE_CREATE_CONNECTION, &p);
    }

    fn send_l2cap(s: &mut Session, handle: u16, cid: u16, pdu: &[u8]) -> usize {
        let mut data = Vec::with_capacity(pdu.len() + 4);
        data.extend_from_slice(&(pdu.len() as u16).to_le_bytes());
        data.extend_from_slice(&cid.to_le_bytes());
        data.extend_from_slice(pdu);
        let mut n = 0;
        for (i, part) in data.chunks(ACL_DATA_MAX).enumerate() {
            let flags = handle | if i == 0 { 0x2000 } else { 0x1000 };
            let mut pkt = vec![2];
            pkt.extend_from_slice(&flags.to_le_bytes());
            pkt.extend_from_slice(&(part.len() as u16).to_le_bytes());
            pkt.extend_from_slice(part);
            s.send(&pkt);
            n += 1;
        }
        n
    }

    fn reassemble(packets: &[Vec<u8>], handle: u16) -> Vec<(u16, Vec<u8>)> {
        let mut buf = Vec::new();
        let mut out = Vec::new();
        for p in packets {
            if p[0] != 2 || (word(&p[1..3]) & 0x0fff) != handle { continue; }
            let boundary = (word(&p[1..3]) >> 12) & 3;
            if boundary == 2 { buf.clear(); }
            buf.extend_from_slice(&p[5..]);
            if buf.len() >= 4 && buf.len() == 4 + word(&buf) as usize {
                out.push((word(&buf[2..4]), buf[4..].to_vec()));
                buf.clear();
            }
        }
        out
    }

    fn tick(air: &mut Air, boards: &mut [(&str, &mut Session, bool)], now_us: u64, hear: &mut dyn FnMut(&str, &str) -> Option<i8>) {
        let live: Vec<(String, bool)> = boards.iter().map(|(id, _, on)| (id.to_string(), *on)).collect();
        for (_, s, _) in boards.iter_mut() { s.advance_to(now_us); }
        air.step(now_us, &live, hear);
        for (_, s, _) in boards.iter_mut() { s.advance_to(now_us); }
    }

    #[test]
    fn active_and_passive_scan_report_real_addr_data_rssi_and_no_fake_peer() {
        let mut air = Air::default();
        let mut a = Session::default();
        let mut b = Session::default();
        air.register("a".into(), a.attach_air(ADDR_A));
        air.register("b".into(), b.attach_air(ADDR_B));
        hci(&mut b, READ_BD_ADDR, &[]);
        assert_eq!(&drain(&mut b)[0][7..13], &ADDR_B);

        start_scan(&mut a, true, true);
        tick(&mut air, &mut [("a", &mut a, true), ("b", &mut b, true)], 1_000, &mut |_, _| Some(-52));
        assert!(drain(&mut a).is_empty(), "no fake esp32sim advertiser when air is attached");

        start_adv(&mut b, b"sensor", &[3, 3, 0x0f, 0x18]);
        tick(&mut air, &mut [("a", &mut a, true), ("b", &mut b, true)], 2_000, &mut |_, _| Some(-52));
        let evs = drain(&mut a);
        assert_eq!(evs.len(), 2, "ADV_IND and SCAN_RSP on active scan");
        assert_eq!((evs[0][5], evs[0][6], &evs[0][7..13], *evs[0].last().unwrap() as i8), (0, 0, &ADDR_B[..], -52));
        assert_eq!((evs[1][5], evs[1][6], &evs[1][7..13], &evs[1][14..18]), (4, 0, &ADDR_B[..], &[3, 3, 0x0f, 0x18][..]));

        // Duplicate filter suppresses repeats; out-of-range produces nothing.
        tick(&mut air, &mut [("a", &mut a, true), ("b", &mut b, true)], 30_000, &mut |_, _| Some(-52));
        assert!(drain(&mut a).is_empty());

        start_scan(&mut a, false, false);
        tick(&mut air, &mut [("a", &mut a, true), ("b", &mut b, true)], 60_000, &mut |_, _| None);
        assert!(drain(&mut a).is_empty(), "out of range yields nothing");
        tick(&mut air, &mut [("a", &mut a, true), ("b", &mut b, true)], 90_000, &mut |_, _| Some(-71));
        let evs = drain(&mut a);
        assert_eq!(evs.len(), 1, "passive scan reports only ADV_IND");
        assert_eq!(*evs[0].last().unwrap() as i8, -71);
    }

    #[test]
    fn connect_timing_fragmentation_flow_control_and_encryption() {
        let mut air = Air::default();
        let mut c = Session::default();
        let mut p = Session::default();
        air.register("c".into(), c.attach_air(ADDR_A));
        air.register("p".into(), p.attach_air(ADDR_B));
        start_adv(&mut p, b"srv", &[]);
        // interval = 16 -> 20 ms, timeout = 100 -> 1 s.
        connect_cmd(&mut c, 0, ADDR_B, 16, 100);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 1_000, &mut |_, _| Some(-45));
        let ce = drain(&mut c);
        let pe = drain(&mut p);
        assert_eq!((ce[0][4], ce[0][7], &ce[0][9..15]), (0, 0, &ADDR_B[..]), "central role=0, peer=B");
        assert_eq!((pe[0][4], pe[0][7], &pe[0][9..15]), (0, 1, &ADDR_A[..]), "peripheral role=1, peer=A");
        assert!(!p.is_advertising(), "peripheral stops advertising upon connection");
        assert!(air.is_busy("c") && air.is_busy("p"));

        // Send a 517-byte ATT PDU (3 ACL fragments) and verify it is NOT delivered before one interval.
        let mut big = vec![0x12, 3, 0];
        big.extend((0..514).map(|i| i as u8));
        assert_eq!(send_l2cap(&mut c, 1, 4, &big), 3);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 19_000, &mut |_, _| Some(-45));
        assert!(drain(&mut p).is_empty(), "must wait for connection interval");
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 21_000, &mut |_, _| Some(-45));
        let p_evs = drain(&mut p);
        let c_evs = drain(&mut c);
        let acl_pkts: Vec<_> = p_evs.iter().filter(|x| x[0] == 2).collect();
        assert_eq!(acl_pkts.len(), 3, "521-byte L2CAP fragments into 3 ACL packets");
        assert_eq!(reassemble(&p_evs, 1), vec![(4, big)]);
        assert_eq!(c_evs, vec![vec![4, 0x13, 5, 1, 1, 0, 3, 0]], "NOCP returns all 3 fragments");

        // Encryption handshake with matching LTK succeeds on both sides.
        let ltk = [0x11u8; 16];
        let mut enc_cmd = vec![1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x22, 0x33];
        enc_cmd.extend_from_slice(&ltk);
        hci(&mut c, LE_ENABLE_ENCRYPTION, &enc_cmd);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 41_000, &mut |_, _| Some(-45));
        let ltk_ev = drain(&mut p);
        assert_eq!((ltk_ev[0][1], ltk_ev[0][3]), (0x3e, 5), "LE LTK Request");
        let mut reply = vec![1, 0];
        reply.extend_from_slice(&ltk);
        hci(&mut p, LE_LTK_REQUEST_REPLY, &reply);
        drain(&mut p);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 61_000, &mut |_, _| Some(-45));
        assert_eq!(drain(&mut c), vec![vec![4, 0x08, 4, 0, 1, 0, 1]]);
        assert_eq!(drain(&mut p), vec![vec![4, 0x08, 4, 0, 1, 0, 1]]);

        // Disconnect from peripheral: 0x16 locally, 0x13 remotely.
        hci(&mut p, DISCONNECT, &[1, 0, 0x13]);
        drain(&mut p);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 81_000, &mut |_, _| Some(-45));
        assert_eq!(drain(&mut p), vec![vec![4, 0x05, 4, 0, 1, 0, 0x16]]);
        assert_eq!(drain(&mut c), vec![vec![4, 0x05, 4, 0, 1, 0, 0x13]]);
        assert!(!air.is_busy("c") && !air.is_busy("p"));
    }

    #[test]
    fn one_central_two_peripherals_and_supervision_timeout_on_reset() {
        let mut air = Air::default();
        let mut c = Session::default();
        let mut p1 = Session::default();
        let mut p2 = Session::default();
        air.register("c".into(), c.attach_air(ADDR_A));
        air.register("p1".into(), p1.attach_air(ADDR_B));
        air.register("p2".into(), p2.attach_air(ADDR_C));
        start_adv(&mut p1, b"p1", &[]);
        start_adv(&mut p2, b"p2", &[]);
        connect_cmd(&mut c, 0, ADDR_B, 16, 50); // 500 ms supervision timeout
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p1", &mut p1, true), ("p2", &mut p2, true)], 1_000, &mut |_, _| Some(-50));
        assert_eq!(word(&drain(&mut c)[0][5..7]), 1);
        drain(&mut p1);

        connect_cmd(&mut c, 0, ADDR_C, 16, 50);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p1", &mut p1, true), ("p2", &mut p2, true)], 21_000, &mut |_, _| Some(-50));
        assert_eq!(word(&drain(&mut c)[0][5..7]), 2);
        drain(&mut p2);
        assert_eq!(air.busy_peers("c").len(), 2);

        // Reset p1 silently: c receives supervision timeout 0x08 after 500 ms, while p2 stays connected.
        p1.reset();
        for t in (41_000..=500_000).step_by(20_000) {
            tick(&mut air, &mut [("c", &mut c, true), ("p1", &mut p1, true), ("p2", &mut p2, true)], t, &mut |_, _| Some(-50));
        }
        assert!(drain(&mut c).is_empty(), "not timed out yet");
        tick(&mut air, &mut [("c", &mut c, true), ("p1", &mut p1, true), ("p2", &mut p2, true)], 521_000, &mut |_, _| Some(-50));
        assert_eq!(drain(&mut c), vec![vec![4, 0x05, 4, 0, 1, 0, 0x08]]);
        assert_eq!(air.busy_peers("c"), vec!["p2"]);
    }

    #[test]
    fn ltk_mismatch_terminates_and_neg_reply_reports_missing_key() {
        let mut air = Air::default();
        let mut c = Session::default();
        let mut p = Session::default();
        air.register("c".into(), c.attach_air(ADDR_A));
        air.register("p".into(), p.attach_air(ADDR_B));
        start_adv(&mut p, b"sec", &[]);
        connect_cmd(&mut c, 0, ADDR_B, 16, 100);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 1_000, &mut |_, _| Some(-45));
        drain(&mut c);
        drain(&mut p);

        // Negative reply -> status 0x06 on central, link stays up.
        let mut enc_cmd = vec![1, 0];
        enc_cmd.extend_from_slice(&[0; 10]);
        enc_cmd.extend_from_slice(&[0xaa; 16]);
        hci(&mut c, LE_ENABLE_ENCRYPTION, &enc_cmd);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 21_000, &mut |_, _| Some(-45));
        drain(&mut p);
        hci(&mut p, LE_LTK_REQUEST_NEG_REPLY, &[1, 0]);
        drain(&mut p);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 41_000, &mut |_, _| Some(-45));
        assert_eq!(drain(&mut c), vec![vec![4, 0x08, 4, 0x06, 1, 0, 0]]);
        assert!(air.is_busy("c"));

        // Mismatched LTK -> MIC failure disconnect (0x3d) on both sides.
        hci(&mut c, LE_ENABLE_ENCRYPTION, &enc_cmd);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 61_000, &mut |_, _| Some(-45));
        drain(&mut p);
        let mut bad_reply = vec![1, 0];
        bad_reply.extend_from_slice(&[0xbb; 16]);
        hci(&mut p, LE_LTK_REQUEST_REPLY, &bad_reply);
        drain(&mut p);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 81_000, &mut |_, _| Some(-45));
        assert_eq!(drain(&mut c), vec![vec![4, 0x05, 4, 0, 1, 0, 0x3d]]);
        assert_eq!(drain(&mut p), vec![vec![4, 0x05, 4, 0, 1, 0, 0x3d]]);
        assert!(!air.is_busy("c"));
    }

    #[test]
    fn a_replaced_board_does_not_take_over_a_connection() {
        let mut air = Air::default();
        let (mut c, mut p, mut new) = (Session::default(), Session::default(), Session::default());
        air.register("c".into(), c.attach_air(ADDR_A));
        air.register("p".into(), p.attach_air(ADDR_B));
        start_adv(&mut p, b"bp", &[]);
        connect_cmd(&mut c, 0, ADDR_B, 16, 100);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 1_000, &mut |_, _| Some(-45));
        assert!(air.busy_peers("c").iter().any(|x| x == "p"));
        drain(&mut c);
        air.register("p".into(), new.attach_air(ADDR_B));
        // the old connection ends for the other side after its supervision timeout (100 x 10 ms)
        let mut ended = Vec::new();
        for t in 1..80 {
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut new, true)], 1_000 + t * 20_000, &mut |_, _| Some(-45));
            ended.extend(drain(&mut c).into_iter().filter(|e| e[1] == 5).map(|e| (t, e[6])));
        }
        assert_eq!(ended.len(), 1, "{ended:?}");
        assert!((45..60).contains(&ended[0].0) && ended[0].1 == 8, "{ended:?}");
        assert!(!air.is_busy("p") && air.busy_peers("c").is_empty());
        assert!(drain(&mut new).is_empty());
    }

    #[test]
    fn backpressure_withholds_nocp_until_peer_drains() {
        let mut air = Air::default();
        let mut c = Session::default();
        let mut p = Session::default();
        air.register("c".into(), c.attach_air(ADDR_A));
        air.register("p".into(), p.attach_air(ADDR_B));
        start_adv(&mut p, b"bp", &[]);
        connect_cmd(&mut c, 0, ADDR_B, 16, 100);
        drain(&mut c);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 1_000, &mut |_, _| Some(-45));
        drain(&mut c);
        drain(&mut p);

        for i in 0..ACL_TO_GUEST_MAX + 3 {
            send_l2cap(&mut c, 1, 4, &[0x52, 3, 0, i as u8]);
        }
        let mut credits = 0usize;
        let mut t = 21_000;
        for _ in 0..12 {
            let live = vec![("c".into(), true), ("p".into(), true)];
            c.advance_to(t);
            air.step(t, &live, &mut |_, _| Some(-45));
            c.advance_to(t);
            p.advance_to(t);
            for ev in drain(&mut c) {
                if ev[1] == 0x13 { credits += word(&ev[6..8]) as usize; }
            }
            t += 20_000;
        }
        assert_eq!(credits, ACL_TO_GUEST_MAX, "remaining 3 credits wait until p reads");
        let got = drain(&mut p);
        assert_eq!(got.len(), ACL_TO_GUEST_MAX);
        tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], t, &mut |_, _| Some(-45));
        let extra: usize = drain(&mut c).into_iter().filter(|e| e[1] == 0x13).map(|e| word(&e[6..8]) as usize).sum();
        assert_eq!(extra, 3);
        assert_eq!(drain(&mut p).len(), 3);
    }

    #[test]
    fn identical_inputs_produce_identical_packet_traces() {
        let run = || {
            let mut air = Air::default();
            let mut c = Session::default();
            let mut p = Session::default();
            air.register("c".into(), c.attach_air(ADDR_A));
            air.register("p".into(), p.attach_air(ADDR_B));
            start_scan(&mut c, true, true);
            start_adv(&mut p, b"det", &[3, 3, 0x0f, 0x18]);
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 1_000, &mut |_, _| Some(-48));
            let mut trace = vec![drain(&mut c), drain(&mut p)];
            connect_cmd(&mut c, 0, ADDR_B, 16, 100);
            trace.push(drain(&mut c));
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 21_000, &mut |_, _| Some(-48));
            trace.push(drain(&mut c));
            trace.push(drain(&mut p));
            send_l2cap(&mut c, 1, 4, &[0x0a, 3, 0]);
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 41_000, &mut |_, _| Some(-48));
            trace.push(drain(&mut c));
            trace.push(drain(&mut p));
            send_l2cap(&mut p, 1, 4, &[0x0b, 0x2a]);
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 61_000, &mut |_, _| Some(-48));
            trace.push(drain(&mut c));
            trace.push(drain(&mut p));
            hci(&mut c, DISCONNECT, &[1, 0, 0x13]);
            tick(&mut air, &mut [("c", &mut c, true), ("p", &mut p, true)], 81_000, &mut |_, _| Some(-48));
            trace.push(drain(&mut c));
            trace.push(drain(&mut p));
            trace
        };
        assert_eq!(run(), run());
    }
}
