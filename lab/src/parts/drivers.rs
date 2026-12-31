//! Parts that switch more than a pin can: transistors, the L298N, the stepper with its ULN2003
//! board, and the 74HC595 shift register.
use super::*;
use crate::circuit::Element::{HalfBridge, Transistor};
use serde_json::json;
use std::f64::consts::TAU;

fn heat(say: &mut Say, watts: f64, max: f64) { if watts > max { say.warn(format!("it turns {watts:.1} W into heat. It takes {max} W at most.")); } }

/// A small NPN transistor: a base diode, and `gain` times the base current through the collector.
#[derive(Default)]
pub struct Npn { t: usize }
impl Part for Npn {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (b, k, e) = (cx.net("B"), cx.net("C"), cx.net("E"));
        c.diode(b, e, cx.num("base_volts"), cx.num("base_ohms"));
        self.t = c.add(Transistor { g: b, d: k, s: e, vth: cx.num("base_volts"), gain: cx.num("gain") / cx.num("base_ohms"), drop: 0.03, ohms: cx.num("on_ohms"), both: false });
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let ma = cx.amps(self.t) * 1000.0;
        if ma > cx.num("max_ma") { say.warn(format!("{ma:.0} mA through the collector. It takes {} mA at most.", cx.num("max_ma"))); }
        heat(say, cx.watts(self.t), cx.num("max_watts"));
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("ma".into(), json!(round(cx.amps(self.t) * 1000.0, 1))); }
}

/// An N-channel power MOSFET with the diode every one has from source to drain.
#[derive(Default)]
pub struct Mosfet { t: usize }
impl Part for Mosfet {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (g, d, s) = (cx.net("G"), cx.net("D"), cx.net("S"));
        self.t = c.add(Transistor { g, d, s, vth: cx.num("gate_volts"), gain: cx.num("amps_per_volt"), drop: 0.0, ohms: cx.num("on_ohms"), both: true });
        c.diode(s, d, 0.7, 0.02);
        // the gate itself passes nothing, so an open one keeps whatever charge it had
        c.resistor(g, s, 1e8);
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let (gate, amps) = (cx.volts("G", "S"), cx.amps(self.t));
        if gate.abs() > cx.num("max_gate_volts") { say.warn(format!("{gate:.0} V on the gate breaks it. It takes {} V.", cx.num("max_gate_volts"))); }
        if amps > cx.num("max_amps") { say.warn(format!("{amps:.0} A is more than it takes.")); }
        heat(say, cx.watts(self.t), cx.num("max_watts"));
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("ma".into(), json!(round(cx.amps(self.t) * 1000.0, 1))); }
}

/// L298N module: two H bridges, their freewheel diodes, a 5 V regulator and its jumpers.
#[derive(Default)]
pub struct L298n { bridges: [usize; 4], set: f64, five: f64, on: bool, warm: f64 }
impl Part for L298n {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (vs, gnd, five) = (cx.net("12V"), cx.net("GND"), cx.net("5V"));
        let volts = cx.volts("12V", "GND");
        if cx.flag("regulator_jumper") {
            // what the regulator gave until now is what it takes from the battery
            self.set = (volts - 1.5).clamp(0.0, 5.0);
            c.source(five, gnd, self.set, 0.1);
            c.resistor(vs, gnd, volts.max(0.5) / (self.five + 0.001));
        }
        c.resistor(five, gnd, 5.0 / (cx.num("idle_ma") / 1000.0));
        for (en, inputs, jumper) in [("ENA", ["IN1", "IN2"], "ena_jumper"), ("ENB", ["IN3", "IN4"], "enb_jumper")] {
            if cx.flag(jumper) { c.resistor(cx.net(en), five, 1.0); }
            for pin in [en].into_iter().chain(inputs) { c.resistor(cx.net(pin), gnd, 100_000.0); }
        }
        self.bridges = [0; 4];
        for (i, (inp, en, out)) in [("IN1", "ENA", "OUT1"), ("IN2", "ENA", "OUT2"), ("IN3", "ENB", "OUT3"), ("IN4", "ENB", "OUT4")].into_iter().enumerate() {
            let out = cx.net(out);
            if self.on { self.bridges[i] = c.add(HalfBridge { inp: cx.net(inp), en: cx.net(en), vs, gnd, out, vth: 1.5, drop: cx.num("drop_volts") / 2.0, ohms: cx.num("on_ohms") }); }
            c.diode(gnd, out, 0.8, 0.1); c.diode(out, vs, 0.8, 0.1);
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let (volts, logic) = (cx.volts("12V", "GND"), cx.volts("5V", "GND"));
        self.five = ((self.set - logic) / 0.1).max(0.0);
        self.on = logic > cx.num("min_logic_volts") && volts > 3.0;
        if volts > 3.0 && !self.on { say.warn(format!("its logic gets {logic:.1} V and needs {} V. Feed the 12V terminal with more than 7 V, or take the jumper off and put 5 V on the 5V terminal.", cx.num("min_logic_volts"))); }
        if cx.flag("regulator_jumper") && volts > 13.5 { say.warn(format!("{volts:.0} V is too much for its 5 V regulator. Take the jumper off above 12 V.")); }
        if volts < -0.5 { say.warn("power is the wrong way round.".into()); }
        if !self.on { return; }
        self.warm = self.bridges.iter().map(|b| cx.watts(*b)).sum();
        heat(say, self.warm, cx.num("max_watts"));
        for (i, b) in self.bridges.iter().enumerate() { let a = cx.amps(*b); if a > cx.num("max_amps") { say.warn(format!("{a:.1} A through OUT{}. It gives {} A.", i + 1, cx.num("max_amps"))); } }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) { out.insert("on".into(), json!(cx.volts("5V", "GND") > 2.0)); out.insert("watts".into(), json!(round(self.warm, 2))); }
}

/// 28BYJ-48 with its ULN2003 board. The four coils pull the rotor towards where their fields
/// point; it follows as fast as they can turn it, and slips when they turn faster.
#[derive(Default)]
pub struct Stepper { coils: [usize; 4], leds: [usize; 4], on: [bool; 4], turned: f64, at: u64, volts: f64 }
impl Stepper {
    /// Turns the rotor by its electrical angle up to `t`, with the coils as they are.
    fn turn(&mut self, cx: &Cx, t: u64) {
        let mut left = t.saturating_sub(self.at) as f64 / HZ as f64;
        self.at = self.at.max(t);
        let (x, y) = self.on.iter().enumerate().filter(|(_, on)| **on).fold((0.0, 0.0), |(x, y), (i, _)| { let a = i as f64 * TAU / 4.0; (x + a.cos(), y + a.sin()) });
        let pull = x.hypot(y) * (self.volts / cx.num("rated_volts")).clamp(0.0, 1.5);
        if pull < 0.05 { return; }
        let (to, top) = (y.atan2(x), cx.num("max_steps_s") * TAU / 4.0 * pull);
        while left > 0.0 {
            let dt = left.min(0.2 / top);
            self.turned += (to - self.turned).sin() * top * dt;
            left -= dt;
        }
    }
    fn angle(&self, cx: &Cx) -> f64 { self.turned / TAU * 4.0 / (cx.num("rotor_steps") * cx.num("gear")) * 360.0 }
}
impl Part for Stepper {
    fn inner(&self) -> usize { 4 }
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (plus, minus) = (cx.net("+"), cx.net("-"));
        for (i, pin) in ["IN1", "IN2", "IN3", "IN4"].into_iter().enumerate() {
            let (g, out) = (cx.net(pin), cx.inner(i));
            c.resistor(plus, out, cx.num("coil_ohms"));
            self.leds[i] = c.diode(plus, out, 1.9, 1000.0);
            c.diode(out, plus, 0.9, 1.0);
            c.diode(g, minus, 1.4, 2700.0);
            c.resistor(g, minus, 1e6);
            self.coils[i] = c.add(Transistor { g, d: out, s: minus, vth: 1.4, gain: 1.0, drop: 0.75, ohms: 1.0, both: false });
        }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["IN1", "IN2", "IN3", "IN4"], "-") }
    fn edge(&mut self, cx: &Cx, pin: &str, high: bool, t: u64) -> bool {
        self.turn(cx, t);
        self.on[usize::from(pin.as_bytes()[2] - b'1')] = high;
        false
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        self.turn(cx, cx.now);
        self.volts = cx.volts("+", "-") - 0.8;
        let volts = cx.volts("+", "-");
        if volts > 1.0 && volts < cx.num("rated_volts") * 0.8 { say.warn(format!("{volts:.1} V is too little to turn this {} V motor well.", cx.num("rated_volts"))); }
        if volts > cx.num("rated_volts") * 1.5 { say.warn(format!("{volts:.1} V overheats this {} V motor.", cx.num("rated_volts"))); }
        if volts < -0.5 { say.warn("power is the wrong way round.".into()); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("angle".into(), json!(round(self.angle(cx), 2)));
        out.insert("coils".into(), json!(self.leds.map(|l| round((cx.amps(l) * 1000.0 / 2.4).min(1.0), 2))));
    }
}

/// 74HC595: eight bits go in one by one, and appear on the outputs together.
#[derive(Default)]
pub struct Shift { powered: bool, bits: u8, latch: u8, data: bool, last: bool, clear: bool, off: bool, /** its outputs changed in this millisecond, so its average voltages belong to two states */ moved: bool }
impl Shift {
    fn push(&mut self, bit: bool) { if !self.clear { self.last = self.bits & 0x80 != 0; self.bits = self.bits << 1 | u8::from(bit); } }
}
impl Part for Shift {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 100_000.0);
        self.last = self.bits & 0x80 != 0;
        self.powered = cx.volts("V+", "GND") >= cx.num("min_volts");
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.powered { return; }
        let ohms = cx.num("out_ohms");
        out.push(cx.output("Q7S", self.bits & 0x80 != 0, ohms));
        if self.off { return; }
        for (i, pin) in ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7"].into_iter().enumerate() { out.push(cx.output(pin, self.latch >> i & 1 != 0, ohms)); }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["DS", "SH", "ST", "MR", "OE"], "GND") }
    fn needs(&self) -> &'static [&'static str] { &["DS", "SH", "ST", "MR", "OE"] }
    fn edge(&mut self, _: &Cx, pin: &str, high: bool, _: u64) -> bool {
        match pin {
            "DS" => { self.data = high; return false; }
            "SH" => { if high { self.push(self.data); } }
            "ST" => { if high { self.moved |= self.latch != self.bits; self.latch = self.bits; } }
            "MR" => { self.clear = !high; if !high { self.bits = 0; } }
            _ => { self.off = high; self.moved = true; }
        }
        true
    }
    fn spi_pins(&self) -> Option<[&'static str; 3]> { Some(["SH", "DS", "Q7S"]) }
    fn spi(&mut self, _: &Cx, tx: &[u8], _: usize) -> Vec<u8> {
        if !self.powered { return vec![0xff; tx.len()]; }
        tx.iter().map(|b| { let was = self.bits; for i in (0..8).rev() { self.push(b >> i & 1 != 0); } was }).collect()
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        if cx.volts("V+", "GND") < cx.num("min_volts") { (self.bits, self.latch, self.moved) = (0, 0, true); }
        // During the first powered millisecond the solver still saw
        // floating outputs. Only charge current for an actual driven level.
        if std::mem::take(&mut self.moved) || !self.powered { return; }
        let ma: f64 = ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7"].into_iter().enumerate().filter(|_| !self.off).map(|(i, q)| if self.latch >> i & 1 != 0 { cx.volts("V+", q) } else { cx.volts(q, "GND") } / cx.num("out_ohms") * 1000.0).sum();
        if ma > cx.num("max_ma") { say.warn(format!("{ma:.0} mA through all its outputs. It takes {} mA at most, so give every LED a larger resistor.", cx.num("max_ma"))); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("out".into(), json!(self.latch)); }
}
