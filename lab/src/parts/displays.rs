//! Displays: the SSD1306 OLED, the HD44780 LCD behind its I2C expander, the WS2812 ring, one
//! 7-segment digit, the TM1637 module and the ILI9341 colour display.
use super::*;
use esp_soc::devices::{DcsPanel, ssd1306::{Ssd1306, Ssd1306Shared}, ws2812::Ws2812Chain};
use serde_json::json;

pub(crate) fn base64(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    bytes.chunks(3).flat_map(|c| {
        let n = u32::from(c[0]) << 16 | u32::from(*c.get(1).unwrap_or(&0)) << 8 | u32::from(*c.get(2).unwrap_or(&0));
        (0..4).map(move |i| if i <= c.len() { SET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' })
    }).collect()
}
/// The bytes of a padded base64 text, or none if it is not one.
pub(crate) fn unbase64(text: &str) -> Option<Vec<u8>> {
    let digit = |c: u8| Some(u32::from(match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => return None }));
    if text.len() % 4 != 0 { return None; }
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    for group in text.trim_end_matches('=').as_bytes().chunks(4) {
        if group.len() == 1 { return None; }
        let mut n = 0;
        for i in 0..4 { n = n << 6 | group.get(i).map_or(Some(0), |c| digit(*c))?; }
        out.extend_from_slice(&n.to_be_bytes()[1..group.len()]);
    }
    Some(out)
}
#[cfg(test)]
#[test]
fn base64_round_trip() {
    for n in 0..70u8 { let b: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37).wrapping_add(n)).collect(); assert_eq!(unbase64(&base64(&b)), Some(b)); }
    for bad in ["a", "ab", "ab=c", "a===", "ab c", "aé"] { assert_eq!(unbase64(bad), None, "{bad}"); }
}

pub struct Oled { glass: Ssd1306Shared, chip: Rc<RefCell<Ssd1306>>, lit: f64, seen: u64, on: bool }
impl Default for Oled {
    fn default() -> Oled { let glass = Ssd1306Shared::default(); Oled { chip: Rc::new(RefCell::new(Ssd1306::new(glass.clone()))), glass, lit: 0.0, seen: 0, on: false } }
}
impl Part for Oled {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 3.3 / ((cx.num("idle_ma") + self.lit * cx.num("full_ma")) / 1000.0));
        for pin in ["SCL", "SDA"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); }
    }
    fn tick(&mut self, cx: &Cx, _: f64, _: &mut Say) {
        let on = cx.volts("V+", "GND") > cx.num("min_volts");
        if !on && self.on {
            // the picture lives in the controller's memory, so it goes with the power
            let version = self.glass.lock().unwrap().version;
            *self.glass.lock().unwrap() = Default::default();
            self.glass.lock().unwrap().version = version + 1;
            *self.chip.borrow_mut() = Ssd1306::new(self.glass.clone());
        }
        self.on = on;
        let g = self.glass.lock().unwrap();
        if g.version != self.seen { self.seen = g.version; let px = g.rgb565(128); self.lit = px.iter().filter(|p| **p != 0).count() as f64 / px.len() as f64; }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        let g = self.glass.lock().unwrap();
        let mut bytes = [0u8; 1024];
        for (i, _) in g.rgb565(128).iter().enumerate().filter(|(_, p)| **p != 0) { bytes[i / 1024 * 128 + i % 128] |= 1 << (i / 128 & 7); }
        out.insert("v".into(), json!(g.version)); out.insert("px".into(), json!(base64(&bytes)));
    }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> { Some((cx.hex("address"), self.chip.clone())) }
}

/// A PCF8574 whose eight outputs drive an HD44780 in 4-bit mode: P0 RS, P1 RW, P2 E, P3 the
/// backlight and P4 to P7 the data lines.
struct LcdChip { port: u8, high: Option<u8>, four: bool, ram: [u8; 128], cg: [u8; 64], at: u8, in_cg: bool, right: bool, follow: bool, on: bool, cursor: bool, blink: bool, shift: i32, version: u64 }
impl LcdChip {
    fn new(version: u64) -> LcdChip { LcdChip { port: 0xff, high: None, four: false, ram: [0x20; 128], cg: [0; 64], at: 0, in_cg: false, right: true, follow: false, on: false, cursor: false, blink: false, shift: 0, version } }
    fn pulse(&mut self, port: u8) {
        let (nibble, rs, read) = (port & 0xf0, port & 1 != 0, port & 2 != 0);
        if read { return; }
        let byte = if self.four { match self.high.take() { None => { self.high = Some(nibble); return; } Some(h) => h | nibble >> 4 } } else { nibble };
        if rs { self.data(byte) } else { self.command(byte) }
        self.version += 1;
    }
    fn data(&mut self, b: u8) {
        if self.in_cg { self.cg[(self.at & 63) as usize] = b & 31; self.at = (self.at + 1) & 63; return; }
        self.ram[(self.at & 127) as usize] = b;
        self.step(self.right);
        if self.follow { self.shift += if self.right { 1 } else { -1 }; }
    }
    /// The two lines are 40 characters each, at 0x00 and 0x40, and follow one another.
    fn step(&mut self, right: bool) {
        self.at = match (self.at, right) { (0x27, true) => 0x40, (0x67, true) => 0, (0x40, false) => 0x27, (0, false) => 0x67, (a, true) => a + 1, (a, false) => a - 1 };
    }
    fn command(&mut self, b: u8) {
        match b {
            0x80.. => { self.at = b & 0x7f; self.in_cg = false; }
            0x40.. => { self.at = b & 63; self.in_cg = true; }
            0x20.. => self.four = b & 0x10 == 0,
            0x10.. => match (b & 8 != 0, b & 4 != 0) { (true, right) => self.shift += if right { -1 } else { 1 }, (false, right) => self.step(right) },
            0x08.. => (self.on, self.cursor, self.blink) = (b & 4 != 0, b & 2 != 0, b & 1 != 0),
            0x04.. => (self.right, self.follow) = (b & 2 != 0, b & 1 != 0),
            0x02.. => { self.at = 0; self.shift = 0; self.in_cg = false; }
            0x01 => { self.ram = [0x20; 128]; self.at = 0; self.shift = 0; self.right = true; self.in_cg = false; }
            0 => {}
        }
    }
    fn cell(&self, row: usize, col: usize) -> usize { row * 0x40 + (col as i32 + self.shift).rem_euclid(40) as usize }
}
impl I2cDevice for LcdChip {
    fn write(&mut self, b: u8) -> bool {
        if self.port & 4 != 0 && b & 4 == 0 { self.pulse(self.port); }
        if (self.port ^ b) & 8 != 0 { self.version += 1; }
        self.port = b;
        true
    }
    // the display is never busy here, so D7 reads low
    fn read(&mut self) -> u8 { if self.port & 2 != 0 { self.port & 0x0f } else { self.port } }
}

pub struct Lcd { chip: Rc<RefCell<LcdChip>>, on: bool }
impl Default for Lcd { fn default() -> Lcd { Lcd { chip: Rc::new(RefCell::new(LcdChip::new(0))), on: false } } }
impl Part for Lcd {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let light = self.on && self.chip.borrow().port & 8 != 0;
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / ((cx.num("idle_ma") + if light { cx.num("light_ma") } else { 0.0 }) / 1000.0));
        for pin in ["SCL", "SDA"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND"); let on = volts > 2.7;
        if !on && self.on { let v = self.chip.borrow().version; *self.chip.borrow_mut() = LcdChip::new(v + 1); }
        self.on = on;
        if on && volts < cx.num("min_volts") { say.warn(format!("{volts:.1} V is too little to see the text. This display needs 5 V.")); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let m = self.chip.borrow();
        let text: Vec<u8> = (0..32).map(|i| m.ram[m.cell(i / 16, i % 16)]).collect();
        let cursor = (0..32).find(|i| !m.in_cg && m.cell(i / 16, i % 16) == m.at as usize);
        out.insert("v".into(), json!(m.version)); out.insert("light".into(), json!(self.on && m.port & 8 != 0));
        out.insert("on".into(), json!(m.on && cx.volts("V+", "GND") > cx.num("min_volts")));
        out.insert("text".into(), json!(text)); out.insert("cgram".into(), json!(m.cg.to_vec()));
        out.insert("cursor".into(), json!(cursor.filter(|_| m.cursor))); out.insert("blink".into(), json!(cursor.filter(|_| m.blink)));
    }
    fn i2c(&self, cx: &Cx) -> Option<(u8, Rc<RefCell<dyn I2cDevice>>)> { Some((cx.hex("address"), self.chip.clone())) }
}

/// WS2812 LEDs in a ring. Each keeps its colour until the next frame or until the power goes.
pub struct Ring { chain: Ws2812Chain }
impl Ring { pub fn new(cx: &Cx) -> Ring { Ring { chain: Ws2812Chain::new(cx.num("leds") as usize) } } }
impl Part for Ring {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let lit: f64 = self.chain.leds.iter().flatten().map(|v| f64::from(*v) / 255.0).sum();
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / ((self.chain.leds.len() as f64 * cx.num("idle_ma") + lit * cx.num("color_ma")) / 1000.0));
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["DIN"], "GND") }
    fn bits(&mut self, cx: &Cx, bits: &[bool]) { if cx.volts("V+", "GND") > cx.num("min_volts") { self.chain.from_bits(bits); } }
    fn tick(&mut self, cx: &Cx, _: f64, _: &mut Say) { if cx.volts("V+", "GND") < cx.num("min_volts") { self.chain.leds.fill([0; 3]); } }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("leds".into(), json!(self.chain.leds)); }
}

/// One 7-segment digit: eight LEDs with a common cathode.
#[derive(Default)]
pub struct Digit { diodes: [usize; 8], glow: Glow<8> }
impl Part for Digit {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("K1"), cx.net("K2"), 0.05);
        for (d, pin) in self.diodes.iter_mut().zip(["A", "B", "C", "D", "E", "F", "G", "DP"]) { *d = c.diode(cx.net(pin), cx.net("K1"), cx.num("vf"), cx.num("ohms")); }
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        self.glow.take(self.diodes.map(|d| cx.amps(d) * 1000.0));
        let most = self.diodes.iter().map(|d| cx.amps(*d) * 1000.0).fold(0.0, f64::max);
        if most > cx.num("max_ma") { say.warn(format!("{most:.0} mA through a segment made for {} mA. Give every segment its own resistor.", cx.num("max_ma"))); }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("ma".into(), json!(self.glow.ma().map(|ma| round(ma, 2)))); }
}

/// TM1637 with four digits. Its two wires look like I2C, but there is no address, and the lowest
/// bit comes first.
#[derive(Default)]
pub struct Clock4 { clk: bool, dio: bool, open: bool, bits: u8, n: u8, ack: bool, first: bool, fixed: bool, at: usize, ram: [u8; 6], light: Option<u8>, on: bool }
impl Clock4 {
    fn byte(&mut self, b: u8) {
        if !std::mem::take(&mut self.first) { if let Some(d) = self.ram.get_mut(self.at) { *d = b; } if !self.fixed { self.at += 1; } return; }
        match b >> 6 { 1 => { self.fixed = b & 4 != 0; } 2 => self.light = (b & 8 != 0).then_some(b & 7), 3 => self.at = usize::from(b & 7), _ => {} }
    }
}
impl Part for Clock4 {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let lit: u32 = if self.light.is_some() { self.ram[..4].iter().map(|b| b.count_ones()).sum() } else { 0 };
        c.resistor(cx.net("V+"), cx.net("GND"), 5.0 / ((cx.num("idle_ma") + f64::from(lit) * cx.num("segment_ma") * DUTY[usize::from(self.light.unwrap_or(0))]) / 1000.0));
        for pin in ["CLK", "DIO"] { c.resistor(cx.net(pin), cx.net("V+"), cx.num("pull_ohms")); }
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) { if self.ack { out.push(cx.joins("DIO", "GND", 50.0)); } }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["CLK", "DIO"], "GND") }
    fn edge(&mut self, _: &Cx, pin: &str, high: bool, _: u64) -> bool {
        if !self.on { if pin == "CLK" { self.clk = high; } else { self.dio = high; } return false; }
        if pin == "DIO" {
            self.dio = high;
            // data only moves while the clock is low, so a move now is a start or a stop
            if self.clk && !self.ack { self.open = !high; (self.n, self.bits, self.first) = (0, 0, true); }
            return false;
        }
        self.clk = high;
        if !self.open { return false; }
        if high { if self.n < 8 { self.bits |= u8::from(self.dio) << self.n; } self.n += 1; return false; }
        match self.n {
            8 => { self.byte(self.bits); self.ack = true; true }
            9 => { (self.n, self.bits, self.ack) = (0, 0, false); true }
            _ => false,
        }
    }
    fn tick(&mut self, cx: &Cx, _: f64, _: &mut Say) { let on = cx.volts("V+", "GND") > cx.num("min_volts"); if !on && self.on { *self = Clock4 { clk: self.clk, dio: self.dio, ..Default::default() }; } self.on = on; }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) { out.insert("segs".into(), json!(self.ram[..4])); out.insert("bright".into(), json!(self.light.map_or(0.0, |l| round(DUTY[usize::from(l)] / DUTY[7], 2)))); }
}
/// The TM1637's eight pulse widths.
const DUTY: [f64; 8] = [1.0 / 16.0, 2.0 / 16.0, 4.0 / 16.0, 10.0 / 16.0, 11.0 / 16.0, 12.0 / 16.0, 13.0 / 16.0, 14.0 / 16.0];

/// ILI9341 with 240 x 320 pixels, over SPI from the ESP32's own SPI unit or bit by bit.
pub struct Tft { panel: DcsPanel, on: bool, off: bool, lamp: usize, data: bool, byte: u8, n: u8, sent: RefCell<(u64, String)> }
impl Default for Tft { fn default() -> Tft { Tft { panel: DcsPanel::new(240, 320), on: false, off: false, lamp: 0, data: false, byte: 0, n: 0, sent: Default::default() } } }
impl Tft {
    fn version(&self) -> u64 { self.panel.pixels_written + self.panel.state_changes + self.panel.resets + u64::from(self.on) }
    /// What the glass shows, row by row from the top left with the pins at the bottom.
    fn frame(&self) -> Vec<u8> {
        let p = &self.panel;
        if !self.on || !p.on || p.sleeping { return vec![0; 240 * 320 * 2]; }
        let mut out = Vec::with_capacity(240 * 320 * 2);
        for row in p.gram.chunks(240) { for px in row.iter().rev() {
            let px = if p.madctl & 8 == 0 { px & 0x07e0 | px >> 11 | px << 11 } else { *px };
            out.extend((if p.inverted { !px } else { px }).to_le_bytes());
        } }
        out
    }
}
impl Part for Tft {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("V+"), cx.net("GND"), 3.3 / (cx.num("idle_ma") / 1000.0));
        self.lamp = c.diode(cx.net("LED"), cx.net("GND"), cx.num("led_volts"), cx.num("led_ohms"));
        c.resistor(cx.net("CS"), cx.net("V+"), 10_000.0); c.resistor(cx.net("RST"), cx.net("V+"), 10_000.0);
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) { (&["CS", "RST", "DC", "SCK", "MOSI"], "GND") }
    fn edge(&mut self, _: &Cx, pin: &str, high: bool, _: u64) -> bool {
        match pin {
            "CS" => { self.off = high; self.n = 0; }
            "RST" => if !high { self.panel.reset(); },
            "DC" => self.panel.dc = high,
            "MOSI" => self.data = high,
            _ => if high && !self.off && self.on {
                self.byte = self.byte << 1 | u8::from(self.data);
                self.n += 1;
                if self.n == 8 { self.n = 0; self.panel.byte(self.byte); }
            },
        }
        false
    }
    fn spi_pins(&self) -> Option<[&'static str; 3]> { Some(["SCK", "MOSI", "MISO"]) }
    fn spi(&mut self, _: &Cx, tx: &[u8], want: usize) -> Vec<u8> {
        if self.on && !self.off { for b in tx { self.panel.byte(*b); } }
        vec![0; want]
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("V+", "GND"); let on = volts > cx.num("min_volts");
        if !on && self.on { let v = self.version(); let dc = self.panel.dc; self.panel = DcsPanel::new(240, 320); self.panel.dc = dc; self.panel.resets = v + 1; }
        self.on = on;
        if on && self.panel.pixels_written > 0 && cx.amps(self.lamp) * 1000.0 < 1.0 { say.warn("it draws in the dark. Connect LED to 3.3 V for the backlight.".into()); }
    }
    fn show(&self, cx: &Cx, out: &mut Map<String, Value>) {
        let mut sent = self.sent.borrow_mut();
        let v = self.version();
        if sent.1.is_empty() || sent.0 != v { *sent = (v, base64(&self.frame())); }
        out.insert("light".into(), json!(round((cx.amps(self.lamp) * 1000.0 / cx.num("led_ma")).min(1.0), 2))); out.insert("v".into(), json!(v)); out.insert("frame".into(), json!(sent.1));
    }
}
