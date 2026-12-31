//! PCA9685 16-channel 12-bit I2C PWM/servo driver: real register map, prescaler, auto-increment,
//! OE active-low disable, separate VCC logic and V+/VT servo power rails, and timed pulses.
use super::*;
use serde_json::json;

const PWM_PINS: [&str; 16] = [
    "PWM0", "PWM1", "PWM2", "PWM3", "PWM4", "PWM5", "PWM6", "PWM7",
    "PWM8", "PWM9", "PWM10", "PWM11", "PWM12", "PWM13", "PWM14", "PWM15",
];

struct PcaChip {
    mode1: u8,
    mode2: u8,
    prescale: u8,
    subadr: [u8; 3],
    allcalladr: u8,
    /// `[ON_L, ON_H, OFF_L, OFF_H]` per channel.
    ch: [[u8; 4]; 16],
    at: u8,
    first: bool,
}

impl Default for PcaChip {
    fn default() -> PcaChip {
        PcaChip {
            mode1: 0x11, // SLEEP=1, ALLCALL=1
            mode2: 0x04, // OUTDRV=1 (totem-pole)
            prescale: 0x1e, // ~200 Hz at 25 MHz oscillator
            subadr: [0xe2, 0xe4, 0xe8],
            allcalladr: 0xe0,
            ch: [[0, 0, 0, 0x10]; 16], // full OFF at reset
            at: 0,
            first: true,
        }
    }
}

impl PcaChip {
    fn period_cycles(&self, osc_hz: f64) -> u64 {
        let hz = (osc_hz / (4096.0 * f64::from(self.prescale.max(3)) + 4096.0)).max(1.0);
        (HZ as f64 / hz).round().max(4096.0) as u64
    }

    fn channel_edges(&self, i: usize) -> ChannelState {
        let [on_l, on_h, off_l, off_h] = self.ch[i];
        if on_h & 0x10 != 0 { return ChannelState::FullOn; }
        if off_h & 0x10 != 0 { return ChannelState::FullOff; }
        let on = u16::from(on_l) | (u16::from(on_h & 0x0f) << 8);
        let off = u16::from(off_l) | (u16::from(off_h & 0x0f) << 8);
        if on == off { return ChannelState::FullOff; }
        ChannelState::Pwm { on, off }
    }

    fn duty(&self, i: usize) -> f64 {
        if self.mode1 & 0x10 != 0 { return 0.0; }
        match self.channel_edges(i) {
            ChannelState::FullOn => 1.0,
            ChannelState::FullOff => 0.0,
            ChannelState::Pwm { on, off } => {
                let ticks = if off >= on { off - on } else { 4096 - on + off };
                round(f64::from(ticks) / 4096.0, 4)
            }
        }
    }

    fn write_reg(&mut self, reg: u8, b: u8) {
        match reg {
            0x00 => {
                // Writing RESTART=1 while asleep is ignored; writing SLEEP=0 wakes the oscillator.
                let was_sleep = self.mode1 & 0x10 != 0;
                let restart = if b & 0x80 != 0 && !was_sleep { 0 } else { b & 0x80 };
                self.mode1 = (b & 0x7f) | restart;
            }
            0x01 => self.mode2 = b & 0x1f,
            0x02..=0x04 => self.subadr[(reg - 0x02) as usize] = b,
            0x05 => self.allcalladr = b,
            0x06..=0x45 => {
                let off = (reg - 0x06) as usize;
                self.ch[off / 4][off % 4] = b;
            }
            0xfa..=0xfd => {
                let slot = (reg - 0xfa) as usize;
                for c in &mut self.ch { c[slot] = b; }
            }
            0xfe => {
                // Per datasheet, PRE_SCALE can only be modified while SLEEP=1.
                if self.mode1 & 0x10 != 0 {
                    self.prescale = b.max(3);
                }
            }
            _ => {}
        }
    }

    fn read_reg(&self, reg: u8) -> u8 {
        match reg {
            0x00 => self.mode1,
            0x01 => self.mode2,
            0x02..=0x04 => self.subadr[(reg - 0x02) as usize],
            0x05 => self.allcalladr,
            0x06..=0x45 => {
                let off = (reg - 0x06) as usize;
                self.ch[off / 4][off % 4]
            }
            0xfe => self.prescale,
            _ => 0,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChannelState { FullOn, FullOff, Pwm { on: u16, off: u16 } }

impl I2cDevice for PcaChip {
    fn start(&mut self, read: bool) -> bool { if !read { self.first = true; } true }
    fn write(&mut self, b: u8) -> bool {
        if std::mem::take(&mut self.first) {
            self.at = b;
            return true;
        }
        let reg = self.at;
        self.write_reg(reg, b);
        if self.mode1 & 0x20 != 0 { // AI auto-increment
            self.at = self.at.wrapping_add(1);
        }
        true
    }
    fn read(&mut self) -> u8 {
        let v = self.read_reg(self.at);
        if self.mode1 & 0x20 != 0 {
            self.at = self.at.wrapping_add(1);
        }
        v
    }
}

/// PCA9685 16-channel PWM breakout board.
pub struct Pca9685 {
    chip: Rc<RefCell<PcaChip>>,
    powered: bool,
    oe_disabled: bool,
    out_level: [bool; 16],
    period_start: u64,
    next_due: Option<u64>,
}

impl Default for Pca9685 {
    fn default() -> Pca9685 {
        Pca9685 {
            chip: Rc::new(RefCell::new(PcaChip::default())),
            powered: false,
            oe_disabled: false,
            out_level: [false; 16],
            period_start: 0,
            next_due: None,
        }
    }
}

impl Pca9685 {
    fn evaluate(&mut self, cx: &Cx, t: u64) {
        let m = self.chip.borrow();
        if !self.powered || self.oe_disabled || m.mode1 & 0x10 != 0 {
            self.out_level = [false; 16];
            self.next_due = None;
            return;
        }
        let period = m.period_cycles(cx.num("osc_hz"));
        if period == 0 { self.next_due = None; return; }
        if t < self.period_start || t >= self.period_start + period {
            let elapsed = t.saturating_sub(self.period_start);
            self.period_start += (elapsed / period) * period;
        }
        let into = t - self.period_start;
        let invert = m.mode2 & 0x10 != 0;
        let mut next = u64::MAX;
        for i in 0..16 {
            let high = match m.channel_edges(i) {
                ChannelState::FullOn => true,
                ChannelState::FullOff => false,
                ChannelState::Pwm { on, off } => {
                    let t_on = (u128::from(on) * u128::from(period) / 4096) as u64;
                    let t_off = (u128::from(off) * u128::from(period) / 4096) as u64;
                    let active = if t_off >= t_on { into >= t_on && into < t_off } else { into >= t_on || into < t_off };
                    for edge in [t_on, t_off] {
                        let at = if edge > into { self.period_start + edge } else { self.period_start + period + edge };
                        if at > t { next = next.min(at); }
                    }
                    active
                }
            };
            self.out_level[i] = high != invert;
        }
        self.next_due = (next != u64::MAX).then_some(next);
    }
}

impl Part for Pca9685 {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        // Logic supply on VCC, pull-ups to VCC, OE active-low pulled down to GND.
        c.resistor(cx.net("VCC"), cx.net("GND"), 5.0 / (cx.num("supply_ma").max(0.1) / 1000.0));
        c.resistor(cx.net("SDA"), cx.net("VCC"), cx.num("pull_ohms"));
        c.resistor(cx.net("SCL"), cx.net("VCC"), cx.num("pull_ohms"));
        c.resistor(cx.net("OE"), cx.net("GND"), 10_000.0);
        // V+, VT and P0..P15 share one servo power rail; GND, GT and G0..G15 share ground.
        c.resistor(cx.net("VT"), cx.net("V+"), 0.02);
        c.resistor(cx.net("GT"), cx.net("GND"), 0.02);
        for i in 0..16 {
            c.resistor(cx.net(&format!("P{i}")), cx.net("V+"), 0.02);
            c.resistor(cx.net(&format!("G{i}")), cx.net("GND"), 0.02);
        }
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.powered || self.oe_disabled { return; }
        let m = self.chip.borrow();
        if m.mode1 & 0x10 != 0 { return; }
        let totem = m.mode2 & 0x04 != 0;
        let vcc = cx.volts("VCC", "GND").max(0.0);
        let ohms = cx.num("out_ohms");
        for (i, pin) in PWM_PINS.iter().enumerate() {
            if self.out_level[i] {
                if totem { out.push(cx.drive(pin, "GND", vcc, ohms)); }
            } else {
                out.push(cx.joins(pin, "GND", ohms));
            }
        }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["OE"], "GND") }
    fn edge(&mut self, cx: &Cx, _: &str, high: bool, t: u64) -> bool {
        if high != self.oe_disabled {
            self.oe_disabled = high;
            self.evaluate(cx, t);
            return true;
        }
        false
    }
    fn due(&self) -> Option<u64> { self.next_due }
    fn run(&mut self, cx: &Cx, t: u64) { self.evaluate(cx, t); }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let vcc = cx.volts("VCC", "GND");
        let vplus = cx.volts("V+", "GND");
        let on = vcc >= cx.num("min_volts");
        if vcc < -0.5 { say.warn("VCC power is the wrong way round.".into()); }
        else if vcc > cx.num("max_vcc") { say.warn(format!("{vcc:.1} V on VCC exceeds the {} V limit.", cx.num("max_vcc"))); }
        else if vcc > 0.5 && !on { say.warn(format!("{vcc:.1} V on VCC is too little. The PCA9685 needs at least {} V.", cx.num("min_volts"))); }
        if vplus < -0.5 { say.warn("V+ servo power is the wrong way round.".into()); }
        else if vplus > cx.num("max_vplus") { say.warn(format!("{vplus:.1} V on V+ exceeds the {} V limit.", cx.num("max_vplus"))); }
        if !on && self.powered {
            *self.chip.borrow_mut() = PcaChip::default();
            self.out_level = [false; 16];
            self.next_due = None;
        }
        self.powered = on;
        if on { self.evaluate(cx, cx.now); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        let m = self.chip.borrow();
        let active = self.powered && !self.oe_disabled && (m.mode1 & 0x10 == 0);
        let duty: Vec<f64> = (0..16).map(|i| if active { m.duty(i) } else { 0.0 }).collect();
        out.insert("on".into(), json!(active));
        out.insert("duty".into(), json!(duty));
    }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> {
        if cx.volts("VCC", "GND") < cx.num("min_volts") { return None; }
        Some((cx.hex("address"), self.chip.clone()))
    }
}
