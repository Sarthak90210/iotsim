//! A laptop on the bench. It has a TCP/IP stack of its own and joins the router like a board
//! does. It pings, opens pages, runs an MQTT server, and lends its network to a real browser
//! window through a SOCKS proxy on this computer.
use super::{dns, dotted, mqtt::{Broker, Event}, ROUTER};
use esp_soc::net::VirtualNet;
use esp_soc::wifi::{self, sta::{StaConfig, StaLink, VirtualSta}};
use serde_json::{json, Value};
use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{ChecksumCapabilities, Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::{dhcpv4, icmp, tcp, udp};
use smoltcp::time::{Duration, Instant};
use smoltcp::wire::{EthernetAddress, Icmpv4Packet, Icmpv4Repr, IpAddress, IpCidr, IpEndpoint, Ipv4Address};
use std::collections::{HashMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};

const MDNS: [u8; 4] = [224, 0, 0, 251];
const MQTT_PORT: u16 = 1883;
/// Connections to the MQTT server that can come in at the same moment.
const WAITING: usize = 4;
const MOST_CLIENTS: usize = 64;
const MOST_TABS: usize = 128;
const BUFFER: usize = 32 * 1024;
const LONGEST_PAGE: usize = 64 * 1024;
const PINGS: u16 = 4;
const PING_ID: u16 = 0x4c50;
const HEARD_TTL_US: u64 = 3_072_000;

#[derive(Clone, Debug)]
struct HeardAp { ssid: String, bssid: [u8; 6], channel: u8, rssi: i8, secure: bool, seen_at_us: u64 }
#[derive(Clone, Debug)]
struct RouterMeta { ssid: String, psk: String, channel: u8, bssid: [u8; 6] }
fn mac_text(m: [u8; 6]) -> String { m.map(|b| format!("{b:02X}")).join(":") }

// ---- the network card
#[derive(Default)]
struct Card { inbox: VecDeque<Vec<u8>>, outbox: Vec<Vec<u8>> }
struct Received(Vec<u8>);
struct Sent<'a>(&'a mut Vec<Vec<u8>>);
impl RxToken for Received { fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R { f(&self.0) } }
impl TxToken for Sent<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut b = vec![0; len];
        let r = f(&mut b);
        self.0.push(b);
        r
    }
}
impl Device for Card {
    type RxToken<'a> = Received;
    type TxToken<'a> = Sent<'a>;
    fn receive(&mut self, _: Instant) -> Option<(Received, Sent<'_>)> { let f = self.inbox.pop_front()?; Some((Received(f), Sent(&mut self.outbox))) }
    fn transmit(&mut self, _: Instant) -> Option<Sent<'_>> { Some(Sent(&mut self.outbox)) }
    fn capabilities(&self) -> DeviceCapabilities {
        let mut c = DeviceCapabilities::default();
        (c.medium, c.max_transmission_unit) = (Medium::Ethernet, 1514);
        c
    }
}

// ---- its connections
struct Name { asked_ms: u64, sent_ms: Option<u64>, id: u16, found: Option<(Result<[u8; 4], String>, u64)> }
enum Line { Looking { host: String, port: u16 }, Dialing { socket: SocketHandle, since_ms: u64 }, Open(SocketHandle), Failed(String) }

/// Everything that lives as long as the laptop stays on the network.
struct Stack {
    net: Option<VirtualNet>, card: Card, iface: Interface, sockets: SocketSet<'static>,
    dhcp: SocketHandle, ping: SocketHandle, mdns: SocketHandle, dns: SocketHandle,
    host: String, ip: Option<[u8; 4]>, now_ms: u64,
    names: HashMap<String, Name>, lines: HashMap<u32, Line>, closing: Vec<(SocketHandle, u64)>, next: u32, port: u16,
}
fn datagrams() -> udp::Socket<'static> {
    let buffer = || udp::PacketBuffer::new(vec![udp::PacketMetadata::EMPTY; 16], vec![0; 8192]);
    udp::Socket::new(buffer(), buffer())
}
fn stream() -> tcp::Socket<'static> {
    let mut s = tcp::Socket::new(tcp::SocketBuffer::new(vec![0; BUFFER]), tcp::SocketBuffer::new(vec![0; BUFFER]));
    s.set_ack_delay(None);
    s.set_nagle_enabled(false);
    s.set_timeout(Some(Duration::from_secs(30)));
    s
}

impl Stack {
    fn new(net: Option<VirtualNet>, mac: [u8; 6], host: &str, now_us: u64) -> Stack {
        let mut card = Card::default();
        let mut config = Config::new(EthernetAddress(mac).into());
        // connections of a laptop that joins again must not look like its old ones
        config.random_seed = now_us ^ u64::from(mac[5]) << 48;
        let iface = Interface::new(config, &mut card, Instant::from_micros(now_us as i64));
        let mut sockets = SocketSet::new(Vec::new());
        let dhcp = sockets.add(dhcpv4::Socket::new());
        let packets = || icmp::PacketBuffer::new(vec![icmp::PacketMetadata::EMPTY; 8], vec![0; 2048]);
        let mut ping = icmp::Socket::new(packets(), packets());
        ping.bind(icmp::Endpoint::Ident(PING_ID)).expect("a new socket");
        let ping = sockets.add(ping);
        let mut mdns = datagrams();
        mdns.bind(5353).expect("a new socket");
        mdns.set_hop_limit(Some(255));
        let mdns = sockets.add(mdns);
        let mut dns = datagrams();
        dns.bind(5300).expect("a new socket");
        let dns = sockets.add(dns);
        let port = 49152 + (now_us / 1000 % 16000) as u16;
        Stack { net, card, iface, sockets, dhcp, ping, mdns, dns, host: host.to_ascii_lowercase(), ip: None, now_ms: now_us / 1000, names: HashMap::new(), lines: HashMap::new(), closing: Vec::new(), next: 0, port }
    }

    fn step(&mut self, now_us: u64) {
        self.now_ms = now_us / 1000;
        if let Some(net) = &mut self.net {
            // both ends of a conversation inside this computer get a few turns each millisecond
            for _ in 0..4 {
                self.card.inbox.extend(net.poll(now_us));
                self.iface.poll(Instant::from_micros(now_us as i64), &mut self.card, &mut self.sockets);
                if self.card.outbox.is_empty() { break; }
                for mut frame in std::mem::take(&mut self.card.outbox) {
                    frame.resize(frame.len().max(60) + 4, 0); // with the slot of the checksum
                    self.card.inbox.extend(net.handle(&frame, now_us));
                }
            }
        } else {
            self.iface.poll(Instant::from_micros(now_us as i64), &mut self.card, &mut self.sockets);
        }
        match self.sockets.get_mut::<dhcpv4::Socket>(self.dhcp).poll() {
            Some(dhcpv4::Event::Configured(c)) => {
                let (address, router) = (c.address, c.router);
                self.iface.update_ip_addrs(|a| { a.clear(); let _ = a.push(IpCidr::Ipv4(address)); });
                if let Some(r) = router { let _ = self.iface.routes_mut().add_default_ipv4_route(r); }
                let _ = self.iface.join_multicast_group(Ipv4Address::from(MDNS));
                self.ip = Some(address.address().octets());
                self.announce();
            }
            Some(dhcpv4::Event::Deconfigured) => { self.iface.update_ip_addrs(|a| a.clear()); self.ip = None; }
            None => {}
        }
        self.answers();
        self.dial();
        let now = self.now_ms;
        let sockets = &mut self.sockets;
        self.closing.retain(|&(s, since)| {
            let done = matches!(sockets.get::<tcp::Socket>(s).state(), tcp::State::Closed | tcp::State::TimeWait) || now > since + 10_000;
            if done { sockets.remove(s); }
            !done
        });
    }

    // ---- names
    fn announce(&mut self) {
        let Some(ip) = self.ip else { return };
        if let Some(p) = dns::announce(&format!("{}.local", self.host), ip) { let _ = self.sockets.get_mut::<udp::Socket>(self.mdns).send_slice(&p, endpoint(MDNS, 5353)); }
    }
    fn answers(&mut self) {
        let mut said = Vec::new();
        for s in [self.mdns, self.dns] { while let Ok((p, _)) = self.sockets.get_mut::<udp::Socket>(s).recv() { said.extend(dns::parse(p).map(|p| (s, p))); } }
        for (from, p) in said {
            if !p.reply {
                if from == self.mdns && p.asks.iter().any(|a| *a == format!("{}.local", self.host)) { self.announce(); }
                continue;
            }
            let until = self.now_ms + 10_000;
            if from == self.mdns {
                for (who, ip) in p.answers { if let Some(n) = self.names.get_mut(&who) { n.found = Some((Ok(ip), until)); } }
            } else if let Some((who, n)) = self.names.iter_mut().find(|(_, n)| n.id == p.id && n.id != 0) {
                n.found = Some((p.answers.first().map(|(_, ip)| *ip).ok_or(format!("Nobody is called {who}.")), if p.answers.is_empty() { self.now_ms + 2000 } else { until }));
            }
        }
        for (who, n) in &mut self.names {
            if n.found.is_some() || n.sent_ms.is_some_and(|t| self.now_ms < t + 1000) { continue; }
            let local = who.ends_with(".local");
            if !local && self.net.is_none() {
                n.found = Some((Err(format!("No name server on this network for {who}.")), self.now_ms + 1000));
                continue;
            }
            if self.now_ms > n.asked_ms + 4000 { n.found = Some((Err(if local { format!("No device answers to {who}.") } else { format!("The name server does not answer for {who}.") }), self.now_ms + 1000)); continue; }
            n.sent_ms = Some(self.now_ms);
            let (socket, to) = if local { (self.mdns, endpoint(MDNS, 5353)) } else { (self.dns, endpoint(self.net.as_ref().unwrap().dns_ip, 53)) };
            match dns::ask(n.id, who) {
                Some(q) => { let _ = self.sockets.get_mut::<udp::Socket>(socket).send_slice(&q, to); }
                None => n.found = Some((Err(format!("{who} is not a name.")), u64::MAX)),
            }
        }
        self.names.retain(|_, n| n.found.as_ref().is_none_or(|(_, until)| *until > self.now_ms));
    }
    /// The address of a name, once it is known.
    fn find(&mut self, who: &str) -> Option<Result<[u8; 4], String>> {
        let who = who.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(ip) = who.parse::<std::net::Ipv4Addr>() { return Some(if ip.is_loopback() { Err("That is this laptop itself.".into()) } else { Ok(ip.octets()) }); }
        if who == "localhost" || who == self.host || who == format!("{}.local", self.host) { return Some(Err("That is this laptop itself.".into())); }
        if let Some(n) = self.names.get(&who) { return n.found.as_ref().map(|(r, _)| r.clone()); }
        self.next += 1;
        // names that end in .local are asked to all devices at once, others to the router
        let id = if who.ends_with(".local") { 0 } else { (self.next as u16).max(1) };
        self.names.insert(who, Name { asked_ms: self.now_ms, sent_ms: None, id, found: None });
        None
    }

    // ---- outgoing connections
    fn call(&mut self, host: &str, port: u16) -> u32 {
        self.next += 1;
        self.lines.insert(self.next, Line::Looking { host: host.into(), port });
        self.next
    }
    fn dial(&mut self) {
        for id in self.lines.keys().copied().collect::<Vec<_>>() {
            let new = match &self.lines[&id] {
                Line::Looking { host, port } => {
                    let (host, port) = (host.clone(), *port);
                    match self.find(&host) {
                        None => continue,
                        Some(Err(e)) => Line::Failed(e),
                        Some(Ok(ip)) => {
                            let mut s = stream();
                            self.port = if self.port >= 65000 { 49152 } else { self.port + 1 };
                            match s.connect(self.iface.context(), endpoint(ip, port), self.port) {
                                Ok(()) => Line::Dialing { socket: self.sockets.add(s), since_ms: self.now_ms },
                                Err(_) => Line::Failed(format!("{host} cannot be reached.")),
                            }
                        }
                    }
                }
                &Line::Dialing { socket, since_ms } => match self.sockets.get::<tcp::Socket>(socket).state() {
                    tcp::State::SynSent | tcp::State::SynReceived if self.now_ms < since_ms + 8000 => continue,
                    tcp::State::Closed => { self.sockets.remove(socket); Line::Failed("The connection was refused.".into()) }
                    tcp::State::SynSent | tcp::State::SynReceived => { self.sockets.remove(socket); Line::Failed("There is no answer from that address.".into()) }
                    _ => Line::Open(socket),
                },
                _ => continue,
            };
            self.lines.insert(id, new);
        }
    }
    /// None while the connection is being made.
    fn open(&self, line: u32) -> Option<Result<(), String>> {
        match self.lines.get(&line) { Some(Line::Open(_)) => Some(Ok(())), Some(Line::Failed(e)) => Some(Err(e.clone())), Some(_) => None, None => Some(Err("The connection is closed.".into())) }
    }
    fn socket(&mut self, line: u32) -> Option<&mut tcp::Socket<'static>> { let Some(Line::Open(s)) = self.lines.get(&line) else { return None }; Some(self.sockets.get_mut(*s)) }
    fn hang_up(&mut self, line: u32) { if let Some(Line::Open(s) | Line::Dialing { socket: s, .. }) = self.lines.remove(&line) { self.close(s); } }
    fn close(&mut self, s: SocketHandle) { self.sockets.get_mut::<tcp::Socket>(s).close(); self.closing.push((s, self.now_ms)); }
}
fn endpoint(ip: [u8; 4], port: u16) -> IpEndpoint { IpEndpoint::new(IpAddress::Ipv4(Ipv4Address::from(ip)), port) }
/// Takes what has arrived, and whether the other side has finished.
fn take(s: &mut tcp::Socket, out: &mut Vec<u8>, most: usize) -> bool {
    while s.can_recv() && out.len() < most { if s.recv(|b| { out.extend_from_slice(b); (b.len(), ()) }).is_err() { break; } }
    !s.may_recv() && !s.can_recv()
}
fn give(s: &mut tcp::Socket, data: &mut Vec<u8>) { if s.can_send() && !data.is_empty() { let n = s.send_slice(data).unwrap_or(0); data.drain(..n); } }

/// One connection of the browser window, which speaks SOCKS 5.
struct Tab { stream: TcpStream, step: u8, up: Vec<u8>, down: Vec<u8>, line: Option<u32>, gone: bool }
struct Ping { to: String, ip: Option<[u8; 4]>, first: u16, sent: Vec<Option<u64>>, next_ms: u64, got: u16 }
struct Page { request: Value, url: String, head: String, body: String, line: u32, sent: bool, answer: Vec<u8>, since_ms: u64 }

/// What the part's settings say.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Settings { pub on: bool, pub name: String, pub ssid: String, pub password: String, pub mqtt: bool }

pub struct Laptop {
    pub id: String,
    pub signal: i8,
    pub router_signal: i8,
    pub events: Vec<Value>,
    set: Settings, mac: [u8; 6], status: String, stack: Option<Stack>,
    router_meta: Option<RouterMeta>, heard: Vec<HeardAp>, sta: Option<VirtualSta>,
    air_out: Vec<(u8, Vec<u8>)>, peer_failed: bool,
    proxy: Option<TcpListener>, tabs: Vec<Tab>, pings: Vec<Ping>, sequence: u16, pages: Vec<Page>,
    /// the newest thing it saw, for its screen
    last: String,
    broker: Broker, waiting: Vec<SocketHandle>, clients: Vec<(SocketHandle, u32)>,
}

impl Laptop {
    pub fn new(id: &str) -> Laptop {
        let h = id.bytes().fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193)).to_be_bytes();
        Laptop { id: id.into(), signal: -40, router_signal: -40, events: Vec::new(), set: Settings::default(), mac: [0x02, 0x4c, h[0], h[1], h[2], h[3]], status: "Off".into(), stack: None,
            router_meta: None, heard: Vec::new(), sta: None, air_out: Vec::new(), peer_failed: false,
            proxy: None, tabs: Vec::new(), pings: Vec::new(), sequence: 0, pages: Vec::new(), last: String::new(), broker: Broker::default(), waiting: Vec::new(), clients: Vec::new() }
    }
    pub fn joined(&self) -> bool { self.stack.is_some() }
    pub fn on_router(&self) -> bool { self.stack.as_ref().is_some_and(|s| s.net.is_some()) }
    pub fn on_air(&self) -> bool { self.set.on }
    pub fn air_channel(&self) -> Option<u8> { self.sta.as_ref().filter(|s| s.state != StaLink::Listening).map(VirtualSta::channel) }
    pub fn take_air_frames(&mut self) -> Vec<(u8, Vec<u8>)> { std::mem::take(&mut self.air_out) }
    pub fn net(&mut self) -> Option<&mut VirtualNet> { self.stack.as_mut()?.net.as_mut() }
    pub fn address(&self) -> Option<[u8; 4]> { self.stack.as_ref()?.ip }
    pub fn mac(&self) -> [u8; 6] { self.mac }
    pub fn name(&self) -> &str { &self.set.name }
    pub fn set_router_info(&mut self, info: Option<(&str, &str, u8, [u8; 6])>) {
        self.router_meta = info.map(|(ssid, psk, channel, bssid)| RouterMeta { ssid: ssid.into(), psk: psk.into(), channel, bssid });
    }
    fn prune_heard(&mut self, now_us: u64) { self.heard.retain(|h| now_us.saturating_sub(h.seen_at_us) <= HEARD_TTL_US); }
    fn find_heard(&self, ssid: &str, now_us: u64) -> Option<HeardAp> {
        self.heard.iter().filter(|h| h.ssid == ssid && now_us.saturating_sub(h.seen_at_us) <= HEARD_TTL_US).max_by_key(|h| h.rssi).cloned()
    }
    pub fn receive_air(&mut self, at_us: u64, frame: &[u8], channel: u8, rssi: i8) {
        if !self.set.on || frame.len() < 24 { return; }
        if let Some(b) = wifi::parse_beacon(frame) {
            self.prune_heard(at_us);
            if let Some(h) = self.heard.iter_mut().find(|h| h.bssid == b.bssid) {
                (h.ssid, h.channel, h.rssi, h.secure, h.seen_at_us) = (b.ssid, b.channel, rssi, b.secure, at_us);
            } else if self.heard.len() < 32 {
                self.heard.push(HeardAp { ssid: b.ssid, bssid: b.bssid, channel: b.channel, rssi, secure: b.secure, seen_at_us: at_us });
            }
        }
        if let Some(sta) = &mut self.sta {
            if sta.state == StaLink::Listening || channel == sta.channel() {
                let mut with_fcs = Vec::with_capacity(frame.len() + 4);
                with_fcs.extend_from_slice(frame);
                with_fcs.extend_from_slice(&[0; 4]);
                if let Some(eth) = sta.on_ap_tx(&with_fcs, at_us) {
                    if let Some(k) = &mut self.stack { k.card.inbox.push_back(eth); }
                }
                if sta.bssid() != [0; 6] && frame[10..16] == sta.bssid() { self.signal = rssi; }
            }
        }
    }

    fn try_peer_join(&mut self, ap: HeardAp, now_us: u64) -> String {
        if ap.secure && self.set.password.is_empty() { return "Wrong password".into(); }
        if ap.secure && !(8..=63).contains(&self.set.password.len()) { return "Wrong password".into(); }
        if !ap.secure && !self.set.password.is_empty() { return "Network has no password".into(); }
        let psk = ap.secure.then(|| self.set.password.clone());
        let mut sta = VirtualSta::new(StaConfig { ssid: ap.ssid, psk, mac: self.mac }, false);
        sta.host = false;
        self.signal = ap.rssi;
        self.sta = Some(sta);
        self.peer_failed = false;
        self.stack = Some(Stack::new(None, self.mac, &self.set.name, now_us));
        String::new()
    }

    /// Takes its settings and the router's, and joins or leaves. `net` makes its place on the network.
    pub fn arrange(&mut self, mut set: Settings, router: Option<(&str, &str)>, again: bool, now_us: u64, net: impl FnOnce() -> VirtualNet) {
        set.name.retain(|c| c.is_ascii_alphanumeric() || c == '-');
        set.name.truncate(32);
        if set.name.is_empty() { set.name = "laptop".into(); }
        self.prune_heard(now_us);
        let cred_changed = set.ssid != self.set.ssid || set.password != self.set.password || set.name != self.set.name || !set.on;
        if cred_changed { self.peer_failed = false; }
        let router_match = router.filter(|(ssid, _)| *ssid == set.ssid);
        let heard_match = self.find_heard(set.ssid.as_str(), now_us);
        let status = if !set.on {
            "Off".into()
        } else if let Some((_, password)) = router_match {
            if password != set.password { "Wrong password".into() } else { String::new() }
        } else if let Some(ap) = &heard_match {
            if self.peer_failed {
                self.status.clone()
            } else if ap.secure && !(8..=63).contains(&set.password.len()) {
                "Wrong password".into()
            } else if !ap.secure && !set.password.is_empty() {
                "Network has no password".into()
            } else {
                String::new()
            }
        } else if router.is_none() && self.heard.is_empty() {
            "No router is switched on".into()
        } else {
            "No such network".into()
        };
        let stay_router = router_match.is_some() && status.is_empty();
        let stay_peer = router_match.is_none() && heard_match.is_some() && status.is_empty();
        if self.stack.is_some() {
            let drop_router = self.on_router() && (!stay_router || again || set.name != self.set.name);
            let drop_peer = self.sta.is_some() && (!stay_peer || cred_changed);
            if drop_router || drop_peer { self.leave(); }
        }
        if self.set.mqtt && !set.mqtt { self.close_mqtt(); self.broker = Broker::default(); }
        self.status = status;
        self.set = set;
        if stay_router && self.stack.is_none() {
            let mut net = net();
            net.sta_name = self.set.name.clone();
            self.signal = self.router_signal;
            self.stack = Some(Stack::new(Some(net), self.mac, &self.set.name, now_us));
        } else if stay_peer && self.stack.is_none() {
            if let Some(ap) = heard_match {
                let err = self.try_peer_join(ap, now_us);
                if !err.is_empty() { self.status = err; }
            }
        }
        if self.set.on && self.proxy.is_none() {
            self.proxy = TcpListener::bind(("127.0.0.1", 0)).ok().filter(|l| l.set_nonblocking(true).is_ok());
        } else if !self.set.on { self.proxy = None; }
    }
    fn leave(&mut self) {
        self.close_mqtt();
        self.sta = None;
        self.air_out.clear();
        self.stack = None;
        self.tabs.clear();
        for p in std::mem::take(&mut self.pings) { self.events.push(json!({ "k": "ping", "to": p.to, "error": "The laptop left the network.", "end": true })); }
        for p in std::mem::take(&mut self.pages) { self.events.push(json!({ "k": "page", "request": p.request, "url": p.url, "error": "The laptop left the network." })); }
    }
    fn close_mqtt(&mut self) {
        for (s, c) in std::mem::take(&mut self.clients) { self.broker.gone(c); if let Some(k) = &mut self.stack { k.close(s); } }
        for s in std::mem::take(&mut self.waiting) { if let Some(k) = &mut self.stack { k.sockets.remove(s); } }
        self.report();
    }

    pub fn step(&mut self, now_us: u64) {
        self.prune_heard(now_us);
        if self.set.on && self.stack.is_none() && !self.peer_failed
            && self.router_meta.as_ref().is_none_or(|r| r.ssid != self.set.ssid)
        {
            if let Some(ap) = self.find_heard(&self.set.ssid, now_us) {
                let err = self.try_peer_join(ap, now_us);
                self.status = err;
            }
        }
        if let Some(sta) = &mut self.sta {
            let ch = sta.channel();
            for f in sta.step(now_us) { self.air_out.push((ch, f.frame)); }
            if sta.state == StaLink::Listening {
                if let Some(why) = sta.problem.clone() {
                    let wrong_pw = why.contains("passphrase") || why.contains("reason 15") || why.contains("secured") || why.contains("open");
                    self.leave();
                    if wrong_pw {
                        self.peer_failed = true;
                        self.status = "Wrong password".into();
                    } else {
                        self.status = if self.router_meta.is_none() && self.heard.is_empty() { "No router is switched on" } else { "No such network" }.into();
                    }
                    return;
                }
            }
        }
        if self.sta.is_none() { self.signal = self.router_signal; }
        let Some(k) = &mut self.stack else {
            // a browser without a network gets its error at once
            if let Some(l) = &self.proxy { while let Ok((s, _)) = l.accept() { drop(s); } }
            return;
        };
        if let Some(sta) = &mut self.sta {
            if sta.state == StaLink::Joined {
                k.step(now_us);
                let ch = sta.channel();
                for eth in std::mem::take(&mut k.card.outbox) { sta.data_to_ds(&eth, now_us); }
                for f in sta.step(now_us) { self.air_out.push((ch, f.frame)); }
            }
        } else {
            k.step(now_us);
        }
        self.serve_mqtt();
        self.browse();
        self.ping();
        self.fetch();
    }

    // ---- the MQTT server
    fn serve_mqtt(&mut self) {
        let Some(k) = self.stack.as_mut().filter(|k| k.ip.is_some() && self.set.mqtt) else { return };
        while self.waiting.len() < WAITING {
            let mut s = stream();
            if s.listen(MQTT_PORT).is_err() { break; }
            self.waiting.push(k.sockets.add(s));
        }
        let now = k.now_ms;
        let (broker, clients) = (&mut self.broker, &mut self.clients);
        self.waiting.retain(|&s| {
            let state = k.sockets.get::<tcp::Socket>(s).state();
            if matches!(state, tcp::State::Listen | tcp::State::SynReceived) { return true; }
            if state == tcp::State::Closed || clients.len() >= MOST_CLIENTS { k.sockets.remove(s); } else { clients.push((s, broker.connect(now))); }
            false
        });
        broker.tick(now);
        let mut arrived = Vec::new();
        clients.retain(|&(h, c)| {
            let s = k.sockets.get_mut::<tcp::Socket>(h);
            arrived.clear();
            let ended = take(s, &mut arrived, BUFFER);
            if !arrived.is_empty() { broker.receive(c, &arrived, now); }
            if let Some(out) = broker.output(c) { give(s, out); }
            if !ended && !broker.finished(c) { return true; }
            broker.gone(c);
            k.sockets.get_mut::<tcp::Socket>(h).close();
            k.closing.push((h, now));
            false
        });
        self.report();
    }
    fn report(&mut self) {
        for e in std::mem::take(&mut self.broker.events) {
            self.events.push(match e {
                Event::Joined(id) => json!({ "k": "client", "client": id, "joined": true }),
                Event::Left(id) => json!({ "k": "client", "client": id, "joined": false }),
                Event::Message { topic, payload, retain, from } => {
                    let text: String = String::from_utf8_lossy(&payload).chars().take(2000).collect();
                    self.last = format!("{topic} = {}", text.chars().take(40).collect::<String>());
                    json!({ "k": "mqtt", "topic": topic, "text": text, "bytes": payload.len(), "retain": retain, "from": from })
                }
            });
        }
    }

    // ---- the browser window
    fn browse(&mut self) {
        let Some(k) = self.stack.as_mut() else { return };
        while let Some((stream, _)) = self.proxy.as_ref().and_then(|l| l.accept().ok()) {
            if self.tabs.len() < MOST_TABS && stream.set_nonblocking(true).is_ok() && stream.set_nodelay(true).is_ok() {
                self.tabs.push(Tab { stream, step: 0, up: Vec::new(), down: Vec::new(), line: None, gone: false });
            }
        }
        self.tabs.retain_mut(|t| {
            let keep = t.step(k);
            if !keep { if let Some(l) = t.line { k.hang_up(l); } }
            keep
        });
    }

    // ---- pings
    fn ping(&mut self) {
        let Some(k) = self.stack.as_mut() else { return };
        let (now, events) = (k.now_ms, &mut self.events);
        while let Ok((p, from)) = k.sockets.get_mut::<icmp::Socket>(k.ping).recv() {
            let Ok(packet) = Icmpv4Packet::new_checked(p) else { continue };
            let Ok(Icmpv4Repr::EchoReply { seq_no, .. }) = Icmpv4Repr::parse(&packet, &ChecksumCapabilities::default()) else { continue };
            for g in &mut self.pings {
                let i = usize::from(seq_no.wrapping_sub(g.first));
                if let Some(at) = g.sent.get_mut(i).and_then(Option::take) {
                    g.got += 1;
                    events.push(json!({ "k": "ping", "to": g.to, "ip": from.to_string(), "seq": i + 1, "ms": now - at }));
                }
            }
        }
        let sequence = &mut self.sequence;
        self.pings.retain_mut(|g| {
            let ip = match g.ip { Some(ip) => ip, None => match k.find(&g.to) {
                None => return true,
                Some(Err(e)) => { events.push(json!({ "k": "ping", "to": g.to, "error": e, "end": true })); return false; }
                Some(Ok(ip)) => { (g.ip, g.first) = (Some(ip), sequence.wrapping_add(1)); *sequence = sequence.wrapping_add(PINGS); ip }
            } };
            for (i, at) in g.sent.iter_mut().enumerate() {
                if at.is_some_and(|t| now > t + 2000) { *at = None; events.push(json!({ "k": "ping", "to": g.to, "ip": dotted(ip), "seq": i + 1, "ms": null })); }
            }
            if g.sent.len() < usize::from(PINGS) && now >= g.next_ms {
                let ask = Icmpv4Repr::EchoRequest { ident: PING_ID, seq_no: g.first.wrapping_add(g.sent.len() as u16), data: b"hello from the laptop" };
                if let Ok(b) = k.sockets.get_mut::<icmp::Socket>(k.ping).send(ask.buffer_len(), IpAddress::Ipv4(ip.into())) { ask.emit(&mut Icmpv4Packet::new_unchecked(b), &ChecksumCapabilities::default()); }
                g.sent.push(Some(now));
                g.next_ms = now + 1000;
            }
            let end = g.sent.len() == usize::from(PINGS) && g.sent.iter().all(Option::is_none);
            if end { events.push(json!({ "k": "ping", "to": g.to, "ip": dotted(ip), "sent": PINGS, "got": g.got, "end": true })); }
            !end
        });
    }

    // ---- pages, for whoever cannot look at a browser window
    fn fetch(&mut self) {
        let Some(k) = self.stack.as_mut() else { return };
        let events = &mut self.events;
        self.pages.retain_mut(|p| {
            let mut answer = |v: Value| { let mut e = json!({ "k": "page", "request": p.request, "url": p.url }); e.as_object_mut().unwrap().extend(v.as_object().unwrap().clone()); events.push(e); };
            match k.open(p.line) {
                None => return true,
                Some(Err(e)) => { answer(json!({ "error": e })); k.hang_up(p.line); return false; }
                Some(Ok(())) => {}
            }
            let now = k.now_ms;
            let s = k.socket(p.line).expect("it is open");
            if !p.sent { p.sent = true; let _ = s.send_slice(format!("{}{}", p.head, p.body).as_bytes()); }
            let ended = take(s, &mut p.answer, LONGEST_PAGE + 16 * 1024);
            let late = now > p.since_ms + 20_000;
            let page = read_page(&p.answer, ended || late || p.answer.len() >= LONGEST_PAGE + 16 * 1024);
            if page.is_none() && !ended && !late { return true; }
            answer(page.unwrap_or_else(|| json!({ "error": if late { "The page did not arrive within 20 seconds." } else { "The other side closed the connection without an answer." } })));
            k.hang_up(p.line);
            false
        });
    }

    /// What the page or an agent asks the laptop to do.
    pub fn command(&mut self, v: &Value) -> Result<(), String> {
        let text = |k: &str| v[k].as_str().unwrap_or("").trim().to_string();
        let Some(k) = self.stack.as_mut().filter(|k| k.ip.is_some()) else { return Err("The laptop is not on a network.".into()) };
        match v["do"].as_str().unwrap_or("") {
            "ping" => {
                let to = text("to");
                if to.is_empty() || to.len() > 253 { return Err("Give an address or a name to ping.".into()); }
                if self.pings.len() >= 8 { return Err("Wait for the other pings to finish.".into()); }
                self.pings.push(Ping { to, ip: None, first: 0, sent: Vec::new(), next_ms: 0, got: 0 });
            }
            "publish" => {
                if !self.set.mqtt { return Err("The laptop's MQTT server is off.".into()); }
                self.broker.say(&text("topic"), v["text"].as_str().unwrap_or("").as_bytes(), v["retain"].as_bool().unwrap_or(false))?;
            }
            "page" => {
                let url = text("url");
                let rest = url.strip_prefix("http://").ok_or("The address must start with http://.")?;
                if url.len() > 2000 || url.chars().any(|c| c.is_whitespace() || c.is_control()) { return Err("That is not an address.".into()); }
                let (host, path) = rest.find(['/', '?']).map_or((rest, "/".to_string()), |i| (&rest[..i], if rest[i..].starts_with('/') { rest[i..].into() } else { format!("/{}", &rest[i..]) }));
                let path = path.split('#').next().unwrap_or("/");
                let (name, port) = host.split_once(':').map_or(Some((host, 80)), |(n, p)| Some((n, p.parse().ok()?))).filter(|(n, p)| !n.is_empty() && *p > 0).ok_or("That is not an address.")?;
                let method = if v["method"] == "POST" { "POST" } else { "GET" };
                let body = v["body"].as_str().unwrap_or("").to_string();
                if body.len() > 16 * 1024 { return Err("The body is longer than 16 KB.".into()); }
                if self.pages.len() >= 8 { return Err("Wait for the other pages to load.".into()); }
                let form = if method == "POST" { format!("Content-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\n", body.len()) } else { String::new() };
                let head = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: laptop\r\nAccept: */*\r\n{form}Connection: close\r\n\r\n");
                let line = k.call(name, port);
                self.pages.push(Page { request: v["request"].clone(), url, head, body, line, sent: false, answer: Vec::new(), since_ms: k.now_ms });
            }
            _ => return Err("The laptop does not know how to do that.".into()),
        }
        Ok(())
    }

    pub fn show(&self) -> Value {
        let ip = self.address();
        let mut nets: Vec<(i8, Value)> = Vec::new();
        if self.set.on {
            if let Some(r) = &self.router_meta {
                nets.push((self.router_signal, json!({ "ssid": r.ssid, "bssid": mac_text(r.bssid), "channel": r.channel, "rssi": self.router_signal, "secure": !r.psk.is_empty(), "source": "router" })));
            }
            for h in &self.heard {
                if self.router_meta.as_ref().is_some_and(|r| r.bssid == h.bssid) { continue; }
                nets.push((h.rssi, json!({ "ssid": h.ssid, "bssid": mac_text(h.bssid), "channel": h.channel, "rssi": h.rssi, "secure": h.secure, "source": "board" })));
            }
            nets.sort_by(|a, b| b.0.cmp(&a.0));
        }
        let networks: Vec<Value> = nets.into_iter().map(|(_, v)| v).collect();
        let mut o = json!({ "wifi": if ip.is_some() { format!("Joined {}", self.set.ssid) } else if self.stack.is_some() { "Joining".into() } else { self.status.clone() }, "joined": ip.is_some(), "name": self.set.name, "networks": networks });
        if let Some(ip) = ip { o["ip"] = json!(dotted(ip)); o["rssi"] = json!(self.signal); }
        if let Some(p) = self.proxy.as_ref().and_then(|l| l.local_addr().ok()) { o["proxy"] = json!(p.port()); }
        if !self.last.is_empty() && ip.is_some() { o["last"] = json!(self.last); }
        if self.set.mqtt { o["mqtt"] = json!(self.broker.clients()); }
        o
    }
}

impl Tab {
    /// False once the connection is over.
    fn step(&mut self, k: &mut Stack) -> bool {
        let mut b = [0; 16 * 1024];
        while !self.gone && self.up.len() < 64 * 1024 {
            match self.stream.read(&mut b) {
                Ok(0) => self.gone = true,
                Ok(n) => self.up.extend_from_slice(&b[..n]),
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        if self.step == 0 {
            let Some(&n) = self.up.get(1) else { return !self.gone && self.up.first().is_none_or(|v| *v == 5) };
            if self.up[0] != 5 { return false; }
            let n = 2 + usize::from(n);
            if self.up.len() < n { return !self.gone; }
            if !self.up[2..n].contains(&0) { return false; }
            self.up.drain(..n);
            self.down.extend([5, 0]);
            self.step = 1;
        }
        if self.step == 1 {
            let u = &self.up;
            let (host, end) = match (u.get(3), u.get(4)) {
                (Some(1), _) if u.len() >= 10 => (dotted([u[4], u[5], u[6], u[7]]), 8),
                (Some(3), Some(&n)) if u.len() >= 7 + usize::from(n) => { let e = 5 + usize::from(n); (String::from_utf8_lossy(&u[5..e]).into_owned(), e) }
                (Some(4), _) => { let _ = self.stream.write_all(&[5, 8, 0, 1, 0, 0, 0, 0, 0, 0]); return false; }
                (Some(k), _) if !matches!(k, 1 | 3) => return false,
                _ => return self.flush() && !self.gone,
            };
            if u[1] != 1 { let _ = self.stream.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]); return false; }
            let port = u16::from_be_bytes([u[end], u[end + 1]]);
            self.up.drain(..end + 2);
            self.line = Some(k.call(&host, port));
            self.step = 2;
        }
        let Some(line) = self.line else { return false };
        if self.step == 2 {
            match k.open(line) {
                None => return self.flush() && !self.gone,
                Some(r) => {
                    self.down.extend([5, if r.is_ok() { 0 } else { 4 }, 0, 1, 0, 0, 0, 0, 0, 0]);
                    if r.is_err() { self.flush(); return false; }
                    self.step = 3;
                }
            }
        }
        let Some(s) = k.socket(line) else { return false };
        give(s, &mut self.up);
        let ended = take(s, &mut self.down, 64 * 1024);
        self.flush() && !(ended && self.down.is_empty()) && !(self.gone && self.up.is_empty())
    }
    fn flush(&mut self) -> bool {
        while !self.down.is_empty() {
            match self.stream.write(&self.down) {
                Ok(0) => return false,
                Ok(n) => { self.down.drain(..n); }
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        true
    }
}

/// Reads an HTTP answer once all of it is there. `over` says that nothing more will come.
fn read_page(raw: &[u8], over: bool) -> Option<Value> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let status: u16 = head.split_whitespace().nth(1)?.parse().ok()?;
    let field = |name: &str| head.lines().skip(1).find_map(|l| { let (k, v) = l.split_once(':')?; k.eq_ignore_ascii_case(name).then(|| v.trim().to_string()) });
    let mut body = &raw[end + 4..];
    let joined;
    if field("transfer-encoding").is_some_and(|v| v.eq_ignore_ascii_case("chunked")) {
        let (mut out, mut done) = (Vec::new(), false);
        while let Some(n) = body.windows(2).position(|w| w == b"\r\n") {
            let Ok(size) = usize::from_str_radix(String::from_utf8_lossy(&body[..n]).split(';').next().unwrap_or("").trim(), 16) else { break };
            if size == 0 { done = true; break; }
            let Some(chunk) = body.get(n + 2..(n + 2).saturating_add(size)) else { break };
            out.extend_from_slice(chunk);
            body = body.get(n + 4 + size..).unwrap_or(&[]);
        }
        if !done && !over { return None; }
        joined = out;
        body = &joined;
    } else if let Some(size) = field("content-length").and_then(|v| v.parse::<usize>().ok()) {
        if body.len() < size && !over { return None; }
        body = &body[..body.len().min(size)];
    } else if !over { return None; }
    let cut = body.len() > LONGEST_PAGE;
    let mut v = json!({ "status": status, "type": field("content-type"), "text": String::from_utf8_lossy(&body[..body.len().min(LONGEST_PAGE)]), "bytes": body.len() });
    if let Some(l) = field("location") { v["location"] = json!(l); }
    if cut { v["cut"] = json!(true); }
    Some(v)
}

/// The first address of the laptops, away from those of the boards.
pub const FIRST: u8 = 200;
pub fn place(n: u8) -> [u8; 4] { [ROUTER[0], ROUTER[1], ROUTER[2], FIRST + n] }

#[test]
fn pages_are_read_whole() {
    let page = |s: &str, over| read_page(s.as_bytes(), over);
    assert_eq!(page("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhel", false), None);
    assert_eq!(page("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello!", false).unwrap()["text"], "hello");
    assert_eq!(page("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x=1\r\nde\r\n", false), None);
    assert_eq!(page("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x=1\r\nde\r\n0\r\n\r\n", false).unwrap()["text"], "abcde");
    assert_eq!(page("HTTP/1.0 404 Not Found\r\n\r\nno", true).unwrap()["status"], 404);
    assert!(page("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\nx", true).is_some());
    assert_eq!(page("nonsense\r\n\r\n", true), None);
}
