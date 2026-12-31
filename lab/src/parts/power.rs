//! Parts that move power: the bench supply, batteries, the capacitor, the DC motor, the relay
//! and the servos.
use super::*;
use crate::circuit::Element::Transistor;
use serde_json::json;

/// An adjustable supply that holds its voltage up to its current limit, then its current.
#[derive(Default)]
pub struct Supply { out: usize, amps: f64 }
impl Part for Supply {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        // switched off, only the resistor that empties its output capacitor is left
        let (volts, ohms) = if cx.flag("on") { (cx.num("volts"), cx.num("ohms")) } else { (0.0, cx.num("off_ohms")) };
        self.out = c.limited(cx.net("+"), cx.net("-"), volts, ohms, cx.num("amps"));
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let (out, set, limit) = (cx.volts("+", "-"), cx.num("volts"), cx.num("amps"));
        self.amps = cx.amps(self.out);
        if cx.flag("on") && self.amps > limit * 0.98 && out < set * 0.98 { say.warn(format!("the load wants more than the {limit} A limit, so the voltage fell to {out:.1} V.")); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("volts".into(), json!(round(cx.volts("+", "-"), 2))); out.insert("ma".into(), json!(round(self.amps * 1000.0, 1))); out.insert("off".into(), json!(!cx.flag("on"))); }
}

/// Alkaline cells: their voltage falls as they are used up, and their resistance grows.
#[derive(Default)]
pub struct Battery { out: usize, used: f64, amps: f64 }
impl Battery {
    /// What is left, from 1 to 0, and the voltage and resistance that go with it.
    fn cell(&self, cx: &Cx) -> (f64, f64, f64) {
        let left = (cx.num("charge") / 100.0 - self.used / cx.num("mah")).clamp(0.0, 1.0);
        const CURVE: [(f64, f64); 6] = [(0.0, 0.45), (0.05, 0.66), (0.2, 0.78), (0.5, 0.86), (0.9, 0.96), (1.0, 1.0)];
        let k = CURVE.windows(2).find(|w| left <= w[1].0).map_or(1.0, |w| w[0].1 + (left - w[0].0) / (w[1].0 - w[0].0) * (w[1].1 - w[0].1));
        (left, cx.num("volts") * k, cx.num("ohms") * (1.0 + 2.0 * (1.0 - left).powi(3)))
    }
}
impl Part for Battery {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { let (_, volts, ohms) = self.cell(cx); self.out = c.limited(cx.net("+"), cx.net("-"), round(volts, 4), round(ohms, 4), f64::INFINITY); }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let left = self.cell(cx).0;
        self.amps = cx.amps(self.out);
        self.used += self.amps.max(0.0) * 1000.0 * dt / 3600.0;
        if self.amps > cx.num("max_amps") { say.warn(format!("{:.1} A is more than it can give for long. Its voltage sags to {:.1} V.", self.amps, cx.volts("+", "-"))); }
        if self.amps < -0.05 { say.warn("something charges it. Alkaline cells leak or burst when charged.".into()); }
        if left < 0.05 { say.warn("it is empty.".into()); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("volts".into(), json!(round(cx.volts("+", "-"), 2))); out.insert("ma".into(), json!(round(self.amps * 1000.0, 0))); out.insert("left".into(), json!(round(self.cell(cx).0 * 100.0, 1))); }
}

/// An electrolytic capacitor, one backward Euler step at a time.
#[derive(Default)]
pub struct Cap { volts: f64 }
impl Cap { fn ohms(cx: &Cx) -> f64 { cx.num("series_ohms") + 0.001 / (cx.num("uf") * 1e-6) } }
impl Part for Cap {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.source(cx.net("+"), cx.net("-"), round(self.volts, 4), Self::ohms(cx)); }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let across = cx.volts("+", "-");
        self.volts += (across - self.volts) / Self::ohms(cx) * dt / (cx.num("uf") * 1e-6);
        if across < -1.0 { say.warn(format!("it is the wrong way round, with {across:.1} V across it. A real one swells and bursts.")); }
        if across > cx.num("max_volts") { say.warn(format!("{across:.0} V across a {} V capacitor.", cx.num("max_volts"))); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("volts".into(), json!(round(self.volts, 2))); }
}

/// A brushed motor: the resistance and inductance of its winding, the voltage it generates as it
/// turns, and drag.
#[derive(Default)]
pub struct Motor { rpm: f64, amps: f64 }
impl Motor {
    /// The winding keeps its current going over a PWM period, which is taken as 0.1 ms.
    fn choke(cx: &Cx) -> f64 { cx.num("millihenry") / 1000.0 / 1e-4 }
}
impl Part for Motor {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { let l = Self::choke(cx); c.source(cx.net("+"), cx.net("-"), round(self.rpm / cx.num("rpm_per_volt") - self.amps * l, 4), cx.num("ohms") + l); }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let (volts, l, was) = (cx.volts("+", "-"), Self::choke(cx), self.amps);
        self.amps = (volts - self.rpm / cx.num("rpm_per_volt") + was * l) / (cx.num("ohms") + l);
        if was.abs() > 0.05 && self.amps.abs() < was.abs() * 0.02 && volts * was < 0.0 { say.warn(format!("it was switched off with {:.0} mA in its winding and nowhere for that to go. The spike destroys a transistor. Put a diode across the motor.", was.abs() * 1000.0)); }
        let top = cx.num("max_volts") * cx.num("rpm_per_volt");
        // bearings and brushes take a constant share, the propeller grows with the square of the speed
        let drag = self.rpm.signum() * (cx.num("friction_ma") + cx.num("propeller_ma") * (self.rpm / top).powi(2)) / 1000.0;
        let amps = self.amps;
        let stuck = self.rpm.abs() < 1.0 && amps.abs() * 1000.0 < cx.num("friction_ma");
        self.rpm = if stuck { 0.0 } else { self.rpm + (amps - if self.rpm.abs() < 1.0 { amps.signum() * cx.num("friction_ma") / 1000.0 } else { drag }) * cx.num("rpm_per_amp_second") * dt };
        if volts.abs() > cx.num("max_volts") * 1.2 { say.warn(format!("{volts:.1} V is too much for this {} V motor.", cx.num("max_volts"))); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("rpm".into(), json!(round(self.rpm, 0))); out.insert("ma".into(), json!(round(self.amps * 1000.0, 0))); }
}

/// The input drives a transistor, the transistor the coil, and the coil moves the contact.
#[derive(Default)]
pub struct Relay { coil: usize, on: bool, contact: bool, since: f64 }
impl Part for Relay {
    fn inner(&self) -> usize { 1 }
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (g, coil, gnd) = (cx.net("IN"), cx.inner(0), cx.net("GND"));
        c.diode(g, gnd, cx.num("base_volts"), cx.num("base_ohms"));
        c.resistor(cx.net("V+"), coil, cx.num("coil_ohms"));
        self.coil = c.add(Transistor { g, d: coil, s: gnd, vth: cx.num("base_volts"), gain: cx.num("gain") / cx.num("base_ohms"), drop: 0.03, ohms: 0.5, both: false });
        c.resistor(cx.net("COM"), cx.net(if self.contact { "NO" } else { "NC" }), cx.num("contact_ohms"));
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let volts = cx.amps(self.coil) * cx.num("coil_ohms");
        let on = volts > cx.num(if self.on { "drop_out_volts" } else { "pull_in_volts" });
        if on != self.on { self.on = on; self.since = 0.0; } else { self.since += dt * 1000.0; }
        if self.contact != self.on && self.since >= cx.num(if self.on { "operate_ms" } else { "release_ms" }) { self.contact = self.on; cx.rewired.set(true); }
        if !self.on && volts > 0.5 { say.warn(format!("its coil gets {volts:.1} V and needs {} V.", cx.num("pull_in_volts"))); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("on".into(), json!(self.contact)); }
}

/// A hobby servo: it measures the pulse it is sent, compares it with its potentiometer, and
/// drives a geared motor that needs time to speed up. A hand can hold or turn the horn.
pub struct Servo { feedback: bool, angle: f64, speed: f64, amps: f64, held: bool, pulse: Option<f64>, rise: Option<u64>, seen: u64, clocked: bool }
impl Servo {
    pub fn new(cx: &Cx, feedback: bool) -> Servo {
        let angle = cx.spec.props.get("start").and_then(Value::as_f64).unwrap_or(cx.num("travel") / 2.0);
        Servo { feedback, angle, speed: 0.0, amps: 0.0, held: false, pulse: None, rise: None, seen: 0, clocked: false }
    }
    fn powered(cx: &Cx) -> bool { cx.volts("V+", "GND") > cx.num("min_volts") }
}
impl Part for Servo {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), cx.num("rated_volts") / self.amps.max(cx.num("idle_ma") / 1000.0));
        if self.feedback && Self::powered(cx) {
            let (lo, hi) = (cx.num("fb_volts_0"), cx.num("fb_volts_180"));
            c.source(cx.net("FB"), cx.net("GND"), lo + self.angle / cx.num("travel") * (hi - lo), cx.num("fb_ohms"));
        }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["SIG"], "GND") }
    fn edge(&mut self, _: &Cx, _: &str, high: bool, t: u64) -> bool {
        if high { self.rise = Some(t); } else if let Some(r) = self.rise.take() { if !self.clocked { self.pulse = Some((t - r) as f64 / US as f64); self.seen = t; } }
        false
    }
    fn pwm(&mut self, cx: &Cx, _: &str, signal: Option<(f64, f64)>) {
        if let Some((hz, duty)) = signal { self.pulse = Some(duty / hz * 1e6); self.seen = cx.now; }
        self.clocked = signal.is_some();
    }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        if volts > cx.num("max_volts") { say.warn(format!("{volts:.1} V on a servo made for {} V at most.", cx.num("max_volts"))); }
        if volts < -0.5 { say.warn("power is the wrong way round.".into()); }
        if cx.now.saturating_sub(self.seen) > 100_000 * US { self.pulse = None; }
        let (lo, hi) = (cx.num("us_0"), cx.num("us_180")); let travel = cx.num("travel"); let slack = cx.num("deadband_us") / (hi - lo) * travel;
        let target = self.pulse.filter(|us| (lo - 300.0..=hi + 300.0).contains(us) && Self::powered(cx)).map(|us| ((us - lo) / (hi - lo) * travel).clamp(0.0, travel));
        let gap = target.map_or(0.0, |t| t - self.angle);
        let top = 60.0 / cx.num("seconds_per_60") * volts.max(0.0) / cx.num("rated_volts");
        // full power until close to the target, then less, as the control chip does
        let want = if gap.abs() <= slack { 0.0 } else { (gap * cx.num("stiffness")).clamp(-top, top) };
        let push = want / top.max(1.0);
        if self.held { self.speed = 0.0; } else {
            let step = top / (cx.num("spin_up_ms") / 1000.0) * dt;
            self.speed += (want - self.speed).clamp(-step, step);
            self.angle = (self.angle + self.speed * dt).clamp(0.0, travel);
        }
        // a motor that is not turning yet, or is held, draws its stall current
        let slip = if top > 0.0 { (push - self.speed / top).abs() } else { 0.0 };
        self.amps = (cx.num("idle_ma") + push.abs().min(1.0) * cx.num("moving_ma") + slip.min(1.0) * (cx.num("stall_ma") - cx.num("moving_ma"))) / 1000.0;
        if self.held && slip > 0.5 { say.warn(format!("held against its motor, it draws {:.0} mA.", self.amps * 1000.0)); }
    }
    fn touch(&mut self, cx: &Cx, v: &Value) { self.held = !v.is_null(); if let Some(v) = v.as_f64() { self.angle = v.clamp(0.0, cx.num("travel")); } }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("angle".into(), json!(round(self.angle, 1))); out.insert("volts".into(), json!(round(cx.volts("V+", "GND"), 2))); out.insert("ma".into(), json!(round(self.amps * 1000.0, 0)));
        if let Some(us) = self.pulse { out.insert("us".into(), json!(round(us, 0))); }
    }
}

/// USB-powered ESP8266 board with manual pins when firmware mode is off.
#[derive(Default)]
pub struct ManualBoard;
impl Part for ManualBoard {
    // One internal node for the pre-diode USB 5 V rail on NodeMCU v2 Amica (SS14 -> VIN).
    fn inner(&self) -> usize { 1 }
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let ground = cx.net("GND");
        for pin in &cx.kind.pins {
            let common = match pin.as_str() {
                "GND2" | "GND3" | "GND4" => "GND",
                "3V3_2" | "3V3_3" => "3V3",
                "RESET2" => "RESET",
                "IOREF" => "5V",
                _ => continue,
            };
            if cx.net(pin) != cx.net(common) { c.resistor(cx.net(pin), cx.net(common), 0.02); }
        }
        if !cx.flag("usb") {
            return;
        }
        if cx.kind.pins.iter().any(|p| p == "3V3") {
            c.limited(cx.net("3V3"), ground, 3.3, 0.15, 0.3);
        }
        if cx.spec.kind == "nodemcu" {
            // NodeMCU v2 Amica feeds VIN from USB 5 V through Schottky diode D1 (SS14, ~0.35 V drop).
            // A light bleed anchors VIN at ~4.65 V when unloaded while blocking external backfeed.
            let usb5 = cx.inner(0);
            let vin = cx.net("VIN");
            c.limited(usb5, ground, 5.0, 0.15, 0.5);
            c.diode(usb5, vin, 0.35, 0.1);
            c.resistor(vin, ground, 1_000.0);
        } else {
            c.limited(cx.net("5V"), ground, 5.0, 0.15, 0.5);
        }
        if cx.flag("firmware") { return; }
        let Some(pin) = cx.text("output") else { return };
        if !pin.starts_with('D') || !cx.kind.pins.iter().any(|p| p == pin) { return; }
        match cx.text("level") {
            Some("High") => { c.limited(cx.net(pin), ground, 3.3, 25.0, 0.012); }
            // Flip terminals so `Limited` caps sink current into the pin as well as source current out.
            Some("Low") => { c.limited(ground, cx.net(pin), 0.0, 25.0, 0.012); }
            _ => {}
        }
    }
}
