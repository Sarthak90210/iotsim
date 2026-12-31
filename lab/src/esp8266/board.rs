//! NodeMCU and D1 mini share GPIO numbering. The board participates in the
//! same electrical solves and timed edge queue as the other bench parts.
use super::peripherals::Event;
use super::keep::{reason, Keep};
use super::{Machine, Program, US};
use crate::circuit::{Circuit, Solution};
use crate::parts::{Cx, Drive, How, ManualBoard, Part, Say};
use esp_soc::net::VirtualNet;
use esp_soc::wifi::ApConfig;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

pub(crate) const PINS: [(&str, usize); 11] = [
    ("D0", 16),
    ("D1", 5),
    ("D2", 4),
    ("D3", 0),
    ("D4", 2),
    ("D5", 14),
    ("D6", 12),
    ("D7", 13),
    ("D8", 15),
    ("RX", 3),
    ("TX", 1),
];

#[derive(Default)]
pub struct Board {
    manual: ManualBoard,
    mac: [u8; 6],
    taps: Vec<super::Connection>,
    flash: Option<Arc<Program>>,
    ota: Arc<HashMap<[u8; 32], Arc<Program>>>,
    ota_order: VecDeque<[u8; 32]>,
    machine: Option<Machine>,
    /// the chip has its supply and is enabled, whether or not reset holds it
    supplied: bool,
    powered: bool,
    boot_mode: Option<u8>,
    last_straps: Option<u8>,
    keep: Keep,
    /// what a machine that is gone had still printed
    printed: Vec<u8>,
    pub(crate) ap: Option<ApConfig>,
    /// this board's own way into the router's network, and its page's port
    pub(crate) net: Option<VirtualNet>,
    pub(crate) web: Option<u16>,
    /// the address the router leases to this board
    pub(crate) lease: [u8; 4],
    firmware: bool,
    pressed: bool,
    flash_pressed: bool,
    pub(crate) pending_upload: Option<u64>,
}

impl Board {
    pub(crate) fn upload(&mut self, program: Program, now: u64) -> Result<(), String> {
        if !self.firmware {
            return Err("Enable firmware mode on this ESP8266 first.".into());
        }
        self.halt(reason::EXTERNAL);
        self.keep.flash.program(&program.initial.spi_image);
        self.flash = Some(Arc::new(program));
        self.reset(now, reason::EXTERNAL);
        Ok(())
    }
    /// Registers a compiled `.bin` + `Program` so `eboot` can boot into it after `Update.write()`.
    pub(crate) fn register_ota(&mut self, bin: &[u8], program: Arc<Program>) {
        let key = super::ota::image_key(bin);
        let known = Arc::make_mut(&mut self.ota);
        if known.insert(key, program).is_none() { self.ota_order.push_back(key); }
        // only the oldest build is given up, so a sketch can still start the ones made after it
        if known.len() > 32 { if let Some(old) = self.ota_order.pop_front() { known.remove(&old); } }
        if let Some(m) = &mut self.machine {
            m.ota = self.ota.clone();
        }
    }
    /// Takes the program off the board. What the sketch saved stays.
    pub(crate) fn unload(&mut self, now: u64) {
        self.halt(reason::EXTERNAL);
        self.flash = None;
        self.reset(now, reason::EXTERNAL);
    }
    pub(crate) fn program(&self) -> Option<Arc<Program>> { self.flash.clone() }
    /// Datasheet typical supply current in mA for the chip's current mode.
    pub(crate) fn supply_ma(&self) -> f64 {
        if !self.supplied {
            return 0.0;
        }
        if !self.powered {
            return 0.05;
        }
        let Some(m) = &self.machine else {
            return if self.boot_mode.unwrap_or(3) != 3 { 15.0 } else { 0.05 };
        };
        if m.asleep() {
            return 0.02;
        }
        if m.station.fpm_sleeping {
            return match m.station.forced_sleep_type() {
                1 => 0.9,
                2 => 15.0,
                _ => 15.0,
            };
        }
        if m.radio.mode == 0 { 15.0 } else { 70.0 }
    }
    fn with_keep<T>(&mut self, f: impl FnOnce(&mut Keep) -> T) -> T {
        f(self.machine.as_mut().map_or(&mut self.keep, |m| &mut m.mem.keep))
    }
    /// The reset button of the page.
    pub(crate) fn restart(&mut self, now: u64) {
        if let Some(s) = self.last_straps {
            self.boot_mode = Some(s);
        }
        self.reset(now, reason::EXTERNAL);
    }
    fn halt(&mut self, why: u32) {
        if let Some(mut m) = self.machine.take() {
            self.flash = Some(m.program.clone());
            self.printed.append(&mut m.mem.tx);
            self.keep = m.into_keep(why);
        }
        if let Some(nat) = self.net.as_mut().and_then(|n| n.nat.as_mut()) {
            nat.abort_all();
        }
    }
    fn reset(&mut self, now: u64, why: u32) {
        self.halt(why);
        // After a loss of power the chip knows better than whoever let go of the reset pin.
        let why = self.keep.reason;
        if self.powered && self.firmware && why != reason::POWER_ON {
            if let Some(cur) = self.flash.clone() {
                match super::ota::apply_eboot(&mut self.keep.rtc, &self.keep.flash, &cur.initial.spi_image, &self.ota) {
                    super::ota::ApplyResult::None => {}
                    super::ota::ApplyResult::Updated(prog, _) => {
                        self.keep.flash.program(&prog.initial.spi_image);
                        self.flash = Some(prog);
                        self.printed.extend_from_slice(b"@cp:0\nld\n");
                    }
                    super::ota::ApplyResult::Failed(msg) => {
                        self.printed.extend_from_slice(msg.as_bytes());
                    }
                }
            }
        }
        let mode = self.boot_mode.unwrap_or(3);
        if self.powered && self.firmware && mode != 3 {
            let rst = if why == reason::POWER_ON { 1 } else { 2 };
            let line = format!("ets Jan  8 2013,rst cause:{rst}, boot mode:({mode},6)\r\n");
            self.printed.extend_from_slice(line.as_bytes());
            self.machine = None;
            self.keep.reason = reason::EXTERNAL;
            return;
        }
        self.machine = self
            .flash
            .as_ref()
            .filter(|_| self.powered && self.firmware)
            .map(|f| {
                let keep = std::mem::take(&mut self.keep);
                let mut machine = Machine::new(f.clone(), self.ota.clone(), now, self.mac, keep, mode);
                machine.wire.taps = self.taps.clone();
                machine.station.ap = self.ap.clone();
                machine
            });
    }
    pub(crate) fn set_taps(&mut self, taps: Vec<super::Connection>) {
        if let Some(m) = &mut self.machine {
            m.wire.taps = taps.clone();
        }
        self.taps = taps;
    }
    pub(crate) fn take_packets(&mut self, until: u64) -> Vec<super::Packet> {
        let Some(m) = &mut self.machine else {
            return vec![];
        };
        if !m.radio.on() || m.fault.is_some() {
            m.radio.out.clear();
            return vec![];
        }
        let n = m.radio.out.partition_point(|p| p.at <= until);
        m.radio.out.drain(..n).collect()
    }
    pub(crate) fn take_air_packets(&mut self, until: u64) -> Vec<super::Packet> {
        let Some(m) = &mut self.machine else {
            return vec![];
        };
        if m.radio.mode == 0 || m.fault.is_some() {
            m.radio.air_out.clear();
            return vec![];
        }
        let n = m.radio.air_out.partition_point(|p| p.at <= until);
        m.radio.air_out.drain(..n).collect()
    }
    pub(crate) fn air_channel(&self) -> Option<u8> {
        let m = self.machine.as_ref()?;
        (m.radio.mode != 0 && m.fault.is_none()).then_some(m.station.channel().unwrap_or(m.radio.channel))
    }
    pub(crate) fn scanning_all(&self) -> bool {
        self.machine.as_ref().is_some_and(|m| m.radio.mode & 1 != 0 && m.fault.is_none() && m.station.scanning_all())
    }
    pub(crate) fn receive_air(&mut self, t: u64, frame: &[u8], rssi: i8, channel: u8) {
        if let Some(m) = &mut self.machine {
            if m.fault.is_none() {
                m.air_receive(t, frame, rssi, channel);
            }
        }
    }
    pub(crate) fn channel(&self) -> Option<u8> {
        let m = self.machine.as_ref()?;
        (m.radio.on() && m.fault.is_none()).then_some(m.radio.channel)
    }
    pub(crate) fn receive(&mut self, t: u64, frame: &[u8], rssi: i8) -> bool {
        self.machine
            .as_mut()
            .is_some_and(|m| m.receive(t, frame, rssi))
    }
    pub(crate) fn sent(&mut self, t: u64, dest: [u8; 6], ok: bool) {
        if let Some(m) = &mut self.machine {
            if m.radio.sent_cb != 0 {
                m.callbacks.push(t, Event::Sent(dest, ok));
            }
        }
    }
    pub(crate) fn serial(&mut self, bytes: &[u8]) {
        if let Some(m) = self.machine.as_mut().filter(|m| m.usb_hears()) {
            m.mem.rx.extend(
                bytes
                    .iter()
                    .copied()
                    .take(4096usize.saturating_sub(m.mem.rx.len())),
            );
        }
    }
    /// A byte that another board sends on the wire of a pin.
    pub(crate) fn wire_byte(&mut self, pin: &str, start: u64, baud: u32, byte: u8) {
        let Some((_, gpio)) = PINS.iter().find(|p| p.0 == pin) else { return };
        if let Some(m) = self.machine.as_mut().filter(|m| m.fault.is_none()) {
            m.wire_byte(*gpio as u8, start, baud, byte);
        }
    }
    /// The bytes that leave the UARTs about now, with the pin they leave on.
    pub(crate) fn take_sent(&mut self, now: u64) -> Vec<(u64, &'static str, u32, u8)> {
        let Some(m) = &mut self.machine else { return vec![] };
        let name = |gpio: u8| PINS.iter().find(|p| p.1 as u8 == gpio).map(|p| p.0);
        m.serial.leaving(now).into_iter().filter_map(|(t, gpio, baud, byte)| Some((t, name(gpio)?, baud, byte))).collect()
    }
    pub(crate) fn take_serial(&mut self) -> Vec<u8> {
        let mut out = std::mem::take(&mut self.printed);
        if let Some(m) = &mut self.machine {
            out.append(&mut m.mem.tx);
        }
        out
    }
    pub(crate) fn look(&mut self, now: u64) -> Option<Value> {
        self.machine.as_mut().map(|m| m.look(now))
    }
    /// Carries frames between the sketch's lwIP and the router's network.
    pub(crate) fn network(&mut self, now: u64, signal: i8) {
        let Some(net) = &mut self.net else { return };
        let Some(m) = &mut self.machine else {
            net.from_neighbours.clear();
            return;
        };
        m.station.signal = signal;
        if !m.station.associated() || m.station.on_peer_ap() {
            net.from_neighbours.clear();
            return;
        }
        // A sketch may choose an address of its own on the router's network.
        net.sta_ip = m
            .station
            .address()
            .filter(|ip| ip[..3] == net.gw_ip[..3] && ip[3] > 3)
            .unwrap_or(self.lease);
        let us = now / US;
        let mut back = Vec::new();
        for mut frame in std::mem::take(&mut m.station.tx) {
            frame.extend([0; 4]); // the slot of the 802.11 checksum
            back.extend(net.handle(&frame, us));
        }
        back.extend(net.poll(us));
        for frame in back {
            m.network_receive(now, frame);
        }
    }
    pub(crate) fn set_router(&mut self, now: u64, ap: Option<ApConfig>) {
        if let Some(m) = &mut self.machine {
            m.router_changed(now, ap.clone());
        }
        self.ap = ap;
    }
    /// Its address on the router's network, once it has joined.
    pub(crate) fn address(&self) -> Option<[u8; 4]> {
        self.machine.as_ref()?.station.address()
    }
    pub(crate) fn programmable(&self) -> bool {
        self.firmware
    }
    /// The contents of the flash chip that a sketch wrote, for the project.
    pub(crate) fn flash_version(&self) -> u64 {
        self.machine.as_ref().map_or(&self.keep, |m| &m.mem.keep).flash.version
    }
    pub(crate) fn export_flash(&self) -> Vec<(u16, Vec<u8>)> {
        let keep = self.machine.as_ref().map_or(&self.keep, |m| &m.mem.keep);
        keep.flash.export().map(|(n, s)| (n, s.to_vec())).collect()
    }
    pub(crate) fn import_flash(&mut self, sectors: Vec<(u16, Vec<u8>)>) {
        self.with_keep(|k| k.flash.import(sectors));
    }
    /// Whether the circuit has to be solved again after a run.
    pub(crate) fn felt(&mut self) -> bool {
        self.machine
            .as_mut()
            .is_none_or(|m| std::mem::take(&mut m.felt) || m.fault.is_some())
    }
    pub(crate) fn step(&mut self, now: u64) {
        if let Some(m) = &mut self.machine {
            m.run(now, true);
        }
    }
}
impl Part for Board {
    fn sample_board(&mut self, cx: &Cx, solved: &Solution) -> bool {
        if !self.firmware {
            return false;
        }
        let gnd = cx.net("GND");
        let volts = |pin: &str| {
            let net = cx.net(pin);
            if solved.joined(net, gnd) {
                solved.across(net, gnd)
            } else {
                0.
            }
        };
        let vdd = volts("3V3");
        let was_supplied = self.supplied;
        let supplied = vdd >= 2.5 && (cx.spec.kind != "nodemcu" || volts("EN") >= 1.8);
        let powered = supplied && volts("RST") >= 1.8 && !self.pressed;
        self.supplied = supplied;
        let high = |pin: &str| volts(pin) > vdd * 0.5;
        let straps = (u8::from(high("D8")) << 2) | (u8::from(high("D3")) << 1) | u8::from(high("D4"));
        self.last_straps = Some(straps);
        let switched = self.powered != powered;
        if switched {
            self.powered = powered;
            if powered {
                self.boot_mode = Some(straps);
            }
            self.reset(cx.now, reason::EXTERNAL);
        }
        // Reset keeps the RTC memory. Losing the supply does not.
        if was_supplied && !supplied {
            let seed = (cx.now / US) as u32 ^ u32::from_be_bytes(self.mac[2..].try_into().unwrap());
            self.with_keep(|k| k.power_lost(seed));
        }
        if let Some(m) = &mut self.machine {
            let g = &mut m.mem.gpio;
            let mut value = 0;
            for (pin, bit) in PINS {
                let v = volts(pin);
                let was = g.input & (1 << bit) != 0;
                if v > vdd * 0.7 || (was && v > vdd * 0.3) {
                    value |= 1 << bit;
                }
            }
            value = value & !m.serial.held | g.input & m.serial.held;
            let changed = g.input ^ value;
            m.callbacks.edges(cx.now, g.input, value);
            g.input = value;
            // The board's 220k / 100k divider precedes the chip's 1 V ADC.
            g.adc = (volts("A0") / 3.2 * 1023.).round().clamp(0., 1023.) as u32;
            if let Some(pin) = m.rx_pin().filter(|p| changed >> p & 1 != 0) {
                m.ear_hears(cx.now, value >> pin & 1 != 0);
            }
        }
        switched
    }
    fn lx106(&mut self) -> Option<&mut Board> {
        Some(self)
    }
    fn inner(&self) -> usize {
        self.manual.inner()
    }
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        self.manual.stamp(cx, c);
        self.firmware = cx.flag("firmware");
        if !self.firmware {
            self.flash = None;
            self.halt(reason::EXTERNAL);
            self.powered = false;
            self.supplied = false;
            self.keep.reason = reason::POWER_ON;
            self.pressed = false;
            self.flash_pressed = false;
            self.boot_mode = None;
            self.last_straps = None;
            self.pending_upload = None;
            return;
        }
        self.mac = crate::world::board_mac(&cx.spec.id, [0x18, 0xfe, 0x34]);
        let gnd = cx.net("GND");
        let vdd = cx.net("3V3");
        for pin in ["RST", "D3", "D4"] {
            c.resistor(cx.net(pin), vdd, 10_000.);
        }
        if cx.spec.kind == "nodemcu" {
            c.resistor(cx.net("EN"), vdd, 10_000.);
        }
        c.resistor(cx.net("D8"), gnd, 10_000.);
        c.resistor(cx.net("A0"), gnd, 320_000.);
        let ma = self.supply_ma();
        if ma > 0.0 {
            c.resistor(vdd, gnd, 3.3 / (ma / 1000.0));
        }
        if self.pressed {
            c.resistor(cx.net("RST"), gnd, 0.1);
        }
        if self.flash_pressed {
            c.resistor(cx.net("D3"), gnd, 0.1);
        }
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        let Some(m) = &self.machine else {
            return;
        };
        if m.fault.is_some() {
            return;
        }
        let g = &m.visible;
        // An idle UART holds its line high.
        let idle = [m.tx_pin(0), m.tx_pin(1)];
        for (pin, bit) in PINS {
            let mask = 1 << bit;
            if idle.contains(&Some(bit as u8)) {
                out.push(Drive { how: How::Gpio12ma, ..cx.drive(pin, "GND", 3.3, 25.) });
                continue;
            }
            let high = g.output & mask != 0;
            if g.enabled & mask != 0 && !(high && g.open_drain & mask != 0) {
                let (from, to) = if high { (pin, "GND") } else { ("GND", pin) };
                out.push(Drive {
                    how: How::Gpio12ma,
                    ..cx.drive(from, to, if high { 3.3 } else { 0. }, 25.)
                });
            } else if (g.pull_up | g.pull_down) & mask != 0 {
                // Connect the internal resistor to the actual rail. It must also be visible
                // to a second processor reading the same otherwise floating net.
                let rail = if g.pull_up & mask != 0 { "3V3" } else { "GND" };
                out.push(cx.joins(pin, rail, 30_000.));
            }
        }
    }
    fn due(&self) -> Option<u64> {
        self.machine.as_ref()?.due()
    }
    fn run(&mut self, _: &Cx, t: u64) {
        if let Some(m) = &mut self.machine {
            m.run(t, false);
        }
    }
    fn touch(&mut self, cx: &Cx, val: &Value) {
        if let Some(pressed) = val["FLASH"]
            .as_bool()
            .filter(|_| self.firmware && cx.spec.kind == "nodemcu")
        {
            self.flash_pressed = pressed;
            cx.rewired.set(true);
        }
        if let Some(pressed) = val["RST"].as_bool().filter(|_| self.firmware) {
            self.pressed = pressed;
            cx.rewired.set(true);
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        if let Some(m) = &self.machine {
            if let Some(fault) = &m.fault {
                say.warn(fault.clone());
            }
            if let Some(note) = m.station.note {
                say.warn(note.into());
            }
            if m.sleep.is_some_and(|s| s.missed) {
                say.warn("The sleep timer ended, but nothing woke the board. Wire D0 to RST.".into());
            }
            if cx.volts("A0", "GND") > 3.3 {
                say.warn("A0 is above the board ADC input range.".into());
            }
        }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        if !self.firmware {
            return;
        }
        out.insert("cpu".into(), json!("LX106"));
        out.insert("powered".into(), json!(self.powered));
        out.insert("loaded".into(), json!(self.flash.is_some()));
        out.insert("ma".into(), json!((self.supply_ma() * 100.0).round() / 100.0));
        if let Some(mode) = self.boot_mode.filter(|&m| self.powered && m != 3) {
            out.insert("bootMode".into(), json!(mode));
            out.insert("baud".into(), json!(74880));
        }
        if let Some(m) = &self.machine {
            out.insert("instructions".into(), json!(m.instructions()));
            if m.callbacks.dropped > 0 {
                out.insert("dropped".into(), json!(m.callbacks.dropped));
            }
            if let Some(channel) = self.channel() {
                out.insert("channel".into(), json!(channel));
                out.insert(
                    "mac".into(),
                    json!(m
                        .radio
                        .mac
                        .iter()
                        .map(|v| format!("{v:02X}"))
                        .collect::<Vec<_>>()
                        .join(":")),
                );
                out.insert("received".into(), json!(m.radio.received));
                out.insert("rssi".into(), json!(m.radio.rssi));
            }
            if m.asleep() {
                let left = m.sleep.and_then(|s| s.left(cx.now));
                out.insert("asleep".into(), json!(match left {
                    Some(ms) => format!("Wakes in {} s", ms.div_ceil(1000)),
                    None => "Until RST goes low".into(),
                }));
            }
            if let Some(wifi) = m.station.say() {
                out.insert("wifi".into(), json!(wifi));
            }
            if let Some(ip) = m.station.address() {
                out.insert("ip".into(), json!(ip.map(|b| b.to_string()).join(".")));
                out.insert("web".into(), json!(self.web.filter(|_| !m.station.on_peer_ap() && ip == self.lease)));
                out.insert("rssi".into(), json!(m.station.signal));
            }
            if let Some(ap_ssid) = m.station.softap_ssid() {
                out.insert("apSsid".into(), json!(ap_ssid));
                out.insert("apClients".into(), json!(m.station.softap_clients()));
                if let Some(ap_ip) = m.station.softap_address() {
                    out.insert("apIp".into(), json!(ap_ip.map(|b| b.to_string()).join(".")));
                }
            }
            if let Some(channel) = m.station.channel() {
                out.insert("channel".into(), json!(channel));
            }
            out.insert("adc".into(), json!(m.mem.gpio.adc));
            if let Some(fault) = &m.fault {
                out.insert("fault".into(), json!(fault));
            }
        }
    }
}
