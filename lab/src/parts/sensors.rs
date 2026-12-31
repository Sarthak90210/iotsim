//! Sensors with their own timing or registers: HC-SR04, DHT22, HC-SR501 and MPU-6050.
use super::*;
use serde_json::json;

/// HC-SR04: a pulse on TRIG sends a burst of sound, and ECHO is high while it is on its way.
pub struct Sonar { target: f64, cm: Option<f64>, rise: Option<u64>, echo: bool, plan: Plan, noise: Noise }
impl Sonar { pub fn new(cx: &Cx) -> Sonar { Sonar { target: cx.start(), cm: Some(cx.setting(cx.start())), rise: None, echo: false, plan: Plan::default(), noise: Noise::default() } } }
impl Part for Sonar {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let ma = if self.plan.0.is_empty() { cx.num("idle_ma") } else { cx.num("active_ma") };
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (ma / 1000.0));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        let volts = cx.volts("V+", "GND");
        if volts > 2.0 { out.push(cx.output("ECHO", self.echo, cx.num("out_ohms"))); }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["TRIG"], "GND") }
    fn edge(&mut self, cx: &Cx, _: &str, high: bool, t: u64) -> bool {
        if high { self.rise = Some(t); return false; }
        let Some(rise) = self.rise.take() else { return false };
        if ((t.saturating_sub(rise)) as f64) < cx.num("trigger_us") * US as f64 || !self.plan.0.is_empty() || cx.volts("V+", "GND") < cx.num("min_volts") { return false; }
        let start = t + (cx.num("delay_us") * US as f64) as u64;
        let metres_per_us = (331.3 + 0.606 * cx.num("air_celsius")) / 1e6;
        let out_of_range = cx.num("timeout_ms") * 1000.0;
        let us = match self.cm {
            Some(cm) if cm <= cx.num("max_cm") => (cm.max(cx.num("min_cm")) + self.noise.normal() * cx.num("noise_cm")) / 100.0 * 2.0 / metres_per_us,
            _ => out_of_range,
        };
        self.plan.0.extend([(start, true), (start + (us * US as f64) as u64, false)]);
        false
    }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) { if let Some(level) = self.plan.take(t) { self.echo = level; } }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        if volts > 2.0 && volts < cx.num("min_volts") { say.warn(format!("{volts:.1} V is too little. This sensor needs {} V.", cx.num("min_volts"))); }
    }
    fn touch(&mut self, cx: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.target = v.clamp(0.0, 1.0); self.cm = Some(cx.setting(self.target)); } }
    fn sense(&mut self, _: &Cx, v: &Value) { self.cm = v["cm"].as_f64(); }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("busy".into(), json!(!self.plan.0.is_empty()));
        out.insert("cm".into(), json!(self.cm.map(|cm| round(cm, 1))));
        out.insert("value".into(), json!(self.target));
    }
}

/// DHT22: the board pulls the line low for a millisecond, and the sensor answers with 40 bits as
/// pulse lengths. Every answer holds the measurement made after the one before it.
pub struct Dht { at: f64, celsius: f64, low: Option<u64>, pull: bool, plan: Plan, ready: Option<(f64, f64)>, measured: u64, on_since: Option<u64>, noise: Noise }
impl Dht {
    pub fn new(cx: &Cx) -> Dht {
        let at = cx.start();
        Dht { at, celsius: cx.setting(at), low: None, pull: false, plan: Plan::default(), ready: None, measured: 0, on_since: None, noise: Noise::default() }
    }
    fn measure(&mut self, cx: &Cx) {
        self.ready = Some(((cx.num("humidity") + self.noise.normal() * 0.1).clamp(0.0, 100.0), self.celsius + self.noise.normal() * 0.05));
        self.measured = cx.now;
    }
}
impl Part for Dht {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma") / 1000.0)); }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if self.pull { out.push(cx.joins("DAT", "GND", cx.num("out_ohms"))); } }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["DAT"], "GND") }
    fn edge(&mut self, cx: &Cx, _: &str, high: bool, t: u64) -> bool {
        if !self.plan.0.is_empty() || self.pull { return false; }
        if !high { self.low = Some(t); return false; }
        let long_enough = self.low.take().is_some_and(|low| (t.saturating_sub(low)) as f64 >= cx.num("start_us") * US as f64);
        let awake = self.on_since.is_some_and(|on| (t.saturating_sub(on)) as f64 >= cx.num("wake_ms") * 1000.0 * US as f64);
        let Some((humidity, celsius)) = self.ready.filter(|_| long_enough && awake) else { return false };
        let h = (humidity * 10.0).round() as u16;
        let c = (celsius.abs() * 10.0).round() as u16 | if celsius < 0.0 { 0x8000 } else { 0 };
        let mut bytes = [(h >> 8) as u8, h as u8, (c >> 8) as u8, c as u8, 0];
        bytes[4] = bytes[..4].iter().fold(0, |s: u8, b| s.wrapping_add(*b));
        let mut at = t + 30 * US;
        let mut hold = |low: bool, us: u64| { self.plan.0.push_back((at, low)); at += us * US; };
        hold(true, 80); hold(false, 80);
        for bit in (0..40).map(|i| bytes[i / 8] >> (7 - i % 8) & 1) { hold(true, 50); hold(false, if bit == 1 { 70 } else { 26 }); }
        hold(true, 50); hold(false, 0);
        if (t - self.measured.min(t)) as f64 >= cx.num("interval_s") * HZ as f64 { self.measure(cx); }
        false
    }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) { if let Some(low) = self.plan.take(t) { self.pull = low; } }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) {
        self.celsius += (cx.setting(self.at) - self.celsius) * (dt / cx.num("response_s")).min(1.0);
        if cx.volts("V+", "GND") < cx.num("min_volts") { (self.on_since, self.ready, self.pull) = (None, None, false); self.plan.0.clear(); }
        else if self.on_since.is_none() { self.on_since = Some(cx.now); self.measure(cx); }
    }
    fn touch(&mut self, _: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.at = v.clamp(0.0, 1.0); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.at)); }
}

/// HC-SR501: its output goes high when something warm moves and stays high for a set time.
#[derive(Default)]
pub struct Pir { hand: f64, seen: f64, on: bool, left: f64, blocked: f64, powered: f64 }
impl Part for Pir {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ua") * 1e-6)); }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if cx.volts("V+", "GND") > cx.num("min_volts") { out.push(cx.drive("OUT", "GND", if self.on { cx.num("out_volts") } else { 0.0 }, cx.num("out_ohms"))); } }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) {
        if cx.volts("V+", "GND") < cx.num("min_volts") { *self = Pir { hand: self.hand, seen: self.seen, ..Pir::default() }; return; }
        self.powered += dt; self.blocked -= dt;
        let motion = self.hand.max(self.seen) > cx.num("threshold") && self.powered > cx.num("warm_up_s");
        if motion && (self.on || self.blocked <= 0.0) { self.on = true; self.left = cx.num("hold_s"); }
        else if self.on { self.left -= dt; if self.left <= 0.0 { self.on = false; self.blocked = cx.num("block_s"); } }
    }
    fn touch(&mut self, _: &Cx, v: &Value) { self.hand = v.as_f64().unwrap_or(0.0); }
    fn sense(&mut self, _: &Cx, v: &Value) { self.seen = v["motion"].as_f64().unwrap_or(0.0); }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("on".into(), json!(self.on)); }
}

/// The registers of an MPU-6050, as its I2C side sees them.
struct MpuChip { regs: [u8; 128], at: u8, first: bool, fifo: VecDeque<u8> }
impl MpuChip {
    fn new() -> MpuChip { let mut m = MpuChip { regs: [0; 128], at: 0, first: true, fifo: VecDeque::new() }; m.regs[0x6b] = 0x40; m.regs[0x75] = 0x68; m }
    fn put(&mut self, reg: usize, v: f64) { let b = (v.round().clamp(-32768.0, 32767.0) as i16).to_be_bytes(); self.regs[reg..reg + 2].copy_from_slice(&b); }
    fn asleep(&self) -> bool { self.regs[0x6b] & 0x40 != 0 }
}
impl I2cDevice for MpuChip {
    fn start(&mut self, read: bool) -> bool { if !read { self.first = true; } true }
    fn write(&mut self, b: u8) -> bool {
        if std::mem::take(&mut self.first) { self.at = b & 0x7f; return true; }
        match self.at {
            0x6b if b & 0x80 != 0 => { *self = MpuChip::new(); return true; }
            0x6a => { if b & 4 != 0 { self.fifo.clear(); } self.regs[0x6a] = b & !7; }
            0x3a..=0x60 | 0x72 | 0x73 | 0x75 => {}
            0x74 => { if self.fifo.len() < 1024 { self.fifo.push_back(b); } }
            r => self.regs[r as usize] = b,
        }
        if self.at != 0x74 { self.at = (self.at + 1) & 0x7f; }
        true
    }
    fn read(&mut self) -> u8 {
        let v = match self.at { 0x72 => (self.fifo.len() >> 8) as u8, 0x73 => self.fifo.len() as u8, 0x74 => self.fifo.pop_front().unwrap_or(0xff), r => self.regs[r as usize] };
        // reading the status, or anything when INT_RD_CLEAR is set, clears the interrupt
        if self.at == 0x3a || self.regs[0x37] & 0x10 != 0 { self.regs[0x3a] = 0; }
        if self.at != 0x74 { self.at = (self.at + 1) & 0x7f; }
        v
    }
}

/// MPU-6050 on its breakout board. It measures the pull of gravity plus every push, and how fast
/// it turns, either from the hand that tilts it or from the physics of the bench.
pub struct Mpu { chip: Rc<RefCell<MpuChip>>, tilt: [f64; 2], g: [f64; 3], dps: [f64; 3], filtered: [f64; 6], bias: [f64; 6], int: bool, plan: Plan, since: f64, noise: Noise }
impl Mpu {
    pub fn new(cx: &Cx) -> Mpu {
        let mut noise = Noise::default();
        // every chip leaves the factory with its own small offsets
        for b in cx.spec.id.bytes() { for _ in 0..b % 7 { noise.uniform(); } }
        let bias = std::array::from_fn(|i| noise.normal() * cx.num(if i < 3 { "accel_offset_g" } else { "gyro_offset_dps" }));
        Mpu { chip: Rc::new(RefCell::new(MpuChip::new())), tilt: [0.0; 2], g: [0.0, 0.0, 1.0], dps: [0.0; 3], filtered: [0.0, 0.0, 1.0, 0.0, 0.0, 0.0], bias, int: false, plan: Plan::default(), since: 0.0, noise }
    }
}
impl Part for Mpu {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma") / 1000.0));
        for pin in ["SCL", "SDA"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); }
        c.resistor(cx.net("AD0"), cx.net("GND"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        let volts = cx.volts("V+", "GND").min(3.3); let cfg = self.chip.borrow().regs[0x37];
        let high = self.int != (cfg & 0x80 != 0);
        if volts > cx.num("min_volts") && !(high && cfg & 0x40 != 0) { out.push(cx.drive("INT", "GND", if high { volts } else { 0.0 }, cx.num("out_ohms"))); }
    }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) { if let Some(level) = self.plan.take(t) { self.int = level; } }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) {
        let mut m = self.chip.borrow_mut();
        if cx.volts("V+", "GND") < cx.num("min_volts") { *m = MpuChip::new(); self.int = false; return; }
        if m.asleep() { return; }
        // the digital low-pass filter, then the sample rate divider
        let hz = [260.0, 184.0, 94.0, 44.0, 21.0, 10.0, 5.0, 260.0][(m.regs[0x1a] & 7) as usize];
        let keep = (-2.0 * std::f64::consts::PI * hz * dt).exp();
        let spread = (hz / 260.0f64).sqrt();
        for i in 0..6 {
            let (real, noise) = if i < 3 { (self.g[i], cx.num("accel_noise_g")) } else { (self.dps[i - 3], cx.num("gyro_noise_dps")) };
            self.filtered[i] = self.filtered[i] * keep + real * (1.0 - keep);
            let v = self.filtered[i] + self.bias[i] + self.noise.normal() * noise * spread;
            let full = if i < 3 { 2.0 * f64::from(1 << (m.regs[0x1c] >> 3 & 3)) } else { 250.0 * f64::from(1 << (m.regs[0x1b] >> 3 & 3)) };
            // a gyro axis on standby and the like stay at their last value
            if m.regs[0x6c] >> (5 - i) & 1 == 0 { m.put([0x3b, 0x3d, 0x3f, 0x43, 0x45, 0x47][i], v / full * 32768.0); }
        }
        m.put(0x41, (cx.num("celsius") - 36.53) * 340.0);
        self.since += dt * 1000.0;
        let every = 1.0 + f64::from(m.regs[0x19]);
        if self.since + 1e-9 < every { return; }
        self.since -= every;
        m.regs[0x3a] |= 1;
        if m.regs[0x6a] & 0x40 != 0 {
            for (bit, from, n) in [(3, 0x3b, 6), (7, 0x41, 2), (6, 0x43, 2), (5, 0x45, 2), (4, 0x47, 2)] {
                if m.regs[0x23] >> bit & 1 != 0 { for k in from..from + n { let b = m.regs[k]; if m.fifo.len() >= 1024 { m.fifo.pop_front(); m.regs[0x3a] |= 0x10; } m.fifo.push_back(b); } }
            }
        }
        if m.regs[0x38] & 1 != 0 { self.int = true; if m.regs[0x37] & 0x20 == 0 { self.plan.0.push_back((cx.now + 50 * US, false)); } }
    }
    fn touch(&mut self, _: &Cx, v: &Value) {
        let (Some(pitch), Some(roll)) = (v[0].as_f64(), v[1].as_f64()) else { return };
        let (p, r) = (pitch.to_radians(), roll.to_radians());
        self.tilt = [pitch, roll];
        self.g = [-p.sin(), p.cos() * r.sin(), p.cos() * r.cos()];
    }
    fn sense(&mut self, _: &Cx, v: &Value) {
        let three = |v: &Value| -> Option<[f64; 3]> { Some([v[0].as_f64()?, v[1].as_f64()?, v[2].as_f64()?]) };
        if let Some(g) = three(&v["g"]) { self.g = g; }
        if let Some(d) = three(&v["dps"]) { self.dps = d; }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("tilt".into(), json!(self.tilt)); out.insert("on".into(), json!(cx.volts("V+", "GND") > cx.num("min_volts")));
        out.insert("g".into(), json!(self.g.map(|g| round(g, 3))));
    }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> { Some((if cx.volts("AD0", "GND") > 1.65 { 0x69 } else { 0x68 }, self.chip.clone())) }
}
