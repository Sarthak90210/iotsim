//! Second-wave sensors: IR receiver & NEC remote, flame, sound (KY-037), Hall (A3144),
//! tilt switch (SW-520D), capacitive touch button (TTP223), and 5 kg load cell with HX711.
use super::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::f64::consts::TAU;

pub(super) fn rail_check(say: &mut Say, volts: f64, min_v: f64, max_v: f64, name: &str) -> bool {
    if volts < -0.5 {
        say.warn("power is the wrong way round.".into());
        return false;
    }
    if volts > max_v {
        say.warn(format!("{volts:.1} V is above the {max_v} V limit for the {name}."));
    } else if volts > 0.5 && volts < min_v {
        say.warn(format!("{volts:.1} V is too little. The {name} needs at least {min_v} V."));
    }
    volts >= min_v
}

// --------------------------------------------------------------------------- IR remote + VS1838B

pub const REMOTE_KEYS: [&str; 21] = [
    "CH-", "CH", "CH+",
    "PREV", "NEXT", "PLAY",
    "-", "+", "EQ",
    "0", "100+", "200+",
    "1", "2", "3",
    "4", "5", "6",
    "7", "8", "9",
];
/// Standard Car-MP3 / HX1838 21-key NEC command bytes.
const REMOTE_CODES: [u8; 21] = [
    0x45, 0x46, 0x47,
    0x44, 0x40, 0x43,
    0x07, 0x15, 0x09,
    0x16, 0x19, 0x0d,
    0x0c, 0x18, 0x5e,
    0x08, 0x1c, 0x5a,
    0x42, 0x52, 0x4a,
];

fn parse_nec_key(v: &Value) -> Option<usize> {
    if let Some(i) = v.as_u64() {
        return (i < REMOTE_KEYS.len() as u64).then_some(i as usize);
    }
    if let Some(s) = v.as_str() {
        return REMOTE_KEYS.iter().position(|k| *k == s);
    }
    None
}

fn nec_cycles(us_times_2: u64) -> u64 { us_times_2 * US / 2 }

fn build_nec_frame(start: u64, addr: u16, cmd: u8) -> (Vec<(u64, bool)>, u64) {
    let mut edges = Vec::with_capacity(70);
    let mut t = start;
    // Leading burst: 9 ms mark, 4.5 ms space.
    edges.push((t, true));
    t += 9000 * US;
    edges.push((t, false));
    t += 4500 * US;
    let bytes = [((addr >> 8) & 0xff) as u8, (addr & 0xff) as u8, cmd, !cmd];
    for b in bytes {
        for bit in 0..8 {
            edges.push((t, true));
            t += nec_cycles(1125); // 562.5 us mark
            edges.push((t, false));
            t += nec_cycles(if (b >> bit) & 1 != 0 { 3375 } else { 1125 }); // 1687.5 or 562.5 us
        }
    }
    // Trailing 562.5 us stop mark.
    edges.push((t, true));
    t += nec_cycles(1125);
    edges.push((t, false));
    (edges, t)
}

fn build_nec_repeat(start: u64) -> (Vec<(u64, bool)>, u64) {
    let mut t = start;
    let mut edges = Vec::with_capacity(4);
    edges.push((t, true));
    t += 9000 * US;
    edges.push((t, false));
    t += 2250 * US;
    edges.push((t, true));
    t += nec_cycles(1125);
    edges.push((t, false));
    (edges, t)
}

/// 21-key NEC infrared remote control (battery-powered, no wires).
#[derive(Default)]
pub struct Remote {
    keys: Vec<usize>,
    outbox: Vec<Ambient>,
    busy_until: u64,
    next_repeat: Option<u64>,
}

impl Remote {
    fn nec_addr(cx: &Cx) -> u16 {
        let s = cx.text("address").unwrap_or("0x00FF");
        u16::from_str_radix(s.trim_start_matches("0x").trim_start_matches("0X"), 16).unwrap_or(0x00ff)
    }

    fn send_full(&mut self, cx: &Cx, key: usize) {
        let start = cx.now.max(self.busy_until);
        let (edges, end) = build_nec_frame(start, Self::nec_addr(cx), REMOTE_CODES[key]);
        self.busy_until = end;
        self.outbox.push(Ambient::Ir { edges });
        let repeat = ((cx.num("repeat_ms").max(40.0) * 1000.0) as u64) * US;
        self.next_repeat = Some(start + repeat);
    }
}

impl Part for Remote {
    fn due(&self) -> Option<u64> { self.next_repeat }
    fn run(&mut self, cx: &Cx, t: u64) {
        if self.keys.is_empty() {
            self.next_repeat = None;
            return;
        }
        if self.next_repeat.is_some_and(|at| at <= t) {
            let start = t.max(self.busy_until);
            let (edges, end) = build_nec_repeat(start);
            self.busy_until = end;
            self.outbox.push(Ambient::Ir { edges });
            let repeat = ((cx.num("repeat_ms").max(40.0) * 1000.0) as u64) * US;
            self.next_repeat = Some(t + repeat);
        }
    }
    fn touch(&mut self, cx: &Cx, value: &Value) {
        let mut next = Vec::new();
        if value.is_null() {
            // Release all keys.
        } else if let Some(arr) = value.as_array() {
            for item in arr {
                if let Some(k) = parse_nec_key(item) {
                    if !next.contains(&k) { next.push(k); }
                }
            }
        } else if let Some(obj) = value.as_object() {
            next.clone_from(&self.keys);
            if let Some(k) = obj.get("key").and_then(parse_nec_key) {
                let down = obj.get("down").and_then(Value::as_bool).unwrap_or(true);
                if down && !next.contains(&k) { next.push(k); }
                if !down { next.retain(|x| *x != k); }
            }
        } else if let Some(k) = parse_nec_key(value) {
            next.push(k);
        }
        let added = next.iter().find(|k| !self.keys.contains(k)).copied();
        self.keys = next;
        if let Some(key) = added {
            self.send_full(cx, key);
        } else if self.keys.is_empty() {
            self.next_repeat = None;
        }
    }
    fn emit(&mut self, _: &Cx, out: &mut Vec<Ambient>) {
        out.append(&mut self.outbox);
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let names: Vec<&str> = self.keys.iter().map(|&k| REMOTE_KEYS[k]).collect();
        out.insert("keys".into(), json!(names));
        out.insert("sending".into(), json!(cx.now < self.busy_until));
    }
}

/// VS1838B demodulated 38 kHz IR receiver: idle HIGH, pulls OUT LOW during an IR carrier mark.
#[derive(Default)]
pub struct IrRx {
    powered: bool,
    deltas: BTreeMap<u64, i32>,
    active_marks: i32,
}

impl IrRx {
    fn drain_at(&mut self, t: u64) -> bool {
        let was = self.active_marks > 0;
        while let Some((&at, _)) = self.deltas.first_key_value() {
            if at > t { break; }
            let (_, d) = self.deltas.pop_first().unwrap();
            self.active_marks = (self.active_marks + d).max(0);
        }
        (self.active_marks > 0) != was
    }
}

impl Part for IrRx {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.01) / 1000.0));
        c.resistor(cx.net("OUT"), cx.net("V+"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.powered { return; }
        if self.active_marks > 0 {
            out.push(cx.joins("OUT", "GND", cx.num("out_ohms")));
        }
    }
    fn due(&self) -> Option<u64> {
        self.powered.then(|| self.deltas.first_key_value().map(|(&t, _)| t)).flatten()
    }
    fn run(&mut self, _: &Cx, t: u64) {
        if self.powered { self.drain_at(t); }
    }
    fn hear(&mut self, cx: &Cx, signal: &Ambient, dist_m: f64) -> bool {
        let Ambient::Ir { edges } = signal else { return false };
        if !self.powered || dist_m > cx.num("range_m") { return false; }
        let mut prev = false;
        for &(at, mark) in edges {
            if mark != prev {
                *self.deltas.entry(at.max(cx.now)).or_default() += if mark { 1 } else { -1 };
                prev = mark;
            }
        }
        if prev {
            // Ensure an unbalanced mark cannot pin OUT low forever.
            if let Some(&(last, _)) = edges.last() {
                *self.deltas.entry(last.max(cx.now) + 10_000 * US).or_default() -= 1;
            }
        }
        self.drain_at(cx.now)
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let on = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "VS1838B");
        if !on && self.powered {
            self.deltas.clear();
            self.active_marks = 0;
        }
        self.powered = on;
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("lit".into(), json!(self.powered));
        out.insert("busy".into(), json!(self.powered && (self.active_marks > 0 || !self.deltas.is_empty())));
    }
}

// --------------------------------------------------------------------------- Flame sensor

/// IR photodiode + LM393 comparator module: AO falls as flame gets nearer, DO goes LOW on flame.
pub struct Flame {
    value: f64,
    on: bool,
    lit: bool,
}
impl Flame {
    pub fn new(cx: &Cx) -> Flame { Flame { value: cx.start().clamp(0.0, 1.0), on: false, lit: false } }
}
impl Part for Flame {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.01) / 1000.0));
        c.resistor(cx.net("DO"), cx.net("V+"), cx.num("pull_ohms"));
        let v = cx.volts("V+", "GND");
        if v >= cx.num("min_volts") {
            let dark = cx.num("dark_ratio");
            let bright = cx.num("bright_ratio");
            let ao = (v * (dark + (bright - dark) * self.value)).clamp(0.0, v);
            c.source(cx.net("AO"), cx.net("GND"), ao, cx.num("out_ohms"));
        }
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if self.lit && self.on {
            out.push(cx.joins("DO", "GND", 50.0));
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        self.lit = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "flame sensor");
        self.on = self.lit && cx.volts("AO", "GND") < volts * cx.num("threshold");
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() { self.value = v.clamp(0.0, 1.0); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(self.value, 4)));
        out.insert("on".into(), json!(self.on));
        out.insert("lit".into(), json!(self.lit));
    }
}

// --------------------------------------------------------------------------- Sound sensor (KY-037)

/// KY-037 electret microphone + LM393 module: AO carries an audio-like wave centered at V+/2
/// whose amplitude scales with loudness (knob or nearby buzzer), and DO goes HIGH above threshold.
pub struct Sound {
    value: f64,
    heard_power: f64,
    eff_db: f64,
    phase: f64,
    last_t: u64,
    ao: f64,
    on: bool,
    lit: bool,
    next_due: Option<u64>,
}
impl Sound {
    pub fn new(cx: &Cx) -> Sound {
        let value = cx.start().clamp(0.0, 1.0);
        let eff_db = cx.setting(value);
        Sound { value, heard_power: 0.0, eff_db, phase: 0.0, last_t: cx.now, ao: 0.0, on: false, lit: false, next_due: None }
    }
    fn amp_frac(db: f64) -> f64 { ((db - 30.0) / 80.0).clamp(0.0, 1.0) }
}
impl Part for Sound {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.01) / 1000.0));
        c.resistor(cx.net("DO"), cx.net("GND"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.lit { return; }
        out.push(cx.drive("AO", "GND", self.ao, cx.num("out_ohms")));
        if self.on {
            out.push(cx.output("DO", true, 50.0));
        }
    }
    fn hear(&mut self, _: &Cx, signal: &Ambient, dist_m: f64) -> bool {
        let Ambient::Sound { db } = signal else { return false };
        let at_dist = db - 20.0 * (dist_m.max(0.05) / 0.1).log10();
        if at_dist > 20.0 {
            self.heard_power += 10f64.powf(at_dist / 10.0);
        }
        false
    }
    fn due(&self) -> Option<u64> {
        self.lit.then_some(self.next_due).flatten()
    }
    fn run(&mut self, cx: &Cx, t: u64) {
        if !self.lit { self.next_due = None; return; }
        let volts = cx.volts("V+", "GND").max(0.0);
        let frac = Self::amp_frac(self.eff_db);
        let hz = cx.num("freq_hz").clamp(50.0, 2000.0);
        let dt = t.saturating_sub(self.last_t) as f64 / HZ as f64;
        self.last_t = t;
        self.phase = (self.phase + dt * hz).rem_euclid(1.0);
        let wave = (self.phase * TAU).sin();
        self.ao = round((volts * 0.5 + wave * volts * 0.5 * frac).clamp(0.0, volts), 4);
        if frac > 0.01 {
            let step = ((HZ as f64) / (hz * 12.0)).round().max(1.0) as u64;
            self.next_due = Some(t + step);
        } else {
            self.next_due = None;
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        self.lit = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "sound sensor");
        let knob_db = cx.setting(self.value);
        let knob_power = 10f64.powf(knob_db / 10.0);
        self.eff_db = 10.0 * (knob_power + self.heard_power).log10();
        self.heard_power = 0.0;
        let frac = Self::amp_frac(self.eff_db);
        self.on = self.lit && frac >= cx.num("threshold");
        if !self.lit {
            self.ao = 0.0;
            self.next_due = None;
            return;
        }
        if frac <= 0.01 {
            self.ao = round(volts * 0.5, 4);
            self.next_due = None;
        } else if self.next_due.is_none() {
            self.last_t = cx.now;
            self.run(cx, cx.now);
        }
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() { self.value = v.clamp(0.0, 1.0); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(self.value, 4)));
        out.insert("on".into(), json!(self.on));
        out.insert("lit".into(), json!(self.lit));
        out.insert("db".into(), json!(round(self.eff_db, 1)));
    }
}

// --------------------------------------------------------------------------- Hall sensor (A3144)

/// A3144 unipolar Hall switch module: open-collector output pulled up to V+, pulls LOW when the
/// magnetic field exceeds `operate_mt` and releases below `release_mt` (hysteresis).
pub struct Hall {
    value: f64,
    on: bool,
    lit: bool,
}
impl Hall {
    pub fn new(cx: &Cx) -> Hall { Hall { value: cx.start().clamp(0.0, 1.0), on: false, lit: false } }
    fn field_mt(cx: &Cx, dist_mm: f64) -> f64 {
        const D0_MM: f64 = 10.0;
        let d = dist_mm.max(0.0);
        cx.num("magnet_mt") * (D0_MM / (d + D0_MM)).powi(3)
    }
}
impl Part for Hall {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.01) / 1000.0));
        c.resistor(cx.net("SIG"), cx.net("V+"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if self.lit && self.on {
            out.push(cx.joins("SIG", "GND", cx.num("out_ohms")));
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        self.lit = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "A3144");
        if !self.lit {
            self.on = false;
            return;
        }
        let dist_mm = cx.setting(self.value);
        let b_mt = Self::field_mt(cx, dist_mm);
        let op = cx.num("operate_mt");
        let rel = cx.num("release_mt").min(op);
        if self.on && b_mt < rel { self.on = false; }
        else if !self.on && b_mt >= op { self.on = true; }
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() { self.value = v.clamp(0.0, 1.0); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(self.value, 4)));
        out.insert("on".into(), json!(self.on));
        out.insert("lit".into(), json!(self.lit));
    }
}

// --------------------------------------------------------------------------- Tilt switch (SW-520D)

/// SW-520D ball tilt switch module: contact closed to GND upright, opens beyond `tilt_deg`
/// (with hysteresis and contact bounce). DO is pulled up to V+, so DO reads HIGH when tilted.
pub struct Tilt {
    value: f64,
    tilted: bool,
    open: bool,
    lit: bool,
    plan: Plan,
    noise: Noise,
}
impl Tilt {
    pub fn new(cx: &Cx) -> Tilt { Tilt { value: cx.start().clamp(0.0, 1.0), tilted: false, open: false, lit: false, plan: Plan::default(), noise: Noise::default() } }
    fn schedule_bounce(&mut self, cx: &Cx, open: bool) {
        self.plan = Plan::default();
        let (mut at, end) = (0.0, cx.num("bounce_ms") * 1000.0);
        if end <= 0.0 {
            self.open = open;
            return;
        }
        while at < end {
            self.plan.at(cx.now + (at * US as f64) as u64, open);
            at += end * (0.08 + 0.18 * self.noise.uniform());
            self.plan.at(cx.now + (at * US as f64) as u64, !open);
            at += end * (0.04 + 0.12 * self.noise.uniform());
        }
        self.plan.at(cx.now + (at * US as f64) as u64, open);
        cx.rewired.set(true);
    }
}
impl Part for Tilt {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("DO"), cx.net("V+"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.open {
            out.push(cx.joins("DO", "GND", cx.num("contact_ohms")));
        }
    }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) {
        if let Some(open) = self.plan.take(t) { self.open = open; }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        self.lit = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "tilt switch");
        let deg = cx.setting(self.value);
        let th = cx.num("tilt_deg");
        let hyst = cx.num("hysteresis_deg");
        let want_open = if self.tilted { deg > th - hyst } else { deg >= th };
        if want_open != self.tilted {
            self.tilted = want_open;
            self.schedule_bounce(cx, want_open);
        }
    }
    fn touch(&mut self, cx: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() {
            self.value = v.clamp(0.0, 1.0);
        } else if let (Some(p), Some(r)) = (value[0].as_f64(), value[1].as_f64()) {
            let deg = (p.to_radians().cos() * r.to_radians().cos()).clamp(-1.0, 1.0).acos().to_degrees();
            self.value = cx.position(deg);
        }
    }
    fn sense(&mut self, cx: &Cx, value: &Value) {
        if let Some(deg) = value["deg"].as_f64() {
            self.value = cx.position(deg);
        }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(self.value, 4)));
        out.insert("on".into(), json!(self.tilted));
        out.insert("lit".into(), json!(self.lit));
    }
}

// --------------------------------------------------------------------------- Touch button (TTP223)

/// TTP223 capacitive touch pad: 60 ms response delay, momentary or toggle mode, optional active-low.
#[derive(Default)]
pub struct Touchpad {
    down: bool,
    on: bool,
    lit: bool,
    pending: Option<(u64, bool)>,
}
impl Part for Touchpad {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 3.3 / (cx.num("supply_ua").max(0.1) * 1e-6));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.lit { return; }
        let high = self.on != cx.flag("active_low");
        out.push(cx.output("SIG", high, cx.num("out_ohms")));
    }
    fn due(&self) -> Option<u64> { self.pending.map(|(t, _)| t) }
    fn run(&mut self, cx: &Cx, t: u64) {
        if let Some((at, target_down)) = self.pending.take_if(|(at, _)| *at <= t) {
            let _ = at;
            if !self.lit { return; }
            if cx.flag("toggle") {
                if target_down { self.on = !self.on; }
            } else {
                self.on = target_down;
            }
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let lit = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "TTP223");
        if !lit && self.lit {
            self.on = false;
            self.pending = None;
        }
        self.lit = lit;
    }
    fn touch(&mut self, cx: &Cx, value: &Value) {
        let down = value.as_bool()
            .or_else(|| value.as_f64().map(|v| v > 0.5))
            .unwrap_or(false);
        if down == self.down { return; }
        self.down = down;
        let delay = (cx.num("response_ms") * 1000.0) as u64 * US;
        self.pending = Some((cx.now + delay, down));
        cx.rewired.set(true);
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("on".into(), json!(self.on));
        out.insert("lit".into(), json!(self.lit));
        out.insert("down".into(), json!(self.down));
    }
}

// --------------------------------------------------------------------------- Load cell + HX711

/// 5 kg strain-gauge load cell with HX711 24-bit ADC: 10 SPS (configurable), gain pulses (25/26/27),
/// and SCK-high >= 60 us power-down mode.
pub struct LoadCell {
    value: f64,
    lit: bool,
    sleeping: bool,
    ready: bool,
    sck: bool,
    sck_rise: Option<u64>,
    pulses: u8,
    gain: u8,
    sample_u24: u32,
    dt_high: bool,
    next_sample: Option<u64>,
    noise: Noise,
}

impl LoadCell {
    pub fn new(cx: &Cx) -> LoadCell {
        LoadCell {
            value: cx.start().clamp(0.0, 1.0),
            lit: false,
            sleeping: false,
            ready: false,
            sck: false,
            sck_rise: None,
            pulses: 0,
            gain: 128,
            sample_u24: 0,
            dt_high: true,
            next_sample: None,
            noise: Noise::default(),
        }
    }

    fn period_cycles(cx: &Cx) -> u64 {
        let hz = cx.num("rate_hz").clamp(1.0, 80.0);
        (HZ as f64 / hz).round() as u64
    }

    fn take_sample(&mut self, cx: &Cx) {
        let grams = cx.setting(self.value);
        let gain_scale = f64::from(self.gain) / 128.0;
        let err_scale = 1.0 + cx.num("gain_error") / 100.0;
        let noisy_g = grams + self.noise.normal() * cx.num("noise_g");
        let raw = (cx.num("zero_offset") + noisy_g * cx.num("counts_per_g") * err_scale * gain_scale)
            .round()
            .clamp(-8_388_608.0, 8_388_607.0) as i32;
        self.sample_u24 = (raw as u32) & 0x00ff_ffff;
        self.pulses = 0;
        self.ready = true;
        self.dt_high = false;
    }
}

impl Part for LoadCell {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let ma = if self.sleeping { 0.001 } else { cx.num("supply_ma") };
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (ma.max(0.001) / 1000.0));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.lit { return; }
        out.push(cx.output("DT", self.dt_high, cx.num("out_ohms")));
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["SCK"], "GND") }
    fn edge(&mut self, cx: &Cx, _: &str, high: bool, t: u64) -> bool {
        self.sck = high;
        if !self.lit { return false; }
        if high {
            self.sck_rise = Some(t);
            if self.sleeping { return false; }
            if !self.ready && self.pulses == 0 { return false; }
            self.pulses = self.pulses.saturating_add(1);
            let next_dt = if self.pulses <= 24 {
                ((self.sample_u24 >> (24 - self.pulses)) & 1) != 0
            } else {
                self.gain = match self.pulses {
                    25 => 128,
                    26 => 32,
                    27 => 64,
                    _ => self.gain,
                };
                true
            };
            let changed = next_dt != self.dt_high;
            self.dt_high = next_dt;
            changed
        } else {
            self.sck_rise = None;
            if self.sleeping {
                self.sleeping = false;
                self.ready = false;
                self.pulses = 0;
                self.dt_high = true;
                self.next_sample = Some(t + Self::period_cycles(cx));
                return true;
            }
            if self.pulses >= 25 && self.ready {
                self.ready = false;
                self.dt_high = true;
                self.next_sample = Some(t + Self::period_cycles(cx));
            }
            if self.pulses >= 27 {
                self.pulses = 0;
            }
            false
        }
    }
    fn due(&self) -> Option<u64> {
        if !self.lit { return None; }
        let sleep_at = if self.sck && !self.sleeping { self.sck_rise.map(|r| r + 60 * US) } else { None };
        match (self.next_sample, sleep_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }
    fn run(&mut self, cx: &Cx, t: u64) {
        if !self.lit { return; }
        if self.sck && !self.sleeping && self.sck_rise.is_some_and(|r| t >= r + 60 * US) {
            self.sleeping = true;
            self.ready = false;
            self.pulses = 0;
            self.dt_high = true;
            self.next_sample = None;
            return;
        }
        if !self.sleeping && self.next_sample.is_some_and(|at| at <= t) {
            self.take_sample(cx);
            self.next_sample = None;
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let on = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "HX711");
        if on && !self.lit {
            self.sleeping = false;
            self.ready = false;
            self.pulses = 0;
            self.gain = 128;
            self.dt_high = true;
            self.next_sample = Some(cx.now + Self::period_cycles(cx));
        } else if !on && self.lit {
            self.sleeping = false;
            self.ready = false;
            self.pulses = 0;
            self.next_sample = None;
        }
        self.lit = on;
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        if let Some(v) = value.as_f64() { self.value = v.clamp(0.0, 1.0); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(self.value, 4)));
        out.insert("grams".into(), json!(round(cx.setting(self.value), 1)));
        out.insert("lit".into(), json!(self.lit));
    }
}
