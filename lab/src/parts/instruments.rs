//! Bench instruments: multimeter (Off, V, mA with fuse, Ohm, continuity Beep)
//! and function generator (Sine, Square, Triangle, 50 ohm source).
use super::*;
use serde_json::json;
use std::f64::consts::TAU;

/// Self-powered handheld multimeter with 10 Mohm voltmeter input, 0.1 ohm ammeter shunt + 500 mA
/// fuse, real constant-current resistance measurement, and continuity buzzer.
#[derive(Default)]
pub struct Meter {
    shunt: usize,
    ohm_src: usize,
    blown: bool,
    last_mode: String,
    text: String,
    unit: String,
    beep: bool,
}

impl Meter {
    fn format_volts(v: f64) -> (String, String) {
        if v.abs() < 1.0 && v.abs() > 0.0005 {
            (format!("{:.1}", v * 1000.0), "mV".into())
        } else {
            (format!("{v:.2}"), "V".into())
        }
    }
    fn format_ohms(r: f64) -> (String, String) {
        if r >= 1_000_000.0 {
            (format!("{:.2}", r / 1_000_000.0), "MΩ".into())
        } else if r >= 1000.0 {
            (format!("{:.2}", r / 1000.0), "kΩ".into())
        } else {
            (format!("{r:.1}"), "Ω".into())
        }
    }
}

impl Part for Meter {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let mode = cx.text("mode").unwrap_or("V");
        // Returning the dial to Off lets the user replace a blown fuse for the next measurement.
        if mode == "Off" && self.last_mode != "Off" {
            self.blown = false;
        }
        self.last_mode = mode.into();
        self.shunt = usize::MAX;
        self.ohm_src = usize::MAX;
        match mode {
            "V" => c.resistor(cx.net("V"), cx.net("COM"), cx.num("v_ohms")),
            "mA" if !self.blown => {
                // Measure exact shunt current via a 0 V Limited element with infinite limit.
                self.shunt = c.limited(cx.net("A"), cx.net("COM"), 0.0, cx.num("shunt_ohms"), f64::INFINITY);
            }
            "Ohm" | "Beep" => {
                let test_a = (cx.num("test_ma") / 1000.0).max(1e-5);
                self.ohm_src = c.limited(cx.net("V"), cx.net("COM"), 3.0, 0.1, test_a);
            }
            _ => {}
        }
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if value.as_str() == Some("reset") || value.get("fuse").and_then(Value::as_bool) == Some(true) {
            self.blown = false;
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let mode = cx.text("mode").unwrap_or("V");
        self.beep = false;
        match mode {
            "Off" => {
                self.text = String::new();
                self.unit = String::new();
            }
            "V" => {
                let (t, u) = Self::format_volts(cx.volts("V", "COM"));
                self.text = t;
                self.unit = u;
            }
            "mA" => {
                if self.blown {
                    self.text = "FUSE".into();
                    self.unit = "mA".into();
                    say.warn("the ammeter fuse blew. Switch the dial to Off to replace it.".into());
                    return;
                }
                if self.shunt == usize::MAX { return; }
                // Current entering A and leaving COM is negative of Limited's source current.
                let amps = -cx.amps(self.shunt);
                let ma = amps * 1000.0;
                if ma.abs() > cx.num("fuse_ma") {
                    self.blown = true;
                    self.text = "FUSE".into();
                    self.unit = "mA".into();
                    cx.rewired.set(true);
                    say.warn(format!("{:.0} mA blew the {:.0} mA fuse.", ma.abs(), cx.num("fuse_ma")));
                } else {
                    self.text = format!("{ma:.1}");
                    self.unit = "mA".into();
                }
            }
            "Ohm" | "Beep" => {
                if self.ohm_src == usize::MAX { return; }
                let v = cx.volts("V", "COM");
                let i = cx.amps(self.ohm_src);
                if i < -1e-5 || v > 3.15 || v < -0.15 {
                    self.text = "LIVE".into();
                    self.unit = "Ω".into();
                    say.warn("measuring resistance on a powered circuit gives a wrong reading.".into());
                } else if i < 1e-6 {
                    self.text = "OL".into();
                    self.unit = "Ω".into();
                } else {
                    let r = (v / i).max(0.0);
                    if mode == "Beep" {
                        self.beep = r <= cx.num("beep_ohms");
                    }
                    if r > 5_000_000.0 {
                        self.text = "OL".into();
                        self.unit = "Ω".into();
                    } else {
                        let (t, u) = Self::format_ohms(r);
                        self.text = t;
                        self.unit = u;
                    }
                }
            }
            _ => {
                self.text = "ERR".into();
                self.unit = String::new();
            }
        }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("mode".into(), json!(cx.text("mode").unwrap_or("V")));
        out.insert("text".into(), json!(self.text));
        out.insert("unit".into(), json!(self.unit));
        out.insert("beep".into(), json!(self.beep));
    }
}

/// Bench function generator: sine, square or triangle output behind a real 50 ohm series impedance.
#[derive(Default)]
pub struct FuncGen {
    phase: f64,
    last_t: u64,
    volts: f64,
    on: bool,
    next_due: Option<u64>,
}

impl FuncGen {
    fn sample(shape: &str, phase: f64, vpp: f64, offset: f64) -> f64 {
        let p = phase.rem_euclid(1.0);
        let unit = match shape {
            "Square" => if p < 0.5 { 1.0 } else { -1.0 },
            "Triangle" => {
                if p < 0.25 { p * 4.0 }
                else if p < 0.75 { 2.0 - p * 4.0 }
                else { p * 4.0 - 4.0 }
            }
            _ => (p * TAU).sin(),
        };
        offset + unit * (vpp * 0.5)
    }

    fn step_cycles(shape: &str, hz: f64) -> u64 {
        let hz = hz.clamp(0.1, 100_000.0);
        let steps_per_period = if shape == "Square" {
            2.0
        } else if hz <= 500.0 {
            32.0
        } else if hz <= 2_000.0 {
            16.0
        } else if hz <= 10_000.0 {
            8.0
        } else {
            4.0
        };
        ((HZ as f64) / (hz * steps_per_period)).round().max(1.0) as u64
    }

    fn update_value(&mut self, cx: &Cx, t: u64) {
        let hz = cx.num("hertz").clamp(0.1, 100_000.0);
        let dt = t.saturating_sub(self.last_t) as f64 / HZ as f64;
        self.last_t = t;
        self.phase = (self.phase + dt * hz).rem_euclid(1.0);
        let shape = cx.text("shape").unwrap_or("Sine");
        // Quantize lightly so identical steady-state steps hit Fabric's solution memo cache.
        self.volts = round(Self::sample(shape, self.phase, cx.num("volts"), cx.num("offset")), 4);
    }

    fn format_text(cx: &Cx) -> String {
        let shape = cx.text("shape").unwrap_or("Sine");
        let hz = cx.num("hertz");
        let f = if hz >= 1000.0 { format!("{:.2} kHz", hz / 1000.0) } else { format!("{hz:.1} Hz") };
        format!("{shape} {f} {:.2} Vpp", cx.num("volts"))
    }
}

impl Part for FuncGen {
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.on { return; }
        out.push(cx.drive("OUT", "GND", self.volts, cx.num("out_ohms")));
    }
    fn due(&self) -> Option<u64> {
        self.on.then_some(self.next_due).flatten()
    }
    fn run(&mut self, cx: &Cx, t: u64) {
        if !self.on { self.next_due = None; return; }
        self.update_value(cx, t);
        let shape = cx.text("shape").unwrap_or("Sine");
        let step = Self::step_cycles(shape, cx.num("hertz"));
        self.next_due = Some(t + step);
    }
    fn tick(&mut self, cx: &Cx, _: f64, _: &mut Say) {
        let on = cx.flag("on");
        if on != self.on {
            self.on = on;
            self.last_t = cx.now;
            if on {
                self.phase = 0.0;
                self.update_value(cx, cx.now);
                let shape = cx.text("shape").unwrap_or("Sine");
                self.next_due = Some(cx.now + Self::step_cycles(shape, cx.num("hertz")));
            } else {
                self.next_due = None;
            }
            cx.rewired.set(true);
            return;
        }
        if on && self.next_due.is_none() {
            self.last_t = cx.now;
            self.update_value(cx, cx.now);
            let shape = cx.text("shape").unwrap_or("Sine");
            self.next_due = Some(cx.now + Self::step_cycles(shape, cx.num("hertz")));
        } else if on {
            // Shorten stale long deadlines immediately if the user turned frequency up.
            let shape = cx.text("shape").unwrap_or("Sine");
            let step = Self::step_cycles(shape, cx.num("hertz"));
            if self.next_due.is_some_and(|d| d > cx.now + step) {
                self.next_due = Some(cx.now + step);
            }
        }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("on".into(), json!(cx.flag("on")));
        out.insert("text".into(), json!(Self::format_text(cx)));
    }
}
