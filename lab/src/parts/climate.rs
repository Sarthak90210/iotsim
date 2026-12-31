//! Sensors for the air: DS18B20 on its one wire, BME280 on I2C, and the MQ-2 gas sensor.
use super::*;
use serde_json::json;

/// The checksum of Maxim's 1-Wire parts.
fn crc8(bytes: &[u8]) -> u8 { bytes.iter().fold(0, |crc, b| (0..8).fold((crc, *b), |(c, b), _| (if (c ^ b) & 1 != 0 { c >> 1 ^ 0x8c } else { c >> 1 }, b >> 1)).0) }

/// What a DS18B20 does with the next time slot.
#[derive(Clone, PartialEq)]
enum Wire { Idle, Take(Take, Vec<bool>), Send(Vec<bool>, usize), Search { bit: usize, step: u8 }, Busy }
#[derive(Clone, Copy, PartialEq)]
enum Take { Rom, Match, Function, Scratch }

/// DS18B20: the board pulls the line low to start every slot, and how long it stays low is a bit.
pub struct Ds18b20 { at: f64, celsius: f64, rom: [u8; 8], pad: [u8; 9], ram: [u8; 3], state: Wire, fall: Option<u64>, pull: bool, mute: bool, plan: Plan, ready: Option<u64>, on: bool }
impl Ds18b20 {
    pub fn new(cx: &Cx) -> Ds18b20 {
        let mut rom = [0x28u8, 0, 0, 0, 0, 0, 0, 0];
        for (i, b) in cx.spec.id.bytes().enumerate() { rom[1 + i % 6] = rom[1 + i % 6].wrapping_mul(31).wrapping_add(b); }
        rom[7] = crc8(&rom[..7]);
        let at = cx.start();
        Ds18b20 { at, celsius: cx.setting(at), rom, pad: [0; 9], ram: [0x4b, 0x46, 0x7f], state: Wire::Idle, fall: None, pull: false, mute: false, plan: Plan::default(), ready: None, on: false }
    }
    fn scratch(&mut self, raw: i16) { self.pad = [raw as u8, (raw >> 8) as u8, self.ram[0], self.ram[1], self.ram[2] | 0x1f, 0xff, 0x0c, 0x10, 0]; self.pad[8] = crc8(&self.pad[..8]); }
    fn bits(bytes: &[u8]) -> Vec<bool> { bytes.iter().flat_map(|b| (0..8).map(move |i| b >> i & 1 != 0)).collect() }
    fn powered(cx: &Cx) -> bool { cx.volts("V+", "GND").max(cx.volts("DAT", "GND")) > cx.num("min_volts") }
    /// The bit to send in the slot that starts now, if it is the sensor's turn.
    fn answer(&mut self, t: u64) -> Option<bool> {
        match &mut self.state {
            Wire::Send(bits, n) => { let b = bits.get(*n).copied(); *n += 1; b }
            Wire::Search { bit, step } if *step < 2 => { let b = self.rom[*bit / 8] >> (*bit % 8) & 1 != 0; *step += 1; Some(b == (*step == 1)) }
            // it answers with zeros until the measurement is done
            Wire::Busy => Some(self.ready.is_none_or(|at| t >= at)),
            _ => None,
        }
    }
    fn take(&mut self, cx: &Cx, b: bool, t: u64) {
        if let Wire::Search { bit, step } = &mut self.state {
            if (self.rom[*bit / 8] >> (*bit % 8) & 1 != 0) != b { self.state = Wire::Idle; return; }
            (*bit, *step) = (*bit + 1, 0);
            if *bit == 64 { self.state = Wire::Take(Take::Function, Vec::new()); }
            return;
        }
        let Wire::Take(what, got) = &mut self.state else { return };
        got.push(b);
        let whole = match what { Take::Match => 64, Take::Scratch => 24, _ => 8 };
        if got.len() < whole { return; }
        let bytes: Vec<u8> = got.chunks(8).map(|c| c.iter().enumerate().fold(0, |v, (i, b)| v | u8::from(*b) << i)).collect();
        let next = |w| Wire::Take(w, Vec::new());
        self.state = match (*what, bytes[0]) {
            (Take::Rom, 0x33) => Wire::Send(Self::bits(&self.rom), 0),
            (Take::Rom, 0x55) => next(Take::Match),
            (Take::Rom, 0xcc) => next(Take::Function),
            (Take::Rom, 0xf0) => Wire::Search { bit: 0, step: 0 },
            (Take::Match, _) => if bytes == self.rom { next(Take::Function) } else { Wire::Idle },
            (Take::Scratch, _) => { self.ram.copy_from_slice(&bytes); let raw = i16::from_le_bytes([self.pad[0], self.pad[1]]); self.scratch(raw); Wire::Idle }
            (Take::Function, 0x44) => {
                // fewer bits are measured faster
                let short = 3 - (self.ram[2] >> 5 & 3);
                self.ready = Some(t + (cx.num("convert_ms") / f64::from(1u8 << short) * 1000.0) as u64 * US);
                Wire::Busy
            }
            (Take::Function, 0xbe) => Wire::Send(Self::bits(&self.pad), 0),
            (Take::Function, 0x4e) => next(Take::Scratch),
            (Take::Function, 0xb4) => Wire::Send(vec![cx.volts("V+", "GND") > cx.num("min_volts")], 0),
            _ => Wire::Idle,
        };
    }
    fn measured(&mut self, t: u64) {
        if self.ready.is_none_or(|at| t < at) { return; }
        self.ready = None;
        let keep = !0i16 << (3 - (self.ram[2] >> 5 & 3));
        self.scratch((self.celsius.clamp(-55.0, 125.0) * 16.0).round() as i16 & keep);
    }
}
impl Part for Ds18b20 {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) { c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (if self.ready.is_some() { 0.001 } else { 1e-6 })); c.resistor(cx.net("DAT"), cx.net("GND"), 1e6); }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if self.pull { out.push(cx.joins("DAT", "GND", cx.num("out_ohms"))); } }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["DAT"], "GND") }
    fn edge(&mut self, cx: &Cx, _: &str, high: bool, t: u64) -> bool {
        // the line also moves when the sensor itself pulls it
        if !self.on || self.plan.due().is_some() && self.fall.is_none() { return false; }
        self.measured(t);
        if !high {
            self.fall = Some(t);
            self.mute = false;
            let Some(bit) = self.answer(t) else { return false };
            self.mute = true;
            if !bit { self.pull = true; self.plan.at(t + 30 * US, false); }
            return !bit;
        }
        let Some(fall) = self.fall.take() else { return false };
        let low = (t - fall) as f64 / US as f64;
        if low >= 430.0 {
            self.state = Wire::Take(Take::Rom, Vec::new());
            self.plan.at(t + 30 * US, true); self.plan.at(t + 150 * US, false);
        } else if !self.mute { self.take(cx, low < 30.0, t); }
        false
    }
    fn due(&self) -> Option<u64> { self.plan.due() }
    fn run(&mut self, _: &Cx, t: u64) { if let Some(pull) = self.plan.take(t) { self.pull = pull; } }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        self.celsius += (cx.setting(self.at) - self.celsius) * (dt / cx.num("response_s")).min(1.0);
        let on = Self::powered(cx);
        // it wakes up holding 85 degrees until the first measurement
        if on && !self.on { self.scratch(85 * 16); self.state = Wire::Idle; }
        if !on { (self.pull, self.ready) = (false, None); }
        self.on = on;
        self.measured(cx.now);
        if on && cx.volts("DAT", "GND") < 0.3 && cx.volts("V+", "GND") > 2.0 { say.warn("the data line has no pull-up. Put 4.7 kilohm between DAT and V+.".into()); }
    }
    fn touch(&mut self, _: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.at = v.clamp(0.0, 1.0); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.at)); }
}

/// The calibration words of one BME280, and its compensation formulas (datasheet, appendix A).
const T: [f64; 3] = [27504.0, 26435.0, -1000.0];
const P: [f64; 9] = [36477.0, -10685.0, 3024.0, 2855.0, 140.0, -7.0, 15500.0, -14600.0, 6000.0];
const H: [f64; 6] = [75.0, 362.0, 0.0, 315.0, 50.0, 30.0];
fn fine(raw: f64) -> f64 { let d = raw / 16384.0 - T[0] / 1024.0; let e = raw / 131072.0 - T[0] / 8192.0; d * T[1] + e * e * T[2] }
fn pascals(raw: f64, fine: f64) -> f64 {
    let v1 = fine / 2.0 - 64000.0;
    let v2 = v1 * v1 * P[5] / 32768.0 + v1 * P[4] * 2.0;
    let v2 = v2 / 4.0 + P[3] * 65536.0;
    let v1 = (1.0 + (P[2] * v1 * v1 / 524288.0 + P[1] * v1) / 524288.0 / 32768.0) * P[0];
    let p = (1048576.0 - raw - v2 / 4096.0) * 6250.0 / v1;
    p + (P[8] * p * p / 2147483648.0 + p * P[7] / 32768.0 + P[6]) / 16.0
}
fn percent(raw: f64, fine: f64) -> f64 {
    let h = fine - 76800.0;
    let h = (raw - (H[3] * 64.0 + H[4] / 16384.0 * h)) * (H[1] / 65536.0 * (1.0 + H[5] / 67108864.0 * h * (1.0 + H[2] / 67108864.0 * h)));
    h * (1.0 - H[0] * h / 524288.0)
}
/// The raw reading for which `f` gives `want`; `f` rises or falls all the way.
fn invert(want: f64, top: f64, f: impl Fn(f64) -> f64) -> u32 {
    let up = f(top) > f(0.0);
    let (mut lo, mut hi) = (0.0, top);
    for _ in 0..24 { let mid = (lo + hi) / 2.0; if (f(mid) < want) == up { lo = mid } else { hi = mid } }
    lo.round() as u32
}

struct BmeChip { regs: [u8; 256], at: u8, first: bool, busy: f64, go: bool }
impl BmeChip {
    fn new() -> BmeChip {
        let mut r = [0u8; 256];
        for (i, w) in T.iter().chain(&P).enumerate() { let b = (*w as i32 as u16).to_le_bytes(); r[0x88 + 2 * i] = b[0]; r[0x89 + 2 * i] = b[1]; }
        let (h4, h5) = (H[3] as i16, H[4] as i16);
        let h2 = (H[1] as u16).to_le_bytes();
        r[0xa1] = H[0] as u8; r[0xe1] = h2[0]; r[0xe2] = h2[1]; r[0xe3] = H[2] as u8;
        r[0xe4] = (h4 >> 4) as u8; r[0xe5] = (h4 & 15 | (h5 & 15) << 4) as u8; r[0xe6] = (h5 >> 4) as u8; r[0xe7] = H[5] as u8;
        r[0xd0] = 0x60; r[0xf7] = 0x80; r[0xfa] = 0x80; r[0xfd] = 0x80;
        BmeChip { regs: r, at: 0, first: true, busy: 0.0, go: false }
    }
}
impl I2cDevice for BmeChip {
    fn start(&mut self, read: bool) -> bool { if !read { self.first = true; } true }
    fn write(&mut self, b: u8) -> bool {
        if std::mem::take(&mut self.first) { self.at = b; return true; }
        match self.at {
            0xe0 if b == 0xb6 => *self = BmeChip::new(),
            0xf4 => { self.regs[0xf4] = b; if b & 3 != 0 { self.go = true; self.regs[0xf3] |= 8; } }
            0xf2 | 0xf5 => self.regs[usize::from(self.at)] = b,
            _ => {}
        }
        // writes come as register and value pairs
        self.first = true;
        true
    }
    fn read(&mut self) -> u8 { let v = self.regs[usize::from(self.at)]; self.at = self.at.wrapping_add(1); v }
}

/// BME280 breakout: temperature, humidity and air pressure.
pub struct Bme280 { chip: Rc<RefCell<BmeChip>>, at: f64, celsius: f64, on: bool, noise: Noise }
impl Bme280 { pub fn new(cx: &Cx) -> Bme280 { let at = cx.start(); Bme280 { chip: Rc::new(RefCell::new(BmeChip::new())), at, celsius: cx.setting(at), on: false, noise: Noise::default() } } }
impl Part for Bme280 {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (cx.num("supply_ma") / 1000.0));
        for pin in ["SCL", "SDA"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); }
    }
    fn tick(&mut self, cx: &Cx, dt: f64, _: &mut Say) {
        self.celsius += (cx.setting(self.at) - self.celsius) * (dt / cx.num("response_s")).min(1.0);
        let on = cx.volts("V+", "GND") > cx.num("min_volts");
        let mut m = self.chip.borrow_mut();
        if !on && self.on { *m = BmeChip::new(); }
        self.on = on;
        let ctrl = m.regs[0xf4];
        let samples = |bits: u8| [0.0, 1.0, 2.0, 4.0, 8.0, 16.0, 16.0, 16.0][usize::from(bits & 7)];
        let (st, sp, sh) = (samples(ctrl >> 5), samples(ctrl >> 2), samples(m.regs[0xf2]));
        // measurement time from the datasheet's section 9.1
        if m.go { m.go = false; m.busy = 1.0 + 2.0 * (st + sp + sh) + 0.5 * (f64::from(u8::from(sp > 0.0)) + f64::from(u8::from(sh > 0.0))); }
        if m.busy <= 0.0 { return; }
        m.busy -= dt * 1000.0;
        if m.busy > 0.0 { return; }
        let mut noisy = |v: f64, by: f64| v + self.noise.normal() * by;
        let raw_t = invert(noisy(self.celsius, 0.005), 1048575.0, |r| fine(r) / 5120.0);
        let f = fine(f64::from(raw_t));
        let raw_p = invert(noisy(cx.num("hectopascals") * 100.0, 1.3), 1048575.0, |r| pascals(r, f));
        let raw_h = invert(noisy(cx.num("humidity"), 0.02).clamp(0.0, 100.0), 65535.0, |r| percent(r, f));
        let mut put = |reg: usize, raw: u32, on: bool| { let raw = if on { raw } else { 0x80000 }; m.regs[reg..reg + 3].copy_from_slice(&[(raw >> 12) as u8, (raw >> 4) as u8, (raw << 4) as u8]); };
        put(0xf7, raw_p, sp > 0.0); put(0xfa, raw_t, st > 0.0);
        let raw_h = if sh > 0.0 { raw_h as u16 } else { 0x8000 };
        m.regs[0xfd..0xff].copy_from_slice(&raw_h.to_be_bytes());
        m.regs[0xf3] &= !8;
        // forced mode goes back to sleep, normal mode measures again after its pause
        if ctrl & 3 == 3 { m.busy = 1.0 + 2.0 * (st + sp + sh) + [0.5, 62.5, 125.0, 250.0, 500.0, 1000.0, 10.0, 20.0][usize::from(m.regs[0xf5] >> 5)]; } else { m.regs[0xf4] &= !3; }
    }
    fn touch(&mut self, _: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.at = v.clamp(0.0, 1.0); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("value".into(), json!(self.at)); }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> { Some((cx.hex("address"), self.chip.clone())) }
}

/// MQ-2: a heated bead whose resistance falls with the gas around it, and a comparator.
pub struct Gas { ppm: f64, warm: f64, over: bool }
impl Gas { pub fn new(cx: &Cx) -> Gas { Gas { ppm: cx.setting(cx.start()), warm: 0.0, over: false } } }
impl Part for Gas {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let (vcc, gnd, ao, d) = (cx.net("V+"), cx.net("GND"), cx.net("AO"), cx.net("DO"));
        c.resistor(vcc, gnd, cx.num("heater_ohms"));
        // clean air holds it at its highest; a cold bead reads too much gas at first
        let share = (cx.num("scale") * self.ppm.powf(-cx.num("steepness"))).min(cx.num("clean_air"));
        c.resistor(vcc, ao, cx.num("ohms") * share * (0.15 + 0.85 * self.warm));
        c.resistor(ao, gnd, cx.num("load_ohms"));
        c.resistor(d, vcc, 10_000.0);
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if self.over { out.push(cx.joins("DO", "GND", 50.0)); } }
    fn tick(&mut self, cx: &Cx, dt: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let to = (volts / 5.0).powi(2).min(1.0);
        self.warm += (to - self.warm) * (dt / cx.num("warm_up_s")).min(1.0);
        self.over = volts > 2.0 && cx.volts("AO", "GND") > volts * cx.num("threshold");
        if volts > 1.0 && volts < 4.5 { say.warn(format!("its heater gets {volts:.1} V and needs 5 V, so it reads wrong.")); }
    }
    fn touch(&mut self, cx: &Cx, v: &Value) { if let Some(v) = v.as_f64() { self.ppm = cx.setting(v.clamp(0.0, 1.0)); } }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        out.insert("value".into(), json!(round(cx.position(self.ppm), 4))); out.insert("on".into(), json!(self.over)); out.insert("ppm".into(), json!(round(self.ppm, 0)));
        out.insert("lit".into(), json!(cx.volts("V+", "GND") > 2.5));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bme_formulas_and_their_inverse() {
        // the raw values of the BMP280 datasheet's worked example
        let f = fine(519888.0);
        assert!((f / 5120.0 - 25.08).abs() < 0.01);
        for (c, hpa, rh) in [(22.0, 1013.25, 55.0), (-20.0, 700.0, 5.0), (60.0, 1080.0, 95.0)] {
            let f = fine(f64::from(invert(c, 1048575.0, |r| fine(r) / 5120.0)));
            assert!((f / 5120.0 - c).abs() < 0.01);
            assert!((pascals(f64::from(invert(hpa * 100.0, 1048575.0, |r| pascals(r, f))), f) - hpa * 100.0).abs() < 1.0);
            assert!((percent(f64::from(invert(rh, 65535.0, |r| percent(r, f))), f) - rh).abs() < 0.1);
        }
    }
    #[test]
    fn one_wire_checksum() { assert_eq!(crc8(&[0x02, 0x1c, 0xb8, 0x01, 0, 0, 0]), 0xa2); }
}
