//! What each part does electrically. A part puts elements into the circuit, may drive or listen
//! to digital lines with exact timing, and is moved on once a millisecond with the solved voltages.
use crate::catalog::{Kind, PartSpec};
use crate::circuit::Circuit;
use esp_periph::i2c::I2cDevice;
use serde_json::{Map, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, VecDeque};
use std::rc::Rc;

mod basic;
mod climate;
mod course;
pub(crate) mod displays;
mod drivers;
mod instruments;
mod matrix;
mod pca9685;
mod power;
pub(crate) use power::ManualBoard;
mod rfid;
mod rtc;
mod sensors;
mod wave2_sensors;

/// Bench time in cycles of 240 MHz, the ESP32's bus clock in the engine.
pub const HZ: u64 = 240_000_000;
pub const US: u64 = HZ / 1_000_000;

/// Something between two nets that can change at any moment: a source of `volts`, one too weak
/// to count as driving, or a contact that joins them.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Drive { pub net: usize, pub to: usize, pub volts: f64, pub ohms: f64, pub how: How }
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum How { Source, Pull, Contact, Gpio12ma, Gpio40ma }

/// Voltages, and the current and heat of each element, averaged over the last millisecond.
#[derive(Default)]
pub struct Averages { pub v: Vec<f64>, pub amps: Vec<f64>, pub watts: Vec<f64> }

/// What a part can see: its own settings, wiring and the last solved voltages.
pub struct Cx<'a> {
    pub kind: &'a Kind,
    pub spec: &'a PartSpec,
    /// net of each of the kind's pins, then of its internal nodes
    pub nets: &'a [usize],
    pub avg: &'a Averages,
    pub now: u64,
    /// set when a switch or contact changed which nets are joined
    pub rewired: &'a Cell<bool>,
}
impl Cx<'_> {
    pub fn num(&self, key: &str) -> f64 { self.kind.num(self.spec, key) }
    pub fn flag(&self, key: &str) -> bool { self.kind.flag(self.spec, key) }
    pub fn text(&self, key: &str) -> Option<&str> { self.kind.text(self.spec, key) }
    pub fn setting(&self, position: f64) -> f64 { self.kind.setting(position) }
    pub fn position(&self, setting: f64) -> f64 { self.kind.position(setting) }
    /// Where the part's control stands before anyone touches it.
    pub fn start(&self) -> f64 { self.spec.props.get("start").and_then(Value::as_f64).unwrap_or(self.kind.control.as_ref().map_or(0.5, |c| c.start)) }
    pub fn net(&self, pin: &str) -> usize {
        let i = self.kind.pins.iter().position(|p| p == pin).unwrap_or_else(|| panic!("catalog.json has no pin {pin} on {}", self.spec.kind));
        self.nets[i]
    }
    /// One of the part's internal nodes.
    pub fn inner(&self, i: usize) -> usize { self.nets[self.kind.pins.len() + i] }
    /// Average voltage of `a` against `b`.
    pub fn volts(&self, a: &str, b: &str) -> f64 { self.across(self.net(a), self.net(b)) }
    pub fn across(&self, a: usize, b: usize) -> f64 { self.avg.v.get(a).unwrap_or(&0.0) - self.avg.v.get(b).unwrap_or(&0.0) }
    /// Average current through one of this part's elements, by the number `Circuit::add` gave.
    pub fn amps(&self, element: usize) -> f64 { self.avg.amps.get(element).copied().unwrap_or(0.0) }
    pub fn watts(&self, element: usize) -> f64 { self.avg.watts.get(element).copied().unwrap_or(0.0) }
    pub fn drive(&self, pin: &str, gnd: &str, volts: f64, ohms: f64) -> Drive { Drive { net: self.net(pin), to: self.net(gnd), volts, ohms, how: How::Source } }
    /// A closed contact between two pins.
    pub fn joins(&self, a: &str, b: &str, ohms: f64) -> Drive { Drive { net: self.net(a), to: self.net(b), volts: 0.0, ohms, how: How::Contact } }
    /// A logic output, which joins its pin to the supply or to ground.
    pub fn output(&self, pin: &str, high: bool, ohms: f64) -> Drive { self.joins(pin, if high { "V+" } else { "GND" }, ohms) }
    pub fn hex(&self, key: &str) -> u8 { self.text(key).and_then(|s| u8::from_str_radix(s.trim_start_matches("0x"), 16).ok()).unwrap_or(self.num(key) as u8) }
}

/// Collects what is wrong with the circuit, for the page.
pub struct Say<'a> { pub id: &'a str, pub warnings: &'a mut BTreeSet<String> }
impl Say<'_> { pub fn warn(&mut self, text: String) { self.warnings.insert(format!("{}: {text}", self.id)); } }

/// A warning without the values measured in it, which are numbers followed by a unit. Two that
/// differ only in those are the same warning.
pub fn without_values(text: &str) -> String {
    let words: Vec<&str> = text.split(' ').collect();
    let unit = |w: &str| ["V", "mV", "A", "mA", "W", "mW", "rpm", "°C", "%"].contains(&w.trim_end_matches(['.', ',', ';', ':']));
    let value = |w: &str| w.trim_start_matches('-').starts_with(|c: char| c.is_ascii_digit()) && w.parse::<f64>().is_ok();
    words.iter().enumerate().map(|(i, w)| if value(w) && words.get(i + 1).is_some_and(|u| unit(u)) { "#" } else { w }).collect::<Vec<_>>().join(" ")
}

#[allow(unused_variables)]
pub trait Part {
    /// React immediately to board supply and reset signals after a solve.
    fn sample_board(&mut self, _cx:&Cx, _solved:&crate::circuit::Solution)->bool { false }
    /// Optional processor embedded in a board using the shared event queue.
    fn lx106(&mut self) -> Option<&mut crate::esp8266::Board> { None }
    /// Optional native AVR processor running synchronously inside `Fabric`.
    fn avr(&mut self) -> Option<&mut crate::avr::Board> { None }
    /// How many nodes the part has inside, besides its pins.
    fn inner(&self) -> usize { 0 }
    /// Puts the part's resistances, sources and diodes into the circuit, as they are now.
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {}
    /// The part's digital outputs. They are part of every solve, also between milliseconds.
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {}
    /// Pins the part watches for level changes, and the pin they are measured against.
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&[], "") }
    /// A watched pin changed at `t`. Returns whether the part's outputs changed.
    fn edge(&mut self, cx: &Cx, pin: &str, high: bool, t: u64) -> bool { false }
    /// A watched pin follows a PWM output: frequency and duty (0 to 1), or none any more.
    fn pwm(&mut self, cx: &Cx, pin: &str, signal: Option<(f64, f64)>) {}
    /// Pins that do nothing sensible unless something decides their level.
    fn needs(&self) -> &'static [&'static str] { &[] }
    /// The clock, data in and data out pins of the part's SPI side, and what goes over them. The
    /// part itself knows whether it is selected.
    fn spi_pins(&self) -> Option<[&'static str; 3]> { None }
    fn spi(&mut self, cx: &Cx, tx: &[u8], want: usize) -> Vec<u8> { vec![0xff; want] }
    /// A watched pin received a stream of addressable-LED bits.
    fn bits(&mut self, cx: &Cx, bits: &[bool]) {}
    /// When the part next changes an output on its own, and doing so. `run` is only called when due.
    fn due(&self) -> Option<u64> { None }
    fn run(&mut self, cx: &Cx, t: u64) {}
    /// Moves the part on by `dt` seconds, with the voltages of the last millisecond.
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {}
    /// A hand on the part. None means it let go.
    fn touch(&mut self, cx: &Cx, value: &Value) {}
    /// What the world does to the part, worked out by the page's physics and light.
    fn sense(&mut self, cx: &Cx, value: &Value) {}
    /// Airborne signals produced by the part, delivered to nearby parts without a wire.
    fn emit(&mut self, cx: &Cx, out: &mut Vec<Ambient>) {}
    /// Receives an airborne signal emitted by another part at `dist_m` metres. Returns whether
    /// an output changed immediately.
    fn hear(&mut self, cx: &Cx, signal: &Ambient, dist_m: f64) -> bool { false }
    /// What the page draws.
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {}
    /// The part's I2C side: its address and the device behind it, on the pins SDA and SCL.
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> { None }
}

/// Airborne signal emitted by a part to nearby parts without a wire (IR pulses, buzzer sound).
#[derive(Clone, Debug)]
pub enum Ambient {
    /// Demodulated IR carrier edges as `(bench_cycle, carrier_on)` transitions.
    Ir { edges: Vec<(u64, bool)> },
    /// Sound pressure level in dB SPL referenced to 0.1 m distance.
    Sound { db: f64 },
}

/// Makes the electrical side of a part. A breadboard is only wiring, and a board is a `Chip`.
pub fn build(kind: &str, cx: &Cx) -> Option<Box<dyn Part>> {
    Some(match kind {
        "resistor" => Box::new(basic::Resistor),
        "button" => Box::new(basic::Button::default()),
        "slide" => Box::new(basic::Slide::default()),
        "pot" => Box::new(basic::Pot::new(cx)),
        "ldr" => Box::new(basic::Ldr::new(cx)),
        "tmp36" => Box::new(basic::Tmp36::new(cx)),
        "diode" => Box::new(basic::Diode::default()),
        "led" => Box::new(basic::Led::default()),
        "rgb" => Box::new(basic::Rgb::default()),
        "buzzer" => Box::new(basic::Buzzer::default()),
        "joystick" => Box::new(basic::Joystick::default()),
        "router" => Box::new(basic::Router),
        "laptop" => Box::new(basic::Laptop),
        "keypad" => Box::new(basic::Keypad::default()),
        "encoder" => Box::new(basic::Encoder::default()),
        "uno" | "nano" | "promini" | "mega" => Box::new(crate::avr::Board::new(kind)),
        "nodemcu" | "d1mini" => Box::new(crate::esp8266::Board::default()),
        "supply" => Box::new(power::Supply::default()),
        "battery9" | "aa4" => Box::new(power::Battery::default()),
        "cap" => Box::new(power::Cap::default()),
        "npn" => Box::new(drivers::Npn::default()),
        "mosfet" => Box::new(drivers::Mosfet::default()),
        "l298n" => Box::new(drivers::L298n::default()),
        "stepper" => Box::new(drivers::Stepper::default()),
        "shift" => Box::new(drivers::Shift::default()),
        "motor" => Box::new(power::Motor::default()),
        "relay" => Box::new(power::Relay::default()),
        "servo" | "fbservo" => Box::new(power::Servo::new(cx, kind == "fbservo")),
        "sonar" => Box::new(sensors::Sonar::new(cx)),
        "dht" => Box::new(sensors::Dht::new(cx)),
        "pir" => Box::new(sensors::Pir::default()),
        "mpu" => Box::new(sensors::Mpu::new(cx)),
        "ds18b20" => Box::new(climate::Ds18b20::new(cx)),
        "bme280" => Box::new(climate::Bme280::new(cx)),
        "gas" => Box::new(climate::Gas::new(cx)),
        "digit" => Box::new(displays::Digit::default()),
        "clock4" => Box::new(displays::Clock4::default()),
        "tft" => Box::new(displays::Tft::default()),
        "oled" => Box::new(displays::Oled::default()),
        "lcd" => Box::new(displays::Lcd::default()),
        "ring" => Box::new(displays::Ring::new(cx)),
        "soil" => Box::new(course::Soil::new(cx)),
        "waterlevel" => Box::new(course::WaterLevel::new(cx)),
        "rtc" => Box::new(rtc::Rtc::new(cx)),
        "matrix" => Box::new(matrix::Matrix::default()),
        "meter" => Box::new(instruments::Meter::default()),
        "funcgen" => Box::new(instruments::FuncGen::default()),
        "irrx" => Box::new(wave2_sensors::IrRx::default()),
        "remote" => Box::new(wave2_sensors::Remote::default()),
        "flame" => Box::new(wave2_sensors::Flame::new(cx)),
        "sound" => Box::new(wave2_sensors::Sound::new(cx)),
        "hall" => Box::new(wave2_sensors::Hall::new(cx)),
        "tilt" => Box::new(wave2_sensors::Tilt::new(cx)),
        "touchpad" => Box::new(wave2_sensors::Touchpad::default()),
        "loadcell" => Box::new(wave2_sensors::LoadCell::new(cx)),
        "pca9685" => Box::new(pca9685::Pca9685::default()),
        "rfid" => Box::new(rfid::Rfid::new(cx)),
        _ => return None,
    })
}

/// Output changes a part has planned, in time order.
#[derive(Default)]
struct Plan(VecDeque<(u64, bool)>);
impl Plan {
    fn at(&mut self, t: u64, level: bool) { self.0.push_back((t, level)); }
    fn due(&self) -> Option<u64> { self.0.front().map(|p| p.0) }
    /// The level the output takes at `t`, if it changes then.
    fn take(&mut self, t: u64) -> Option<bool> { self.0.pop_front_if(|p| p.0 <= t).map(|p| p.1) }
}

/// A small repeatable noise source with a bell-shaped spread of 1.
pub struct Noise(u64);
impl Default for Noise { fn default() -> Self { Noise(0x9e37_79b9_7f4a_7c15) } }
impl Noise {
    pub fn uniform(&mut self) -> f64 { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; (self.0 >> 11) as f64 / (1u64 << 53) as f64 }
    pub fn normal(&mut self) -> f64 { (0..12).map(|_| self.uniform()).sum::<f64>() - 6.0 }
}
pub fn round(v: f64, places: i32) -> f64 { let k = 10f64.powi(places); (v * k).round() / k }

/// The current of light sources as an eye takes it in: the mean of the last 20 ms, so that the pulses of a PWM melt
/// together.
#[derive(Clone, Copy)]
pub struct Glow<const N: usize> { seen: [[f64; N]; 20], next: usize }
impl<const N: usize> Default for Glow<N> { fn default() -> Self { Glow { seen: [[0.0; N]; 20], next: 0 } } }
impl<const N: usize> Glow<N> {
    /// Takes in the mean current in mA of one more millisecond.
    pub fn take(&mut self, ma: [f64; N]) { self.seen[self.next] = ma; self.next = (self.next + 1) % self.seen.len(); }
    pub fn ma(&self) -> [f64; N] { std::array::from_fn(|i| self.seen.iter().map(|m| m[i]).sum::<f64>() / self.seen.len() as f64) }
}
