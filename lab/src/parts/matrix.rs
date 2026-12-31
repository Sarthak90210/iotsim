//! MAX7219 8x8 LED matrix module: real 16-bit shift register, full register map, Code B decode,
//! intensity, scan limit, shutdown, display test, chaining via DOUT, and pass-through headers.
use super::*;
use serde_json::json;

/// Code B font mapping (bits 6..0 = segments A..G, bit 7 = DP).
fn code_b(v: u8) -> u8 {
    let dp = v & 0x80;
    let glyph = match v & 0x0f {
        0 => 0x7e, 1 => 0x30, 2 => 0x6d, 3 => 0x79, 4 => 0x33,
        5 => 0x5b, 6 => 0x5f, 7 => 0x70, 8 => 0x7f, 9 => 0x7b,
        10 => 0x01, 11 => 0x4f, 12 => 0x37, 13 => 0x0e, 14 => 0x67,
        _ => 0x00,
    };
    dp | glyph
}

#[derive(Default)]
pub struct Matrix {
    powered: bool,
    shift: u16,
    dout: bool,
    data: bool,
    cs: bool,
    clk: bool,
    digits: [u8; 8],
    decode: u8,
    intensity: u8,
    scan_limit: u8,
    normal: bool,
    test: bool,
}

impl Matrix {
    fn reset_regs(&mut self) {
        self.digits = [0; 8];
        self.decode = 0;
        self.intensity = 0;
        self.scan_limit = 0;
        self.normal = false;
        self.test = false;
    }

    fn exec(&mut self, word: u16) {
        let reg = ((word >> 8) & 0x0f) as u8;
        let data = word as u8;
        match reg {
            0x00 => {}
            0x01..=0x08 => self.digits[(reg - 1) as usize] = data,
            0x09 => self.decode = data,
            0x0a => self.intensity = data & 0x0f,
            0x0b => self.scan_limit = data & 0x07,
            0x0c => self.normal = data & 0x01 != 0,
            0x0f => self.test = data & 0x01 != 0,
            _ => {}
        }
    }

    fn visible_rows(&self) -> [u8; 8] {
        if !self.powered { return [0; 8]; }
        if self.test { return [0xff; 8]; }
        if !self.normal { return [0; 8]; }
        std::array::from_fn(|r| {
            if r > usize::from(self.scan_limit) { return 0; }
            let raw = self.digits[r];
            if (self.decode >> r) & 1 != 0 { code_b(raw) } else { raw }
        })
    }

    fn brightness(&self) -> f64 {
        if !self.powered { return 0.0; }
        if self.test { return 1.0; }
        if !self.normal { return 0.0; }
        f64::from(2 * u16::from(self.intensity) + 1) / 31.0
    }
}

impl Part for Matrix {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        // Far-side pass-through header pins for daisy-chaining FC-16 modules.
        for (a, b) in [("V+2", "V+"), ("GND2", "GND"), ("CS2", "CS"), ("CLK2", "CLK")] {
            c.resistor(cx.net(a), cx.net(b), 0.02);
        }
        let rows = self.visible_rows();
        let lit: u32 = rows.iter().map(|b| b.count_ones()).sum();
        let bright = self.brightness();
        let ma = cx.num("idle_ma") + f64::from(lit) * cx.num("led_ma") * bright;
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / (ma.max(0.05) / 1000.0));
        c.resistor(cx.net("CS"), cx.net("V+"), 10_000.0);
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.powered { return; }
        out.push(cx.output("DOUT", self.dout, cx.num("out_ohms")));
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) {
        (&["DIN", "CS", "CLK"], "GND")
    }
    fn edge(&mut self, _: &Cx, pin: &str, high: bool, _: u64) -> bool {
        match pin {
            "DIN" => { self.data = high; false }
            "CS" => {
                let was = self.cs;
                self.cs = high;
                // Latch on rising edge of CS (LOAD) per MAX7219 datasheet.
                if !was && high && self.powered {
                    self.exec(self.shift);
                }
                false
            }
            "CLK" => {
                let was = self.clk;
                self.clk = high;
                if !self.powered { return false; }
                if !was && high {
                    // Data shifts in on rising edge regardless of CS; LOAD decides whether it latches.
                    self.shift = (self.shift << 1) | u16::from(self.data);
                    false
                } else if was && !high {
                    // DOUT updates on falling edge so a chained MAX7219 samples cleanly on next rise.
                    let next = self.shift & 0x8000 != 0;
                    let changed = next != self.dout;
                    self.dout = next;
                    changed
                } else {
                    false
                }
            }
            _ => false,
        }
    }
    fn spi_pins(&self) -> Option<[&'static str; 3]> { Some(["CLK", "DIN", "DOUT"]) }
    fn spi(&mut self, _: &Cx, tx: &[u8], _: usize) -> Vec<u8> {
        if !self.powered { return vec![0xff; tx.len()]; }
        tx.iter().map(|b| {
            let mut rx = 0u8;
            for i in (0..8).rev() {
                rx = (rx << 1) | u8::from(self.shift & 0x8000 != 0);
                self.shift = (self.shift << 1) | u16::from((b >> i) & 1 != 0);
            }
            self.dout = self.shift & 0x8000 != 0;
            rx
        }).collect()
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND");
        let on = volts >= cx.num("min_volts");
        if volts < -0.5 { say.warn("power is the wrong way round.".into()); }
        else if volts > cx.num("max_volts") { say.warn(format!("{volts:.1} V is above the {} V limit for the MAX7219.", cx.num("max_volts"))); }
        else if volts > 0.5 && !on { say.warn(format!("{volts:.1} V is too little. The MAX7219 needs at least {} V.", cx.num("min_volts"))); }
        if !on && self.powered {
            self.reset_regs();
            self.shift = 0;
            self.dout = false;
        }
        self.powered = on;
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        let rows = self.visible_rows();
        out.insert("rows".into(), json!(rows));
        out.insert("bright".into(), json!(round(self.brightness(), 3)));
    }
}
