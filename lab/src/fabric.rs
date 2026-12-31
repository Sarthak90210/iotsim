//! Everything between the chips: the circuit, the parts in it, and who hears which edge when.
//!
//! The circuit is solved again whenever a chip or a part changes an output, at the exact cycle it
//! does so. Solutions are remembered by what drives the circuit, so a line that toggles costs two.
//! Once a millisecond the parts see the averages of what happened and the circuit is stamped anew.
use crate::catalog::{Kind, PartSpec};
use crate::world::{airtime_us, EspKind, Transmission};
use crate::circuit::{Circuit, Solution};
use crate::parts::{self, round, Averages, Cx, Drive, How, Noise, Part, Say, HZ, US};
use esp_periph::i2c::I2cDevice;
use esp_soc::board::{BoardEdge, BoardModel, Pads, SpiPins};
use esp_soc::uart::{UartInput, UartRoute};
use serde_json::{json, Map, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::rc::Rc;

/// Maximum GPIO count across supported ESP boards (classic: 40, S3: 49, C3: 22).
pub(crate) const CHIP_PINS: usize = 49;
/// GPIO matrix signals of the UART transmitters, which idle high, and of the RMT channels.
const UART_TX_CLASSIC: &[u16] = &[14, 17, 198];
const UART_TX_S3: &[u16] = &[12, 15, 18];
const UART_TX_C3: &[u16] = &[6, 9];
const RMT_CLASSIC: std::ops::RangeInclusive<u16> = 87..=94;
const RMT_S3: std::ops::RangeInclusive<u16> = 81..=88;
const RMT_C3: std::ops::RangeInclusive<u16> = 51..=54;
const ADC_PINS_CLASSIC: &[u8] = &[32, 33, 34, 35, 36, 39, 0, 2, 4, 12, 13, 14, 15, 25, 26, 27, 37, 38];
const ADC_PINS_S3: &[u8] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
const ADC_PINS_C3: &[u8] = &[0, 1, 2, 3, 4, 5];
const NEVER: u64 = u64::MAX;

fn uart_tx_for(family: EspKind) -> &'static [u16] {
    match family {
        EspKind::Classic => UART_TX_CLASSIC,
        EspKind::S3 => UART_TX_S3,
        EspKind::C3 => UART_TX_C3,
    }
}
fn rmt_for(family: EspKind) -> std::ops::RangeInclusive<u16> {
    match family {
        EspKind::Classic => RMT_CLASSIC,
        EspKind::S3 => RMT_S3,
        EspKind::C3 => RMT_C3,
    }
}
fn adc_pins_for(family: EspKind) -> &'static [u8] {
    match family {
        EspKind::Classic => ADC_PINS_CLASSIC,
        EspKind::S3 => ADC_PINS_S3,
        EspKind::C3 => ADC_PINS_C3,
    }
}

// ---------------------------------------------------------------- the chip's end of the circuit

/// One I2C device as a chip can reach it.
struct Tap { pins: (u8, u8), address: Option<u8>, device: Rc<RefCell<dyn I2cDevice>> }

/// What waits for a chip. Its board model asks on every bus tick, so the times are plain cells.
pub struct Port {
    chip: Cell<usize>,
    /// bench time minus the chip's own elapsed time (in 240 MHz bench cycles)
    start: Cell<u64>,
    now: Cell<u64>,
    /// ratio converting 240 MHz bench cycles to chip cycles (`chip = bench * num / den`)
    scale_num: Cell<u64>,
    scale_den: Cell<u64>,
    /// next change of a part's output that this chip may see (in chip cycles)
    due: Cell<u64>,
    edges: RefCell<VecDeque<BoardEdge>>,
    edge_at: Cell<u64>,
    uart: RefCell<VecDeque<(u64, u8, u32, u8)>>,
    uart_at: Cell<u64>,
    analog: RefCell<Vec<(u8, f32)>>,
    taps: RefCell<Vec<Tap>>,
}
impl Port {
    fn new() -> Port {
        Port { chip: Cell::new(0), start: Cell::new(0), now: Cell::new(0), scale_num: Cell::new(1), scale_den: Cell::new(1), due: Cell::new(NEVER), edges: Default::default(), edge_at: Cell::new(NEVER), uart: Default::default(), uart_at: Cell::new(NEVER), analog: Default::default(), taps: Default::default() }
    }
    fn to_chip(&self, dt: u64) -> u64 { dt.saturating_mul(self.scale_num.get()) / self.scale_den.get() }
    fn to_bench(&self, dc: u64) -> u64 { dc.saturating_mul(self.scale_den.get()) / self.scale_num.get() }
    /// Bench time `t` on the chip's clock, never before what the chip has already lived through.
    fn cycle(&self, t: u64) -> u64 { self.to_chip(t.saturating_sub(self.start.get())).max(self.now.get()) }
    fn push_edge(&self, t: u64, pin: u8, level: bool) {
        let mut q = self.edges.borrow_mut();
        let cycle = self.cycle(t);
        let at = q.iter().rposition(|e| e.cycle <= cycle).map_or(0, |i| i + 1);
        q.insert(at, BoardEdge { cycle, pin, level });
        self.edge_at.set(q[0].cycle);
    }
    pub(crate) fn push_byte(&self, t: u64, pin: u8, baud: u32, byte: u8) {
        let mut q = self.uart.borrow_mut();
        q.push_back((self.cycle(t), pin, baud, byte));
        self.uart_at.set(q[0].0);
    }
    fn clear(&self) {
        self.edges.borrow_mut().clear(); self.uart.borrow_mut().clear(); self.analog.borrow_mut().clear();
        self.edge_at.set(NEVER); self.uart_at.set(NEVER);
    }
}

/// An I2C device behind the wires: it answers on whichever pins it is wired to at that moment.
struct Wired { port: Rc<Port>, k: usize }
impl Wired {
    fn device(&self) -> Option<Rc<RefCell<dyn I2cDevice>>> { self.port.taps.borrow().get(self.k).map(|t| t.device.clone()) }
}
impl I2cDevice for Wired {
    fn pins(&self) -> Option<(u8, u8)> { Some(self.port.taps.borrow().get(self.k).map_or((255, 255), |t| t.pins)) }
    fn start_address(&mut self, _: u8, address: u8, read: bool) -> bool {
        let live = self.port.taps.borrow().get(self.k).and_then(|t| t.address);
        live == Some(address) && self.device().is_some_and(|d| d.borrow_mut().start(read))
    }
    fn write(&mut self, b: u8) -> bool { self.device().is_some_and(|d| d.borrow_mut().write(b)) }
    fn read(&mut self) -> u8 { self.device().map_or(0xff, |d| d.borrow_mut().read()) }
    fn stop(&mut self) { if let Some(d) = self.device() { d.borrow_mut().stop(); } }
}

/// The board model the engine talks to.
pub struct LabBoard { fabric: Rc<RefCell<Fabric>>, port: Rc<Port> }
impl LabBoard {
    pub fn new(fabric: Rc<RefCell<Fabric>>, chip: usize) -> LabBoard { let port = fabric.borrow().chips[chip].port.clone(); LabBoard { fabric, port } }
}
impl BoardModel for LabBoard {
    fn name(&self) -> &'static str { "lab" }
    fn uses_uart_pins(&self) -> bool { true }
    fn uses_pads(&self) -> bool { true }
    fn next_deadline(&self) -> Option<u64> {
        let p = &self.port;
        let next = p.due.get().min(p.edge_at.get()).min(p.uart_at.get());
        (next != NEVER).then_some(next)
    }
    fn advance_to(&mut self, cycle: u64) {
        self.port.now.set(cycle);
        if cycle >= self.port.due.get() { self.fabric.borrow_mut().advance(self.port.to_bench(cycle) + self.port.start.get(), Some(self.port.chip.get())); }
    }
    fn quiet(&mut self, cycle: u64) -> bool {
        let p = &self.port;
        if cycle >= p.due.get() || cycle >= p.edge_at.get() || !p.analog.borrow().is_empty() { return false; }
        p.now.set(cycle);
        true
    }
    fn take_edges(&mut self) -> Vec<BoardEdge> {
        let (now, p) = (self.port.now.get(), &self.port);
        if p.edge_at.get() > now { return Vec::new(); }
        let mut q = p.edges.borrow_mut();
        let n = q.iter().take_while(|e| e.cycle <= now).count();
        let out = q.drain(..n).collect();
        p.edge_at.set(q.front().map_or(NEVER, |e| e.cycle));
        out
    }
    fn take_analog(&mut self) -> Vec<(u8, f32)> { std::mem::take(&mut *self.port.analog.borrow_mut()) }
    fn uart_rx(&mut self, cycle: u64) -> Vec<UartInput> {
        let p = &self.port;
        if p.uart_at.get() > cycle { return Vec::new(); }
        let mut q = p.uart.borrow_mut();
        let mut out = Vec::new();
        while let Some(&(_, pin, baud, byte)) = q.front().filter(|b| b.0 <= cycle) { out.push(UartInput::new(pin, baud, vec![byte])); q.pop_front(); }
        p.uart_at.set(q.front().map_or(NEVER, |b| b.0));
        out
    }
    fn pads_at(&mut self, cycle: u64, pads: &Pads) {
        self.port.now.set(cycle);
        self.fabric.borrow_mut().pads(self.port.chip.get(), self.port.to_bench(cycle) + self.port.start.get(), pads);
    }
    fn uart_tx(&mut self, cycle: u64, route: UartRoute, byte: u8) {
        if let Some(baud) = route.baud.filter(|b| *b > 0) { self.fabric.borrow_mut().uart(self.port.chip.get(), self.port.to_bench(cycle) + self.port.start.get(), route.tx_pins, baud, byte); }
    }
    fn rmt_frame(&mut self, pin: u8, bits: &[bool]) { self.fabric.borrow_mut().bits(self.port.chip.get(), pin, bits); }
    fn i2c_devices(&mut self) -> Vec<(u8, u8, Box<dyn I2cDevice>)> {
        let n = self.port.taps.borrow().len();
        (0..2).flat_map(|bus| (0..n).map(move |k| (bus, k))).map(|(bus, k)| (bus, k as u8, Box::new(Wired { port: self.port.clone(), k }) as Box<dyn I2cDevice>)).collect()
    }
    fn uses_spi_pins(&self) -> bool { true }
    fn spi_transfer_pins(&mut self, _: u8, pins: SpiPins, tx: &[u8], want: usize) -> Vec<u8> {
        self.fabric.borrow_mut().spi(self.port.chip.get(), self.port.to_bench(self.port.now.get()) + self.port.start.get(), pins, tx, want)
    }
    fn guest_reset(&mut self, _: u64, _: u32) { self.fabric.borrow_mut().forget(self.port.chip.get()); }
}

// ---------------------------------------------------------------- the circuit and its parts

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
enum Listener { Part(usize, &'static str), Chip(usize, u8) }

pub(crate) struct Slot { pub(crate) spec: PartSpec, pub(crate) kind: Rc<Kind>, pub(crate) nets: Vec<usize>, pub(crate) part: Box<dyn Part>, heard: BTreeMap<&'static str, bool>, clocked: BTreeMap<&'static str, (f64, f64)>, near: u32 }
impl Slot {
    pub(crate) fn with<R>(&mut self, avg: &Averages, now: u64, rewired: &Cell<bool>, f: impl FnOnce(&mut dyn Part, &Cx) -> R) -> R {
        f(self.part.as_mut(), &Cx { kind: &self.kind, spec: &self.spec, nets: &self.nets, avg, now, rewired })
    }
    pub(crate) fn net(&self, pin: &str) -> usize { self.nets[self.kind.pins.iter().position(|p| p == pin).expect("a listed pin")] }
    /// The part's own ground, which its pins are measured against.
    fn ground(&self) -> Option<usize> { ["GND", "-"].iter().find_map(|g| self.kind.pins.iter().position(|p| p == g)).map(|i| self.nets[i]) }
}

/// A chip on its board: supply, regulator, reset, and one node for every pin that is wired.
pub(crate) struct Chip {
    spec: PartSpec, kind: Rc<Kind>, pub(crate) family: EspKind, pub(crate) port: Rc<Port>,
    pub(crate) nets: [Option<usize>; CHIP_PINS],
    pub(crate) gnd: usize, vin: usize, v33: usize, en: usize, usb: usize, reg: usize,
    pub(crate) pads: Pads,
    /// pins its SPI units have used as clock or data output, which rest low
    spi: u64,
    pwm: [Option<(f64, f64)>; CHIP_PINS],
    /// the level the chip last heard on each pin, and the voltage it last saw
    known: [Option<bool>; CHIP_PINS], seen: [f32; CHIP_PINS],
    /// onboard WS2812 RGB color (ESP32-S3 GPIO 48)
    rgb: [u8; 3],
    /// firmware is running on it
    running: bool, powered: bool, radio: bool, sleep: u8,
    vdd: f64, vin_volts: f64, reg_amps: f64,
    reg_diode: usize, usb_diode: usize, led_diode: usize, clamps: Vec<(u8, usize)>,
    /// the pins that its UARTs listen to
    pub(crate) ears: Vec<(u8, crate::ear::Ear)>,
    line_free: [u64; CHIP_PINS],
    /// a finger on its EN/RST button, and on BOOT
    pressed: [bool; 2],
}
impl Chip {
    /// A byte of another board's UART arrives on `pin`: whole for a UART that listens there, and as levels for a sketch
    /// that reads the pin itself.
    pub(crate) fn hear_byte(&self, start: u64, end: u64, pin: u8, baud: u32, byte: u8) {
        self.port.push_byte(end, pin, baud, byte);
        if !self.ears.iter().any(|e| e.0 == pin) { for (t, level) in crate::ear::wave(start, baud, byte) { self.port.push_edge(t, pin, level); } }
    }
    fn num(&self, key: &str) -> f64 { self.kind.num(&self.spec, key) }
    fn boot_pin(&self) -> usize { if self.family == EspKind::C3 { 9 } else { 0 } }
    fn stamp(&mut self, c: &mut Circuit) {
        let gnd = self.gnd;
        if self.kind.flag(&self.spec, "usb") { c.source(self.usb, gnd, self.num("usb_volts"), self.num("usb_ohms")); }
        self.usb_diode = c.diode(self.usb, self.vin, self.num("usb_diode_volts"), 0.05);
        // the regulator holds its output until the input comes too close, and cannot take current back
        let out = self.num("regulator_volts").min(self.vin_volts - self.num("dropout_volts")).max(0.0);
        c.limited(self.reg, gnd, out, self.num("regulator_ohms"), self.num("regulator_max_ma") / 1000.0);
        self.reg_diode = c.diode(self.reg, self.v33, 0.0, 0.01);
        c.resistor(self.vin, gnd, self.vin_volts.max(0.5) / (self.reg_amps + 0.005));
        let ma = if !self.running {
            self.num("reset_ma")
        } else if self.sleep == 2 {
            self.num("deep_sleep_ma")
        } else if self.sleep == 1 {
            self.num("light_sleep_ma")
        } else if self.radio {
            self.num("radio_ma")
        } else {
            self.num("active_ma")
        };
        c.resistor(self.v33, gnd, self.vdd.max(0.5) / (ma / 1000.0));
        c.resistor(self.en, self.v33, self.num("en_pull_ohms"));
        let boot = self.nets[self.boot_pin()].expect("boot pin always has a net");
        c.resistor(boot, self.v33, self.num("boot_pull_ohms"));
        for (net, pressed) in [self.en, boot].into_iter().zip(self.pressed) { if pressed { c.resistor(net, gnd, self.num("button_ohms")); } }
        self.led_diode = match self.family {
            EspKind::Classic => c.diode(self.nets[2].expect("pin 2 always has a net"), gnd, self.num("led_volts"), self.num("led_ohms")),
            EspKind::C3 => c.diode(self.v33, self.nets[8].expect("pin 8 always has a net"), self.num("led_volts"), self.num("led_ohms")),
            EspKind::S3 => 0,
        };
        // the USB serial bridge holds the receive line high through a resistor
        let rx_pin = match self.family { EspKind::Classic => Some(3), EspKind::S3 => Some(44), EspKind::C3 => None };
        if let (Some(rx), true) = (rx_pin.and_then(|p| self.nets[p]), self.kind.flag(&self.spec, "usb")) { c.source(rx, gnd, self.vdd, self.num("usb_serial_ohms")); }
        self.clamps.clear();
        for (pin, net) in self.nets.iter().enumerate().filter_map(|(p, n)| n.map(|n| (p as u8, n))) {
            self.clamps.push((pin, c.diode(net, self.v33, self.num("clamp_volts"), 5.0)));
            c.diode(gnd, net, self.num("clamp_volts"), 5.0);
        }
    }
    /// The pin's own driver, with `phase` picking the moment inside a PWM period. A logic level is
    /// a contact to the chip's supply or ground, so what a pin gives comes out of the 3.3 V rail.
    fn output(&self, pin: usize, phase: Option<f64>) -> Option<Drive> {
        if !self.running { return None; }
        let (net, ohms) = (self.nets[pin]?, self.num("pin_ohms"));
        let level = |high: bool| Some(Drive { net, to: if high { self.v33 } else { self.gnd }, volts: 0.0, ohms, how: How::Contact });
        let source = |volts: f64, ohms: f64| Some(Drive { net, to: self.gnd, volts, ohms, how: How::Source });
        if let Some((_, duty)) = self.pwm[pin] { return match phase { Some(x) => level(x < duty), None => source(self.vdd * duty, ohms) }; }
        if self.pads.driven >> pin & 1 != 0 { return level(self.pads.level >> pin & 1 != 0); }
        if uart_tx_for(self.family).contains(&self.pads.signals[pin]) { return level(true); }
        if self.family == EspKind::Classic {
            if let Some(code) = pin.checked_sub(25).and_then(|c| *self.pads.dac.get(c)?) { return source(self.vdd * f64::from(code) / 255.0, self.num("dac_ohms")); }
        }
        if self.spi >> pin & 1 != 0 && self.pads.signals[pin] != 256 { return level(false); }
        None
    }
    /// The pins whose output other things may follow, and the signal behind each.
    fn sources(&self) -> impl Iterator<Item = (u8, u16)> + '_ {
        let uart_tx = uart_tx_for(self.family);
        let rmt = rmt_for(self.family);
        (0..CHIP_PINS).filter(|p| self.running && self.nets[*p].is_some()).filter_map(move |p| {
            let signal = self.pads.signals[p];
            (self.pwm[p].is_some() || uart_tx.contains(&signal) || rmt.contains(&signal) || self.spi >> p & 1 != 0 && signal != 256).then_some((p as u8, signal))
        })
    }
}

/// The circuit in one state of its drivers. `phases` are the voltages in each stretch of a PWM
/// period, which end at the given parts of it. `pin_ma` is each driven chip pin's current in that
/// solved state, so overcurrent checks never mix a fresh drive with an older solve.
pub(crate) struct State { pub(crate) inst: Solution, v: Vec<f64>, amps: Vec<f64>, watts: Vec<f64>, phases: Vec<(f64, Vec<f64>)>, pin_ma: Vec<(usize, u8, f64)> }

/// What a scope probe saw from time `t` on.
pub struct Seen { pub t: u64, pub probe: usize, pub signal: Signal }
#[derive(Clone, PartialEq)]
pub enum Signal { Volts(f64), Pwm { hz: f64, phases: Vec<(f64, f64)> } }

pub enum Power { On, Off }

#[derive(Default)]
pub struct Fabric {
    pub(crate) slots: Vec<Slot>, pub(crate) chips: Vec<Chip>, pub(crate) nets: usize, pub(crate) lx_slots: Vec<usize>,
    pub(crate) avr_slots: Vec<usize>, pub(crate) wire_group: Vec<usize>,
    pub(crate) base: Circuit, loaded: Vec<bool>, hint: Vec<u8>,
    memo: HashMap<u64, Rc<State>>, pub(crate) state: Option<Rc<State>>,
    /// bench time up to which the averages are filled
    pub(crate) last: u64, weight: f64, sum: Averages, pub(crate) avg: Averages,
    pub(crate) rewired: Cell<bool>, follow_at: u64, sources: Vec<(usize, u8, u16)>,
    follow: BTreeMap<(usize, u8), Vec<Listener>>, followed: BTreeSet<Listener>,
    /// what is wrong, by what it says apart from its measured values: the text, since when it says
    /// that, and when it was last so
    warnings: BTreeMap<String, (String, u64, u64)>, wrong: BTreeMap<String, u64>, noise: Noise, hum: bool,
    /// where each wired end sits, and the scope's probes: a net, and the ground it is measured against
    wired: HashMap<String, usize>, pub probe_ends: Vec<String>, pub(crate) probes: Vec<Option<(usize, usize)>>, last_seen: Vec<Option<Signal>>, pub seen: Vec<Seen>,
}

/// Holes of a breadboard that are one piece of metal: `a12`..`e12`, `f12`..`j12`, and the rails.
fn hole_group(pin: &str) -> String {
    let Some(first) = pin.chars().next() else { return String::new() };
    match first { 'a'..='e' => format!("L{}", &pin[1..]), 'f'..='j' => format!("R{}", &pin[1..]), _ => pin.split('.').next().unwrap().into() }
}

impl Fabric {
    /// Takes a new scene: `joins` are the wires and the legs in breadboard holes. Parts that stay
    /// keep their state and the voltages they saw.
    pub fn set_scene(&mut self, parts: &[(PartSpec, Rc<Kind>)], joins: &[(String, String)]) {
        let boards: BTreeSet<&str> = parts.iter().filter(|p| p.0.kind == "breadboard").map(|p| p.0.id.as_str()).collect();
        let canon = |end: &str| -> String {
            let Some((id, pin)) = end.split_once('.') else { return end.into() };
            if boards.contains(id) { format!("{id}.{}", hole_group(pin)) }
            else if matches!(pin, "GND2" | "GND3" | "GND4") { format!("{id}.GND") }
            else if pin == "3V3_2" { format!("{id}.3V3") }
            else { end.into() }
        };
        fn find(p: &mut [usize], mut x: usize) -> usize { while p[x] != x { p[x] = p[p[x]]; x = p[x]; } x }
        let (mut index, mut parent) = (HashMap::<String, usize>::new(), Vec::<usize>::new());
        for (a, b) in joins {
            let [a, b] = [a, b].map(|e| { let n = parent.len(); *index.entry(canon(e)).or_insert_with(|| { parent.push(n); n }) });
            let (a, b) = (find(&mut parent, a), find(&mut parent, b));
            parent[a] = b;
        }
        let mut dense: HashMap<usize, usize> = HashMap::new();
        let mut wired: HashMap<String, usize> = HashMap::new();
        for (end, i) in index { let r = find(&mut parent, i); let n = dense.len(); wired.insert(end, *dense.entry(r).or_insert(n)); }
        let mut nets = dense.len();

        // what every pin measured, to carry over
        let mut volts: HashMap<String, f64> = HashMap::new();
        for s in &self.slots { for (p, n) in s.kind.pins.iter().zip(&s.nets) { volts.insert(format!("{}.{p}", s.spec.id), *self.avg.v.get(*n).unwrap_or(&0.0)); } }
        for c in &self.chips { for (p, n) in [("GND", c.gnd), ("VIN", c.vin), ("3V3", c.v33), ("EN", c.en)] { volts.insert(format!("{}.{p}", c.spec.id), *self.avg.v.get(n).unwrap_or(&0.0)); } }

        let mut old: HashMap<String, Slot> = std::mem::take(&mut self.slots).into_iter().map(|s| (s.spec.id.clone(), s)).collect();
        let mut old_chips: HashMap<String, Chip> = std::mem::take(&mut self.chips).into_iter().map(|c| (c.spec.id.clone(), c)).collect();
        let mut avg: Vec<f64> = Vec::new();
        for (spec, kind) in parts {
            let mut net = |pin: &str| wired.get(&format!("{}.{pin}", spec.id)).copied().unwrap_or_else(|| { nets += 1; nets - 1 });
            if let Some(family) = EspKind::from_kind(&spec.kind) {
                let vin_name = if family == EspKind::Classic { "VIN" } else { "5V" };
                let en_name = if family == EspKind::S3 { "RST" } else { "EN" };
                let [gnd, vin, v33, en, usb, reg] = ["GND", vin_name, "3V3", en_name, "(usb)", "(regulator)"].map(&mut net);
                let boot_pin = if family == EspKind::C3 { 9 } else { 0 };
                let led_pin = match family { EspKind::Classic => Some(2), EspKind::C3 => Some(8), EspKind::S3 => None };
                let pins = std::array::from_fn(|p| {
                    if p == boot_pin || Some(p) == led_pin { Some(net(&p.to_string())) }
                    else { wired.get(&format!("{}.{p}", spec.id)).copied() }
                });
                let (snum, sden) = family.scale();
                let mut c = old_chips.remove(&spec.id).unwrap_or_else(|| Chip {
                    spec: spec.clone(), kind: kind.clone(), family, port: Rc::new(Port::new()), nets: pins, gnd, vin, v33, en, usb, reg, pads: Pads::default(), spi: 0, pwm: [None; CHIP_PINS], known: [None; CHIP_PINS], seen: [f32::NAN; CHIP_PINS], rgb: [0; 3],
                    running: false, powered: false, radio: false, sleep: 0, vdd: 0.0, vin_volts: 0.0, reg_amps: 0.0, reg_diode: 0, usb_diode: 0, led_diode: 0, clamps: Vec::new(), line_free: [0; CHIP_PINS], ears: Vec::new(), pressed: [false; 2],
                });
                (c.spec, c.kind, c.family, c.nets, c.gnd, c.vin, c.v33, c.en, c.usb, c.reg) = (spec.clone(), kind.clone(), family, pins, gnd, vin, v33, en, usb, reg);
                c.port.scale_num.set(snum);
                c.port.scale_den.set(sden);
                c.port.chip.set(self.chips.len());
                self.chips.push(c);
            } else {
                let mut pins: Vec<usize> = kind.pins.iter().map(|p| net(p)).collect();
                avg.resize(nets, 0.0);
                for (p, n) in kind.pins.iter().zip(&pins) { if let Some(v) = volts.get(&format!("{}.{p}", spec.id)) { avg[*n] = *v; } }
                let keep = old.remove(&spec.id).filter(|s| s.spec.kind == spec.kind);
                let blank = Averages::default();
                let (part, clocked) = match keep { Some(s) => (Some(s.part), s.clocked), None => (parts::build(&spec.kind, &Cx { kind, spec, nets: &pins, avg: &blank, now: self.last, rewired: &self.rewired }), BTreeMap::new()) };
                let Some(part) = part else { continue };
                for _ in 0..part.inner() { pins.push(nets); nets += 1; }
                self.slots.push(Slot { spec: spec.clone(), kind: kind.clone(), nets: pins, part, heard: BTreeMap::new(), clocked, near: 0 });
            }
        }
        avg.resize(nets, 0.0);
        for c in &self.chips {
            let vin_name = if c.family == EspKind::Classic { "VIN" } else { "5V" };
            let en_name = if c.family == EspKind::S3 { "RST" } else { "EN" };
            for (p, n) in [("GND", c.gnd), (vin_name, c.vin), ("3V3", c.v33), (en_name, c.en)] {
                if let Some(v) = volts.get(&format!("{}.{p}", c.spec.id)) { avg[n] = *v; }
            }
        }
        for s in &mut self.slots { s.near = self.chips.iter().enumerate().filter(|(_, c)| c.nets.iter().flatten().any(|n| s.nets.contains(n))).fold(0, |m, (i, _)| m | 1 << i); }
        self.lx_slots = self.slots.iter().enumerate().filter_map(|(i,s)|
            (matches!(s.spec.kind.as_str(),"nodemcu"|"d1mini") && s.kind.flag(&s.spec,"firmware")).then_some(i)
        ).collect();
        self.avr_slots = self.slots.iter().enumerate().filter_map(|(i, s)| {
            crate::avr::avr_board(&s.spec.kind).map(|_| i)
        }).collect();
        self.nets = nets;
        self.wired = wired;
        self.avg = Averages { v: avg, ..Default::default() };
        (self.sum, self.weight, self.state) = (Averages::default(), 0.0, None);
        for c in &self.chips { *c.port.taps.borrow_mut() = Vec::new(); }
        self.rewired.set(true);
        self.find_probes();
        self.stamp();
        self.rebuild_wire_groups();
        // Old source indices and pins may have disappeared. Refresh before
        // tracing, then notify retained parts when they lose their PWM input.
        self.sources = self.find_sources();
        self.reach();
        self.clock_parts();
        self.settle(self.last);
        if !self.lx_slots.is_empty() { self.taps(&mut BTreeSet::new()); }
        self.refresh_avr_links();
        self.plan();
    }

    /// Puts the scope's probes on these pins, in place of the ones before.
    pub fn probe(&mut self, ends: Vec<String>) {
        self.probe_ends = ends;
        self.seen.clear();
        self.find_probes();
        self.refresh_avr_links();
        self.settle(self.last);
    }
    fn find_probes(&mut self) {
        let ground = self
            .chips
            .first()
            .map(|c| c.gnd)
            .or_else(|| self.slots.iter().find_map(Slot::ground));
        self.probes = self.probe_ends.iter().map(|end| {
            let (id, pin) = end.split_once('.')?;
            if let Some(c) = self.chips.iter().find(|c| c.spec.id == id) {
                let net = match pin { "GND" | "GND2" | "GND3" | "GND4" => c.gnd, "VIN" | "5V" => c.vin, "3V3" | "3V3_2" => c.v33, "EN" | "RST" => c.en, p => c.nets.get(p.parse::<usize>().ok()?).copied()?? };
                return Some((net, c.gnd));
            }
            if let Some(s) = self.slots.iter().find(|s| s.spec.id == id) {
                return Some((s.nets[s.kind.pins.iter().position(|p| p == pin)?], s.ground().or(ground)?));
            }
            Some((*self.wired.get(&format!("{id}.{}", hole_group(pin)))?, ground?))
        }).collect();
        (self.last_seen, self.memo, self.state) = (vec![None; self.probes.len()], HashMap::new(), None);
        self.seen.clear();
    }
    /// Finds the PWM frequency that drives `net`, preferring a pin directly on `net` and
    /// otherwise matching the active PWM duty responsible for the largest voltage step in `phases`.
    fn probe_pwm_hz(&self, net: usize, phases: &[(f64, f64)]) -> Option<f64> {
        let direct = self.chips.iter().find_map(|c| {
            c.nets
                .iter()
                .zip(&c.pwm)
                .find_map(|(n, p)| (*n == Some(net)).then_some((*p)?.0))
        });
        if direct.is_some() { return direct; }
        let matched = self
            .chips
            .iter()
            .flat_map(|c| c.pwm.iter().flatten())
            .filter_map(|&(hz, duty)| {
                let step = phases
                    .windows(2)
                    .filter(|w| (w[0].0 - duty).abs() < 1e-9)
                    .map(|w| (w[1].1 - w[0].1).abs())
                    .fold(0.0f64, f64::max);
                (step > 0.0).then_some((step, hz))
            })
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .map(|(_, hz)| hz);
        matched.or_else(|| self.chips.iter().flat_map(|c| &c.pwm).flatten().map(|p| p.0).next())
    }
    fn watch(&mut self, t: u64) {
        let Some(s) = self.state.clone() else { return };
        for (probe, at) in self.probes.clone().into_iter().enumerate() {
            let Some((net, gnd)) = at else { continue };
            // A disconnected probe has no reference. Subtracting two unrelated
            // island potentials would invent edges as the rest of the bench switches.
            if s.phases.is_empty() && !s.inst.joined(net, gnd) { self.last_seen[probe] = None; continue; }
            let mut phases: Vec<(f64, f64)> = Vec::new();
            for &(end, ref v) in &s.phases {
                let volts = round(v[net] - v[gnd], 3);
                if let Some(last) = phases.last_mut().filter(|last| last.1 == volts) {
                    last.0 = end;
                    continue;
                }
                phases.push((end, volts));
            }
            let signal = match (phases.len() > 1).then(|| self.probe_pwm_hz(net, &phases)).flatten() {
                Some(hz) => Signal::Pwm { hz, phases },
                None => Signal::Volts(round(s.v[net] - s.v[gnd], 3)),
            };
            if self.last_seen[probe].as_ref() != Some(&signal) { self.last_seen[probe] = Some(signal.clone()); self.saw(t, probe, signal); }
        }
    }
    pub(crate) fn saw(&mut self, t: u64, probe: usize, signal: Signal) { if self.seen.len() < 20_000 { self.seen.push(Seen { t, probe, signal }); } }
    /// Shows the bits a peripheral sent on `pin`, each `ticks` long from `t` on, to the probes on
    /// that wire. The circuit itself only knows such a line as busy.
    fn show_bits(&mut self, chip: usize, pin: u8, mut t: u64, levels: impl Iterator<Item = (bool, u64)>) {
        let (net, vdd) = (self.chips[chip].nets[usize::from(pin)], self.chips[chip].vdd);
        let on: Vec<usize> = (0..self.probes.len()).filter(|i| self.probes[*i].is_some_and(|p| Some(p.0) == net)).collect();
        if on.is_empty() { return; }
        for (high, ticks) in levels {
            for i in &on { self.saw(t, *i, Signal::Volts(if high { vdd } else { 0.0 })); }
            t += ticks;
        }
    }

    pub fn chip(&self, id: &str) -> Option<usize> { self.chips.iter().position(|c| c.spec.id == id) }
    pub fn chip_count(&self) -> usize { self.chips.len() }
    pub fn powered(&self, chip: usize) -> bool { self.chips[chip].powered }
    pub fn chip_num(&self, chip: usize, key: &str) -> f64 { self.chips[chip].num(key) }
    /// Bench time at which a board's own clock read zero.
    pub fn started(&self, id: &str) -> u64 { self.chip(id).map_or(0, |c| self.chips[c].port.start.get()) }
    /// The strapping pins as the chip samples them at reset.
    pub fn strap(&self, chip: usize) -> u32 {
        let c = &self.chips[chip];
        let sample = |pin: usize, pull: bool| match c.nets[pin] {
            Some(n) if self.state.as_ref().is_some_and(|s| s.inst.anchored[n]) => {
                let s = self.state.as_ref().unwrap();
                let v = s.inst.across(n, c.gnd);
                if v > c.vdd * 0.75 { true } else if v < c.vdd * 0.25 { false } else { pull }
            }
            _ => pull,
        };
        match c.family {
            EspKind::Classic => {
                if self.state.is_none() { return 0x13; }
                [(12, false), (0, true), (2, false), (4, false), (15, true), (5, true)].into_iter().fold(0, |word, (pin, pull)| word << 1 | u32::from(sample(pin, pull)))
            }
            EspKind::S3 => {
                if self.state.is_none() { return 0x0f; }
                [(3, true), (46, true), (0, true), (45, true)].into_iter().fold(0, |word, (pin, pull)| word << 1 | u32::from(sample(pin, pull)))
            }
            EspKind::C3 => {
                if self.state.is_none() { return 0x0f; }
                [(9, true), (8, true), (2, true)].into_iter().fold(1u32, |word, (pin, pull)| word << 1 | u32::from(sample(pin, pull)))
            }
        }
    }
    pub fn pose(&self, chip: usize) -> &Value { &self.chips[chip].spec.pose }

    /// Firmware starts on a chip whose own clock reads `bench_cycles` at bench time `t`, or it stops.
    pub fn run_chip(&mut self, chip: usize, on: Option<(u64, u64)>) {
        let c = &mut self.chips[chip];
        c.port.clear();
        if let Some((t, bench_cycles)) = on { c.port.start.set(t - bench_cycles); c.port.now.set(c.port.to_chip(bench_cycles)); }
        c.running = on.is_some(); c.radio = false; c.pads = Pads::default(); c.spi = 0; c.pwm = [None; CHIP_PINS]; c.line_free = [0; CHIP_PINS]; c.rgb = [0; 3]; c.ears.clear();
        self.forget(chip);
        self.account(self.last); self.settle(self.last); self.plan();
    }
    /// The chip was reset and hears every level afresh.
    fn forget(&mut self, chip: usize) { let c = &mut self.chips[chip]; c.known = [None; CHIP_PINS]; c.seen = [f32::NAN; CHIP_PINS]; }

    fn stamp(&mut self) {
        let mut c = Circuit::new(self.nets);
        for s in &mut self.slots { s.with(&self.avg, self.last, &self.rewired, |p, cx| p.stamp(cx, &mut c)); }
        for chip in &mut self.chips { chip.stamp(&mut c); }
        // boards on USB cables from one computer share its ground
        let grounds: Vec<usize> = self.chips.iter().filter(|c| c.kind.flag(&c.spec, "usb")).map(|c| c.gnd).collect();
        for w in grounds.windows(2) { c.resistor(w[0], w[1], 0.2); }
        if c != self.base { self.loaded = c.loaded(); self.base = c; self.memo.clear(); self.state = None; }
    }

    fn drives(&self, phase: Option<f64>) -> Vec<Drive> {
        let mut out = Vec::new();
        for s in &self.slots { s.part.drives(&Cx { kind: &s.kind, spec: &s.spec, nets: &s.nets, avg: &self.avg, now: self.last, rewired: &self.rewired }, &mut out); }
        for c in &self.chips {
            for (pin, net) in c.nets.iter().enumerate().filter_map(|(p, n)| n.map(|n| (p, n))) {
                if let Some(d) = c.output(pin, phase) { out.push(d); }
                else if c.running {
                    let (up, down) = (c.pads.pull_up >> pin & 1 != 0, c.pads.pull_down >> pin & 1 != 0);
                    if up || down { out.push(Drive { net, to: c.gnd, volts: if up { c.vdd } else { 0.0 }, ohms: c.num("pull_ohms"), how: How::Pull }); }
                }
            }
        }
        out
    }
    fn solve(&self, drives: &[Drive]) -> (Circuit, Solution) {
        let mut c = self.base.clone();
        for d in drives {
            match d.how {
                How::Source => c.source(d.net, d.to, d.volts, d.ohms),
                How::Pull => c.pull(d.net, d.to, d.volts, d.ohms),
                How::Contact => c.resistor(d.net, d.to, d.ohms),
                How::Gpio12ma | How::Gpio40ma => {
                    let limit = if d.how == How::Gpio12ma { 0.012 } else { 0.040 };
                    c.limited(d.net, d.to, d.volts, d.ohms, limit);
                }
            }
        }
        let s = c.solve(&self.hint);
        (c, s)
    }
    /// Solves for what drives the circuit now, or finds it among the earlier solutions.
    fn refresh(&mut self) {
        let drives = self.drives(None);
        let key = drives.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, d| [(d.net as u64) << 32 | (d.to as u64) << 3 | d.how as u64, d.volts.to_bits(), d.ohms.to_bits()].iter().fold(h, |h, w| (h ^ w).wrapping_mul(0x0100_0000_01b3).rotate_left(23)));
        if let Some(s) = self.memo.get(&key) { self.state = Some(s.clone()); return; }
        let (c, inst) = self.solve(&drives);
        let amps = |c: &Circuit, s: &Solution| (0..c.elements.len()).map(|e| s.amps(c, e)).collect::<Vec<f64>>();
        let watts = |c: &Circuit, s: &Solution| (0..c.elements.len()).map(|e| s.watts(c, e)).collect::<Vec<f64>>();
        // Lamps and motors on a PWM pin see it on, then off. The pins of a period start together,
        // so it splits into one stretch for every different duty.
        let mut cuts: Vec<f64> = self.chips.iter().flat_map(|c| c.nets.iter().zip(&c.pwm).filter_map(|(n, p)| Some((n.as_ref()?, p.as_ref()?)))).filter(|(n, _)| self.loaded[**n] || self.probes.iter().flatten().any(|p| p.0 == **n)).map(|(_, p)| p.1).filter(|d| *d > 0.0 && *d < 1.0).collect();
        let (mut v, mut i, mut w, mut phases) = (inst.v.clone(), amps(&c, &inst), watts(&c, &inst), Vec::new());
        let mut pin_ma: BTreeMap<(usize, u8), f64> = BTreeMap::new();
        let add_pin_ma = |out: &mut BTreeMap<(usize, u8), f64>, s: &Solution, phase: Option<f64>, share: f64| {
            for (ci, chip) in self.chips.iter().enumerate() {
                for pin in chip.nets.iter().enumerate().filter_map(|(p, n)| n.map(|_| p)) {
                    if let Some(d) = chip.output(pin, phase) {
                        let ma = ((d.volts - (s.v[d.net] - s.v[d.to])) / d.ohms * 1000.0).abs();
                        if ma > 0.0 { *out.entry((ci, pin as u8)).or_default() += ma * share; }
                    }
                }
            }
        };
        if !cuts.is_empty() {
            cuts.extend([0.0, 1.0]); cuts.sort_by(f64::total_cmp); cuts.dedup();
            v.fill(0.0); i.fill(0.0); w.fill(0.0);
            for cut in cuts.windows(2) {
                let share = cut[1] - cut[0];
                let mid = (cut[0] + cut[1]) / 2.0;
                let (c, s) = self.solve(&self.drives(Some(mid)));
                for (sum, x) in v.iter_mut().zip(&s.v) { *sum += x * share; }
                for (sum, x) in i.iter_mut().zip(amps(&c, &s)) { *sum += x * share; }
                for (sum, x) in w.iter_mut().zip(watts(&c, &s)) { *sum += x * share; }
                add_pin_ma(&mut pin_ma, &s, Some(mid), share);
                if !self.probes.is_empty() { phases.push((cut[1], s.v)); }
            }
        } else {
            add_pin_ma(&mut pin_ma, &inst, None, 1.0);
        }
        self.hint.clone_from(&inst.on);
        if self.memo.len() > 4096 { self.memo.clear(); }
        let s = Rc::new(State { inst, v, amps: i, watts: w, phases, pin_ma: pin_ma.into_iter().map(|((ci, p), ma)| (ci, p, ma)).collect() });
        self.memo.insert(key, s.clone());
        self.state = Some(s);
    }

    /// Adds the time up to `t` to the averages, in the state the circuit has been in.
    pub(crate) fn account(&mut self, t: u64) {
        let dt = t.saturating_sub(self.last) as f64;
        self.last = self.last.max(t);
        let (Some(s), true) = (&self.state, dt > 0.0) else { return };
        self.sum.v.resize(s.v.len(), 0.0); self.sum.amps.resize(s.amps.len(), 0.0); self.sum.watts.resize(s.watts.len(), 0.0);
        for (sum, x) in self.sum.v.iter_mut().zip(&s.v) { *sum += x * dt; }
        for (sum, x) in self.sum.amps.iter_mut().zip(&s.amps) { *sum += x * dt; }
        for (sum, x) in self.sum.watts.iter_mut().zip(&s.watts) { *sum += x * dt; }
        self.weight += dt;
    }

    /// Solves the circuit and lets everyone who listens hear it, until no part answers any more.
    pub(crate) fn settle(&mut self, t: u64) {
        for _ in 0..8 { self.refresh(); if !self.deliver(t) { break; } }
        if !self.probes.is_empty() { self.watch(t); }
    }
    fn deliver(&mut self, t: u64) -> bool {
        let state = self.state.clone().expect("the circuit was just solved");
        let mut changed = false;
        for (k, s) in self.slots.iter_mut().enumerate() {
            if matches!(s.spec.kind.as_str(), "nodemcu" | "d1mini") || crate::avr::avr_board(&s.spec.kind).is_some() {
                changed |= s.with(&self.avg, t, &self.rewired, |p, cx| p.sample_board(cx, &state.inst));
            }
            let (pins, gnd) = s.part.listens();
            for pin in pins {
                if self.followed.contains(&Listener::Part(k, pin)) { continue; }
                let (net, gnd) = (s.net(pin), s.net(gnd));
                if !state.inst.joined(net, gnd) { continue; }
                let v = state.inst.across(net, gnd);
                let was = s.heard.get(pin).copied().unwrap_or(false);
                let is = if v > s.kind.num(&s.spec, "logic_high") { true } else if v < s.kind.num(&s.spec, "logic_low") { false } else { was };
                if is != was { s.heard.insert(pin, is); changed |= s.with(&self.avg, t, &self.rewired, |p, cx| p.edge(cx, pin, is, t)); }
            }
        }
        for (i, c) in self.chips.iter_mut().enumerate().filter(|(_, c)| c.running) {
            for pin in 0..CHIP_PINS as u8 {
                let bit = 1u64 << pin;
                let p = usize::from(pin);
                let pulled = (c.pads.pull_up & bit != 0, c.pads.pull_down & bit != 0);
                let level = match c.nets[p] {
                    // nothing is wired to it, so only its own pull decides
                    None => if pulled.0 { Some(true) } else if pulled.1 { Some(false) } else { continue },
                    Some(_) if c.pads.driven & bit != 0 || self.followed.contains(&Listener::Chip(i, pin)) => None,
                    Some(net) if state.inst.anchored[net] && state.inst.joined(net, c.gnd) || pulled.0 || pulled.1 => { let v = state.inst.across(net, c.gnd); if v > c.vdd * 0.75 { Some(true) } else if v < c.vdd * 0.25 { Some(false) } else { None } }
                    // a wire that hangs in the air picks up the mains around it
                    Some(_) => c.kind.flag(&c.spec, "floating_noise").then_some(self.hum),
                };
                if let Some(level) = level.filter(|l| c.known[p] != Some(*l)) {
                    c.known[p] = Some(level); c.port.push_edge(t, pin, level);
                    for (_, ear) in c.ears.iter_mut().filter(|e| e.0 == pin) { let baud = ear.baud(); if let Some((end, byte)) = ear.hear(t, level) { c.port.push_byte(end, pin, baud, byte); } }
                }
            }
            for &pin in adc_pins_for(c.family) {
                let Some(net) = c.nets[usize::from(pin)] else { continue };
                let v = (state.v[net] - state.v[c.gnd]) as f32;
                let seen = &mut c.seen[usize::from(pin)];
                // nan compares as different, so the first value always goes out
                if !((v - *seen).abs() < 0.0002) { *seen = v; c.port.analog.borrow_mut().push((pin, v)); }
            }
        }
        changed
    }

    /// Finds the inputs that follow each PWM, UART or RMT pin, through whatever is in between:
    /// it holds the pin low, then high, and looks who hears the difference.
    fn reach(&mut self) {
        self.follow.clear();
        for (i, pin, _) in self.sources.clone() {
            let net = self.chips[i].nets[usize::from(pin)].expect("a source is wired");
            let (gnd, v33, ohms) = (self.chips[i].gnd, self.chips[i].v33, self.chips[i].num("pin_ohms"));
            let others: Vec<Drive> = self.drives(None).into_iter().filter(|d| !(d.net == net && (d.to == gnd || d.to == v33) && d.how != How::Pull)).collect();
            let [low, high] = [gnd, v33].map(|to| { let mut d = others.clone(); d.push(Drive { net, to, volts: 0.0, ohms, how: How::Contact }); self.solve(&d).1 });
            let mut found = Vec::new();
            for (k, s) in self.slots.iter().enumerate() {
                let (pins, gnd) = s.part.listens();
                for p in pins {
                    let (n, g) = (s.net(p), s.net(gnd));
                    if high.joined(n, g) && low.across(n, g) < s.kind.num(&s.spec, "logic_low") && high.across(n, g) > s.kind.num(&s.spec, "logic_high") { found.push(Listener::Part(k, p)); }
                }
            }
            for (k, c) in self.chips.iter().enumerate().filter(|(_, c)| c.running) {
                for (p, n) in c.nets.iter().enumerate().filter_map(|(p, n)| n.map(|n| (p, n))) {
                    if (k, p) != (i, usize::from(pin)) && c.pads.driven >> p & 1 == 0 && high.joined(n, c.gnd) && low.across(n, c.gnd) < c.vdd * 0.25 && high.across(n, c.gnd) > c.vdd * 0.75 { found.push(Listener::Chip(k, p as u8)); }
                }
            }
            if !found.is_empty() { self.follow.insert((i, pin), found); }
        }
        self.followed = self.follow.iter().filter(|((c, p), _)| self.chips[*c].pwm[usize::from(*p)].is_some()).flat_map(|(_, l)| l.iter().copied()).collect();
    }

    /// Tells the parts on PWM lines the frequency and duty, and the others that there is none.
    fn clock_parts(&mut self) {
        let mut clocked: BTreeMap<(usize, &'static str), (f64, f64)> = BTreeMap::new();
        for ((c, p), who) in &self.follow {
            let Some(signal) = self.chips[*c].pwm[usize::from(*p)] else { continue };
            for l in who { if let Listener::Part(k, pin) = l { clocked.insert((*k, pin), signal); } }
        }
        for (k, s) in self.slots.iter_mut().enumerate() {
            for pin in s.part.listens().0 {
                let new = clocked.get(&(k, *pin)).copied();
                if new.is_none() && !s.clocked.contains_key(pin) { continue; }
                match new { Some(n) => { s.clocked.insert(pin, n); } None => { s.clocked.remove(pin); s.heard.remove(pin); } }
                s.with(&self.avg, self.last, &self.rewired, |p, cx| p.pwm(cx, pin, new));
            }
        }
    }

    /// Queues the edges of PWM lines for the chips that listen to one, for the time until `to`.
    pub fn clock_chips(&mut self, from: u64, to: u64) {
        for ((c, p), who) in &self.follow {
            let Some((hz, duty)) = self.chips[*c].pwm[usize::from(*p)] else { continue };
            let period = (HZ as f64 / hz) as u64;
            let high = (period as f64 * duty) as u64;
            if period < 20 * US || high == 0 || high >= period { continue; }
            for l in who {
                let Listener::Chip(k, pin) = l else { continue };
                for n in from / period..=to / period {
                    for (t, level) in [(n * period, true), (n * period + high, false)] {
                        if t >= from && t < to && self.chips[*k].running { self.chips[*k].known[usize::from(*pin)] = Some(level); self.chips[*k].port.push_edge(t, *pin, level); }
                    }
                }
            }
        }
    }

    fn pads(&mut self, chip: usize, t: u64, pads: &Pads) {
        if self.chips[chip].pads == *pads { return; }
        self.account(t);
        self.chips[chip].pads = *pads;
        self.settle(t);
        self.plan();
    }
    fn uart(&mut self, chip: usize, t: u64, pins: u64, baud: u32, byte: u8) {
        for pin in (0..CHIP_PINS as u8).filter(|p| pins >> p & 1 != 0) {
            let free = &mut self.chips[chip].line_free[usize::from(pin)];
            // a start bit, eight data bits and a stop bit, one byte after another
            let bit = HZ / u64::from(baud);
            let start = t.max(*free);
            let end = start + 10 * bit;
            *free = end;
            self.show_bits(chip, pin, start, std::iter::once((false, bit)).chain((0..8).map(|i| (byte >> i & 1 != 0, bit))).chain([(true, bit)]));
            for l in self.follow.get(&(chip, pin)).into_iter().flatten() { if let Listener::Chip(k, rx) = l { self.chips[*k].hear_byte(start, end, *rx, baud, byte); } }
            if let Some(tx_net) = self.chips[chip].nets[usize::from(pin)] {
                let from_gnd = self.chips[chip].gnd;
                self.byte_to_slots(None, from_gnd, tx_net, baud, start, byte);
            }
        }
    }
    fn find_sources(&self) -> Vec<(usize, u8, u16)> { self.chips.iter().enumerate().flat_map(|(i, c)| c.sources().map(move |(p, signal)| (i, p, signal))).collect() }
    /// One transfer of a chip's SPI unit: it reaches the parts whose clock and data input follow
    /// those pins, and the one whose data output is wired back answers.
    fn spi(&mut self, chip: usize, t: u64, pins: SpiPins, tx: &[u8], want: usize) -> Vec<u8> {
        let lines = (pins.sclk | pins.mosi) & ((1u64 << CHIP_PINS) - 1);
        if lines & !self.chips[chip].spi != 0 {
            self.account(t);
            self.chips[chip].spi |= lines;
            self.sources = self.find_sources();
            self.settle(t);
            self.reach();
        }
        let Some(sck_net) = (0..CHIP_PINS as u8).find(|p| pins.sclk >> p & 1 != 0).and_then(|p| self.chips[chip].nets[usize::from(p)]) else { return vec![0xff; want]; };
        let Some(mosi_net) = (0..CHIP_PINS as u8).find(|p| pins.mosi >> p & 1 != 0).and_then(|p| self.chips[chip].nets[usize::from(p)]) else { return vec![0xff; want]; };
        let miso_net = pins.miso.and_then(|p| self.chips[chip].nets[usize::from(p)]);
        let master_gnd = self.chips[chip].gnd;
        self.account(t);
        let answer = self.spi_chain(None, t, master_gnd, sck_net, mosi_net, miso_net, tx, want);
        self.settle(t);
        self.plan();
        answer
    }
    fn bits(&mut self, chip: usize, pin: u8, bits: &[bool]) {
        // S3 DevKitC-1 carries an onboard WS2812 RGB LED on GPIO 48.
        if self.chips[chip].family == EspKind::S3 && pin == 48 && bits.len() >= 24 {
            let mut chain = esp_soc::devices::Ws2812Chain::new(1);
            chain.from_bits(bits);
            self.chips[chip].rgb = chain.leds[0];
        }
        // a WS2812 bit lasts 1.25 us, and how long it is high says which one it is
        self.show_bits(chip, pin, self.last, bits.iter().flat_map(|b| if *b { [(true, US * 4 / 5), (false, US * 9 / 20)] } else { [(true, US * 2 / 5), (false, US * 17 / 20)] }).chain([(false, 0)]));
        for l in self.follow.get(&(chip, pin)).cloned().unwrap_or_default() {
            if let Listener::Part(k, _) = l { self.slots[k].with(&self.avg, self.last, &self.rewired, |p, cx| p.bits(cx, bits)); }
        }
    }

    /// Runs everything the parts have planned up to `t`, in order. A chip only runs the parts it
    /// is wired to, so that it cannot carry another chip's parts into that chip's future.
    pub fn advance(&mut self, t: u64, chip: Option<usize>) {
        let mine = |s: &Slot| chip.is_none_or(|c| s.near == 0 || s.near >> c & 1 != 0);
        while let Some((at, k)) = self.slots.iter().enumerate().filter(|(_, s)| mine(s)).filter_map(|(k, s)| Some((s.part.due()?, k))).min().filter(|(at, _)| *at <= t) {
            // Most of what an ESP8266 runs touches no pin, and the circuit stays as it is.
            let processor = self.slots[k].part.lx106().is_some();
            if !processor { self.account(at); }
            self.slots[k].with(&self.avg, at, &self.rewired, |p, cx| p.run(cx, at));
            if processor {
                self.deliver_lx_uart(k, at);
                if self.slots[k].part.lx106().is_some_and(|b| !b.felt()) { continue; }
                self.account(at);
            }
            self.settle(at);
            self.propagate_air(at);
        }
        self.plan();
    }
    pub(crate) fn plan(&mut self) {
        for (i, c) in self.chips.iter().enumerate() {
            let due = self.slots.iter().filter(|s| s.near == 0 || s.near >> i & 1 != 0).filter_map(|s| s.part.due()).min();
            c.port.due.set(due.map_or(NEVER, |t| c.port.to_chip(t.saturating_sub(c.port.start.get()))));
        }
    }

    /// The wired pins of a chip that a peripheral drives, for `set_pwm`.
    pub fn signal_pins(&self, chip: usize) -> Vec<u8> {
        let c = &self.chips[chip];
        (0..CHIP_PINS as u8).filter(|p| c.nets[usize::from(*p)].is_some() && c.pads.signals[usize::from(*p)] != 256).collect()
    }
    /// The pins a chip's UARTs listen to, and how fast.
    pub fn set_ears(&mut self, chip: usize, pins: impl Iterator<Item = (u8, u32)>) {
        let ears = &mut self.chips[chip].ears;
        let mut old = std::mem::take(ears);
        for (pin, baud) in pins {
            let mut ear = old.iter().position(|e| e.0 == pin).map(|i| old.swap_remove(i)).unwrap_or_default();
            ear.0 = pin; ear.1.tune(baud); ears.push(ear);
        }
    }
    /// Ends the bytes whose last bit nothing followed.
    pub(crate) fn hear_out(&mut self, t: u64) {
        for c in &mut self.chips {
            for (pin, ear) in &mut c.ears { if let Some((end, byte)) = ear.until(t) { c.port.push_byte(end, *pin, ear.baud(), byte); } }
        }
        for k in self.avr_slots.clone() { if let Some(b) = self.slots[k].part.avr() { b.hear_out(t); } }
    }
    pub fn set_pwm(&mut self, chip: usize, pwm: [Option<(f64, f64)>; CHIP_PINS], radio: bool) {
        self.chips[chip].radio = radio;
        if self.chips[chip].pwm != pwm { self.chips[chip].pwm = pwm; }
    }
    pub fn set_sleep(&mut self, chip: usize, sleep: u8) {
        self.chips[chip].sleep = sleep;
    }

    /// Ends a millisecond at `t`: the parts move on, the circuit is stamped anew, and the boards
    /// whose supply came up or broke down are returned.
    pub fn tick(&mut self, t: u64) -> Vec<(String, Power)> {
        self.account(t);
        if self.weight > 0.0 {
            // steady circuits must stay bit for bit the same, or nothing could be remembered
            let w = self.weight;
            for x in self.sum.v.iter_mut() { *x = round(*x / w, 4); }
            for x in self.sum.amps.iter_mut() { *x = round(*x / w, 7); }
            for x in self.sum.watts.iter_mut() { *x /= w; }
            self.avg = std::mem::take(&mut self.sum); self.weight = 0.0;
        }
        self.hum = (2.0 * std::f64::consts::PI * 50.0 * t as f64 / HZ as f64).sin() + self.noise.normal() * 0.7 > 0.0;
        let mut said = BTreeSet::new();
        self.check_avr_pin_currents();
        for s in &mut self.slots {
            let id = s.spec.id.clone();
            s.with(&self.avg, t, &self.rewired, |p, cx| p.tick(cx, 0.001, &mut Say { id: &id, warnings: &mut said }));
        }
        self.propagate_air(t);
        let mut events = Vec::new();
        for i in 0..self.chips.len() {
            // S3/C3 use shared AnalogInputs without a per-read noise field, so jitter wired ADC
            // inputs once per millisecond around the solved voltage when adc_noise_mv > 0.
            let family = self.chips[i].family;
            if family != EspKind::Classic && self.chips[i].running {
                let noise_v = self.chips[i].num("adc_noise_mv") / 1000.0;
                if noise_v > 0.0 {
                    let gnd = self.chips[i].gnd;
                    let mut samples = Vec::new();
                    for &pin in adc_pins_for(family) {
                        if let Some(net) = self.chips[i].nets[usize::from(pin)] {
                            let base = self.avg.v.get(net).copied().unwrap_or(0.0) - self.avg.v.get(gnd).copied().unwrap_or(0.0);
                            if base > 0.001 {
                                let v = (base + self.noise.normal() * noise_v).max(0.0) as f32;
                                samples.push((pin, v));
                            }
                        }
                    }
                    if !samples.is_empty() {
                        self.chips[i].port.analog.borrow_mut().extend(samples);
                    }
                }
            }
            if let Some(e) = self.power(i, &mut said) { events.push((self.chips[i].spec.id.clone(), e)); }
        }
        // wiring that is wrong for a moment, as while a board starts, is no mistake
        let mut wrong = BTreeSet::new();
        self.grounds(&mut wrong);
        self.wrong.retain(|w, _| wrong.contains(w));
        for w in wrong { if t - *self.wrong.entry(w.clone()).or_insert(t) > HZ { said.insert(w); } }
        self.taps(&mut said);
        for w in said {
            let e = self.warnings.entry(parts::without_values(&w)).or_insert_with(|| (w.clone(), t, t));
            // the values in it follow once a second, so that it can be read
            if t - e.1 > HZ { (e.0, e.1) = (w, t); }
            e.2 = t;
        }
        self.warnings.retain(|_, w| t - w.2 < HZ);
        self.stamp();
        self.rebuild_wire_groups();
        let sources = self.find_sources();
        if sources != self.sources || self.rewired.take() || (!sources.is_empty() && t - self.follow_at > HZ / 20) {
            self.sources = sources; self.follow_at = t;
            self.reach();
        }
        self.clock_parts();
        self.settle(t);
        self.plan();
        events
    }

    fn power(&mut self, i: usize, said: &mut BTreeSet<String>) -> Option<Power> {
        let c = &mut self.chips[i];
        let mut say = Say { id: &c.spec.id, warnings: said };
        let volts = |n: usize| self.avg.v.get(n).unwrap_or(&0.0) - self.avg.v.get(c.gnd).unwrap_or(&0.0);
        let amps = |d: usize| self.avg.amps.get(d).copied().unwrap_or(0.0);
        (c.vdd, c.vin_volts, c.reg_amps) = (round(volts(c.v33).max(0.0), 3), round(volts(c.vin), 3), round(amps(c.reg_diode), 5));
        let num = |key: &str| c.kind.num(&c.spec, key);
        let (usb, reg) = (amps(c.usb_diode) * 1000.0, c.reg_amps * 1000.0);
        if usb > num("usb_max_ma") { say.warn(format!("{usb:.0} mA through its USB cable. A USB port gives about {:.0} mA, so feed the load from its own supply.", num("usb_max_ma"))); }
        if reg >= num("regulator_max_ma") * 0.99 { say.warn(format!("{reg:.0} mA from the 3.3 V regulator, which gives {:.0} mA at most. The voltage drops and the chip may reset.", num("regulator_max_ma"))); }
        if c.vdd > num("max_volts") { say.warn(format!("{:.1} V on the 3V3 pin destroys the chip. It takes {} V at most.", c.vdd, num("max_volts"))); }
        for (pin, d) in &c.clamps { let ma = amps(*d) * 1000.0; if ma > 0.5 { say.warn(format!("pin {pin} is pushed above 3.3 V, and {ma:.0} mA goes through its protection diode. Use a voltage divider.")); } }
        if let Some(s) = &self.state {
            for &(ci, pin, ma) in &s.pin_ma {
                if ci == i && ma > num("pin_max_ma") { say.warn(format!("pin {pin}: {ma:.0} mA. A pin gives {:.0} mA at most.", num("pin_max_ma"))); }
            }
        }
        let held = volts(c.en) < c.vdd * 0.5;
        if c.powered && (c.vdd < num("brownout_volts") || held) { c.powered = false; return Some(Power::Off); }
        if !c.powered && c.vdd > num("power_on_volts") && !held { c.powered = true; return Some(Power::On); }
        None
    }

    /// Warns about signals between circuits that share no ground.
    fn grounds(&self, said: &mut BTreeSet<String>) {
        let Some(s) = &self.state else { return };
        for slot in &self.slots {
            let (pins, gnd) = slot.part.listens();
            for pin in slot.part.needs() {
                if s.inst.anchored[slot.net("V+")] && !s.inst.anchored[slot.net(pin)] { Say { id: &slot.spec.id, warnings: said }.warn(format!("nothing drives {pin}. An input left open reads anything.")); }
            }
            for pin in pins {
                let (n, g) = (slot.net(pin), slot.net(gnd));
                if s.inst.anchored[n] && !s.inst.joined(n, g) { Say { id: &slot.spec.id, warnings: said }.warn(format!("the signal on {pin} comes from a circuit that does not share its ground. Join the grounds.")); }
            }
        }
        for c in self.chips.iter().filter(|c| c.running) {
            for (pin, net) in c.nets.iter().enumerate().filter_map(|(p, n)| n.map(|n| (p, n))) {
                if s.inst.anchored[net] && !s.inst.joined(net, c.gnd) { Say { id: &c.spec.id, warnings: said }.warn(format!("the signal on pin {pin} comes from a circuit that does not share its ground. Join the grounds.")); }
            }
        }
    }

    /// Works out which I2C devices each chip can reach, and on which pins.
    fn taps(&mut self, said: &mut BTreeSet<String>) {
        let found: Vec<(usize, u8, Rc<RefCell<dyn I2cDevice>>)> = self.slots.iter().enumerate().filter_map(|(k, s)| {
            let (a, d) = s.part.i2c(&Cx { kind: &s.kind, spec: &s.spec, nets: &s.nets, avg: &self.avg, now: self.last, rewired: &self.rewired })?;
            Some((k, a, d))
        }).collect();
        for (n, (k, a, _)) in found.iter().enumerate() {
            let s = &self.slots[*k];
            if let Some((o, ..)) = found[..n].iter().find(|(o, b, _)| a == b && self.slots[*o].net("SDA") == s.net("SDA") && self.slots[*o].net("SCL") == s.net("SCL")) {
                Say { id: &s.spec.id, warnings: said }.warn(format!("it has the same I2C address, 0x{a:02X}, as {} on the same bus.", self.slots[*o].spec.id));
            }
        }
        for &slot in &self.lx_slots {
            let board=&self.slots[slot];
            let mut attached=Vec::new();
            if let Some(state)=&self.state {
                let sol=&state.inst;
                let gpio=|net| crate::esp8266::PINS.iter().find_map(|&(name,pin)|
                    (board.net(name)==net).then_some(pin as u8));
                for (k,address,device) in &found {
                    let s=&self.slots[*k];
                    let gnd=s.net("GND");
                    let (sda,scl)=(s.net("SDA"),s.net("SCL"));
                    let Some(pins)=gpio(sda).zip(gpio(scl)) else { continue };
                    let supply = if s.kind.pins.iter().any(|p| p == "VCC") { "VCC" } else { "V+" };
                    if pins.0==pins.1 || !sol.joined(board.net("GND"),gnd)
                        || sol.across(s.net(supply),gnd) <= s.kind.num(&s.spec,"min_volts").min(2.7)
                        || sol.across(sda,gnd)<1.5 || sol.across(scl,gnd)<1.5 { continue; }
                    attached.push(crate::esp8266::Connection { pins, address:*address, device:device.clone() });
                }
            }
            if let Some(b)=self.slots[slot].part.lx106(){b.set_taps(attached);}
        }
        for c in &self.chips {
            let taps = found.iter().map(|(k, a, device)| {
                let s = &self.slots[*k];
                let pin = |net: usize| c.nets.iter().position(|n| *n == Some(net)).map(|p| p as u8);
                let volts = |n: usize| self.avg.v.get(n).unwrap_or(&0.0) - self.avg.v.get(s.net("GND")).unwrap_or(&0.0);
                let (sda, scl) = (s.net("SDA"), s.net("SCL"));
                let supply = if s.kind.pins.iter().any(|p| p == "VCC") { "VCC" } else { "V+" };
                // both lines rest high, or no transfer can start
                let live = volts(s.net(supply)) > s.kind.num(&s.spec, "min_volts").min(2.7) && volts(sda) > 1.5 && volts(scl) > 1.5;
                let pins = pin(sda).zip(pin(scl));
                Tap { pins: pins.unwrap_or((200 + *k as u8 % 50, 255)), address: (live && pins.is_some()).then_some(*a), device: device.clone() }
            }).collect();
            *c.port.taps.borrow_mut() = taps;
        }
        if !self.avr_slots.is_empty() {
            self.refresh_avr_links();
        }
    }

    pub(crate) fn take_lx106_frames(&mut self, until:u64, out:&mut Vec<Transmission>) {
        for &k in &self.lx_slots {
            let s=&mut self.slots[k];
            let Some(board)=s.part.lx106() else { continue };
            for p in board.take_packets(until) {
                out.push(Transmission {
                    source:s.spec.id.clone(), port:None, air:false, channel:Some(p.channel), ht_center:None, pose:s.spec.pose.clone(),
                    power:s.kind.num(&s.spec,"tx_dbm"), loss:s.kind.num(&s.spec,"antenna_loss_db"),
                    arrives:p.at+airtime_us(p.bytes.len())*US, frame:p.bytes,
                });
            }
        }
    }
    pub(crate) fn take_lx106_air_frames(&mut self, until:u64, out:&mut Vec<Transmission>) {
        for &k in &self.lx_slots {
            let s=&mut self.slots[k];
            let Some(board)=s.part.lx106() else { continue };
            for p in board.take_air_packets(until) {
                let is_data = p.bytes.first().is_some_and(|b| (b >> 2) & 3 == 2);
                let air_us = if is_data { (20 + (p.bytes.len() as u64 + 4) / 3).min(520) } else { airtime_us(p.bytes.len()).min(600) };
                out.push(Transmission {
                    source:s.spec.id.clone(), port:None, air:true, channel:Some(p.channel), ht_center:None, pose:s.spec.pose.clone(),
                    power:s.kind.num(&s.spec,"tx_dbm"), loss:s.kind.num(&s.spec,"antenna_loss_db"),
                    arrives:p.at+air_us*US, frame:p.bytes,
                });
            }
        }
    }
    pub(crate) fn receive_lx106_air(&mut self, tx:&Transmission, noise:&mut Noise) {
        for &k in &self.lx_slots {
            let s=&mut self.slots[k];
            if tx.source==s.spec.id || tx.channel.is_none(){continue;}
            let Some(b)=s.part.lx106() else {continue};
            if !b.scanning_all() && b.air_channel()!=tx.channel {continue;}
            let Some(rssi)=tx.heard(&s.spec.pose,s.kind.num(&s.spec,"sensitivity_dbm"),
                s.kind.num(&s.spec,"radio_loss_percent"),noise) else {continue};
            b.receive_air(tx.arrives,&tx.frame,rssi,tx.channel.unwrap_or(1));
        }
    }
    pub(crate) fn receive_lx106(&mut self, tx:&Transmission, noise:&mut Noise)->bool {
        let mut ack=false;
        for &k in &self.lx_slots {
            let s=&mut self.slots[k];
            if tx.source==s.spec.id || tx.channel.is_none(){continue;}
            let Some(b)=s.part.lx106() else {continue};
            if b.channel()!=tx.channel {continue;}
            let Some(rssi)=tx.heard(&s.spec.pose,s.kind.num(&s.spec,"sensitivity_dbm"),
                s.kind.num(&s.spec,"radio_loss_percent"),noise) else {continue};
            ack|=b.receive(tx.arrives,&tx.frame,rssi);
        }
        ack
    }

    pub(crate) fn lx106(&mut self, id: &str) -> Option<&mut crate::esp8266::Board> {
        self.slots.iter_mut().find(|s| s.spec.id == id)?.part.lx106()
    }
    /// Every ESP8266 that runs firmware, with where it stands.
    pub(crate) fn lx106_boards(&mut self) -> impl Iterator<Item = (&mut crate::esp8266::Board, &PartSpec)> {
        self.slots.iter_mut().filter_map(|s| Some((s.part.lx106()?, &s.spec))).filter(|(b, _)| b.programmable())
    }
    pub(crate) fn load_esp8266(&mut self, id: &str, kind: &str, program: crate::esp8266::Program) -> Result<(), String> {
        let board = self.slots.iter_mut().find(|s| s.spec.id == id && s.spec.kind == kind)
            .and_then(|s| s.part.lx106()).ok_or("ESP8266 target changed during the build. Select the board and upload again.")?;
        board.upload(program, self.last)?;
        self.resample();
        Ok(())
    }
    pub(crate) fn resample(&mut self) { self.settle(self.last); self.plan(); }
    pub fn take_esp8266_serial(&mut self) -> Vec<(String, Vec<u8>)> {
        self.slots.iter_mut().filter_map(|s| {
            let out = s.part.lx106()?.take_serial();
            (!out.is_empty()).then(|| (s.spec.id.clone(), out))
        }).collect()
    }

    pub fn touch(&mut self, id: &str, value: &Value) {
        if let Some(c) = self.chips.iter_mut().find(|c| c.spec.id == id) {
            for (name, pressed) in ["EN", "BOOT"].into_iter().zip(&mut c.pressed) { if let Some(v) = value[name].as_bool() { *pressed = v; } }
            self.rewired.set(true);
        }
        if let Some(s) = self.slots.iter_mut().find(|s| s.spec.id == id) {
            s.with(&self.avg, self.last, &self.rewired, |p, cx| p.touch(cx, value));
            self.propagate_air(self.last);
            self.plan();
        }
    }
    fn propagate_air(&mut self, t: u64) {
        let mut emitted: Vec<(usize, Value, Vec<parts::Ambient>)> = Vec::new();
        for (k, s) in self.slots.iter_mut().enumerate() {
            let mut batch = Vec::new();
            s.with(&self.avg, t, &self.rewired, |p, cx| p.emit(cx, &mut batch));
            if !batch.is_empty() { emitted.push((k, s.spec.pose.clone(), batch)); }
        }
        if emitted.is_empty() { return; }
        let mut changed = false;
        for (from, pose, batch) in emitted {
            for (_, s) in self.slots.iter_mut().enumerate().filter(|(k, _)| *k != from) {
                let d = |key: &str| pose[key].as_f64().unwrap_or(0.0) - s.spec.pose[key].as_f64().unwrap_or(0.0);
                let dist_m = ((d("x").powi(2) + d("y").powi(2) + d("z").powi(2)).sqrt() / 1000.0).max(0.05);
                for ev in &batch {
                    changed |= s.with(&self.avg, t, &self.rewired, |p, cx| p.hear(cx, ev, dist_m));
                }
            }
        }
        if changed { self.settle(t); }
    }
    pub fn sense(&mut self, id: &str, value: &Value) { if let Some(s) = self.slots.iter_mut().find(|s| s.spec.id == id) { s.with(&self.avg, self.last, &self.rewired, |p, cx| p.sense(cx, value)); } }
    pub fn warnings(&self) -> impl Iterator<Item = &String> { self.warnings.values().map(|w| &w.0) }

    /// What the page draws, for every part.
    pub fn show(&mut self) -> Map<String, Value> {
        let mut out = Map::new();
        // All voltages in one connected circuit are against the same point: a board's ground, or else
        // the first part's that has one.
        let grounds: Vec<usize> = self.chips.iter().map(|c| c.gnd).chain(self.slots.iter().filter_map(Slot::ground)).collect();
        for s in &mut self.slots {
            let mut o = Map::new();
            s.with(&self.avg, self.last, &self.rewired, |p, cx| p.show(cx, &mut o));
            let volts = |n: usize| self.avg.v.get(n).copied().unwrap_or(0.0);
            // a pin that hangs in the air has no voltage worth telling
            let firm = |n: usize| self.state.as_ref().is_some_and(|s| s.inst.anchored.get(n) == Some(&true));
            let against = |n: usize| self.state.as_ref().and_then(|s| grounds.iter().find(|g| s.inst.joined(n, **g)));
            if !grounds.is_empty() { o.insert("pins".into(), s.kind.pins.iter().zip(&s.nets).filter(|(_, n)| firm(**n)).filter_map(|(p, n)| Some((p.clone(), json!(round(volts(*n) - volts(*against(*n)?), 2))))).collect::<Map<_, _>>().into()); }
            if !o.is_empty() { out.insert(s.spec.id.clone(), Value::Object(o)); }
        }
        for c in &self.chips {
            let volts = |n: usize| round(self.avg.v.get(n).unwrap_or(&0.0) - self.avg.v.get(c.gnd).unwrap_or(&0.0), 2);
            let mut pins: Map<String, Value> = c.nets.iter().enumerate().filter_map(|(p, n)| Some((p.to_string(), json!(volts((*n)?))))).collect();
            let extras: &[(&str, usize)] = match c.family {
                EspKind::Classic => &[("VIN", c.vin), ("3V3", c.v33), ("EN", c.en), ("GND", c.gnd), ("GND2", c.gnd)],
                EspKind::S3 => &[("5V", c.vin), ("3V3", c.v33), ("3V3_2", c.v33), ("RST", c.en), ("GND", c.gnd), ("GND2", c.gnd), ("GND3", c.gnd), ("GND4", c.gnd)],
                EspKind::C3 => &[("5V", c.vin), ("3V3", c.v33), ("GND", c.gnd)],
            };
            for &(name, net) in extras { pins.insert(name.into(), json!(volts(net))); }
            let ma = |d: usize| round(self.avg.amps.get(d).unwrap_or(&0.0) * 1000.0, 2);
            let off = c.vdd < 1.8;
            let row = match c.family {
                EspKind::Classic => json!({ "pins": pins, "led": ma(c.led_diode), "off": off, "ma": ma(c.reg_diode), "usb": ma(c.usb_diode) }),
                EspKind::S3 => json!({ "pins": pins, "rgb": if off { [0, 0, 0] } else { c.rgb }, "off": off, "ma": ma(c.reg_diode), "usb": ma(c.usb_diode) }),
                EspKind::C3 => json!({ "pins": pins, "led": !off && ma(c.led_diode) > 0.1, "off": off, "ma": ma(c.reg_diode), "usb": ma(c.usb_diode) }),
            };
            out.insert(c.spec.id.clone(), row);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::Catalog;

    fn setup(parts: &[(&str, &str, Value)], wires: &[(&str, &str)]) -> Fabric {
        let raw = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../web/catalog.json")).unwrap();
        let catalog = Catalog::parse(&raw).unwrap();
        let specs: Vec<(PartSpec, Rc<Kind>)> = parts
            .iter()
            .map(|(id, kind, props)| {
                let spec: PartSpec = serde_json::from_value(json!({"id": id, "kind": kind, "props": props})).unwrap();
                let k = catalog.kind(kind).unwrap();
                (spec, k)
            })
            .collect();
        let joins: Vec<(String, String)> = wires.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        let mut f = Fabric::default();
        f.set_scene(&specs, &joins);
        f.run_chip(0, Some((0, 0)));
        f
    }

    #[test]
    fn unplug_live_pwm_then_remove_board() {
        let mut f = setup(&[("b", "esp32", json!({})), ("s", "servo", json!({}))],
                          &[("b.25", "s.SIG"), ("b.GND", "s.GND")]);
        let mut pwm = [None; CHIP_PINS];
        pwm[25] = Some((50.0, 0.075));
        f.set_pwm(0, pwm, false);
        for ms in 1..=5 { f.tick(ms * (HZ / 1000)); }
        assert!(f.slots[0].clocked.contains_key("SIG"));
        let board = &f.chips[0];
        let servo = &f.slots[0];
        let parts = [(board.spec.clone(), board.kind.clone()), (servo.spec.clone(), servo.kind.clone())];
        f.set_scene(&parts, &[("b.GND".into(), "s.GND".into())]);
        assert!(f.slots[0].clocked.is_empty());
        f.set_scene(&parts, &[("b.25".into(), "s.SIG".into()), ("b.GND".into(), "s.GND".into())]);
        assert!(f.slots[0].clocked.contains_key("SIG"));
        f.set_scene(&parts[1..], &[]);
        assert!(f.slots[0].clocked.is_empty());
    }

    #[test]
    fn pwm_step_on_led_does_not_false_alarm_but_short_warns() {
        let mut f = setup(
            &[("b", "esp32", json!({})), ("r", "resistor", json!({"ohms": 220})), ("d", "led", json!({}))],
            &[("b.18", "r.1"), ("r.2", "d.A"), ("d.K", "b.GND")],
        );
        let mut t = 0u64;
        for _ in 0..5 { t += HZ / 1000; f.tick(t); }
        let mut pwm = [None; CHIP_PINS];
        for duty in [0.0, 0.8, 0.0, 0.9, 0.25, 0.8] {
            pwm[18] = Some((5000.0, duty));
            f.set_pwm(0, pwm, false);
            t += HZ / 1000;
            f.tick(t);
            let warns: Vec<&String> = f.warnings().collect();
            assert!(!warns.iter().any(|w| w.contains("pin 18:")), "false alarm at duty {duty}: {warns:?}");
        }

        // PWM shorted directly to GND at 50% duty (~55 mA > 40 mA) still warns.
        let mut f = setup(&[("b", "esp32", json!({}))], &[("b.18", "b.GND")]);
        let mut pwm = [None; CHIP_PINS];
        pwm[18] = Some((5000.0, 0.5));
        f.set_pwm(0, pwm, false);
        f.tick(HZ / 1000);
        f.tick(2 * HZ / 1000);
        assert!(f.warnings().any(|w| w.contains("pin 18:")), "expected PWM short warning: {:?}", f.warnings().collect::<Vec<_>>());

        // DC output shorted directly to GND (~110 mA > 40 mA) still warns.
        let mut f = setup(&[("b", "esp32", json!({}))], &[("b.18", "b.GND")]);
        let mut pads = Pads::default();
        pads.driven = 1 << 18;
        pads.level = 1 << 18;
        f.pads(0, 0, &pads);
        f.tick(HZ / 1000);
        f.tick(2 * HZ / 1000);
        assert!(f.warnings().any(|w| w.contains("pin 18:")), "expected DC short warning: {:?}", f.warnings().collect::<Vec<_>>());
    }
}
