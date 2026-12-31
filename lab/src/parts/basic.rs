//! Resistors, switches, knobs, simple sensors, LEDs, the buzzer, the joystick and the keypad.
use super::*;
use serde_json::json;

fn position(v: &Value) -> Option<f64> { v.as_f64().map(|v| v.clamp(0.0, 1.0)) }

pub struct Resistor;
impl Part for Resistor {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("1"), cx.net("2"), cx.num("ohms")); }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let watts = cx.volts("1", "2").powi(2) / cx.num("ohms").max(1e-3);
        if watts > cx.num("watts") { say.warn(format!("{watts:.2} W is more than this {} W resistor can take.", cx.num("watts"))); }
    }
}

/// Pins 1 and 1b are one piece of metal, 2 and 2b another. Pressing joins them, and the contact
/// bounces for a moment before it stays.
#[derive(Default)]
pub struct Button { down: bool, closed: bool, plan: Plan, noise: Noise }
impl Part for Button {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let r = cx.num("contact_ohms");
        c.resistor(cx.net("1"), cx.net("1b"), r); c.resistor(cx.net("2"), cx.net("2b"), r);
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if self.closed { out.push(cx.joins("1", "2", cx.num("contact_ohms"))); } }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) { if let Some(closed) = self.plan.take(t) { self.closed = closed; } }
    fn touch(&mut self, cx: &Cx, v: &Value) {
        let down = v.as_f64().unwrap_or(0.0) > 0.5;
        if down == self.down { return; }
        self.down = down;
        self.plan = Plan::default();
        let (mut at, end) = (0.0, cx.num("bounce_ms") * 1000.0);
        while at < end { self.plan.at(cx.now + (at * US as f64) as u64, down); at += end * (0.05 + 0.2 * self.noise.uniform()); self.plan.at(cx.now + (at * US as f64) as u64, !down); at += end * (0.02 + 0.1 * self.noise.uniform()); }
        self.plan.at(cx.now + (at * US as f64) as u64, down);
        cx.rewired.set(true);
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.down as u8)); }
}

#[derive(Default)]
pub struct Slide { right: bool }
impl Part for Slide {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("C"), cx.net(if self.right { "B" } else { "A" }), cx.num("contact_ohms")); }
    fn touch(&mut self, cx: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.right = v > 0.5; cx.rewired.set(true); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.right as u8)); }
}

pub struct Pot { at: f64 }
impl Pot { pub fn new(cx: &Cx) -> Pot { Pot { at: cx.start() } } }
impl Part for Pot {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (r, end) = (cx.num("ohms"), cx.num("end_ohms"));
        c.resistor(cx.net("1"), cx.net("W"), r * self.at + end); c.resistor(cx.net("W"), cx.net("2"), r * (1.0 - self.at) + end);
    }
    fn touch(&mut self, _: &Cx, v: &Value) { if let Some(v) = position(v) { self.at = v; } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.at)); }
}

/// Photoresistor: its resistance falls with a power of the light, and it lags behind a change.
pub struct Ldr { to: f64, lux: f64 }
impl Ldr { pub fn new(cx: &Cx) -> Ldr { let lux = cx.setting(cx.start()); Ldr { to: lux, lux } } }
impl Part for Ldr {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let r = cx.num("ohms_10lux") * (self.lux / 10.0).powf(-cx.num("gamma"));
        c.resistor(cx.net("1"), cx.net("2"), r.min(cx.num("dark_ohms")));
    }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) { self.lux += (self.to - self.lux) * (dt / (cx.num("response_ms") / 1000.0)).min(1.0); }
    fn touch(&mut self, cx: &Cx, v: &Value) { if let Some(v) = position(v) { self.to = cx.setting(v); } }
    fn sense(&mut self, _: &Cx, v: &Value) { if let Some(lux) = v["lux"].as_f64() { self.to = lux.max(0.01); } }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(round(cx.position(self.to), 4))); out.insert("lux".into(), json!(round(self.lux, 1))); }
}

/// TMP36: 0.5 V at 0 degrees C and 10 mV a degree, following the air slowly.
pub struct Tmp36 { at: f64, celsius: f64 }
impl Tmp36 { pub fn new(cx: &Cx) -> Tmp36 { let at = cx.start(); Tmp36 { at, celsius: cx.setting(at) } } }
impl Part for Tmp36 {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let volts = cx.volts("V+", "GND");
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ua") * 1e-6));
        if volts > cx.num("min_volts") { c.source(cx.net("OUT"), cx.net("GND"), (cx.num("volts_at_0") + self.celsius * cx.num("mv_per_c") / 1000.0).clamp(0.0, volts), cx.num("out_ohms")); }
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        self.celsius += (cx.setting(self.at) - self.celsius) * (dt / cx.num("response_s")).min(1.0);
        if cx.volts("V+", "GND") < -0.5 { say.warn("power is the wrong way round. A real one gets very hot.".into()); }
    }
    fn touch(&mut self, _: &Cx, v: &Value) { if let Some(v) = position(v) { self.at = v; } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.at)); }
}

#[derive(Default)]
pub struct Diode { diode: usize }
impl Part for Diode {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { self.diode = c.diode(cx.net("A"), cx.net("K"), cx.num("vf"), cx.num("ohms")); }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) { let a = cx.amps(self.diode); if a > cx.num("max_amps") { say.warn(format!("{a:.1} A through it. It takes {} A.", cx.num("max_amps"))); } }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("ma".into(), json!(round(cx.amps(self.diode) * 1000.0, 2))); }
}

/// Warns about too much current through an LED.
fn burn(say: &mut Say, ma: f64, max: f64, what: &str) { if ma > max { say.warn(format!("{ma:.0} mA through {what}, made for {max:.0} mA. Use a larger series resistor.")); } }

#[derive(Default)]
pub struct Led { diode: usize, glow: Glow<1> }
impl Part for Led {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { self.diode = c.diode(cx.net("A"), cx.net("K"), cx.num("vf"), cx.num("ohms")); }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) { let ma = cx.amps(self.diode) * 1000.0; self.glow.take([ma]); burn(say, ma, cx.num("max_ma"), "the LED"); }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("ma".into(), json!(round(self.glow.ma()[0], 2))); }
}

#[derive(Default)]
pub struct Rgb { diodes: [usize; 3], glow: Glow<3> }
impl Part for Rgb {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        for (i, (pin, vf)) in [("R", "vf_red"), ("G", "vf_green"), ("B", "vf_blue")].into_iter().enumerate() { self.diodes[i] = c.diode(cx.net(pin), cx.net("K"), cx.num(vf), cx.num("ohms")); }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) { self.glow.take(self.diodes.map(|d| cx.amps(d) * 1000.0)); for (d, name) in self.diodes.iter().zip(["red", "green", "blue"]) { burn(say, cx.amps(*d) * 1000.0, cx.num("max_ma"), name); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("rgb".into(), json!(self.glow.ma().map(|ma| round(ma, 2)))); }
}

/// A piezo disc: it sounds at whatever frequency it is driven with.
#[derive(Default)]
pub struct Buzzer { pwm: Option<f64>, rise: Option<u64>, period: Option<u64>, seen: u64, sound_db: Option<f64> }
impl Buzzer {
    fn tone_hz(&self, cx: &Cx) -> f64 {
        // a square wave made in software counts while its edges keep coming
        let bang = self.period.filter(|p| *p > 0 && cx.now.saturating_sub(self.seen) < 3 * p + 10_000 * US).map(|p| HZ as f64 / p as f64);
        self.pwm.or(bang).filter(|hz| (cx.num("min_hz")..=cx.num("max_hz")).contains(hz)).unwrap_or(0.0)
    }
}
impl Part for Buzzer {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("+"), cx.net("-"), cx.num("ohms")); }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["+"], "-") }
    fn edge(&mut self, _: &Cx, _: &str, high: bool, t: u64) -> bool {
        if high { self.period = self.rise.map(|r| t - r); self.rise = Some(t); self.seen = t; }
        false
    }
    fn pwm(&mut self, _: &Cx, _: &str, signal: Option<(f64, f64)>) { self.pwm = signal.filter(|(_, duty)| (0.005..0.995).contains(duty)).map(|(hz, _)| hz); }
    fn tick(&mut self, cx: &Cx, _: f64, _: &mut Say) {
        let hz = self.tone_hz(cx);
        let volts = cx.volts("+", "-").abs();
        self.sound_db = (hz > 0.0 && volts > 0.2).then(|| 82.0 + 20.0 * (volts / 2.5).log10());
    }
    fn emit(&mut self, _: &Cx, out: &mut Vec<Ambient>) {
        if let Some(db) = self.sound_db.take() { out.push(Ambient::Sound { db }); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("hz".into(), json!(round(self.tone_hz(cx), 1)));
    }
}

/// Two potentiometers under a stick, and a switch to ground when it is pushed in.
#[derive(Default)]
pub struct Joystick { xy: [f64; 2], down: bool }
impl Part for Joystick {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let r = cx.num("ohms");
        for (pin, at) in [("VRX", self.xy[0]), ("VRY", self.xy[1])] {
            let at = (at + 1.0) / 2.0;
            c.resistor(cx.net("V+"), cx.net(pin), r * (1.0 - at) + 20.0); c.resistor(cx.net(pin), cx.net("GND"), r * at + 20.0);
        }
        if self.down { c.resistor(cx.net("SW"), cx.net("GND"), cx.num("contact_ohms")); }
    }
    fn touch(&mut self, cx: &Cx, v: &Value) {
        // the springs bring the stick back when the hand lets go
        let at = |i: usize| v[i].as_f64().unwrap_or(0.0).clamp(-1.0, 1.0);
        self.xy = [at(0), at(1)]; self.down = v[2].as_f64().unwrap_or(0.0) > 0.5; cx.rewired.set(true);
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("xy".into(), json!(self.xy)); out.insert("down".into(), json!(self.down)); }
}

/// A pressed key joins its row to its column.
#[derive(Default)]
pub struct Keypad { key: Option<usize> }
impl Part for Keypad {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        if let Some(k) = self.key { c.resistor(cx.nets[k / 4], cx.nets[4 + k % 4], cx.num("contact_ohms")); }
    }
    fn touch(&mut self, cx: &Cx, v: &Value) { self.key = v.as_u64().map(|k| k as usize).filter(|k| *k < 16); cx.rewired.set(true); }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("key".into(), json!(self.key)); }
}

/// KY-040: two contacts that close one after the other as the knob turns, and a switch under it.
#[derive(Default)]
pub struct Encoder { to: f64, angle: f64, down: bool }
impl Part for Encoder {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { for pin in ["CLK", "DT"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); } }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        // both are open where the knob rests; turned clockwise, CLK closes first
        let at = (self.angle / 360.0 * cx.num("pulses")).rem_euclid(1.0);
        for (pin, from, to) in [("CLK", 0.2, 0.7), ("DT", 0.4, 0.9)] { if (from..to).contains(&at) { out.push(cx.joins(pin, "GND", cx.num("contact_ohms"))); } }
        if self.down { out.push(cx.joins("SW", "GND", cx.num("contact_ohms"))); }
    }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) {
        // a wrist turns it only so fast, and it clicks into place when let go
        let most = cx.num("fastest_rpm") * 6.0 * dt;
        self.angle += (self.to - self.angle).clamp(-most, most);
    }
    fn touch(&mut self, cx: &Cx, v: &Value) {
        if let Some(a) = v[0].as_f64() { let step = 360.0 / cx.num("pulses"); self.to = (a / step).round() * step; }
        self.down = v[1].as_f64().unwrap_or(0.0) > 0.5;
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("angle".into(), json!(round(self.angle, 1))); out.insert("down".into(), json!(self.down)); }
}

/// Its network side is in `lan::laptop`, which also fills in what it is doing.
pub struct Laptop;
impl Part for Laptop {
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("on".into(), json!(cx.flag("on"))); }
}

/// The bench only draws it; its network is made in `Bench`, which also fills in who has joined.
pub struct Router;
impl Part for Router {
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("on".into(), json!(cx.flag("on"))); out.insert("clients".into(), json!(0)); }
}
