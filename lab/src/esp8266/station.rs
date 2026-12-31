//! The Wi-Fi station. The sketch's own lwIP runs on the LX106; what the SDK's
//! closed radio code would do is done here: finding the bench's router,
//! checking its password, reporting events, and passing Ethernet frames
//! across the glue between lwIP and the SDK. The router's network is the one
//! the ESP32 boards join. No host Wi-Fi interface is involved.
use super::peripherals::Task;
use super::{Machine, NEVER, US};
use esp_soc::wifi::{self, sta::{StaConfig, StaLink, VirtualSta}, ApConfig, StaState, VirtualAp, WpaState};
use std::collections::{BTreeMap, HashMap};

const MS: u64 = 1000 * US;
/// Scanning, authentication and the four-way handshake.
const JOIN: u64 = 800 * MS;
const RETRY: u64 = 3000 * MS;
const SCAN: u64 = 1500 * MS;
const HEARD_TTL: u64 = 3_072_000 * US;
const PEER_TICK: u64 = 10 * MS;
/// `struct station_config` of SDK 2.2.1
pub(super) const CONFIG: usize = 112;
const SOFTAP_CONFIG: usize = 108;
const BSSID_SET: usize = 96;
const AUTHMODE: usize = 108;
const MAX_TX: usize = 64;

mod status {
    pub const IDLE: u8 = 0;
    pub const CONNECTING: u8 = 1;
    pub const WRONG_PASSWORD: u8 = 2;
    pub const NO_AP: u8 = 3;
    pub const GOT_IP: u8 = 5;
}
const CONNECTED: u32 = 0;
const DISCONNECTED: u32 = 1;
const EVENT_GOT_IP: u32 = 3;
const AP_STACONNECTED: u32 = 5;
const AP_STADISCONNECTED: u32 = 6;
const MODE_CHANGED: u32 = 8;
const AP_STA_IP: u32 = 9;
const LEFT: u8 = 8;
const HANDSHAKE_TIMEOUT: u8 = 15;
const BEACON_TIMEOUT: u8 = 200;
const NO_AP_FOUND: u8 = 201;

pub(super) const HOOKS: &[&str] = &[
    "glue2esp_linkoutput",
    "glue2esp_ifupdown",
    "eagle_lwip_getif",
    "netif_set_addr",
    "wifi_set_event_handler_cb",
    "wifi_get_opmode",
    "wifi_get_opmode_default",
    "wifi_set_opmode",
    "wifi_set_opmode_current",
    "wifi_station_connect",
    "wifi_station_disconnect",
    "wifi_station_get_connect_status",
    "wifi_station_get_config",
    "wifi_station_get_config_default",
    "wifi_station_set_config",
    "wifi_station_set_config_current",
    "wifi_station_get_rssi",
    "wifi_station_get_hostname",
    "wifi_station_set_hostname",
    "wifi_station_dhcpc_start",
    "wifi_station_dhcpc_stop",
    "wifi_station_dhcpc_status",
    "wifi_station_dhcpc_set_maxtry",
    "wifi_station_get_auto_connect",
    "wifi_station_set_auto_connect",
    "wifi_station_get_reconnect_policy",
    "wifi_station_set_reconnect_policy",
    "wifi_station_get_current_ap_id",
    "wifi_station_get_ap_info",
    "wifi_station_scan",
    "wifi_get_ip_info",
    "wifi_set_ip_info",
    "wifi_get_phy_mode",
    "wifi_set_phy_mode",
    "wifi_set_sleep_type",
    "wifi_get_sleep_type",
    "wifi_fpm_open",
    "wifi_fpm_close",
    "wifi_fpm_do_sleep",
    "wifi_fpm_do_wakeup",
    "wifi_fpm_set_sleep_type",
    "wifi_fpm_get_sleep_type",
    "wifi_fpm_set_wakeup_cb",
    "wifi_softap_get_config",
    "wifi_softap_get_config_default",
    "wifi_softap_set_config",
    "wifi_softap_set_config_current",
    "wifi_softap_get_station_num",
    "wifi_softap_get_station_info",
    "wifi_softap_set_station_info",
    "wifi_softap_free_station_info",
    "wifi_softap_dhcps_start",
    "wifi_softap_dhcps_stop",
    "wifi_softap_dhcps_status",
    "wifi_softap_deauth",
];

/// The functions of the compiled lwIP that the SDK would call.
#[derive(Clone, Copy)]
pub(super) struct Glue {
    pub init: u32,
    alloc: u32,
    input: u32,
    freed: u32,
    update: u32,
    up_down: u32,
    dhcp_start: u32,
    dhcp_stop: u32,
    dhcps_start: Option<u32>,
    dhcps_stop: Option<u32>,
}
impl Glue {
    /// Only sketches that can join or host a network pay for running lwIP's timers.
    pub fn find(names: &HashMap<String, u32>) -> Option<Self> {
        let uses_wifi = names.keys().any(|n| {
            n.starts_with("_ZN19ESP8266WiFiSTAClass5begin")
                || n.starts_with("_ZN18ESP8266WiFiAPClass6softAP")
        });
        if !uses_wifi {
            return None;
        }
        let at = |n: &str| names.get(n).copied().filter(|a| (0x4010_0000..0x4030_0000).contains(a));
        Some(Self {
            init: at("lwip_init")?,
            alloc: at("esp2glue_alloc_for_recv")?,
            input: at("esp2glue_ethernet_input")?,
            freed: at("esp2glue_pbuf_freed")?,
            update: at("esp2glue_netif_update")?,
            up_down: at("esp2glue_netif_set_up1down0")?,
            dhcp_start: at("esp2glue_dhcp_start")?,
            dhcp_stop: at("esp2glue_dhcp_stop")?,
            dhcps_start: at("dhcps_start_LWIP2").or_else(|| at("dhcps_start")),
            dhcps_stop: at("dhcps_stop"),
        })
    }
}

#[derive(Clone, Debug)]
pub(super) struct HeardAp {
    pub ssid: String,
    pub bssid: [u8; 6],
    pub channel: u8,
    pub rssi: i8,
    pub secure: bool,
    pub seen_at: u64,
}

struct ApClient {
    aid: u8,
    ip: [u8; 4],
    connected: bool,
    ap: VirtualAp,
}

pub(super) struct SoftAp {
    pub raw: Vec<u8>,
    pub cfg: Option<ApConfig>,
    pub hidden: bool,
    pub max_conn: u8,
    pub beacon_interval_us: u64,
    pub ip: [u32; 3],
    pub dhcps: bool,
    pub active: bool,
    beaconing: Option<VirtualAp>,
    clients: BTreeMap<[u8; 6], ApClient>,
    info_ptrs: Vec<u32>,
}
impl Default for SoftAp {
    fn default() -> Self {
        Self {
            raw: vec![0; SOFTAP_CONFIG],
            cfg: None,
            hidden: false,
            max_conn: 4,
            beacon_interval_us: 102_400,
            ip: [0; 3],
            dhcps: false,
            active: false,
            beaconing: None,
            clients: BTreeMap::new(),
            info_ptrs: Vec::new(),
        }
    }
}
impl SoftAp {
    fn due(&self) -> u64 {
        if !self.active {
            return NEVER;
        }
        let mut next = self.beaconing.as_ref().map_or(NEVER, |b| b.wake_us);
        for c in self.clients.values() {
            next = next.min(c.ap.eapol_timeout_us);
            for a in &c.ap.queue {
                next = next.min(a.at_us);
            }
        }
        if next == NEVER { NEVER } else { next.saturating_mul(US) }
    }
    pub fn connected_count(&self) -> usize {
        self.clients.values().filter(|c| c.connected).count()
    }
    fn next_aid(&self) -> Option<u8> {
        let cap = self.max_conn.clamp(1, 8);
        (1..=cap).find(|aid| !self.clients.values().any(|c| c.aid == *aid))
    }
    fn broadcast_deauth(&mut self) -> Option<Vec<u8>> {
        let bssid = self.cfg.as_ref()?.bssid;
        let mut f = vec![0xc0, 0, 0, 0];
        f.extend([0xff; 6]);
        f.extend(bssid);
        f.extend(bssid);
        f.extend([0, 0, 3, 0]);
        Some(f)
    }
    fn unicast_deauth(&self, mac: [u8; 6], reason: u16) -> Option<Vec<u8>> {
        let bssid = self.cfg.as_ref()?.bssid;
        let mut f = vec![0xc0, 0, 0, 0];
        f.extend(mac);
        f.extend(bssid);
        f.extend(bssid);
        f.extend([0, 0]);
        f.extend(reason.to_le_bytes());
        Some(f)
    }
    fn start(&mut self, cfg: ApConfig, now: u64) {
        let mut b = VirtualAp::new(cfg.clone(), false);
        b.beacon_interval_us = self.beacon_interval_us;
        b.next_beacon_us = now / US + 20_000;
        b.wake_us = b.next_beacon_us;
        self.cfg = Some(cfg);
        self.beaconing = Some(b);
        self.active = true;
    }
    fn stop(&mut self) -> (Option<Vec<u8>>, Vec<([u8; 6], u8)>) {
        let deauth = if self.active && !self.clients.is_empty() {
            self.broadcast_deauth()
        } else {
            None
        };
        let gone: Vec<_> = self
            .clients
            .iter()
            .filter(|(_, c)| c.connected)
            .map(|(&mac, c)| (mac, c.aid))
            .collect();
        self.clients.clear();
        self.beaconing = None;
        self.active = false;
        (deauth, gone)
    }
}

pub(super) struct Station {
    /// the router in range, if there is one, and how well it is heard
    pub ap: Option<ApConfig>,
    pub signal: i8,
    /// access points heard via beacons/probe responses over the bench air
    pub heard: Vec<HeardAp>,
    joined: Option<ApConfig>,
    peer_sta: Option<VirtualSta>,
    peer_joined: bool,
    peer_ready_at: u64,
    peer_next: u64,
    pub softap: SoftAp,
    config: Vec<u8>,
    status: u8,
    next: u64,
    wanted: bool,
    reconnect: bool,
    auto_connect: bool,
    dhcp: bool,
    fixed: [u32; 3],
    ip: [u32; 3],
    event_cb: u32,
    scan: Option<(u64, u32, Option<Vec<u8>>, u8)>,
    scan_buf: Option<u32>,
    hostname: u32,
    phy: u8,
    forced_sleep: u8,
    pub fpm_open: bool,
    pub fpm_sleeping: bool,
    fpm_wake_at: u64,
    fpm_cb: u32,
    pub tx: Vec<Vec<u8>>,
    pub dropped: u64,
    /// something the sketch asked for that is not there, to tell the user
    pub note: Option<&'static str>,
}
impl Default for Station {
    fn default() -> Self {
        Self {
            ap: None,
            signal: -127,
            heard: Vec::new(),
            joined: None,
            peer_sta: None,
            peer_joined: false,
            peer_ready_at: NEVER,
            peer_next: NEVER,
            softap: SoftAp::default(),
            config: vec![0; CONFIG],
            status: status::IDLE,
            next: NEVER,
            wanted: false,
            reconnect: true,
            auto_connect: true,
            dhcp: true,
            fixed: [0; 3],
            ip: [0; 3],
            event_cb: 0,
            scan: None,
            scan_buf: None,
            hostname: 0,
            phy: 3,
            forced_sleep: 0,
            fpm_open: false,
            fpm_sleeping: false,
            fpm_wake_at: NEVER,
            fpm_cb: 0,
            tx: Vec::new(),
            dropped: 0,
            note: None,
        }
    }
}

fn text(field: &[u8]) -> &[u8] {
    &field[..field.iter().position(|b| *b == 0).unwrap_or(field.len())]
}
impl Station {
    pub fn forced_sleep_type(&self) -> u8 {
        self.forced_sleep
    }
    pub fn due(&self) -> u64 {
        self.next
            .min(self.peer_next)
            .min(self.peer_ready_at)
            .min(self.fpm_wake_at)
            .min(self.softap.due())
            .min(self.scan.as_ref().map_or(NEVER, |s| s.0))
    }
    pub fn power_off(&mut self) {
        let (ap, signal) = (self.ap.take(), self.signal);
        *self = Self { ap, signal, ..Default::default() };
    }
    pub fn associated(&self) -> bool {
        self.joined.is_some() || self.peer_joined
    }
    pub fn on_peer_ap(&self) -> bool {
        self.peer_sta.is_some()
    }
    pub fn scanning_all(&self) -> bool {
        self.scan.is_some()
            || self.peer_sta.as_ref().is_some_and(|s| s.state == StaLink::Listening)
            || (self.wanted && !self.associated() && self.status == status::NO_AP)
    }
    pub fn channel(&self) -> Option<u8> {
        if self.peer_joined {
            return self.peer_sta.as_ref().map(VirtualSta::channel);
        }
        self.joined
            .as_ref()
            .map(|a| a.channel)
            .or_else(|| self.softap.cfg.as_ref().filter(|_| self.softap.active).map(|a| a.channel))
    }
    pub fn address(&self) -> Option<[u8; 4]> {
        (self.associated() && self.ip[0] != 0).then(|| self.ip[0].to_le_bytes())
    }
    pub fn softap_address(&self) -> Option<[u8; 4]> {
        (self.softap.active && self.softap.ip[0] != 0).then(|| self.softap.ip[0].to_le_bytes())
    }
    pub fn softap_ssid(&self) -> Option<String> {
        self.softap.cfg.as_ref().filter(|_| self.softap.active).map(|c| c.ssid.clone())
    }
    pub fn softap_clients(&self) -> usize {
        self.softap.connected_count()
    }
    pub fn load(&mut self, saved: Option<Vec<u8>>) {
        if let Some(saved) = saved {
            self.config = saved;
        }
    }
    fn prune_heard(&mut self, now: u64) {
        self.heard.retain(|h| now.saturating_sub(h.seen_at) <= HEARD_TTL);
    }
    fn find_heard(&self, now: u64) -> Option<HeardAp> {
        let c = &self.config;
        let ssid = text(&c[..32]);
        self.heard
            .iter()
            .filter(|h| {
                now.saturating_sub(h.seen_at) <= HEARD_TTL
                    && h.ssid.as_bytes() == ssid
                    && (c[BSSID_SET] == 0 || c[BSSID_SET + 1..BSSID_SET + 7] == h.bssid)
            })
            .max_by_key(|h| h.rssi)
            .cloned()
    }
    pub fn set_softap_channel(&mut self, ch: u8) {
        if let Some(cfg) = &mut self.softap.cfg {
            cfg.channel = ch;
        }
        if let Some(b) = &mut self.softap.beaconing {
            b.cfg.channel = ch;
        }
        for c in self.softap.clients.values_mut() {
            c.ap.cfg.channel = ch;
        }
    }
    /// How joining is going, in words.
    pub fn say(&self) -> Option<String> {
        let name = String::from_utf8_lossy(text(&self.config[..32])).into_owned();
        if !self.wanted {
            return self.softap_ssid().map(|s| format!("Hosting {s}"));
        }
        Some(match self.status {
            status::GOT_IP => format!("Connected to {name}"),
            status::WRONG_PASSWORD => format!("Wrong password for {name}"),
            status::NO_AP if self.ap.is_none() && self.heard.is_empty() => "No router is switched on".into(),
            status::NO_AP => format!("No network called {name}"),
            _ if self.associated() => format!("Joined {name}, waiting for an address"),
            _ => format!("Connecting to {name}"),
        })
    }
    /// Whether the router lets this station in, as the SDK reports it.
    fn admit(&self) -> Result<ApConfig, (u8, u8)> {
        let missing = (status::NO_AP, NO_AP_FOUND);
        let c = &self.config;
        let ap = self.ap.as_ref().ok_or(missing)?;
        let other = c[BSSID_SET] != 0 && c[BSSID_SET + 1..BSSID_SET + 7] != ap.bssid;
        if text(&c[..32]) != ap.ssid.as_bytes() || other {
            return Err(missing);
        }
        match &ap.psk {
            // the sketch asked for at least WPA
            None if c[AUTHMODE] > 1 => Err(missing),
            None => Ok(ap.clone()),
            Some(psk) if text(&c[32..96]) == psk.as_bytes() => Ok(ap.clone()),
            Some(_) => Err((status::WRONG_PASSWORD, HANDSHAKE_TIMEOUT)),
        }
    }
    fn event(&self, kind: u32, fields: &[(usize, &[u8])]) -> Option<Task> {
        let mut bytes = vec![0; 44];
        bytes[..4].copy_from_slice(&kind.to_le_bytes());
        for (at, value) in fields {
            bytes[*at..at + value.len()].copy_from_slice(value);
        }
        (self.event_cb != 0).then_some(Task::Data(self.event_cb, bytes))
    }
    fn link_event(&self, kind: u32, ssid: &[u8], bssid: [u8; 6], last: u8) -> Option<Task> {
        let ssid = &ssid[..ssid.len().min(32)];
        let len = [ssid.len() as u8];
        self.event(kind, &[(4, ssid), (36, &len), (37, &bssid), (43, &[last])])
    }
    fn ap_station_event(&self, kind: u32, mac: [u8; 6], aid: u8) -> Option<Task> {
        self.event(kind, &[(4, &mac[..]), (10, &[aid][..])])
    }
    fn ap_ip_event(&self, mac: [u8; 6], ip: [u8; 4], aid: u8) -> Option<Task> {
        self.event(AP_STA_IP, &[(4, &mac[..]), (12, &ip[..]), (16, &[aid][..])])
    }
}

impl Machine {
    fn guest(&mut self, now: u64, pc: impl Fn(&Glue) -> u32, args: &[u32]) {
        if let Some(glue) = self.program.glue {
            self.callbacks.task(now, Task::Call(pc(&glue), args.to_vec()));
        }
    }
    fn report(&mut self, now: u64, event: Option<Task>) {
        if let Some(event) = event {
            self.callbacks.task(now, event);
        }
    }
    /// The name a board has until its sketch gives it another one. The core writes through the
    /// SDK's pointer to it, so it is there from the start.
    pub(super) fn name_station(&mut self) {
        let Some(pointer) = self.program.hostname else { return };
        let mac = self.radio.mac;
        let at = self.mem.alloc(40, true);
        let name = format!("ESP-{:02X}{:02X}{:02X}", mac[3], mac[4], mac[5]);
        if let Ok(out) = self.mem.data_mut(at, 40) {
            out[..name.len()].copy_from_slice(name.as_bytes());
            self.station.hostname = at;
        }
        if let Ok(out) = self.mem.data_mut(pointer, 4) {
            out.copy_from_slice(&at.to_le_bytes());
        }
    }
    fn address_netif(&mut self, now: u64, idx: u32, ip: [u32; 3], mac: [u8; 6]) {
        if let Some(glue) = self.program.glue {
            let task = Task::Address(glue.update, idx, ip, mac);
            if idx == 1 && !self.callbacks.inside() {
                self.callbacks.immediate = Some(task);
            } else {
                self.callbacks.task(now, task);
            }
        }
    }
    fn link_up(&mut self, now: u64) {
        if self.station.dhcp {
            self.address_netif(now, 0, [0; 3], self.radio.mac);
            self.guest(now, |g| g.dhcp_start, &[0]);
        } else {
            self.address_netif(now, 0, self.station.fixed, self.radio.mac);
        }
    }
    fn link_down(&mut self, now: u64, reason: u8) {
        self.station.status = status::IDLE;
        self.station.ip = [0; 3];
        self.station.tx.clear();
        let peer_gone = self.station.peer_sta.take().filter(|_| self.station.peer_joined);
        self.station.peer_joined = false;
        self.station.peer_ready_at = NEVER;
        self.station.peer_next = NEVER;
        if let Some(sta) = peer_gone {
            let bssid = sta.bssid();
            let ch = sta.channel();
            let mut deauth = vec![0xc0, 0, 0, 0];
            deauth.extend(bssid);
            deauth.extend(self.radio.mac);
            deauth.extend(bssid);
            deauth.extend([0, 0, reason, 0]);
            self.radio.air_enqueue(now, ch, deauth);
            self.guest(now, |g| g.dhcp_stop, &[0]);
            self.guest(now, |g| g.up_down, &[0, 0]);
            let e = self.station.link_event(DISCONNECTED, sta.cfg.ssid.as_bytes(), bssid, reason);
            self.report(now, e);
        }
        if let Some(ap) = self.station.joined.take() {
            self.guest(now, |g| g.dhcp_stop, &[0]);
            self.guest(now, |g| g.up_down, &[0, 0]);
            let e = self.station.link_event(DISCONNECTED, ap.ssid.as_bytes(), ap.bssid, reason);
            self.report(now, e);
        }
    }
    /// A frame from the router or a board AP, for the sketch's lwIP.
    pub(super) fn network_receive_on(&mut self, now: u64, netif: u32, frame: Vec<u8>) {
        if let Some(glue) = self.program.glue {
            if self.callbacks.waiting_tasks() < 64 {
                self.callbacks.task(now, Task::Frame(glue.alloc, glue.input, netif, frame));
            } else {
                self.station.dropped += 1;
            }
        }
    }
    pub(super) fn network_receive(&mut self, now: u64, frame: Vec<u8>) {
        if self.station.associated() {
            self.network_receive_on(now, 0, frame);
        }
    }
    fn drain_peer_sta(&mut self, now: u64) {
        let Some(sta) = self.station.peer_sta.as_mut() else { return };
        let frames = sta.step(now / US);
        let ch = sta.channel();
        for f in frames {
            self.radio.air_enqueue(f.at_us.saturating_mul(US).max(now), ch, f.frame);
        }
        let (state, ssid, bssid, ch, problem) = (
            sta.state,
            sta.cfg.ssid.clone(),
            sta.bssid(),
            sta.channel(),
            sta.problem.clone(),
        );
        if state == StaLink::Joined && !self.station.peer_joined {
            // VirtualSta queues EAPOL m4 for now_us + 200 before setting StaLink::Joined.
            // Let m4 leave and give the AP's hostapd task time to install the PTK before
            // starting DHCP, or the first DHCP Discover arrives encrypted under a key
            // the AP has not installed yet.
            if self.station.peer_ready_at == NEVER {
                self.station.peer_ready_at = now + 50 * MS;
                self.station.peer_next = now + MS;
                return;
            }
            if now < self.station.peer_ready_at {
                return;
            }
            self.station.peer_ready_at = NEVER;
            self.station.peer_joined = true;
            self.radio.channel = ch;
            self.station.set_softap_channel(ch);
            self.station.config[BSSID_SET + 1..BSSID_SET + 7].copy_from_slice(&bssid);
            self.station.status = status::CONNECTING;
            let e = self.station.link_event(CONNECTED, ssid.as_bytes(), bssid, ch);
            self.report(now, e);
            self.link_up(now);
        } else if state == StaLink::Listening && problem.is_some() {
            let was_joined = self.station.peer_joined;
            let why = problem.unwrap_or_default();
            let wrong_pw = why.contains("passphrase") || why.contains("reason 15") || why.contains("secured") || why.contains("open");
            if was_joined {
                self.link_down(now, BEACON_TIMEOUT);
            } else {
                self.station.peer_sta = None;
                self.station.peer_ready_at = NEVER;
                self.station.peer_next = NEVER;
                let (st, reason) = if wrong_pw {
                    (status::WRONG_PASSWORD, HANDSHAKE_TIMEOUT)
                } else {
                    (status::NO_AP, NO_AP_FOUND)
                };
                self.station.status = st;
                let e = self.station.link_event(DISCONNECTED, ssid.as_bytes(), bssid, reason);
                self.report(now, e);
            }
            if self.station.reconnect && !wrong_pw {
                self.station.next = now + RETRY;
            }
        }
    }
    fn drain_softap(&mut self, now: u64) {
        if !self.station.softap.active {
            return;
        }
        let now_us = now / US;
        let ch = self.station.softap.cfg.as_ref().map_or(1, |c| c.channel);
        if let Some(b) = &mut self.station.softap.beaconing {
            for a in b.step(now_us) {
                let mut frame = a.frame;
                if self.station.softap.hidden && wifi::is_beacon(&frame) && frame.len() > 38 && frame[36] == 0 {
                    let len = frame[37] as usize;
                    if frame.len() >= 38 + len {
                        frame[38..38 + len].fill(0);
                    }
                }
                self.radio.air_enqueue(a.at_us.saturating_mul(US).max(now), ch, frame);
            }
        }
        let mut events = Vec::new();
        let mut out = Vec::new();
        let psk_set = self.station.softap.cfg.as_ref().is_some_and(|c| c.psk.is_some());
        let mut gone = Vec::new();
        for (&mac, c) in &mut self.station.softap.clients {
            for a in c.ap.step(now_us) {
                if !wifi::is_beacon(&a.frame) {
                    out.push(a.frame);
                }
            }
            let ready = c.ap.state == StaState::Associated && (!psk_set || c.ap.wpa.state == WpaState::Installed);
            if ready && !c.connected {
                c.connected = true;
                events.push((AP_STACONNECTED, mac, c.aid));
            } else if c.ap.state == StaState::Idle {
                if c.connected {
                    c.connected = false;
                    events.push((AP_STADISCONNECTED, mac, c.aid));
                }
                gone.push(mac);
            }
        }
        for mac in gone {
            self.station.softap.clients.remove(&mac);
        }
        for frame in out {
            self.radio.air_enqueue(now, ch, frame);
        }
        for (kind, mac, aid) in events {
            let e = self.station.ap_station_event(kind, mac, aid);
            self.report(now, e);
        }
    }
    fn start_softap_if_ready(&mut self, now: u64) {
        if self.radio.mode & 2 == 0 {
            return;
        }
        let raw = &self.station.softap.raw;
        let ssid_len = if raw[96] != 0 {
            (raw[96] as usize).min(32)
        } else {
            text(&raw[..32]).len()
        };
        if ssid_len == 0 {
            return;
        }
        let ssid = String::from_utf8_lossy(&raw[..ssid_len]).into_owned();
        let channel = if self.station.associated() {
            self.radio.channel
        } else if (1..=13).contains(&raw[97]) {
            raw[97]
        } else {
            1
        };
        let authmode = u32::from_le_bytes(raw[100..104].try_into().unwrap());
        let psk = if authmode != 0 {
            let p = text(&raw[32..96]);
            if !(8..=63).contains(&p.len()) {
                None
            } else {
                Some(String::from_utf8_lossy(p).into_owned())
            }
        } else {
            None
        };
        self.station.softap.hidden = raw[104] != 0;
        self.station.softap.max_conn = if raw[105] == 0 { 4 } else { raw[105].min(8) };
        let bi = u16::from_le_bytes([raw[106], raw[107]]);
        self.station.softap.beacon_interval_us = u64::from(if bi < 100 { 100 } else { bi }) * 1024;
        let cfg = ApConfig {
            ssid,
            bssid: self.radio.softap_mac(),
            channel,
            psk,
            epoch_s: None,
            sta_ip: None,
        };
        if !self.station.associated() {
            self.radio.channel = channel;
        }
        if self.station.softap.active && self.station.softap.cfg.as_ref() == Some(&cfg) {
            return;
        }
        if self.station.softap.active {
            self.stop_softap(now);
        }
        self.station.softap.start(cfg, now);
    }
    fn stop_softap(&mut self, now: u64) {
        let ch = self.station.softap.cfg.as_ref().map_or(1, |c| c.channel);
        let (deauth, gone) = self.station.softap.stop();
        if let Some(frame) = deauth {
            self.radio.air_enqueue(now, ch, frame);
        }
        for (mac, aid) in gone {
            let e = self.station.ap_station_event(AP_STADISCONNECTED, mac, aid);
            self.report(now, e);
        }
    }
    /// An 802.11 management or data frame (without FCS) heard on the bench air.
    pub(super) fn air_receive(&mut self, now: u64, frame: &[u8], rssi: i8, channel: u8) {
        if self.radio.mode == 0 || frame.len() < 24 {
            return;
        }
        let now_us = now / US;
        let fc = u16::from_le_bytes([frame[0], frame[1]]);
        let (ty, st) = ((fc >> 2) & 3, (fc >> 4) & 0xf);
        if self.radio.mode & 1 != 0 {
            if let Some(b) = wifi::parse_beacon(frame) {
                self.station.prune_heard(now);
                if let Some(h) = self.station.heard.iter_mut().find(|h| h.bssid == b.bssid) {
                    (h.ssid, h.channel, h.rssi, h.secure, h.seen_at) = (b.ssid, b.channel, rssi, b.secure, now);
                } else if self.station.heard.len() < 32 {
                    self.station.heard.push(HeardAp {
                        ssid: b.ssid,
                        bssid: b.bssid,
                        channel: b.channel,
                        rssi,
                        secure: b.secure,
                        seen_at: now,
                    });
                }
            }
            let mut rx_eth = None;
            let mut match_rssi = false;
            if let Some(sta) = self.station.peer_sta.as_mut() {
                if sta.state == StaLink::Listening || channel == sta.channel() {
                    let mut with_fcs = Vec::with_capacity(frame.len() + 4);
                    with_fcs.extend_from_slice(frame);
                    with_fcs.extend_from_slice(&[0; 4]);
                    rx_eth = sta.on_ap_tx(&with_fcs, now_us);
                    match_rssi = sta.bssid() != [0; 6] && frame[10..16] == sta.bssid();
                }
            }
            if match_rssi {
                self.station.signal = rssi;
            }
            if let Some(eth) = rx_eth {
                self.network_receive_on(now, 0, eth);
            }
            if self.station.peer_sta.is_some() {
                self.drain_peer_sta(now);
            }
        }
        if self.radio.mode & 2 != 0 && self.station.softap.active {
            let ap_mac = self.radio.softap_mac();
            let ap_ch = self.station.softap.cfg.as_ref().map_or(1, |c| c.channel);
            let a1 = &frame[4..10];
            let a2: [u8; 6] = frame[10..16].try_into().unwrap();
            let to_ap = a1 == [0xff; 6] || a1 == ap_mac;
            if channel != ap_ch || !to_ap || a2 == ap_mac {
                return;
            }
            if (ty, st) == (0, 4) {
                if let Some(b) = &mut self.station.softap.beaconing {
                    let mut i = 24;
                    while i + 2 <= frame.len() {
                        let (id, len) = (frame[i], frame[i + 1] as usize);
                        if i + 2 + len > frame.len() { break; }
                        if id == 0 {
                            let ssid = &frame[i + 2..i + 2 + len];
                            let ok = if self.station.softap.hidden {
                                ssid == b.cfg.ssid.as_bytes()
                            } else {
                                ssid.is_empty() || ssid == b.cfg.ssid.as_bytes()
                            };
                            if ok {
                                let resp = b.beacon_like(5, &a2, now_us);
                                self.radio.air_enqueue(now + 1500 * US, ap_ch, resp);
                            }
                            break;
                        }
                        i += 2 + len;
                    }
                }
                return;
            }
            if (ty, st) == (0, 11) && frame.len() >= 30 && a1 == ap_mac {
                if !self.station.softap.clients.contains_key(&a2) {
                    let Some(aid) = self.station.softap.next_aid() else { return };
                    let cfg = self.station.softap.cfg.clone().unwrap();
                    let mut ap = VirtualAp::new(cfg, false);
                    ap.aid = u16::from(aid);
                    // Only `self.beaconing` emits beacons; leaving next_beacon_us at 100 ms spins forever when now_us > 100 ms.
                    ap.next_beacon_us = u64::MAX;
                    ap.wake_us = u64::MAX;
                    self.station.softap.clients.insert(a2, ApClient { aid, ip: [0; 4], connected: false, ap });
                }
            }
            let psk_set = self.station.softap.cfg.as_ref().is_some_and(|c| c.psk.is_some());
            let mut data_out = None;
            let mut out_frames = Vec::new();
            let mut events = Vec::new();
            let mut remove = false;
            if let Some(c) = self.station.softap.clients.get_mut(&a2) {
                data_out = c.ap.on_station_tx(frame, now_us);
                for a in c.ap.step(now_us) {
                    if !wifi::is_beacon(&a.frame) {
                        out_frames.push((a.at_us.saturating_mul(US).max(now), a.frame));
                    }
                }
                let ready = c.ap.state == StaState::Associated && (!psk_set || c.ap.wpa.state == WpaState::Installed);
                if ready && !c.connected {
                    c.connected = true;
                    events.push((AP_STACONNECTED, a2, c.aid));
                } else if c.ap.state == StaState::Idle {
                    if c.connected {
                        c.connected = false;
                        events.push((AP_STADISCONNECTED, a2, c.aid));
                    }
                    remove = true;
                }
            }
            if remove {
                self.station.softap.clients.remove(&a2);
            }
            for (at, f) in out_frames {
                self.radio.air_enqueue(at, ap_ch, f);
            }
            for (kind, mac, aid) in events {
                let e = self.station.ap_station_event(kind, mac, aid);
                self.report(now, e);
            }
            if let Some(data) = data_out.and_then(|d| wifi::data_to_eth(&d)) {
                if data.len() >= 14 {
                    let dst: [u8; 6] = data[0..6].try_into().unwrap();
                    let bcast = dst[0] & 1 != 0;
                    if dst == ap_mac || bcast {
                        self.network_receive_on(now, 1, data.clone());
                    }
                    let mut fwd = Vec::new();
                    for (&mac, c) in &mut self.station.softap.clients {
                        if mac != a2 && c.connected && (bcast || mac == dst) {
                            if let Some(f) = c.ap.data_from_ds(&data) {
                                fwd.push(f);
                            }
                        }
                    }
                    for f in fwd {
                        self.radio.air_enqueue(now, ap_ch, f);
                    }
                }
            }
        }
    }
    fn start_peer_connect(&mut self, now: u64, h: HeardAp) -> bool {
        let psk = {
            let p = text(&self.station.config[32..96]);
            if p.is_empty() {
                None
            } else {
                if !(8..=63).contains(&p.len()) {
                    self.station.status = status::WRONG_PASSWORD;
                    let ssid = h.ssid.into_bytes();
                    let e = self.station.link_event(DISCONNECTED, &ssid, h.bssid, HANDSHAKE_TIMEOUT);
                    self.report(now, e);
                    return true;
                }
                Some(String::from_utf8_lossy(p).into_owned())
            }
        };
        if h.secure && psk.is_none() {
            self.station.status = status::WRONG_PASSWORD;
            let e = self.station.link_event(DISCONNECTED, h.ssid.as_bytes(), h.bssid, HANDSHAKE_TIMEOUT);
            self.report(now, e);
            return true;
        }
        let mut sta = VirtualSta::new(
            StaConfig { ssid: h.ssid, psk, mac: self.radio.mac },
            false,
        );
        sta.host = false;
        self.radio.channel = h.channel;
        self.station.signal = h.rssi;
        self.station.peer_sta = Some(sta);
        self.station.peer_joined = false;
        self.station.peer_ready_at = NEVER;
        self.station.peer_next = now + PEER_TICK;
        self.station.status = status::CONNECTING;
        self.drain_peer_sta(now);
        true
    }
    /// The router was switched, renamed or moved to another channel.
    pub(super) fn router_changed(&mut self, now: u64, ap: Option<ApConfig>) {
        self.station.ap = ap;
        let s = &self.station;
        if s.joined.is_some() && s.joined != s.ap {
            self.link_down(now, BEACON_TIMEOUT);
            self.station.status = status::CONNECTING;
            self.station.next = if self.station.reconnect { now + JOIN } else { NEVER };
        }
    }
    fn fpm_wake(&mut self, now: u64) {
        if !self.station.fpm_sleeping {
            return;
        }
        self.station.fpm_sleeping = false;
        self.station.fpm_wake_at = NEVER;
        if self.station.fpm_cb != 0 {
            self.callbacks.task(now, Task::Call(self.station.fpm_cb, vec![]));
        }
        self.felt = true;
    }
    pub(super) fn station_step(&mut self, now: u64) {
        if self.station.fpm_sleeping && now >= self.station.fpm_wake_at {
            self.fpm_wake(now);
        }
        if self.station.softap.active && self.station.softap.due() <= now {
            self.drain_softap(now);
        }
        if self.station.peer_sta.is_some() && (self.station.peer_next <= now || self.station.peer_ready_at <= now) {
            self.station.peer_next = now + PEER_TICK;
            self.drain_peer_sta(now);
        }
        if self.station.scan.as_ref().is_some_and(|s| s.0 <= now) {
            let (_, cb, ssid, channel) = self.station.scan.take().unwrap();
            self.scanned(now, cb, ssid, channel);
        }
        if self.station.next > now {
            return;
        }
        self.station.next = NEVER;
        if self.station.peer_sta.is_some() {
            return;
        }
        match self.station.admit() {
            Ok(ap) => {
                let e = self.station.link_event(CONNECTED, ap.ssid.as_bytes(), ap.bssid, ap.channel);
                self.radio.channel = ap.channel;
                self.station.set_softap_channel(ap.channel);
                self.station.config[BSSID_SET + 1..BSSID_SET + 7].copy_from_slice(&ap.bssid);
                self.station.joined = Some(ap);
                self.station.status = status::CONNECTING;
                self.report(now, e);
                self.link_up(now);
            }
            Err((status::NO_AP, _)) => {
                if let Some(h) = self.station.find_heard(now) {
                    self.start_peer_connect(now, h);
                } else {
                    self.station.status = status::NO_AP;
                    let ssid = text(&self.station.config[..32]).to_vec();
                    let e = self.station.link_event(DISCONNECTED, &ssid, [0; 6], NO_AP_FOUND);
                    self.report(now, e);
                    if self.station.reconnect {
                        self.station.next = now + RETRY;
                    }
                }
            }
            Err((status, reason)) => {
                self.station.status = status;
                let ssid = text(&self.station.config[..32]).to_vec();
                let e = self.station.link_event(DISCONNECTED, &ssid, [0; 6], reason);
                self.report(now, e);
                if self.station.reconnect {
                    self.station.next = now + RETRY;
                }
            }
        }
    }
    fn scanned(&mut self, now: u64, cb: u32, ssid: Option<Vec<u8>>, channel: u8) {
        self.station.prune_heard(now);
        let mut entries: Vec<([u8; 6], String, u8, i8, bool)> = Vec::new();
        if let Some(ap) = self.station.ap.as_ref() {
            if ssid.as_ref().is_none_or(|s| s == ap.ssid.as_bytes()) && (channel == 0 || channel == ap.channel) {
                entries.push((ap.bssid, ap.ssid.clone(), ap.channel, self.station.signal, ap.psk.is_some()));
            }
        }
        for h in &self.station.heard {
            if entries.iter().any(|e| e.0 == h.bssid) {
                continue;
            }
            if ssid.as_ref().is_none_or(|s| s == h.ssid.as_bytes()) && (channel == 0 || channel == h.channel) {
                entries.push((h.bssid, h.ssid.clone(), h.channel, h.rssi, h.secure));
            }
        }
        if let Some(old) = self.station.scan_buf.take() {
            self.mem.free(old);
        }
        if entries.is_empty() {
            self.callbacks.task(now, Task::Call(cb, vec![0, 0]));
            return;
        }
        let entries = &entries[..entries.len().min(16)];
        let buf = self.mem.alloc((entries.len() * 80) as u32, true);
        if buf == 0 {
            self.callbacks.task(now, Task::Call(cb, vec![0, 0]));
            return;
        }
        self.station.scan_buf = Some(buf);
        for (i, (bssid, name, ch, rssi, secure)) in entries.iter().enumerate() {
            let at = buf + (i * 80) as u32;
            let next = if i + 1 < entries.len() { at + 80 } else { 0 };
            if let Ok(b) = self.mem.data_mut(at, 80) {
                b[0..4].copy_from_slice(&next.to_le_bytes());
                let name = &name.as_bytes()[..name.len().min(32)];
                b[4..10].copy_from_slice(bssid);
                b[10..10 + name.len()].copy_from_slice(name);
                (b[42], b[43], b[44]) = (name.len() as u8, *ch, *rssi as u8);
                b[48] = if *secure { 3 } else { 0 };
                (b[68], b[72]) = if *secure { (4, 4) } else { (0, 0) };
                b[76] = 7;
            }
        }
        self.callbacks.task(now, Task::Call(cb, vec![buf, 0]));
    }
    fn set_mode(&mut self, now: u64, mode: u32) -> u32 {
        if mode > 3 || (self.mem.keep.radio_off && mode != 0) {
            return 0;
        }
        let old = self.radio.mode;
        self.radio.mode = mode as u8;
        if old & 1 != 0 && mode & 1 == 0 {
            self.link_down(now, LEFT);
            self.station.next = NEVER;
            self.station.wanted = false;
            self.station.scan = None;
        }
        if old & 2 != 0 && mode & 2 == 0 {
            self.stop_softap(now);
            if self.station.softap.dhcps {
                self.station.softap.dhcps = false;
                if let Some(pc) = self.program.glue.and_then(|g| g.dhcps_stop) {
                    self.callbacks.task(now, Task::Call(pc, vec![]));
                }
            }
        } else if old & 2 == 0 && mode & 2 != 0 {
            self.start_softap_if_ready(now);
        }
        if old != mode as u8 {
            let e = self.station.event(MODE_CHANGED, &[(4, &[old, mode as u8])]);
            self.report(now, e);
        }
        1
    }
    fn words(&self, at: u32) -> Result<[u32; 3], String> {
        let b = self.mem.data(at, 12).map_err(|_| "Invalid address buffer.")?;
        Ok([0, 4, 8].map(|i| u32::from_le_bytes(b[i..i + 4].try_into().unwrap())))
    }
    pub(super) fn station_call(&mut self, name: &str, t: u64) -> Result<u32, String> {
        let [a, b, c, d] = [2, 3, 4, 5].map(|r| self.cpu.get_ar(r));
        let bad = |_| "Invalid Wi-Fi buffer.".to_string();
        let s = &mut self.station;
        let m = &mut self.mem;
        Ok(match name {
            // lwIP's side of the glue. The SDK frees the buffer once it is sent.
            "glue2esp_linkoutput" => {
                if d as usize > 1600 {
                    return Ok(u32::MAX);
                }
                if a == 1 {
                    if !s.softap.active || self.radio.mode & 2 == 0 {
                        return Ok(u32::MAX);
                    }
                    let frame = m.data(c, d as usize).map_err(bad)?.to_vec();
                    if frame.len() >= 14 {
                        let dst: [u8; 6] = frame[0..6].try_into().unwrap();
                        let ch = s.softap.cfg.as_ref().map_or(1, |cfg| cfg.channel);
                        let bcast = dst[0] & 1 != 0;
                        let mut out = Vec::new();
                        let psk_set = s.softap.cfg.as_ref().is_some_and(|cfg| cfg.psk.is_some());
                        if bcast {
                            // Group frames use the AP's shared GTK; one air frame reaches every client.
                            if let Some(cl) = s.softap.clients.values_mut().find(|cl| cl.connected && (!psk_set || cl.ap.wpa.state == WpaState::Installed)) {
                                if let Some(f) = cl.ap.data_from_ds(&frame) {
                                    out.push(f);
                                }
                            }
                        } else if let Some(cl) = s.softap.clients.get_mut(&dst).filter(|cl| cl.connected) {
                            if let Some(f) = cl.ap.data_from_ds(&frame) {
                                out.push(f);
                            }
                        }
                        for f in out {
                            self.radio.air_enqueue(t, ch, f);
                        }
                    }
                    self.guest(t, |g| g.freed, &[b]);
                    return Ok(0);
                }
                if a != 0 || !s.associated() || s.tx.len() >= MAX_TX {
                    return Ok(u32::MAX);
                }
                let frame = m.data(c, d as usize).map_err(bad)?.to_vec();
                if let Some(sta) = s.peer_sta.as_mut() {
                    let ch = sta.channel();
                    let ok = sta.data_to_ds(&frame, t / US);
                    if ok {
                        for f in sta.step(t / US) {
                            self.radio.air_enqueue(f.at_us.saturating_mul(US).max(t), ch, f.frame);
                        }
                    }
                    self.guest(t, |g| g.freed, &[b]);
                    return Ok(0);
                }
                s.tx.push(frame);
                self.guest(t, |g| g.freed, &[b]);
                0
            }
            "glue2esp_ifupdown" => {
                if a != 0 {
                    return Ok(0);
                }
                let new = [b, c, d];
                if s.ip == new {
                    return Ok(0);
                }
                s.ip = new;
                if s.associated() && b != 0 {
                    s.status = status::GOT_IP;
                    let bytes: Vec<u8> = new.iter().flat_map(|w| w.to_le_bytes()).collect();
                    let e = s.event(EVENT_GOT_IP, &[(4, &bytes)]);
                    self.report(t, e);
                }
                0
            }
            "eagle_lwip_getif" => 0,
            "netif_set_addr" => {
                let read = |at: u32| m.data(at, 4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).map_err(bad);
                let ip = [read(b)?, read(c)?, read(d)?];
                self.address_netif(t, 0, ip, self.radio.mac);
                0
            }
            "wifi_set_event_handler_cb" => {
                s.event_cb = a;
                0
            }
            "wifi_get_opmode" | "wifi_get_opmode_default" => self.radio.mode.into(),
            "wifi_set_opmode" | "wifi_set_opmode_current" => self.set_mode(t, a),
            "wifi_station_connect" => {
                if self.radio.mode & 1 == 0 {
                    return Ok(0);
                }
                if self.program.glue.is_none() {
                    s.note = Some("Join the router with WiFi.begin(). This sketch calls the SDK directly.");
                    return Ok(0);
                }
                s.wanted = true;
                if s.joined.is_some() && s.admit().ok() == s.joined {
                    return Ok(1);
                }
                self.link_down(t, LEFT);
                self.station.status = status::CONNECTING;
                self.station.next = t + JOIN;
                1
            }
            "wifi_station_disconnect" => {
                self.link_down(t, LEFT);
                (self.station.next, self.station.wanted) = (NEVER, false);
                1
            }
            "wifi_station_get_connect_status" => s.status.into(),
            "wifi_station_get_config" => {
                m.data_mut(a, CONFIG).map_err(bad)?.copy_from_slice(&s.config);
                1
            }
            "wifi_station_get_config_default" => {
                let saved = self.saved_station().unwrap_or_else(|| vec![0; CONFIG]);
                self.mem.data_mut(a, CONFIG).map_err(bad)?.copy_from_slice(&saved);
                1
            }
            "wifi_station_set_config" | "wifi_station_set_config_current" => {
                s.config = m.data(a, CONFIG).map_err(bad)?.to_vec();
                if name == "wifi_station_set_config" {
                    let config = s.config.clone();
                    self.save_station(&config);
                }
                1
            }
            "wifi_station_get_rssi" => {
                if s.associated() { s.signal as i32 as u32 } else { 31 }
            }
            "wifi_station_get_hostname" | "wifi_station_set_hostname" => {
                let new = if name.ends_with("set_hostname") {
                    let h = m.string(a, 33).map_err(bad)?.to_vec();
                    if h.is_empty() || h.len() > 32 {
                        return Ok(0);
                    }
                    Some(h)
                } else {
                    None
                };
                if let Some(new) = new {
                    let out = m.data_mut(s.hostname, 40).map_err(bad)?;
                    out.fill(0);
                    out[..new.len()].copy_from_slice(&new);
                }
                if name.ends_with("set_hostname") { 1 } else { s.hostname }
            }
            "wifi_station_dhcpc_start" => {
                let was = std::mem::replace(&mut s.dhcp, true);
                if !was && s.associated() {
                    self.link_up(t);
                }
                1
            }
            "wifi_station_dhcpc_stop" => {
                let was = std::mem::replace(&mut s.dhcp, false);
                if was && s.associated() {
                    self.guest(t, |g| g.dhcp_stop, &[0]);
                }
                1
            }
            "wifi_station_dhcpc_status" => s.dhcp.into(),
            "wifi_station_get_auto_connect" => s.auto_connect.into(),
            "wifi_station_set_auto_connect" => {
                s.auto_connect = a & 0xff != 0;
                1
            }
            "wifi_station_get_reconnect_policy" => s.reconnect.into(),
            "wifi_station_set_reconnect_policy" => {
                s.reconnect = a & 0xff != 0;
                1
            }
            "wifi_station_scan" => {
                if self.radio.mode & 1 == 0 || s.scan.is_some() || b == 0 {
                    return Ok(0);
                }
                let (mut ssid, mut channel) = (None, 0);
                if a != 0 {
                    let filter = m.data(a, 9).map_err(bad)?;
                    let name = u32::from_le_bytes(filter[..4].try_into().unwrap());
                    channel = filter[8];
                    if name != 0 {
                        ssid = Some(m.string(name, 32).map_err(bad)?.to_vec());
                    }
                }
                s.scan = Some((t + SCAN, b, ssid, channel));
                1
            }
            "wifi_get_ip_info" => {
                let ip = match a & 0xff {
                    0 => s.ip,
                    1 => s.softap.ip,
                    _ => [0; 3],
                };
                let bytes: Vec<u8> = ip.iter().flat_map(|w| w.to_le_bytes()).collect();
                m.data_mut(b, 12).map_err(bad)?.copy_from_slice(&bytes);
                1
            }
            "wifi_set_ip_info" => {
                let iface = a & 0xff;
                if iface == 1 {
                    let ip = self.words(b)?;
                    self.station.softap.ip = ip;
                    self.address_netif(t, 1, ip, self.radio.softap_mac());
                    return Ok(1);
                }
                if iface != 0 || s.dhcp {
                    return Ok(0);
                }
                let ip = self.words(b)?;
                self.station.fixed = ip;
                if self.station.associated() {
                    self.address_netif(t, 0, ip, self.radio.mac);
                }
                1
            }
            "wifi_get_phy_mode" => s.phy.into(),
            "wifi_set_phy_mode" => {
                s.phy = a as u8;
                1
            }
            "wifi_set_sleep_type" => {
                self.radio.sleep = a as u8;
                1
            }
            "wifi_get_sleep_type" => self.radio.sleep.into(),
            "wifi_fpm_open" => {
                s.fpm_open = true;
                0
            }
            "wifi_fpm_close" => {
                s.fpm_open = false;
                s.fpm_sleeping = false;
                s.fpm_wake_at = NEVER;
                s.fpm_cb = 0;
                self.felt = true;
                0
            }
            "wifi_fpm_set_wakeup_cb" => {
                s.fpm_cb = a;
                0
            }
            "wifi_fpm_do_sleep" => {
                if !s.fpm_open {
                    return Ok((-1i32) as u32);
                }
                if self.radio.mode != 0 {
                    return Ok((-2i32) as u32);
                }
                s.fpm_sleeping = true;
                s.fpm_wake_at = if a == 0 || a == u32::MAX {
                    NEVER
                } else {
                    t.saturating_add(u64::from(a).saturating_mul(US))
                };
                self.felt = true;
                0
            }
            "wifi_fpm_do_wakeup" => {
                self.fpm_wake(t);
                0
            }
            "wifi_fpm_set_sleep_type" => {
                s.forced_sleep = a as u8;
                0
            }
            "wifi_fpm_get_sleep_type" => s.forced_sleep.into(),
            "wifi_softap_set_config" | "wifi_softap_set_config_current" => {
                let raw = m.data(a, SOFTAP_CONFIG).map_err(bad)?.to_vec();
                let ssid_len = if raw[96] != 0 { (raw[96] as usize).min(32) } else { text(&raw[..32]).len() };
                if ssid_len == 0 {
                    self.station.softap.raw = vec![0; SOFTAP_CONFIG];
                    self.stop_softap(t);
                    return Ok(1);
                }
                let authmode = u32::from_le_bytes(raw[100..104].try_into().unwrap());
                if authmode != 0 && !(8..=63).contains(&text(&raw[32..96]).len()) {
                    return Ok(0);
                }
                self.station.softap.raw = raw;
                self.start_softap_if_ready(t);
                1
            }
            "wifi_softap_get_config" | "wifi_softap_get_config_default" => {
                m.data_mut(a, SOFTAP_CONFIG).map_err(bad)?.copy_from_slice(&s.softap.raw);
                1
            }
            "wifi_softap_get_station_num" => s.softap.connected_count() as u32,
            "wifi_softap_get_station_info" => {
                let old = std::mem::take(&mut s.softap.info_ptrs);
                for p in old {
                    m.free(p);
                }
                let list: Vec<([u8; 6], [u8; 4])> = s
                    .softap
                    .clients
                    .iter()
                    .filter(|(_, c)| c.connected)
                    .map(|(&mac, c)| (mac, c.ip))
                    .collect();
                let mut head = 0u32;
                for (mac, ip) in list.into_iter().rev() {
                    let p = m.alloc(16, true);
                    if p == 0 {
                        break;
                    }
                    if let Ok(node) = m.data_mut(p, 16) {
                        node[0..4].copy_from_slice(&head.to_le_bytes());
                        node[4..10].copy_from_slice(&mac);
                        node[12..16].copy_from_slice(&ip);
                    }
                    s.softap.info_ptrs.push(p);
                    head = p;
                }
                head
            }
            "wifi_softap_free_station_info" => {
                let old = std::mem::take(&mut s.softap.info_ptrs);
                for p in old {
                    m.free(p);
                }
                1
            }
            "wifi_softap_set_station_info" => {
                if a == 0 {
                    return Ok(0);
                }
                let mac: [u8; 6] = m.data(a, 6).map_err(bad)?.try_into().unwrap();
                let ip: [u8; 4] = if b != 0 {
                    m.data(b, 4).map_err(bad)?.try_into().unwrap()
                } else {
                    [0; 4]
                };
                let aid = s.softap.clients.get_mut(&mac).and_then(|cl| {
                    cl.ip = ip;
                    (ip != [0; 4] && cl.connected).then_some(cl.aid)
                });
                if let Some(aid) = aid {
                    let e = s.ap_ip_event(mac, ip, aid);
                    self.report(t, e);
                }
                1
            }
            "wifi_softap_dhcps_start" => {
                if !s.softap.dhcps {
                    s.softap.dhcps = true;
                    if let Some(pc) = self.program.glue.and_then(|g| g.dhcps_start) {
                        let task = Task::Call(pc, vec![0, 0]);
                        if !self.callbacks.inside() {
                            self.callbacks.immediate = Some(task);
                        } else {
                            self.callbacks.task(t, task);
                        }
                    }
                }
                1
            }
            "wifi_softap_dhcps_stop" => {
                if s.softap.dhcps {
                    s.softap.dhcps = false;
                    if let Some(pc) = self.program.glue.and_then(|g| g.dhcps_stop) {
                        let task = Task::Call(pc, vec![]);
                        if !self.callbacks.inside() {
                            self.callbacks.immediate = Some(task);
                        } else {
                            self.callbacks.task(t, task);
                        }
                    }
                }
                1
            }
            "wifi_softap_dhcps_status" => u32::from(s.softap.dhcps),
            "wifi_softap_deauth" => {
                let ch = s.softap.cfg.as_ref().map_or(1, |c| c.channel);
                if a == 0 {
                    self.stop_softap(t);
                    self.start_softap_if_ready(t);
                    return Ok(1);
                }
                let mac: [u8; 6] = m.data(a, 6).map_err(bad)?.try_into().unwrap();
                if let Some(cl) = s.softap.clients.remove(&mac) {
                    if let Some(f) = s.softap.unicast_deauth(mac, 2) {
                        self.radio.air_enqueue(t, ch, f);
                    }
                    if cl.connected {
                        let e = s.ap_station_event(AP_STADISCONNECTED, mac, cl.aid);
                        self.report(t, e);
                    }
                    1
                } else {
                    0
                }
            }
            "wifi_station_dhcpc_set_maxtry" => 1,
            _ => 0,
        })
    }
}
