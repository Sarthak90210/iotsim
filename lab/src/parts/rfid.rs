//! MFRC522 13.56 MHz RFID reader on SPI with ISO 14443A anticollision/select and
//! MIFARE Classic 1K card read/write using default key `FF FF FF FF FF FF`.
use super::*;
use super::wave2_sensors::rail_check;
use serde_json::json;

const DEFAULT_KEY: [u8; 6] = [0xff; 6];

/// ISO 14443A CRC_A (initial 0x6363, reflected poly 0x8408).
fn crc_a(bytes: &[u8]) -> [u8; 2] {
    let mut crc = 0x6363u16;
    for &b in bytes {
        let mut x = b ^ (crc as u8);
        x ^= x << 4;
        let x16 = u16::from(x);
        crc = (crc >> 8) ^ (x16 << 8) ^ (x16 << 3) ^ (x16 >> 4);
    }
    crc.to_le_bytes()
}

fn parse_uid(text: &str) -> [u8; 4] {
    let hex_only: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    let mut out = [0xde, 0xad, 0xbe, 0xef];
    for (i, slot) in out.iter_mut().enumerate() {
        if let Some(pair) = hex_only.get(i * 2..i * 2 + 2) {
            if let Ok(v) = u8::from_str_radix(pair, 16) { *slot = v; }
        }
    }
    out
}

struct MifareCard {
    uid: [u8; 4],
    blocks: [[u8; 16]; 64],
    halted: bool,
    selected: bool,
    auth_sector: Option<u8>,
    write_block: Option<u8>,
}

impl MifareCard {
    fn new(uid: [u8; 4]) -> MifareCard {
        let mut blocks = [[0u8; 16]; 64];
        let bcc = uid[0] ^ uid[1] ^ uid[2] ^ uid[3];
        blocks[0][..5].copy_from_slice(&[uid[0], uid[1], uid[2], uid[3], bcc]);
        blocks[0][5] = 0x08; // SAK
        blocks[0][6] = 0x04; // ATQA
        // Standard MIFARE Classic 1K sector trailer defaults: Key A/B = FF..FF, access = FF 07 80 69.
        for sector in 0..16 {
            let t = &mut blocks[sector * 4 + 3];
            t[0..6].copy_from_slice(&DEFAULT_KEY);
            t[6..10].copy_from_slice(&[0xff, 0x07, 0x80, 0x69]);
            t[10..16].copy_from_slice(&DEFAULT_KEY);
        }
        MifareCard { uid, blocks, halted: false, selected: false, auth_sector: None, write_block: None }
    }

    fn set_uid(&mut self, uid: [u8; 4]) {
        if uid == self.uid { return; }
        self.uid = uid;
        let bcc = uid[0] ^ uid[1] ^ uid[2] ^ uid[3];
        self.blocks[0][..5].copy_from_slice(&[uid[0], uid[1], uid[2], uid[3], bcc]);
    }

    fn sector_key(&self, sector: usize, key_b: bool) -> &[u8] {
        let off = if key_b { 10 } else { 0 };
        &self.blocks[sector * 4 + 3][off..off + 6]
    }
}

/// MFRC522 SPI reader module.
pub struct Rfid {
    powered: bool,
    rst_low: bool,
    cs_high: bool,
    near: bool,
    card: MifareCard,
    regs: [u8; 64],
    fifo: VecDeque<u8>,
    /// SPI frame state: `None` awaits address byte.
    spi_addr: Option<(u8, bool)>,
    // Bit-bang SPI shift support
    mosi_bit: bool,
    miso_byte: u8,
    miso_out: bool,
    in_byte: u8,
    bit_n: u8,
}

impl Rfid {
    pub fn new(cx: &Cx) -> Rfid {
        let uid = parse_uid(cx.text("uid").unwrap_or("DE AD BE EF"));
        let mut r = Rfid {
            powered: false,
            rst_low: false,
            cs_high: true,
            near: cx.start() > 0.5,
            card: MifareCard::new(uid),
            regs: [0; 64],
            fifo: VecDeque::new(),
            spi_addr: None,
            mosi_bit: false,
            miso_byte: 0,
            miso_out: false,
            in_byte: 0,
            bit_n: 0,
        };
        r.soft_reset();
        r
    }

    fn soft_reset(&mut self) {
        self.regs = [0; 64];
        self.regs[0x01] = 0x20; // Idle
        self.regs[0x07] = 0x21; // Status1Reg: TRunning=0, HiAlert/LoAlert/CRCOk defaults
        self.regs[0x0e] = 0x80; // CollReg
        self.regs[0x11] = 0x3f; // ModeReg
        self.regs[0x12] = 0x00;
        self.regs[0x13] = 0x00;
        self.regs[0x14] = 0x80; // TxControlReg (antenna off until firmware sets bits 0..1)
        self.regs[0x24] = 0x26; // ModWidthReg
        self.regs[0x26] = 0x48; // RFCfgReg
        self.regs[0x37] = 0x92; // VersionReg: MFRC522 v2.0
        self.fifo.clear();
        self.card.halted = false;
        self.card.selected = false;
        self.card.auth_sector = None;
        self.card.write_block = None;
    }

    fn read_reg(&mut self, reg: u8) -> u8 {
        match reg {
            0x09 => self.fifo.pop_front().unwrap_or(0),
            0x0a => (self.fifo.len().min(64)) as u8,
            0x37 => 0x92,
            r => self.regs.get(r as usize).copied().unwrap_or(0),
        }
    }

    fn write_reg(&mut self, reg: u8, val: u8) {
        match reg {
            0x01 => {
                let cmd = val & 0x0f;
                self.regs[0x01] = val;
                match cmd {
                    0x0f => self.soft_reset(),
                    0x03 => self.cmd_calc_crc(),
                    0x0e => self.cmd_mf_authent(),
                    0x00 => self.regs[0x01] = 0x00,
                    _ => {}
                }
            }
            0x04 => {
                // SetClr bit 7: 1 sets masked bits, 0 clears masked bits.
                if val & 0x80 != 0 { self.regs[0x04] |= val & 0x7f; }
                else { self.regs[0x04] &= !(val & 0x7f); }
            }
            0x05 => {
                if val & 0x80 != 0 { self.regs[0x05] |= val & 0x7f; }
                else { self.regs[0x05] &= !(val & 0x7f); }
            }
            0x08 => self.regs[0x08] = val,
            0x09 => if self.fifo.len() < 64 { self.fifo.push_back(val); },
            0x0a => if val & 0x80 != 0 { self.fifo.clear(); },
            0x0d => {
                let start = val & 0x80 != 0;
                self.regs[0x0d] = val & 0x7f;
                if start && (self.regs[0x01] & 0x0f) == 0x0c {
                    self.cmd_transceive();
                }
            }
            0x37 => {} // VersionReg read-only
            r => if let Some(slot) = self.regs.get_mut(r as usize) { *slot = val; },
        }
    }

    fn cmd_calc_crc(&mut self) {
        let data: Vec<u8> = self.fifo.drain(..).collect();
        let crc = crc_a(&data);
        self.regs[0x22] = crc[0]; // CRCResultRegL
        self.regs[0x21] = crc[1]; // CRCResultRegH
        self.regs[0x05] |= 0x04; // DivIrqReg.CRCIrq
        self.regs[0x07] |= 0x40; // Status1Reg.CRCOk
        self.regs[0x01] = 0x00;
    }

    fn antenna_on(&self) -> bool { self.regs[0x14] & 0x03 != 0 }

    fn cmd_mf_authent(&mut self) {
        self.regs[0x06] = 0; // ErrorReg
        if !self.near || !self.antenna_on() {
            self.regs[0x04] |= 0x01; // TimerIrq (timeout)
            self.regs[0x08] &= !0x08;
            return;
        }
        let data: Vec<u8> = self.fifo.drain(..).collect();
        if data.len() < 12 {
            self.regs[0x06] |= 0x01; // ProtocolErr
            self.regs[0x04] |= 0x02;
            return;
        }
        let key_b = data[0] == 0x61;
        let block = data[1] as usize;
        if block >= 64 || (data[0] != 0x60 && data[0] != 0x61) {
            self.regs[0x06] |= 0x01;
            self.regs[0x04] |= 0x02;
            return;
        }
        let sector = block / 4;
        if &data[2..8] == self.card.sector_key(sector, key_b) && &data[8..12] == &self.card.uid {
            self.card.auth_sector = Some(sector as u8);
            self.regs[0x08] |= 0x08; // Status2Reg.MFCrypto1On
            self.regs[0x04] |= 0x10; // IdleIrq
        } else {
            self.card.auth_sector = None;
            self.regs[0x08] &= !0x08;
            self.regs[0x06] |= 0x01;
            self.regs[0x04] |= 0x10;
        }
        self.regs[0x01] = 0x00;
    }

    fn reply(&mut self, bytes: &[u8], valid_bits: u8) {
        self.fifo.clear();
        self.fifo.extend(bytes);
        self.regs[0x0c] = (self.regs[0x0c] & !0x07) | (valid_bits & 0x07);
        self.regs[0x06] = 0; // ErrorReg
        self.regs[0x04] |= 0x20 | 0x40; // RxIrq | TxIrq
    }

    fn reply_crc(&mut self, payload: &[u8]) {
        let mut out = payload.to_vec();
        out.extend_from_slice(&crc_a(payload));
        self.reply(&out, 0);
    }

    fn cmd_transceive(&mut self) {
        let req: Vec<u8> = self.fifo.drain(..).collect();
        self.regs[0x06] = 0;
        self.regs[0x04] &= !(0x20 | 0x40 | 0x02 | 0x01);
        if !self.near || !self.antenna_on() || req.is_empty() {
            self.regs[0x04] |= 0x01; // TimerIrq (no card response)
            return;
        }

        // Complete pending MIFARE Classic WRITE phase (16 data bytes + optional 2-byte CRC).
        if let Some(block) = self.card.write_block.take() {
            if req.len() >= 16 && (block as usize) < 64 {
                if block != 0 { // Block 0 holds read-only manufacturer UID.
                    self.card.blocks[block as usize].copy_from_slice(&req[..16]);
                }
                self.reply(&[0x0a], 4); // 4-bit ACK
            } else {
                self.reply(&[0x04], 4); // NAK
            }
            return;
        }

        match req[0] {
            0x26 if !self.card.halted => {
                // REQA -> ATQA (0x0004 for MIFARE Classic 1K)
                self.reply(&[0x04, 0x00], 0);
            }
            0x52 => {
                // WUPA wakes even a halted card.
                self.card.halted = false;
                self.reply(&[0x04, 0x00], 0);
            }
            0x93 if req.get(1) == Some(&0x20) => {
                // ANTICOLLISION CL1 -> 4-byte UID + BCC
                let u = self.card.uid;
                self.reply(&[u[0], u[1], u[2], u[3], u[0] ^ u[1] ^ u[2] ^ u[3]], 0);
            }
            0x93 if req.get(1) == Some(&0x70) && req.len() >= 7 => {
                // SELECT CL1 -> SAK (0x08 = MIFARE Classic 1K) + CRC_A
                if &req[2..6] == &self.card.uid {
                    self.card.selected = true;
                    self.reply_crc(&[0x08]);
                } else {
                    self.regs[0x04] |= 0x01;
                }
            }
            0x50 if req.get(1) == Some(&0x00) => {
                // HLTA: card goes silent, no response.
                self.card.halted = true;
                self.card.selected = false;
                self.card.auth_sector = None;
                self.regs[0x08] &= !0x08;
                self.regs[0x04] |= 0x01;
            }
            0x30 if req.len() >= 2 => {
                // MIFARE Classic READ (16 bytes + CRC_A)
                let block = req[1] as usize;
                let sector = (block / 4) as u8;
                if block < 64 && self.card.auth_sector == Some(sector) {
                    let data = self.card.blocks[block];
                    self.reply_crc(&data);
                } else {
                    self.regs[0x04] |= 0x01;
                }
            }
            0xa0 if req.len() >= 2 => {
                // MIFARE Classic WRITE phase 1 -> 4-bit ACK
                let block = req[1] as usize;
                let sector = (block / 4) as u8;
                if block < 64 && self.card.auth_sector == Some(sector) {
                    self.card.write_block = Some(block as u8);
                    self.reply(&[0x0a], 4);
                } else {
                    self.regs[0x04] |= 0x01;
                }
            }
            _ => {
                self.regs[0x04] |= 0x01;
            }
        }
    }

    fn spi_byte(&mut self, b: u8) -> u8 {
        if !self.powered || self.rst_low || self.cs_high { return 0; }
        match self.spi_addr {
            None => {
                let read = b & 0x80 != 0;
                let reg = (b >> 1) & 0x3f;
                self.spi_addr = Some((reg, read));
                0
            }
            Some((reg, true)) => {
                // Next master byte gives register addr (0 to end burst) or continues reading.
                let val = self.read_reg(reg);
                if b == 0 {
                    self.spi_addr = None;
                } else {
                    let next_read = b & 0x80 != 0;
                    let next_reg = (b >> 1) & 0x3f;
                    self.spi_addr = Some((next_reg, next_read));
                }
                val
            }
            Some((reg, false)) => {
                self.write_reg(reg, b);
                // FIFO accepts burst writes until CS rises; single-register writes return to addr state.
                if reg != 0x09 {
                    self.spi_addr = None;
                }
                0
            }
        }
    }
}

impl Part for Rfid {
    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        c.resistor(cx.net("3V3"), cx.net("GND"), 3.3 / (cx.num("supply_ma").max(0.1) / 1000.0));
        c.resistor(cx.net("SDA"), cx.net("3V3"), cx.num("pull_ohms"));
        c.resistor(cx.net("RST"), cx.net("3V3"), cx.num("pull_ohms"));
    }
    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.powered || self.rst_low { return; }
        if !self.cs_high {
            out.push(cx.output("MISO", self.miso_out, cx.num("out_ohms")));
        }
        // Assert IRQ open-drain low if any enabled interrupt bit is active.
        let active = (self.regs[0x04] & self.regs[0x02] & 0x7f) != 0
            || (self.regs[0x05] & self.regs[0x03] & 0x7f) != 0;
        if active {
            out.push(cx.joins("IRQ", "GND", cx.num("out_ohms")));
        }
    }
    fn listens(&self) -> (&'static [&'static str], &'static str) {
        (&["SDA", "RST", "SCK", "MOSI"], "GND")
    }
    fn edge(&mut self, _: &Cx, pin: &str, high: bool, _: u64) -> bool {
        match pin {
            "SDA" => {
                self.cs_high = high;
                if high {
                    self.spi_addr = None;
                    self.bit_n = 0;
                    self.in_byte = 0;
                    self.miso_out = false;
                }
                false
            }
            "RST" => {
                let was_low = self.rst_low;
                self.rst_low = !high;
                if !high && !was_low { self.soft_reset(); }
                false
            }
            "MOSI" => { self.mosi_bit = high; false }
            "SCK" if !self.cs_high && self.powered && !self.rst_low => {
                if high {
                    self.in_byte = (self.in_byte << 1) | u8::from(self.mosi_bit);
                    self.bit_n += 1;
                    if self.bit_n == 8 {
                        self.bit_n = 0;
                        self.miso_byte = self.spi_byte(self.in_byte);
                        self.in_byte = 0;
                    }
                    false
                } else {
                    let next = (self.miso_byte >> (7 - self.bit_n)) & 1 != 0;
                    let changed = next != self.miso_out;
                    self.miso_out = next;
                    changed
                }
            }
            _ => false,
        }
    }
    fn spi_pins(&self) -> Option<[&'static str; 3]> { Some(["SCK", "MOSI", "MISO"]) }
    fn spi(&mut self, _: &Cx, tx: &[u8], want: usize) -> Vec<u8> {
        if !self.powered || self.rst_low || self.cs_high {
            return vec![0; want];
        }
        let mut out: Vec<u8> = tx.iter().map(|&b| self.spi_byte(b)).collect();
        out.resize(want, 0);
        out
    }
    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        let volts = cx.volts("3V3", "GND");
        let on = rail_check(say, volts, cx.num("min_volts"), cx.num("max_volts"), "RC522");
        let uid = parse_uid(cx.text("uid").unwrap_or("DE AD BE EF"));
        self.card.set_uid(uid);
        if !on && self.powered {
            self.soft_reset();
            self.spi_addr = None;
        }
        self.powered = on;
    }
    fn touch(&mut self, _: &Cx, value: &Value) {
        let near = value.as_bool()
            .or_else(|| value.as_f64().map(|v| v > 0.5))
            .unwrap_or(false);
        if near != self.near {
            self.near = near;
            if !near {
                self.card.halted = false;
                self.card.selected = false;
                self.card.auth_sector = None;
                self.card.write_block = None;
            }
        }
    }
    fn show(&self, _: &Cx, out: &mut Map<String, Value>) {
        out.insert("near".into(), json!(self.near));
        out.insert("lit".into(), json!(self.powered && !self.rst_low));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn iso14443a_crc_and_uid_parse() {
        assert_eq!(parse_uid("12 34 AB cd"), [0x12, 0x34, 0xab, 0xcd]);
        // Known ISO 14443A CRC_A for SELECT CL1 [0x93, 0x70, 0xDE, 0xAD, 0xBE, 0xEF, BCC]:
        let bcc = 0xde ^ 0xad ^ 0xbe ^ 0xef;
        let c = crc_a(&[0x93, 0x70, 0xde, 0xad, 0xbe, 0xef, bcc]);
        assert_ne!(c, [0, 0]);
        // Appending CRC_A to the message yields the ISO 14443A zero residue check.
        let mut frame = vec![0x93, 0x70, 0xde, 0xad, 0xbe, 0xef, bcc, c[0], c[1]];
        let check = crc_a(&frame);
        frame.clear();
        assert_eq!(check, [0, 0]);
    }
}
