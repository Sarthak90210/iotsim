//! The bench: boards that run firmware, and the circuit between them, on one clock.
pub mod persistent;
use crate::builder::Firmware;
use crate::catalog::{Catalog, PartSpec};
use crate::fabric::{CHIP_PINS, Fabric, LabBoard, Power, Seen, Signal};
use crate::lan::{self, laptop::{self, Laptop}, Device, Router, Uplink};
use crate::parts::displays::base64;
use crate::parts::{Noise, HZ, US};
use crate::world::{airtime_us, signal, Board, EspKind, Transmission};
use esp_soc::net::VirtualNet;
use esp_soc::nat::{HostFwdSpec, Nat, StdTransport};
use esp_soc::wifi::{ApConfig, PeerFrame, TxEnd};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// How long every board runs before the others catch up. An ESP-NOW frame is on the air for
/// longer than this, so no board can miss one that was sent before its own clock got there.
const SLICE: u64 = 200 * US;
const MS: u64 = HZ / 1000;
/// What a home router sends with, and what its and a board's antenna lose, in dB.
const ROUTER_DBM: f64 = 20.0;
const ANTENNA_LOSS: f64 = 5.0;
/// The most a project file keeps of one board's flash chip.
const FLASH_IN_PROJECT: usize = persistent::MAX_FLASH_BYTES_IN_PROJECT;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Wire { pub a: String, pub b: String, #[serde(default)] pub color: String }
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Scene {
    pub parts: Vec<PartSpec>,
    #[serde(default)] pub wires: Vec<Wire>,
    /// part legs sitting in breadboard holes, worked out by the page
    #[serde(default)] pub plugs: Vec<Wire>,
}

pub struct Roms {
    pub esp32: Vec<u8>,
    pub esp32s3: Vec<u8>,
    pub esp32c3: Vec<u8>,
}

impl Roms {
    pub fn for_kind(&self, kind: EspKind) -> &[u8] {
        match kind {
            EspKind::Classic => &self.esp32,
            EspKind::S3 => &self.esp32s3,
            EspKind::C3 => &self.esp32c3,
        }
    }
}

pub struct Bench {
    catalog: Catalog,
    roms: Roms,
    pub fabric: Rc<RefCell<Fabric>>,
    pub boards: Vec<Board>,
    /// immutable baseline firmware image per board, separate from writable data
    flash: HashMap<String, Firmware>,
    /// persistent writable flash data for partition-table ESP boards
    esp_data: HashMap<String, persistent::BoardData>,
    /// current scene part id -> kind so flash operations never cross board types
    part_kinds: HashMap<String, String>,
    /// the Wi-Fi router on the bench: its part, with the catalogue's defaults filled in
    router: Option<ApConfig>,
    router_pose: Value,
    /// the version of each board's saved flash snapshot that the project has
    stored: HashMap<String, u64>,
    /// per-board flash generation for LX106 restore/erase sequencing
    flash_gen: HashMap<String, u64>,
    /// boards whose project data was refused. The project keeps that data, so nothing newer
    /// is reported for them until somebody erases or replaces it.
    refused: HashSet<String>,
    /// The page's number for what it last told each board to keep, and for each board itself.
    tokens: HashMap<String, u64>,
    born: HashMap<String, u64>,
    /// What boards that left had stored, for a page whose connection was gone at that moment.
    pub last_words: std::collections::VecDeque<Value>,
    /// bench time in cycles of 240 MHz
    now: u64,
    pub frames: u64,
    noise: Noise,
    /// how many networks boards have joined, so that each one numbers its connections differently
    joins: std::cell::Cell<u32>,
    /// what the router knows, shared with every device's way out
    lan: Rc<RefCell<Router>>,
    router_id: String,
    laptops: Vec<(Laptop, Value)>,
    ble: crate::ble_bench::Registry,
    /// messages for the page: what laptops saw, and settings from the router's own page
    pub news: Vec<Value>,
}

impl Bench {
    pub fn new(catalog: Catalog, rom: Vec<u8>) -> Bench {
        Self::with_roms(catalog, Roms { esp32: rom, esp32s3: Vec::new(), esp32c3: Vec::new() })
    }
    pub fn with_roms(catalog: Catalog, roms: Roms) -> Bench {
        Bench { catalog, roms, fabric: Default::default(), boards: Vec::new(), flash: HashMap::new(), esp_data: HashMap::new(), part_kinds: HashMap::new(), router: None, router_pose: Value::Null, stored: HashMap::new(), flash_gen: HashMap::new(), refused: HashSet::new(), tokens: HashMap::new(), born: HashMap::new(), last_words: Default::default(), now: 0, frames: 0, noise: Noise::default(), joins: Default::default(), lan: Default::default(), router_id: String::new(), laptops: Vec::new(), ble: Default::default(), news: Vec::new() }
    }
    pub fn now_ms(&self) -> u64 { self.now / MS }
    /// Keeps everything on the bench away from this lab's own server.
    pub fn guard_port(&mut self, port: u16) { self.lan.borrow_mut().app_port = port; }

    /// Takes a new scene. Parts and boards that are still in it keep their state.
    pub fn set_scene(&mut self, scene: &Scene) -> Result<(), String> {
        let parts = scene.parts.iter().map(|p| Ok((p.clone(), self.catalog.kind(&p.kind).ok_or(format!("There is no part called {}.", p.kind))?))).collect::<Result<Vec<_>, String>>()?;
        let joins: Vec<(String, String)> = scene.wires.iter().chain(&scene.plugs).map(|w| (w.a.clone(), w.b.clone())).collect();
        let next_kinds: HashMap<String, String> = scene.parts.iter().map(|p| (p.id.clone(), p.kind.clone())).collect();
        // Snapshot live ESP flash before removing any board or replacing its kind.
        let removed: Vec<String> = self.boards.iter()
            .filter(|b| !next_kinds.get(&b.id).is_some_and(|k| persistent::is_esp_kind(k) && self.part_kinds.get(&b.id) == Some(k)))
            .map(|b| b.id.clone()).collect();
        for id in removed { self.stop(&id, true); }
        let replaced: Vec<String> = self.part_kinds.iter()
            .filter(|(id, old)| next_kinds.get(*id) != Some(*old))
            .map(|(id, _)| id.clone()).collect();
        // What a sketch stored just before its board was taken away or its firmware switched off
        // still belongs to the project, which keeps it for an undo.
        let off = parts.iter().filter(|(p, k)| self.running_here(&p.id) && (persistent::is_avr_kind(&p.kind) || persistent::is_lx106_kind(&p.kind)) && !k.flag(p, "firmware")).map(|(p, _)| &p.id);
        let leaving: HashSet<String> = replaced.iter().chain(off).filter(|id| self.tokens.contains_key(*id)).cloned().collect();
        if !leaving.is_empty() {
            // Each says it, also without anything to keep, so that the page does not wait for it.
            let list = self.collect_flash(true, Some(&leaving));
            for id in &leaving {
                let mut last = json!({ "t": "flash", "id": id, "gen": self.tokens[id], "gone": true });
                if let Some(data) = list.iter().find(|c| c["id"] == **id).and_then(|c| c.get("data")) { last["data"] = data.clone(); }
                self.news.push(last.clone());
                if self.last_words.len() == 64 { self.last_words.pop_front(); }
                self.last_words.push_back(last);
            }
        }
        // A board that is gone takes its program and data along: a new one with its name starts empty.
        for id in replaced { self.forget_board(&id); }
        self.part_kinds = next_kinds;
        self.fabric.borrow_mut().set_scene(&parts, &joins);
        for b in &mut self.boards { connect(&self.fabric, b); }
        let part = scene.parts.iter().find(|p| p.kind == "router");
        self.router_pose = part.map_or(Value::Null, |p| p.pose.clone());
        let router = part.and_then(|p| self.access_point(p));
        let again = router != self.router;
        if let (Some(p), Some(kind)) = (part, self.catalog.kind("router")) {
            self.router_id = p.id.clone();
            let mut lan = self.lan.borrow_mut();
            lan.ssid = kind.text(p, "ssid").unwrap_or("").into();
            lan.password = kind.text(p, "password").unwrap_or("").into();
            lan.channel = kind.num(p, "channel") as u8;
            lan.internet = kind.flag(p, "internet");
        }
        if again {
            self.router = router;
            for i in 0..self.boards.len() { self.join_network(i)?; }
        }
        self.arrange_laptops(scene, again);
        Ok(())
    }

    fn arrange_laptops(&mut self, scene: &Scene, again: bool) {
        let Some(kind) = self.catalog.kind("laptop") else { return };
        self.laptops.retain(|(l, _)| scene.parts.iter().any(|p| p.id == l.id && p.kind == "laptop"));
        let router = self.router.clone();
        for p in scene.parts.iter().filter(|p| p.kind == "laptop") {
            let i = self.laptops.iter().position(|(l, _)| l.id == p.id).unwrap_or_else(|| { self.laptops.push((Laptop::new(&p.id), Value::Null)); self.laptops.len() - 1 });
            let taken: Vec<_> = self.laptops.iter().enumerate().filter(|(k, _)| *k != i).filter_map(|(_, (l, _))| l.address()).collect();
            let text = |k: &str| kind.text(p, k).unwrap_or("").to_string();
            let set = laptop::Settings { on: kind.flag(p, "on"), name: text("hostname"), ssid: text("ssid"), password: text("password"), mqtt: kind.flag(p, "mqtt") };
            let (l, pose) = { let (l, pose) = &mut self.laptops[i]; (std::mem::replace(l, Laptop::new(&p.id)), pose) };
            *pose = p.pose.clone();
            let mut l = l;
            l.router_signal = reception(pose, &self.router_pose);
            l.set_router_info(router.as_ref().map(|r| (r.ssid.as_str(), r.psk.as_deref().unwrap_or(""), r.channel, r.bssid)));
            let net = || {
                let ip = (0..50).map(laptop::place).find(|ip| !taken.contains(ip)).unwrap_or(laptop::place(50));
                let mut net = VirtualNet::new(false);
                net.set_station_ip(ip);
                net.set_nat(Some(self.uplink(StdTransport::new())));
                net
            };
            l.arrange(set, router.as_ref().map(|r| (r.ssid.as_str(), r.psk.as_deref().unwrap_or(""))), again, self.now / US, net);
            self.laptops[i].0 = l;
        }
    }
    /// What a laptop is asked to do on the network.
    pub fn laptop(&mut self, id: &str, v: &Value) {
        if v["do"].as_str() == Some("ble") {
            let board = v["board"].as_str().unwrap_or("");
            let cmd = v["cmd"].as_str().unwrap_or("");
            if let Err(e) = self.ble.command(&mut self.boards, board, cmd) {
                self.news.push(json!({ "t": "lan", "id": id, "k": "ble", "board": board, "error": e, "at": self.now / MS }));
            }
            return;
        }
        let Some((l, _)) = self.laptops.iter_mut().find(|(l, _)| l.id == id) else { return };
        if let Err(e) = l.command(v) { l.events.push(json!({ "k": v["do"], "request": v["request"], "to": v["to"], "url": v["url"], "error": e, "end": true })); }
    }
    /// One device's way through the router.
    fn uplink(&self, out: StdTransport) -> Nat {
        let mut nat = Nat::with_transport(false, Box::new(Uplink::new(out, self.lan.clone())));
        nat.set_numbering(self.joins.replace(self.joins.get() + 1));
        nat
    }

    /// The network a router part makes, or none while it is switched off.
    fn access_point(&self, p: &PartSpec) -> Option<ApConfig> {
        let kind = self.catalog.kind("router")?;
        if !kind.flag(p, "on") { return None; }
        let psk = kind.text(p, "password").filter(|s| !s.is_empty()).map(String::from);
        Some(ApConfig { ssid: kind.text(p, "ssid").unwrap_or("lab").into(), bssid: [0x02, 0x4c, 0x41, 0x42, 0, 1], channel: kind.num(p, "channel") as u8, psk, epoch_s: None, sta_ip: None })
    }
    /// Puts board `i` in range of the router, on an address of its own. Its web server opens on
    /// this computer, at port 8081 for the first board, and nowhere else.
    fn join_network(&mut self, i: usize) -> Result<(), String> {
        let Some(router) = self.router.clone() else { return Ok(()) };
        let b = &mut self.boards[i];
        let n = self.fabric.borrow().chip(&b.id).unwrap_or(0) as u8;
        let guest_ip = [10, 0, 2, 15 + n];
        // what the board had open closes first, or its own port would still be taken
        let _ = b.m.attach_nat(None, false);
        let mut transport = StdTransport::new();
        let web = HostFwdSpec { udp: false, bind: ([127, 0, 0, 1], 8081 + u16::from(n)).into(), guest_ip, guest_port: 80 };
        b.web = transport.listen(&web).or_else(|_| transport.listen(&HostFwdSpec { bind: ([127, 0, 0, 1], 0).into(), ..web })).ok().map(|a| a.port());
        let nat = self.uplink(transport);
        self.boards[i].m.attach_wifi(ApConfig { sta_ip: Some(guest_ip), ..router }, Some(nat))?;
        Ok(())
    }
    /// The ESP8266 boards join the same network, from 10.0.2.100 up, and their web servers open
    /// from port 8181 up.
    fn join_esp8266(&self) {
        let mut fabric = self.fabric.borrow_mut();
        let mut taken: Vec<u8> = fabric.lx106_boards().filter(|(b, _)| b.net.is_some()).map(|(b, _)| b.lease[3]).collect();
        for (b, _) in fabric.lx106_boards() {
            if b.ap == self.router && b.net.is_some() == self.router.is_some() { continue; }
            // what the board had open closes first, or its own port would still be taken
            let had = b.net.take().map(|_| b.lease[3]);
            b.web = None;
            b.set_router(self.now, self.router.clone());
            if self.router.is_none() { continue; }
            let Some(host) = had.or_else(|| (100..200).find(|h| !taken.contains(h))) else { continue };
            taken.push(host);
            let guest_ip = [10, 0, 2, host];
            let mut transport = StdTransport::new();
            let web = HostFwdSpec { udp: false, bind: ([127, 0, 0, 1], 8081 + u16::from(host)).into(), guest_ip, guest_port: 80 };
            b.web = transport.listen(&web).or_else(|_| transport.listen(&HostFwdSpec { bind: ([127, 0, 0, 1], 0).into(), ..web })).ok().map(|a| a.port());
            let mut net = VirtualNet::new(false);
            net.set_station_ip(guest_ip);
            net.set_nat(Some(self.uplink(transport)));
            b.net = Some(net);
            b.lease = guest_ip;
        }
    }
    /// The devices that have an address now, for the router's list and its name server.
    fn meet_devices(&mut self) {
        let mut found = Vec::new();
        if self.router.is_some() {
            let mut fabric = self.fabric.borrow_mut();
            for b in &self.boards {
                let (Some(_), Some(net), Some(chip)) = (b.address(), b.m.wifi_link().net(), fabric.chip(&b.id)) else { continue };
                found.push(Device { id: b.id.clone(), what: b.kind.display_name(), name: net.sta_name.clone(), ip: net.sta_ip, mac: net.sta_mac, signal: reception(fabric.pose(chip), &self.router_pose) });
            }
            for (b, spec) in fabric.lx106_boards() {
                let (Some(ip), Some(net)) = (b.address(), &b.net) else { continue };
                found.push(Device { id: spec.id.clone(), what: "ESP8266", name: net.sta_name.clone(), ip, mac: net.sta_mac, signal: reception(&spec.pose, &self.router_pose) });
            }
            for (l, _) in &self.laptops {
                if l.on_router() { if let Some(ip) = l.address() { found.push(Device { id: l.id.clone(), what: "Laptop", name: l.name().into(), ip, mac: l.mac(), signal: l.signal }); } }
            }
        }
        let mut lan = self.lan.borrow_mut();
        if lan.devices != found { lan.devices = found; }
    }
    /// Carries what the boards send one another through the router.
    fn switch(&mut self) {
        self.join_esp8266();
        let mut fabric = self.fabric.borrow_mut();
        let chips = (0..fabric.chip_count() as u8).map(|i| [10, 0, 2, 15 + i]).collect::<Vec<_>>();
        for (b, spec) in fabric.lx106_boards() {
            b.network(self.now, reception(&spec.pose, &self.router_pose));
        }
        let mut known = chips;
        known.extend(fabric.lx106_boards().filter_map(|(b, _)| Some(b.net.as_ref()?.sta_ip)));
        let mut stations: Vec<&mut VirtualNet> = self.boards.iter_mut().filter_map(|b| b.m.wifi_link_mut().net_mut()).collect();
        stations.extend(fabric.lx106_boards().filter_map(|(b, _)| b.net.as_mut()));
        known.extend(self.laptops.iter().filter_map(|(l, _)| l.address()));
        stations.extend(self.laptops.iter_mut().filter_map(|(l, _)| l.net()));
        let internet = self.lan.borrow().internet;
        for net in &mut stations {
            net.home = Some(internet);
            if !net.neighbours.iter().eq(known.iter().filter(|ip| **ip != net.sta_ip)) {
                net.neighbours = known.iter().copied().filter(|ip| *ip != net.sta_ip).collect();
            }
        }
        for from in 0..stations.len() {
            for frame in std::mem::take(&mut stations[from].to_neighbours) {
                let to = if frame[12..14] == [8, 6] { &frame[38..42] } else { &frame[30..34] };
                for (_, net) in stations.iter_mut().enumerate().filter(|(i, _)| *i != from) {
                    if net.sta_ip == to || !net.neighbours.iter().any(|n| n == to) && to[..3] != [10, 0, 2] || to[3] == 255 { net.from_neighbours.push(frame.clone()); }
                }
            }
        }
    }

    /// Writes a flash image to a board and restarts it. Firmware stays separate
    /// from writable data so resets, power cycles and compatible uploads retain
    /// NVS and filesystem contents while incompatible layouts are skipped visibly.
    pub fn load(&mut self, id: &str, image: Firmware) -> Result<(), String> {
        let kind = self.part_kinds.get(id).filter(|k| persistent::is_esp_kind(k)).cloned().unwrap_or_else(|| "esp32".into());
        self.stop(id, true);
        let parsed = persistent::PartitionTable::parse(&kind, &image.flash);
        self.flash.insert(id.into(), image);
        let gen = self.flash_gen.get(id).copied().unwrap_or(0);
        let told = self.tokens.get(id).copied();
        let entry = self.esp_data.entry(id.into()).or_insert_with(|| persistent::BoardData { gen, ..persistent::BoardData::new(&kind) });
        if entry.kind != kind {
            *entry = persistent::BoardData { gen: gen.max(entry.gen), ..persistent::BoardData::new(&kind) };
        }
        // Keep the original project snapshot when switching away from an incompatible layout.
        let prior = if entry.incompatible.is_some() && entry.staged.is_some() {
            entry.staged.take()
        } else {
            entry.snapshot.take().or_else(|| entry.staged.take())
        };
        let mut notice = None;
        match parsed {
            Ok(table) => {
                if let Some(prev) = prior {
                    if prev.kind == kind && prev.layout == table.layout && table.contains_all_sectors(&prev.sectors) {
                        entry.snapshot = Some(prev);
                        entry.staged = None;
                        entry.incompatible = None;
                    } else {
                        let msg = format!("Saved data for {id} uses a different partition layout, so it was skipped and kept unchanged. Erase saved data to save with the new layout.");
                        entry.staged = Some(prev);
                        entry.snapshot = None;
                        entry.incompatible = Some(msg.clone());
                        notice = Some(json!({ "t": "flash", "id": id, "incompatible": msg, "gen": told.unwrap_or(entry.gen) }));
                    }
                } else {
                    entry.incompatible = None;
                }
                entry.table = Some(table);
            }
            Err(err) => {
                let msg = format!("Could not read partition table for {id} ({err}). Saved data was kept unchanged.");
                if let Some(prev) = prior { entry.staged = Some(prev); }
                entry.snapshot = None;
                entry.table = None;
                entry.incompatible = Some(msg.clone());
                notice = Some(json!({ "t": "flash", "id": id, "incompatible": msg, "gen": told.unwrap_or(entry.gen) }));
            }
        }
        if let Some(n) = notice { self.news.push(n); }
        self.start(id)
    }
    /// The reset button. What the firmware has written to its flash/EEPROM stays.
    pub fn reset(&mut self, id: &str) -> Result<(), String> {
        let mut f = self.fabric.borrow_mut();
        if let Some(board) = f.lx106(id) { board.restart(self.now); f.resample(); return Ok(()); }
        if let Some(board) = f.avr(id) { board.restart(self.now); f.resample(); return Ok(()); }
        drop(f);
        self.stop(id, true);
        self.start(id)
    }
    pub fn load_esp8266(&mut self, id: &str, kind: &str, program: crate::esp8266::Program) -> Result<(), String> {
        self.fabric.borrow_mut().load_esp8266(id, kind, program)
    }
    pub fn register_esp8266_ota(&mut self, id: &str, bin: &[u8], program: crate::esp8266::Program) -> Result<(), String> {
        self.fabric.borrow_mut().lx106(id).ok_or("No such ESP8266 board.")?.register_ota(bin, program.into());
        Ok(())
    }
    /// Lets every board on the bench start this build when a sketch writes it into its flash as an update.
    pub fn share_esp8266_build(&mut self, id: &str, bin: &[u8]) {
        let mut f = self.fabric.borrow_mut();
        if let Some(program) = f.lx106(id).and_then(|b| b.program()) { for (b, _) in f.lx106_boards() { b.register_ota(bin, program.clone()); } }
    }
    pub fn inspect_esp8266(&self, id: &str) -> Option<Value> {
        self.fabric.borrow_mut().lx106(id)?.look(self.now)
    }
    pub fn load_avr_hex(&mut self, id: &str, kind: Option<&str>, hex: &str) -> Result<(), String> {
        self.fabric.borrow_mut().load_avr_hex(id, kind, hex)
    }
    pub fn inspect_avr(&self, id: &str) -> Option<Value> {
        self.fabric.borrow_mut().inspect_avr(id)
    }

    /// What sketches have written to the flash/EEPROM of ESP8266, AVR, and ESP32 boards since the last call,
    /// for the project to keep. ESP8266 keeps the legacy plain sector map; ESP32 uses the tagged
    /// `{kind, layout, sectors}` object; AVR uses `{kind, eeprom, flash?}`. Overflow is reported instead of truncating.
    pub fn flash_changes(&mut self, all: bool) -> Vec<Value> { self.collect_flash(all, None) }
    fn collect_flash(&mut self, all: bool, only: Option<&HashSet<String>>) -> Vec<Value> {
        let mut out = Vec::new();
        let wanted = |id: &String| only.is_none_or(|o| o.contains(id));
        for (b, spec) in self.fabric.borrow_mut().lx106_boards() {
            let version = b.flash_version();
            if !wanted(&spec.id) { continue; }
            let told = self.tokens.get(&spec.id).copied();
            if self.refused.contains(&spec.id) || (!all && self.stored.get(&spec.id).copied().unwrap_or(0) == version) { continue; }
            self.stored.insert(spec.id.clone(), version);
            let gen = self.flash_gen.get(&spec.id).copied().unwrap_or(0);
            let sectors = b.export_flash();
            let bytes: usize = sectors.iter().map(|(_, s)| s.len()).sum();
            if bytes > FLASH_IN_PROJECT { out.push(json!({ "id": spec.id, "skipped": bytes, "gen": told.unwrap_or(gen) })); continue; }
            let data: serde_json::Map<String, Value> = sectors.iter().map(|(n, s)| (n.to_string(), json!(base64(s)))).collect();
            out.push(json!({ "id": spec.id, "data": data, "gen": told.unwrap_or(gen) }));
        }
        for (b, spec) in self.fabric.borrow_mut().avr_boards() {
            if !wanted(&spec.id) { continue; }
            let told = self.tokens.get(&spec.id).copied();
            let snap = b.export_persistent();
            let version = b.persist_version;
            if self.refused.contains(&spec.id) || (!all && self.stored.get(&spec.id).copied().unwrap_or(0) == version) { continue; }
            if snap.is_empty() && !all && !self.stored.contains_key(&spec.id) { continue; }
            self.stored.insert(spec.id.clone(), version);
            let gen = self.flash_gen.get(&spec.id).copied().unwrap_or(0);
            let bytes = snap.decoded_bytes();
            if bytes > FLASH_IN_PROJECT { out.push(json!({ "id": spec.id, "skipped": bytes, "gen": told.unwrap_or(gen) })); continue; }
            let data = if snap.is_empty() { Value::Null } else { snap.to_json() };
            out.push(json!({ "id": spec.id, "data": data, "gen": told.unwrap_or(gen) }));
        }
        let running: Vec<String> = self.boards.iter().map(|b| b.id.clone()).collect();
        for id in running { self.snapshot_esp(&id); }
        let mut esp_ids: Vec<String> = self.esp_data.keys()
            .filter(|id| wanted(id) && !self.refused.contains(*id) && self.part_kinds.get(*id).is_some_and(|k| persistent::is_esp_kind(k)))
            .cloned().collect();
        esp_ids.sort();
        for id in esp_ids {
            let Some(entry) = self.esp_data.get(&id) else { continue };
            let told = self.tokens.get(&id).copied();
            if let Some(msg) = &entry.incompatible {
                if all { out.push(json!({ "id": id, "incompatible": msg, "gen": told.unwrap_or(entry.gen) })); }
                continue;
            }
            if !all && self.stored.get(&id).copied().unwrap_or(0) == entry.version { continue; }
            match &entry.snapshot {
                Some(snap) => {
                    self.stored.insert(id.clone(), entry.version);
                    let bytes = snap.decoded_bytes();
                    if bytes > FLASH_IN_PROJECT {
                        out.push(json!({ "id": id, "skipped": bytes, "gen": told.unwrap_or(entry.gen) }));
                    } else if snap.sectors.is_empty() {
                        out.push(json!({ "id": id, "data": Value::Null, "gen": told.unwrap_or(entry.gen) }));
                    } else {
                        out.push(json!({ "id": id, "data": snap.to_json(), "gen": told.unwrap_or(entry.gen) }));
                    }
                }
                None if entry.staged.is_none() && entry.version > 0 => {
                    self.stored.insert(id.clone(), entry.version);
                    out.push(json!({ "id": id, "data": Value::Null, "gen": told.unwrap_or(entry.gen) }));
                }
                None => {}
            }
        }
        out
    }

    /// Whether an AVR board or an ESP8266 with this name runs firmware now.
    fn running_here(&self, id: &str) -> bool {
        let mut f = self.fabric.borrow_mut();
        f.lx106(id).is_some() || f.avr(id).is_some()
    }
    /// Whether the scene has a part with this name.
    pub fn has_part(&self, id: &str) -> bool { self.part_kinds.contains_key(id) }
    /// Whether an ESP32 family board holds a program.
    pub fn has_firmware(&self, id: &str) -> bool { self.flash.contains_key(id) }

    /// Forgets the program and the saved data of a board. Only its generation stays, so that
    /// messages about the old one are not mistaken for news of the next.
    fn forget_board(&mut self, id: &str) {
        self.stop(id, false);
        self.flash.remove(id);
        let gen = self.esp_data.remove(id).map_or(0, |e| e.gen);
        self.stored.remove(id);
        self.refused.remove(id);
        self.tokens.remove(id);
        self.born.remove(id);
        let kept = self.flash_gen.entry(id.into()).or_insert(0);
        *kept = (*kept).max(gen) + 1;
    }

    /// The number the page gave this board when it came onto the bench or was started afresh.
    pub fn born(&self, id: &str) -> Option<u64> { self.born.get(id).copied() }
    pub fn set_born(&mut self, id: &str, number: u64) { if self.has_part(id) { self.born.insert(id.into(), number); } }

    /// `restore_flash` for a page that numbers its requests: everything reported from here on
    /// carries exactly `gen`, so that a page can tell for which board, and since which request,
    /// a report holds. `fresh` also takes the program off the board, as on a new one, so
    /// that the data waits for whatever is uploaded next.
    pub fn restore_flash_at(&mut self, id: &str, data: &Value, gen: Option<u64>, fresh: bool) {
        let kind = self.part_kinds.get(id).cloned().unwrap_or_default();
        if fresh {
            if persistent::is_esp_kind(&kind) { self.forget_board(id); }
            let mut f = self.fabric.borrow_mut();
            if let Some(b) = f.lx106(id) { b.unload(self.now); }
            if let Some(b) = f.avr(id) { b.unload(self.now); }
            f.resample();
        }
        if let Some(gen) = gen.filter(|_| self.has_part(id)) { self.tokens.insert(id.into(), gen); }
        if let Some(before) = gen.map(|g| g.saturating_sub(1)) {
            let now = self.flash_gen.entry(id.into()).or_insert(0);
            *now = (*now).max(before);
            if persistent::is_esp_kind(&kind) {
                let e = self.esp_data.entry(id.into()).or_insert_with(|| persistent::BoardData::new(&kind));
                e.gen = e.gen.max(*now);
            }
        }
        self.restore_flash(id, data);
    }

    pub fn flash_incompatible(&self, id: &str) -> Option<&str> {
        self.esp_data.get(id)?.incompatible.as_deref()
    }

    /// Puts back what `flash_changes` gave the project. Null erases the chip's saved data.
    /// Invalid payloads are rejected visibly without disturbing any existing snapshot.
    pub fn restore_flash(&mut self, id: &str, data: &Value) {
        if let Err(err) = self.try_restore_flash(id, data) {
            let gen = match self.esp_data.get_mut(id) {
                Some(e) => { e.gen += 1; e.gen }
                None => { let g = self.flash_gen.entry(id.into()).or_insert(0); *g += 1; *g }
            };
            if self.has_part(id) { self.refused.insert(id.into()); }
            let told = self.tokens.get(id).copied();
            self.news.push(json!({ "t": "flash", "id": id, "rejected": err, "gen": told.unwrap_or(gen) }));
        }
    }

    pub fn try_restore_flash(&mut self, id: &str, data: &Value) -> Result<(), String> {
        self.restore(id, data)?;
        self.refused.remove(id);
        Ok(())
    }
    fn restore(&mut self, id: &str, data: &Value) -> Result<(), String> {
        let Some(kind) = self.part_kinds.get(id).cloned() else {
            return Err(format!("Cannot restore saved data: board '{id}' is not in the scene."));
        };
        if persistent::is_lx106_kind(&kind) {
            let sectors = if data.is_null() { Vec::new() } else { persistent::validate_lx106_map(data)? };
            let incoming: usize = sectors.iter().map(|(_, s)| s.len()).sum();
            let total = self.total_saved_flash_bytes(id).saturating_add(incoming);
            if total > persistent::MAX_TOTAL_FLASH_BYTES {
                return Err(format!("Combined saved flash data exceeds {} KB.", persistent::MAX_TOTAL_FLASH_BYTES / 1024));
            }
            let mut fabric = self.fabric.borrow_mut();
            let Some(b) = fabric.lx106(id) else {
                return Err(format!("ESP8266 board '{id}' is not ready for saved data."));
            };
            b.import_flash(sectors);
            self.stored.insert(id.into(), b.flash_version());
            let gen = self.flash_gen.entry(id.into()).or_insert(0);
            *gen += 1;
            return Ok(());
        }
        if persistent::is_avr_kind(&kind) {
            let snap = if data.is_null() { None } else { Some(persistent::validate_avr_snapshot(data, Some(&kind))?) };
            let incoming = snap.as_ref().map_or(0, persistent::AvrSnapshot::decoded_bytes);
            let total = self.total_saved_flash_bytes(id).saturating_add(incoming);
            if total > persistent::MAX_TOTAL_FLASH_BYTES {
                return Err(format!("Combined saved flash data exceeds {} KB.", persistent::MAX_TOTAL_FLASH_BYTES / 1024));
            }
            let mut fabric = self.fabric.borrow_mut();
            let Some(b) = fabric.avr(id) else {
                return Err(format!("AVR board '{id}' is not ready for saved data."));
            };
            b.import_persistent(snap, self.now);
            self.stored.insert(id.into(), b.persist_version);
            let gen = self.flash_gen.entry(id.into()).or_insert(0);
            *gen += 1;
            return Ok(());
        }
        if persistent::is_esp_kind(&kind) {
            if data.is_null() {
                let entry = self.esp_data.entry(id.into()).or_insert_with(|| persistent::BoardData::new(&kind));
                entry.kind = kind.clone();
                entry.snapshot = None;
                entry.staged = None;
                entry.incompatible = None;
                entry.version += 1;
                entry.gen += 1;
                self.stored.insert(id.into(), entry.version);
                if self.boards.iter().any(|b| b.id == id) {
                    self.stop(id, false);
                    self.start(id)?;
                }
                return Ok(());
            }
            let snap = persistent::validate_esp_snapshot(data, Some(&kind))?;
            let total = self.total_saved_flash_bytes(id).saturating_add(snap.decoded_bytes());
            if total > persistent::MAX_TOTAL_FLASH_BYTES {
                return Err(format!("Combined saved flash data exceeds {} KB.", persistent::MAX_TOTAL_FLASH_BYTES / 1024));
            }
            let told = self.tokens.get(id).copied();
            let mut restart = false;
            let mut notice = None;
            {
                let entry = self.esp_data.entry(id.into()).or_insert_with(|| persistent::BoardData::new(&kind));
                entry.kind = kind.clone();
                if self.flash.contains_key(id) {
                    if let Some(table) = &entry.table {
                        if snap.layout == table.layout {
                            if !table.contains_all_sectors(&snap.sectors) {
                                return Err("Saved data contains a sector outside the allowed data partitions.".into());
                            }
                            entry.snapshot = Some(snap);
                            entry.staged = None;
                            entry.incompatible = None;
                            entry.version += 1;
                            entry.gen += 1;
                            self.stored.insert(id.into(), entry.version);
                            restart = self.boards.iter().any(|b| b.id == id);
                        } else if entry.snapshot.is_none() {
                            let msg = format!("Saved data for {id} uses a different partition layout, so it was skipped and kept unchanged. Erase saved data to save with the new layout.");
                            entry.staged = Some(snap);
                            entry.incompatible = Some(msg.clone());
                            entry.gen += 1;
                            notice = Some(json!({ "t": "flash", "id": id, "incompatible": msg, "gen": told.unwrap_or(entry.gen) }));
                        } else {
                            return Err("Saved data uses a different partition layout than the active board.".into());
                        }
                    } else {
                        let msg = format!("Saved data for {id} was kept unchanged because the loaded firmware has no valid partition table.");
                        entry.staged = Some(snap);
                        entry.snapshot = None;
                        entry.incompatible = Some(msg.clone());
                        entry.gen += 1;
                        notice = Some(json!({ "t": "flash", "id": id, "incompatible": msg, "gen": told.unwrap_or(entry.gen) }));
                    }
                } else {
                    entry.staged = Some(snap);
                    entry.snapshot = None;
                    entry.incompatible = None;
                    entry.gen += 1;
                    self.stored.insert(id.into(), entry.version);
                }
            }
            if let Some(n) = notice { self.news.push(n); }
            if restart {
                self.stop(id, false);
                self.start(id)?;
            }
            return Ok(());
        }
        Err(format!("Board kind '{kind}' does not support saved flash data."))
    }

    fn total_saved_flash_bytes(&self, skip_id: &str) -> usize {
        let mut total = 0usize;
        for (id, entry) in &self.esp_data {
            if id == skip_id { continue; }
            if let Some(s) = entry.snapshot.as_ref().or(entry.staged.as_ref()) {
                total = total.saturating_add(s.decoded_bytes());
            }
        }
        for (b, spec) in self.fabric.borrow_mut().lx106_boards() {
            if spec.id == skip_id { continue; }
            total = total.saturating_add(b.export_flash().iter().map(|(_, s)| s.len()).sum::<usize>());
        }
        for (b, spec) in self.fabric.borrow_mut().avr_boards() {
            if spec.id == skip_id { continue; }
            total = total.saturating_add(b.export_persistent().decoded_bytes());
        }
        total
    }

    fn snapshot_esp(&mut self, id: &str) {
        let Some(b) = self.boards.iter().find(|b| b.id == id) else { return };
        let Some(baseline) = self.flash.get(id) else { return };
        let Some(entry) = self.esp_data.get_mut(id) else { return };
        if entry.incompatible.is_some() { return; }
        let Some(table) = &entry.table else { return };
        if let Ok(snap) = table.diff(&baseline.flash, |off, len| b.m.read_flash(off, len)) {
            if snap.sectors.is_empty() && entry.snapshot.is_none() { return; }
            if entry.snapshot.as_ref() != Some(&snap) {
                entry.snapshot = Some(snap);
                entry.version += 1;
            }
        }
    }

    fn stop(&mut self, id: &str, keep_flash: bool) {
        if keep_flash { self.snapshot_esp(id); }
        let Some(i) = self.boards.iter().position(|b| b.id == id) else { return };
        self.boards.remove(i);
        if let Some(chip) = self.chip(id) { self.fabric.borrow_mut().run_chip(chip, None); }
    }
    fn start(&mut self, id: &str) -> Result<(), String> {
        let (Some(chip), Some(image)) = (self.chip(id), self.flash.get(id)) else { return Ok(()) };
        if !self.fabric.borrow().powered(chip) { return Ok(()); }
        let boot_fw = match self.esp_data.get(id).filter(|e| e.incompatible.is_none()) {
            Some(entry) => match (&entry.table, &entry.snapshot) {
                (Some(table), Some(snap)) => Some(Firmware {
                    flash: table.apply_to_image(&image.flash, snap)?,
                    elf: image.elf.clone(),
                }),
                _ => None,
            },
            None => None,
        };
        let kind_str = self.part_kinds.get(id).filter(|k| persistent::is_esp_kind(k)).cloned().unwrap_or_else(|| "esp32".into());
        let kind = EspKind::from_kind(&kind_str).ok_or_else(|| format!("Unsupported ESP board kind: {kind_str}"))?;
        let mut b = Board::new_kind(id, kind, self.roms.for_kind(kind), boot_fw.as_ref().unwrap_or(image))?;
        self.fabric.borrow_mut().run_chip(chip, Some((self.now, b.bench_cycles())));
        b.m.set_board(Box::new(LabBoard::new(self.fabric.clone(), chip)));
        connect(&self.fabric, &mut b);
        b.m.set_strap(self.fabric.borrow().strap(chip));
        self.boards.push(b);
        self.join_network(self.boards.len() - 1)
    }
    fn chip(&self, id: &str) -> Option<usize> { self.fabric.borrow().chip(id) }

    pub fn touch(&mut self, id: &str, value: &Value) { self.fabric.borrow_mut().touch(id, value); }
    pub fn sense(&mut self, id: &str, value: &Value) { self.fabric.borrow_mut().sense(id, value); }
    pub fn serial(&mut self, id: &str, bytes: &[u8]) {
        if let Some(b) = self.boards.iter_mut().find(|b| b.id == id) { b.send_serial(bytes); return; }
        let mut f = self.fabric.borrow_mut();
        if let Some(b) = f.lx106(id) { b.serial(bytes); return; }
        if let Some(b) = f.avr(id) { b.serial_input(bytes, self.now); }
    }

    pub fn step_ms(&mut self) -> Result<(), String> {
        let end = self.now + MS;
        while self.now < end {
            let to = self.now + SLICE;
            self.fabric.borrow_mut().clock_chips(self.now, to);
            for b in &mut self.boards {
                let start = self.fabric.borrow().started(&b.id);
                b.run_to(to - start);
            }
            self.fabric.borrow_mut().run_avrs(self.now, to);
            self.fabric.borrow_mut().advance(to, None);
            self.fabric.borrow_mut().hear_out(to);
            self.air(to);
            self.now = to;
        }
        for b in &self.boards {
            let Some(chip) = self.chip(&b.id) else { continue };
            let mut pwm = [None; CHIP_PINS];
            for pin in self.fabric.borrow().signal_pins(chip) { pwm[usize::from(pin)] = b.m.pwm_output(pin).filter(|(hz, _)| *hz > 0.0).map(|(hz, duty)| (hz, f64::from(duty) / 65535.0)); }
            let mut f = self.fabric.borrow_mut();
            f.set_pwm(chip, pwm, b.radio());
            f.set_ears(chip, (0..3).filter_map(|port| b.m.uart_route(port)).filter_map(|r| Some((r.rx_pin?, r.baud?))));
            f.set_sleep(chip, b.m.sleep());
        }
        if self.router.is_some() { self.switch(); } else { self.join_esp8266(); }
        {
            let fabric = self.fabric.borrow();
            self.ble.poll(&mut self.boards, &self.laptops, &fabric, &mut self.noise, self.now / US, &mut self.news);
        }
        for (l, pose) in &mut self.laptops {
            l.router_signal = reception(pose, &self.router_pose);
            l.step(self.now / US);
            for mut e in l.events.drain(..) { e["t"] = json!("lan"); e["id"] = json!(l.id); e["at"] = json!(self.now / MS); self.news.push(e); }
        }
        if self.now / MS % 100 == 0 { self.meet_devices(); }
        let mut lan = self.lan.borrow_mut();
        lan.now_ms = self.now / MS;
        if let Some(props) = lan.take_changes().filter(|_| self.router.is_some()) { self.news.push(json!({ "t": "props", "id": self.router_id, "props": props })); }
        drop(lan);
        let events = self.fabric.borrow_mut().tick(self.now);
        for (id, power) in events {
            match power { Power::Off => self.stop(&id, true), Power::On => self.start(&id)? }
        }
        Ok(())
    }

    /// Carries the frames sent in the slice that ended at `to` to every board in range that
    /// listens on the same channel. The board a frame is addressed to answers with an
    /// acknowledgement; without one the sender's own driver tries again.
    fn air(&mut self, to: u64) {
        let mut fabric=self.fabric.borrow_mut();
        let mut air=Vec::new();
        for (from,b) in self.boards.iter_mut().enumerate() {
            let frames=b.m.wifi_link_mut().take_peer_frames();
            let air_frames=b.m.wifi_link_mut().take_air_frames();
            if frames.is_empty() && air_frames.is_empty(){continue;}
            let Some(index)=fabric.chip(&b.id) else {continue};
            let (pose, power, loss) = (fabric.pose(index).clone(), fabric.chip_num(index,"tx_dbm"), fabric.chip_num(index,"antenna_loss_db"));
            let ch = b.channel();
            let ht_center = b.m.wifi_link().ap_ht_center(b.chip_us());
            for (queue,frame) in frames {
                air.push(Transmission {
                    source:b.id.clone(),port:Some((from,queue)),air:false,channel:ch,ht_center:None,pose:pose.clone(),
                    power,loss,arrives:to-SLICE+airtime_us(frame.len())*US,frame,
                });
            }
            for frame in air_frames {
                let is_data = frame.first().is_some_and(|x| (x >> 2) & 3 == 2);
                let air_us = if is_data { (20 + (frame.len() as u64 + 4) / 3).min(520) } else { airtime_us(frame.len()).min(600) };
                let channel = ch.or_else(|| esp_soc::wifi::parse_beacon(&frame).map(|x| x.channel));
                air.push(Transmission {
                    source:b.id.clone(),port:None,air:true,channel,ht_center,pose:pose.clone(),
                    power,loss,arrives:to-SLICE+air_us*US,frame,
                });
            }
        }
        fabric.take_lx106_frames(to,&mut air);
        fabric.take_lx106_air_frames(to,&mut air);
        for (l, pose) in &mut self.laptops {
            for (ch, frame) in l.take_air_frames() {
                let is_data = frame.first().is_some_and(|x| (x >> 2) & 3 == 2);
                let air_us = if is_data { (20 + (frame.len() as u64 + 4) / 3).min(520) } else { airtime_us(frame.len()).min(600) };
                air.push(Transmission {
                    source: l.id.clone(), port: None, air: true, channel: Some(ch), ht_center: None, pose: pose.clone(),
                    power: ROUTER_DBM, loss: ANTENNA_LOSS, arrives: to - SLICE + air_us * US, frame,
                });
            }
        }
        if air.is_empty(){return;}
        for tx in air {
            self.frames+=1;
            if tx.air {
                for b in self.boards.iter_mut().filter(|b| b.id!=tx.source && b.radio()) {
                    let bch = b.channel();
                    let bht = b.m.wifi_link().ap_ht_center(b.chip_us());
                    let to_b_ap = bht.is_some() && bht == tx.channel && tx.frame.get(4..10) == Some(&b.m.slot_mac(1)[..]);
                    if bch != tx.channel && !(tx.ht_center.is_some() && bch == tx.ht_center) && !to_b_ap { continue; }
                    let Some(k)=fabric.chip(&b.id) else {continue};
                    let Some(rssi)=tx.heard(fabric.pose(k),fabric.chip_num(k,"sensitivity_dbm"),
                        fabric.chip_num(k,"radio_loss_percent"),&mut self.noise) else {continue};
                    b.m.wifi_link_mut().push_peer_frame(PeerFrame{at_us:tx.arrives.saturating_sub(fabric.started(&b.id))/US,
                        frame:tx.frame.clone(),channel:tx.channel.unwrap_or(1),rssi});
                }
                fabric.receive_lx106_air(&tx,&mut self.noise);
                for (l, pose) in &mut self.laptops {
                    if l.id == tx.source || !l.on_air() { continue; }
                    if let Some(ch) = l.air_channel() { if Some(ch) != tx.channel { continue; } }
                    let Some(rssi) = tx.heard(pose, -98.0, 0.0, &mut self.noise) else { continue };
                    l.receive_air(tx.arrives / US, &tx.frame, tx.channel.unwrap_or(1), rssi);
                }
                continue;
            }
            let mut acked=tx.frame[4]&1!=0;
            for b in self.boards.iter_mut().filter(|b| b.id!=tx.source && b.radio() && b.channel()==tx.channel) {
                let Some(k)=fabric.chip(&b.id) else {continue};
                let Some(rssi)=tx.heard(fabric.pose(k),fabric.chip_num(k,"sensitivity_dbm"),
                    fabric.chip_num(k,"radio_loss_percent"),&mut self.noise) else {continue};
                acked|=(0..2).any(|n|b.m.slot_mac(n)==tx.frame[4..10]);
                b.m.wifi_link_mut().push_peer_frame(PeerFrame{at_us:tx.arrives.saturating_sub(fabric.started(&b.id))/US,
                    frame:tx.frame.clone(),channel:tx.channel.unwrap_or(1),rssi});
                b.m.refresh_air();
            }
            acked|=fabric.receive_lx106(&tx,&mut self.noise);
            let over=tx.arrives+(10+airtime_us(10))*US;
            if let Some((from,queue))=tx.port {
                let at_us=over.saturating_sub(fabric.started(&tx.source))/US;
                self.boards[from].m.wifi_link_mut().end_peer_tx(TxEnd{at_us,queue,acked});
                self.boards[from].m.refresh_air();
            } else if let Some(b)=fabric.lx106(&tx.source) {
                b.sent(over,tx.frame[4..10].try_into().unwrap(),acked);
            }
        }
        fabric.plan();
    }

    /// What the page draws: every part's live state and every board's pins.
    pub fn state(&mut self) -> Value {
        self.meet_devices();
        let mut fabric = self.fabric.borrow_mut();
        let mut parts = fabric.show();
        for b in &self.boards {
            let Some(o) = parts.get_mut(&b.id) else { continue };
            if let Some(f) = &b.fault { o["fault"] = json!(f); }
            if let Some(c) = b.channel() { o["channel"] = json!(c); }
            if let Some(ip) = b.address() { o["ip"] = json!(ip); o["web"] = json!(b.web); }
        }
        let ble = self.ble.list(&self.boards);
        for (l, _) in &self.laptops {
            if let (Some(o), Value::Object(s)) = (parts.get_mut(&l.id).and_then(Value::as_object_mut), l.show()) {
                o.extend(s);
                o.insert("ble".into(), ble.clone());
            }
        }
        if let Some(o) = parts.get_mut(&self.router_id).filter(|o| o.get("clients").is_some()) {
            let lan = self.lan.borrow();
            o["clients"] = json!(lan.devices.len());
            if self.router.is_some() { o["ip"] = json!(lan::dotted(lan::ROUTER)); o["devices"] = lan.devices.iter().map(Device::json).collect(); }
        }
        json!({ "t": "state", "ms": self.now_ms(), "frames": self.frames, "parts": parts, "warnings": fabric.warnings().collect::<Vec<_>>() })
    }
}

impl Bench {
    /// What the scope's probes saw since the last call: `[probe, us, volts]`, or for a PWM signal
    /// `[probe, us, hz, [[end of a stretch of the period, volts], ...]]`.
    pub fn seen(&mut self) -> Value {
        let seen = std::mem::take(&mut self.fabric.borrow_mut().seen);
        seen.into_iter().map(|Seen { t, probe, signal }| {
            let us = t as f64 / US as f64;
            match signal { Signal::Volts(v) => json!([probe, us, v]), Signal::Pwm { hz, phases } => json!([probe, us, hz, phases]) }
        }).collect()
    }
    /// Runs one instruction on one board. Its clock is then a little ahead, and it waits for the
    /// others at the next step.
    pub fn step_instruction(&mut self, id: &str) {
        if let Some(b) = self.boards.iter_mut().find(|b| b.id == id) { b.step(); return; }
        let mut f = self.fabric.borrow_mut();
        if let Some(b) = f.lx106(id) { b.step(self.now); f.resample(); return; }
        f.step_avr(id);
    }
}

/// The router's signal where something stands, in dBm.
fn reception(pose: &Value, router: &Value) -> i8 { signal(pose, router, ROUTER_DBM, ANTENNA_LOSS).round().clamp(-100.0, -10.0) as i8 }

/// Attaches the board to what it is wired to now.
fn connect(fabric: &Rc<RefCell<Fabric>>, b: &mut Board) {
    let chip = fabric.borrow().chip(&b.id);
    if let Some(chip) = chip { b.m.set_adc_noise((fabric.borrow().chip_num(chip, "adc_noise_mv") / 1000.0) as f32); }
    b.m.clear_i2c();
    b.m.attach_board_devices();
}
