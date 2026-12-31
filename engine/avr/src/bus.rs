//! TWI (master + slave), SPI (master + slave), ADC, Analog Comparator, EEPROM, and Watchdog.

use crate::spec::{Chip, ChipSpec, Fuses};
use crate::timer::NEVER;
use crate::types::{Host, TwiOp, TwiReply};
use std::collections::VecDeque;

// ---------- TWI ----------
pub mod twi_bits {
    pub const TWINT: u8 = 1 << 7;
    pub const TWEA: u8 = 1 << 6;
    pub const TWSTA: u8 = 1 << 5;
    pub const TWSTO: u8 = 1 << 4;
    pub const TWWC: u8 = 1 << 3;
    pub const TWEN: u8 = 1 << 2;
    pub const TWIE: u8 = 1 << 0;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TwiPending {
    None,
    Start { repeated: bool },
    Address { addr: u8, read: bool },
    Write { byte: u8 },
    Read { ack: bool },
    SlaveEvent { st: u8, data: u8 },
}

#[derive(Clone, Debug)]
pub struct Twi {
    pub twbr: u8,
    pub twsr: u8, // status bits 7:3 + prescaler 1:0
    pub twar: u8,
    pub twdr: u8,
    pub twcr: u8,
    pub twamr: u8,
    pending: TwiPending,
    pub next_due: u64,
    // Slave transaction state (for board-to-board TWI).
    slave_selected: bool,
    slave_gc: bool,
    slave_reading: bool,
    slave_queue: VecDeque<(u8, u8)>,
}

impl Default for Twi {
    fn default() -> Self {
        Self {
            twbr: 0,
            twsr: 0xF8,
            twar: 0xFE,
            twdr: 0xFF,
            twcr: 0,
            twamr: 0,
            pending: TwiPending::None,
            next_due: NEVER,
            slave_selected: false,
            slave_gc: false,
            slave_reading: false,
            slave_queue: VecDeque::new(),
        }
    }
}

impl Twi {
    pub fn reset(&mut self) { *self = Self::default(); }

    #[inline]
    pub fn prescaler(&self) -> u64 {
        match self.twsr & 3 {
            0 => 1,
            1 => 4,
            2 => 16,
            _ => 64,
        }
    }

    #[inline]
    pub fn scl_period_cycles(&self, clk_shift: u32) -> u64 {
        (16 + 2 * (self.twbr as u64) * self.prescaler()) << clk_shift
    }

    #[inline]
    pub fn status(&self) -> u8 { self.twsr & 0xF8 }

    #[inline]
    fn set_status(&mut self, st: u8) {
        self.twsr = (st & 0xF8) | (self.twsr & 0x03);
    }

    pub fn write_twdr(&mut self, val: u8) {
        if self.twcr & twi_bits::TWEN != 0 && self.twcr & twi_bits::TWINT == 0 {
            self.twcr |= twi_bits::TWWC;
        }
        self.twdr = val;
    }

    pub fn write_twcr(&mut self, val: u8, now: u64, clk_shift: u32, prr_off: bool, host: &mut impl Host) {
        use twi_bits::*;
        let clear_int = val & TWINT != 0;
        let en = val & TWEN != 0;
        // Preserve TWWC unless TWDR cleared it or TWINT write occurred.
        self.twcr = (val & !TWINT & !TWWC) | if clear_int { 0 } else { self.twcr & TWINT };
        if !en {
            self.pending = TwiPending::None;
            self.next_due = NEVER;
            self.slave_selected = false;
            return;
        }
        if !clear_int || prr_off {
            return;
        }
        self.twcr &= !TWWC;
        let st = self.status();
        let scl = self.scl_period_cycles(clk_shift).max(16);

        if val & TWSTO != 0 {
            if self.slave_selected {
                self.slave_selected = false;
                self.set_status(0xF8);
                self.twcr &= !TWSTO;
                return;
            }
            let _ = host.twi(TwiOp::Stop { cycle: now });
            // On AVR hardware, TWSTO does not set TWINT; TWSTO auto-clears when STOP completes.
            self.set_status(0xF8);
            self.twcr &= !TWSTO;
            self.pending = TwiPending::None;
            self.next_due = NEVER;
            return;
        }

        if val & TWSTA != 0 {
            let repeated = matches!(st, 0x08 | 0x10 | 0x18 | 0x20 | 0x28 | 0x30 | 0x40 | 0x48 | 0x50 | 0x58);
            self.pending = TwiPending::Start { repeated };
            self.next_due = now + scl;
            return;
        }

        match st {
            0x08 | 0x10 => {
                // SLA+R/W in TWDR
                let addr = self.twdr >> 1;
                let read = self.twdr & 1 != 0;
                self.pending = TwiPending::Address { addr, read };
                self.next_due = now + scl * 9;
            }
            0x18 | 0x28 | 0x20 | 0x30 => {
                self.pending = TwiPending::Write { byte: self.twdr };
                self.next_due = now + scl * 9;
            }
            0x40 | 0x50 => {
                let ack = val & TWEA != 0;
                self.pending = TwiPending::Read { ack };
                self.next_due = now + scl * 9;
            }
            // Slave modes just release SCL/clear TWINT to continue waiting (or advance queued slave events).
            0x60 | 0x70 | 0x80 | 0x88 | 0x90 | 0x98 | 0xA0 | 0xA8 | 0xB8 | 0xC0 | 0xC8 => {
                if let Some((nst, ndata)) = self.slave_queue.pop_front() {
                    self.pending = TwiPending::SlaveEvent { st: nst, data: ndata };
                    self.next_due = now + scl.min(32);
                } else {
                    self.pending = TwiPending::None;
                    self.next_due = NEVER;
                    if matches!(st, 0x88 | 0x98 | 0xA0 | 0xC0 | 0xC8) {
                        self.slave_selected = false;
                    }
                }
            }
            _ => {
                self.pending = TwiPending::None;
                self.next_due = NEVER;
            }
        }
    }

    pub fn sync(&mut self, now: u64, prr_off: bool, host: &mut impl Host) {
        if prr_off || self.next_due > now {
            return;
        }
        let op = self.pending;
        self.pending = TwiPending::None;
        self.next_due = NEVER;
        match op {
            TwiPending::None => {}
            TwiPending::Start { repeated } => {
                match host.twi(TwiOp::Start { repeated, cycle: now }) {
                    TwiReply::ArbLost => self.set_status(0x38),
                    _ => self.set_status(if repeated { 0x10 } else { 0x08 }),
                }
                self.twcr |= twi_bits::TWINT;
            }
            TwiPending::Address { addr, read } => {
                let st = match host.twi(TwiOp::Address { addr, read, cycle: now }) {
                    TwiReply::Ack => if read { 0x40 } else { 0x18 },
                    TwiReply::ArbLost => 0x38,
                    _ => if read { 0x48 } else { 0x20 },
                };
                self.set_status(st);
                self.twcr |= twi_bits::TWINT;
            }
            TwiPending::Write { byte } => {
                let st = match host.twi(TwiOp::Write { byte, cycle: now }) {
                    TwiReply::Ack => 0x28,
                    TwiReply::ArbLost => 0x38,
                    _ => 0x30,
                };
                self.set_status(st);
                self.twcr |= twi_bits::TWINT;
            }
            TwiPending::Read { ack } => {
                let b = match host.twi(TwiOp::Read { ack, cycle: now }) {
                    TwiReply::Byte(v) => v,
                    _ => 0xFF,
                };
                self.twdr = b;
                self.set_status(if ack { 0x50 } else { 0x58 });
                self.twcr |= twi_bits::TWINT;
            }
            TwiPending::SlaveEvent { st, data } => {
                self.twdr = data;
                self.set_status(st);
                self.twcr |= twi_bits::TWINT;
            }
        }
    }

    fn deliver_slave_event(&mut self, st: u8, data: u8) {
        if self.twcr & twi_bits::TWINT == 0 && self.slave_queue.is_empty() && !matches!(self.pending, TwiPending::SlaveEvent { .. }) {
            self.twdr = data;
            self.set_status(st);
            self.twcr |= twi_bits::TWINT;
        } else if self.slave_queue.len() < 64 {
            self.slave_queue.push_back((st, data));
        }
    }

    /// Incoming slave address match from another board on the bus.
    pub fn slave_start(&mut self, addr: u8, read: bool) -> bool {
        if self.twcr & (twi_bits::TWEN | twi_bits::TWEA) != (twi_bits::TWEN | twi_bits::TWEA) {
            return false;
        }
        let own = self.twar >> 1;
        let mask = !(self.twamr >> 1) & 0x7F;
        let gc = addr == 0 && (self.twar & 1 != 0) && !read;
        let matched = ((addr ^ own) & mask) == 0;
        if !gc && !matched {
            return false;
        }
        self.slave_selected = true;
        self.slave_gc = gc;
        self.slave_reading = read;
        let data = (addr << 1) | u8::from(read);
        let st = if gc {
            0x70
        } else if read {
            0xA8
        } else {
            0x60
        };
        self.deliver_slave_event(st, data);
        true
    }

    /// Incoming slave data byte write from a master.
    pub fn slave_write(&mut self, byte: u8) -> bool {
        if !self.slave_selected || self.slave_reading {
            return false;
        }
        let ack = self.twcr & twi_bits::TWEA != 0;
        let st = match (self.slave_gc, ack) {
            (false, true) => 0x80,
            (false, false) => 0x88,
            (true, true) => 0x90,
            (true, false) => 0x98,
        };
        self.deliver_slave_event(st, byte);
        ack
    }

    /// Master reads a byte from this slave.
    pub fn slave_read(&mut self, master_ack: bool) -> u8 {
        if !self.slave_selected || !self.slave_reading {
            return 0xFF;
        }
        let b = self.twdr;
        let st = if !master_ack {
            0xC0
        } else if self.twcr & twi_bits::TWEA == 0 {
            0xC8
        } else {
            0xB8
        };
        self.deliver_slave_event(st, b);
        b
    }

    /// Master sends STOP or repeated START to this slave.
    pub fn slave_stop(&mut self) {
        if self.slave_selected && !self.slave_reading {
            self.deliver_slave_event(0xA0, self.twdr);
        }
        self.slave_selected = false;
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.twcr & (twi_bits::TWIE | twi_bits::TWINT) == (twi_bits::TWIE | twi_bits::TWINT)
    }
}

// ---------- SPI ----------
pub mod spi_bits {
    pub const SPIE: u8 = 1 << 7;
    pub const SPE: u8 = 1 << 6;
    pub const DORD: u8 = 1 << 5;
    pub const MSTR: u8 = 1 << 4;
    pub const SPIF: u8 = 1 << 7;
    pub const WCOL: u8 = 1 << 6;
    pub const SPI2X: u8 = 1 << 0;
}

#[derive(Clone, Debug, Default)]
pub struct Spi {
    pub spcr: u8,
    pub spsr: u8,
    pub spdr: u8,
    pub rx_buf: u8,
    pub spsr_read: bool,
    tx_active: Option<(u8, u8, bool, u16)>, // (tx, mode, lsb_first, divider)
    pub next_due: u64,
}

impl Spi {
    pub fn reset(&mut self) { *self = Self::default(); }

    #[inline]
    pub fn divider(&self) -> u16 {
        let base = match self.spcr & 0x03 {
            0 => 4,
            1 => 16,
            2 => 64,
            _ => 128,
        };
        if self.spsr & spi_bits::SPI2X != 0 { base / 2 } else { base }
    }

    #[inline]
    pub fn mode(&self) -> u8 { (self.spcr >> 2) & 3 }

    #[inline]
    pub fn lsb_first(&self) -> bool { self.spcr & spi_bits::DORD != 0 }

    #[inline]
    pub fn is_master(&self) -> bool { self.spcr & spi_bits::MSTR != 0 }

    pub fn read_spsr(&mut self) -> u8 {
        self.spsr_read = true;
        self.spsr
    }

    pub fn read_spdr(&mut self) -> u8 {
        if self.spsr_read {
            self.spsr &= !(spi_bits::SPIF | spi_bits::WCOL);
            self.spsr_read = false;
        }
        self.spdr
    }

    pub fn write_spdr(&mut self, val: u8, now: u64, clk_shift: u32, prr_off: bool) {
        if self.spsr_read {
            self.spsr &= !(spi_bits::SPIF | spi_bits::WCOL);
            self.spsr_read = false;
        }
        self.spdr = val;
        if prr_off || self.spcr & spi_bits::SPE == 0 {
            return;
        }
        if !self.is_master() {
            return;
        }
        if self.tx_active.is_some() {
            self.spsr |= spi_bits::WCOL;
            return;
        }
        let div = self.divider();
        let cycles = ((div as u64) * 8) << clk_shift;
        self.tx_active = Some((val, self.mode(), self.lsb_first(), div));
        self.next_due = now + cycles;
    }

    pub fn sync(&mut self, now: u64, prr_off: bool, host: &mut impl Host) {
        if prr_off || self.next_due > now {
            return;
        }
        let Some((tx, mode, lsb, div)) = self.tx_active.take() else {
            self.next_due = NEVER;
            return;
        };
        let rx = host.spi(tx, mode, lsb, div, now);
        self.spdr = rx;
        self.spsr |= spi_bits::SPIF;
        self.next_due = NEVER;
    }

    /// External master transfers a byte to this chip when configured as SPI slave.
    pub fn slave_transfer(&mut self, tx_from_master: u8) -> u8 {
        if self.spcr & spi_bits::SPE == 0 || self.is_master() {
            return 0xFF;
        }
        let miso = self.spdr;
        self.spdr = tx_from_master;
        self.spsr |= spi_bits::SPIF;
        miso
    }

    /// Mode fault when MSTR=1 and SS input pin is pulled low.
    pub fn ss_mode_fault(&mut self) {
        if self.spcr & (spi_bits::SPE | spi_bits::MSTR) == (spi_bits::SPE | spi_bits::MSTR) {
            self.spcr &= !spi_bits::MSTR;
            self.spsr |= spi_bits::SPIF;
            self.tx_active = None;
            self.next_due = NEVER;
        }
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.spcr & spi_bits::SPIE != 0 && self.spsr & spi_bits::SPIF != 0
    }
}

// ---------- ADC ----------
pub mod adc_bits {
    pub const ADEN: u8 = 1 << 7;
    pub const ADSC: u8 = 1 << 6;
    pub const ADATE: u8 = 1 << 5;
    pub const ADIF: u8 = 1 << 4;
    pub const ADIE: u8 = 1 << 3;
}

#[derive(Clone, Debug)]
pub struct Adc {
    pub admux: u8,
    pub adcsra: u8,
    pub adcsrb: u8,
    pub adcl: u8,
    pub adch: u8,
    pub didr0: u8,
    pub didr2: u8,
    pub adcl_locked: bool,
    pub first_conversion: bool,
    pub temp_c: f64,
    pub aref_volts: f64,
    pub volts: [f64; 16],
    pub next_due: u64,
    converting: bool,
    sample_channel: u8,
}

impl Default for Adc {
    fn default() -> Self {
        Self {
            admux: 0,
            adcsra: 0,
            adcsrb: 0,
            adcl: 0,
            adch: 0,
            didr0: 0,
            didr2: 0,
            adcl_locked: false,
            first_conversion: true,
            temp_c: 25.0,
            aref_volts: 5.0,
            volts: [0.0; 16],
            next_due: NEVER,
            converting: false,
            sample_channel: 0,
        }
    }
}

impl Adc {
    pub fn reset(&mut self) {
        let (temp_c, aref_volts, volts) = (self.temp_c, self.aref_volts, self.volts);
        *self = Self { temp_c, aref_volts, volts, ..Self::default() };
    }

    #[inline]
    pub fn prescaler(&self) -> u64 {
        match self.adcsra & 0x07 {
            0 | 1 => 2,
            2 => 4,
            3 => 8,
            4 => 16,
            5 => 32,
            6 => 64,
            _ => 128,
        }
    }

    #[inline]
    pub fn ref_volts(&self, spec: &ChipSpec, vcc: f64) -> f64 {
        let refs = (self.admux >> 6) & 3;
        match spec.chip {
            Chip::Atmega328p => match refs {
                0 => self.aref_volts,
                1 => vcc,
                3 => 1.1,
                _ => vcc,
            },
            Chip::Atmega2560 => match refs {
                0 => self.aref_volts,
                1 => vcc,
                2 => 1.1,
                _ => 2.56,
            },
        }
    }

    #[inline]
    pub fn channel(&self, spec: &ChipSpec) -> u8 {
        if spec.has_mux5 {
            ((self.adcsrb & 0x08) << 2) | (self.admux & 0x1F)
        } else {
            self.admux & 0x0F
        }
    }

    pub fn start(&mut self, spec: &ChipSpec, now: u64, clk_shift: u32, prr_off: bool) {
        if prr_off || self.adcsra & adc_bits::ADEN == 0 || self.converting {
            return;
        }
        let adc_clks = if self.first_conversion { 25 } else { 13 };
        self.first_conversion = false;
        self.converting = true;
        self.adcsra |= adc_bits::ADSC;
        self.sample_channel = self.channel(spec);
        self.next_due = now + ((self.prescaler() * adc_clks) << clk_shift);
    }

    pub fn write_adcsra(&mut self, spec: &ChipSpec, val: u8, now: u64, clk_shift: u32, prr_off: bool) {
        let was_en = self.adcsra & adc_bits::ADEN != 0;
        let clear_if = val & adc_bits::ADIF != 0;
        let start = val & adc_bits::ADSC != 0;
        self.adcsra = (val & !(adc_bits::ADIF | adc_bits::ADSC))
            | if clear_if { 0 } else { self.adcsra & adc_bits::ADIF }
            | (self.adcsra & adc_bits::ADSC);
        if val & adc_bits::ADEN == 0 {
            self.converting = false;
            self.adcsra &= !adc_bits::ADSC;
            self.next_due = NEVER;
            self.first_conversion = true;
            return;
        }
        if !was_en {
            self.first_conversion = true;
        }
        if start {
            self.start(spec, now, clk_shift, prr_off);
        }
    }

    fn measure(&self, spec: &ChipSpec, ch: u8, vcc: f64, now: u64, host: &mut impl Host) -> u16 {
        let vref = self.ref_volts(spec, vcc).max(0.001);
        let mut get_v = |c: u8| host.read_adc(c, now).unwrap_or_else(|| self.volts.get(c as usize).copied().unwrap_or(0.0));
        match spec.chip {
            Chip::Atmega328p => {
                let v = match ch {
                    0..=7 => get_v(ch),
                    8 => (self.temp_c + 273.15) * 0.001_07, // ATmega328P typ ~314 mV @ 25 C
                    14 => 1.1,
                    15 => 0.0,
                    _ => 0.0,
                };
                ((v / vref) * 1024.0).floor().clamp(0.0, 1023.0) as u16
            }
            Chip::Atmega2560 => {
                let mux5 = ch & 0x20 != 0;
                let low = ch & 0x1F;
                match (mux5, low) {
                    (false, 0..=7) => {
                        let v = get_v(low);
                        ((v / vref) * 1024.0).floor().clamp(0.0, 1023.0) as u16
                    }
                    (true, 0..=7) => {
                        let v = get_v(8 + low);
                        ((v / vref) * 1024.0).floor().clamp(0.0, 1023.0) as u16
                    }
                    (false, 30) => ((1.1 / vref) * 1024.0).floor().clamp(0.0, 1023.0) as u16,
                    (false, 31) => 0,
                    (mux5_flag, 8..=29) => {
                        // Differential pairs per ATmega2560 Table 26-4.
                        let base = if mux5_flag { 8 } else { 0 };
                        let (pos, neg, gain) = match low {
                            8 => (base + 0, base + 0, 10.0),
                            9 => (base + 1, base + 0, 10.0),
                            10 => (base + 0, base + 0, 200.0),
                            11 => (base + 1, base + 0, 200.0),
                            12 => (base + 2, base + 2, 10.0),
                            13 => (base + 3, base + 2, 10.0),
                            14 => (base + 2, base + 2, 200.0),
                            15 => (base + 3, base + 2, 200.0),
                            16..=23 => (base + (low - 16), base + 1, 1.0),
                            _ => (base + (low - 24), base + 2, 1.0),
                        };
                        let diff = (get_v(pos) - get_v(neg)) * gain;
                        let code = ((diff / vref) * 512.0).floor().clamp(-512.0, 511.0) as i16;
                        (code as u16) & 0x03FF
                    }
                    _ => 0,
                }
            }
        }
    }

    pub fn sync(&mut self, spec: &ChipSpec, now: u64, vcc: f64, clk_shift: u32, prr_off: bool, host: &mut impl Host) {
        if prr_off || !self.converting || self.next_due > now {
            return;
        }
        let val = self.measure(spec, self.sample_channel, vcc, now, host);
        if !self.adcl_locked {
            if self.admux & (1 << 5) != 0 {
                // ADLAR left-adjusted
                let adj = val << 6;
                self.adcl = (adj & 0xFF) as u8;
                self.adch = (adj >> 8) as u8;
            } else {
                self.adcl = (val & 0xFF) as u8;
                self.adch = (val >> 8) as u8;
            }
        }
        self.converting = false;
        self.adcsra &= !adc_bits::ADSC;
        self.adcsra |= adc_bits::ADIF;
        self.next_due = NEVER;
        // Free-running mode (ADATE=1 && ADTS=0).
        if self.adcsra & adc_bits::ADATE != 0 && (self.adcsrb & 0x07) == 0 {
            self.start(spec, now, clk_shift, prr_off);
        }
    }

    pub fn read_adcl(&mut self) -> u8 {
        self.adcl_locked = true;
        self.adcl
    }

    pub fn read_adch(&mut self) -> u8 {
        self.adcl_locked = false;
        self.adch
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.adcsra & (adc_bits::ADIE | adc_bits::ADIF) == (adc_bits::ADIE | adc_bits::ADIF)
    }
}

// ---------- Analog Comparator ----------
#[derive(Clone, Debug, Default)]
pub struct AnalogComp {
    pub acsr: u8,
    pub didr1: u8,
}

impl AnalogComp {
    pub fn reset(&mut self) { *self = Self::default(); }

    pub fn update(&mut self, pos_v: f64, neg_v: f64) -> Option<bool> {
        if self.acsr & 0x80 != 0 {
            return None; // ACD disables comparator
        }
        let prev = self.acsr & 0x20 != 0;
        let next = pos_v > neg_v;
        if next { self.acsr |= 0x20; } else { self.acsr &= !0x20; }
        if next != prev {
            let acis = self.acsr & 0x03;
            let hit = matches!((acis, next), (0, _) | (2, false) | (3, true));
            if hit {
                self.acsr |= 0x10; // ACI
            }
            return Some(next);
        }
        None
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.acsr & 0x80 == 0 && self.acsr & 0x18 == 0x18 // !ACD && ACIE && ACI
    }
}

// ---------- EEPROM ----------
#[derive(Clone, Debug)]
pub struct Eeprom {
    pub data: Vec<u8>,
    pub eecr: u8,
    pub eedr: u8,
    pub eear: u16,
    eempe_until: u64,
    pub next_due: u64,
    pub version: u64,
    writing: Option<(usize, u8, u8)>, // (addr, val, eepm)
}

impl Eeprom {
    pub fn new(size: usize) -> Self {
        Self {
            data: vec![0xFF; size],
            eecr: 0,
            eedr: 0,
            eear: 0,
            eempe_until: 0,
            next_due: NEVER,
            version: 0,
            writing: None,
        }
    }

    pub fn reset_regs(&mut self) {
        self.eecr = 0;
        self.eedr = 0;
        self.eear = 0;
        self.eempe_until = 0;
        self.next_due = NEVER;
        self.writing = None;
    }

    pub fn write_eecr(&mut self, val: u8, now: u64, clk_shift: u32) -> u64 {
        let mut stall = 0u64;
        let was_busy = self.eecr & 0x02 != 0;
        let was_armed = now <= self.eempe_until;
        self.eecr = (self.eecr & 0x02) | (val & 0x3C); // keep EEPE while busy
        if val & 0x02 != 0 && !was_busy && was_armed {
            let addr = (self.eear as usize) % self.data.len();
            let mode = (val >> 4) & 3;
            let cycles = if mode == 0 { 54_400 } else { 28_800 }; // 3.4 ms / 1.8 ms @ 16 MHz
            self.eecr |= 0x02;
            self.eempe_until = 0;
            self.writing = Some((addr, self.eedr, mode));
            self.next_due = now + cycles;
            stall = 2u64 << clk_shift;
        } else if val & 0x01 != 0 && !was_busy {
            let addr = (self.eear as usize) % self.data.len();
            self.eedr = self.data[addr];
            stall = 4u64 << clk_shift;
        }
        // EEMPE arms write for 4 CPU cycles (after checking EEPE so same-insn EEMPE|EEPE won't trigger).
        if val & 0x04 != 0 && !was_busy && self.eecr & 0x02 == 0 {
            self.eempe_until = now + (4u64 << clk_shift);
        }
        stall
    }

    pub fn read_eecr(&self, now: u64) -> u8 {
        if now <= self.eempe_until { self.eecr } else { self.eecr & !0x04 }
    }

    pub fn sync(&mut self, now: u64) {
        if self.next_due > now {
            return;
        }
        if let Some((addr, val, mode)) = self.writing.take() {
            let prev = self.data[addr];
            match mode {
                0 => self.data[addr] = val,
                1 => self.data[addr] = 0xFF,
                2 => self.data[addr] &= val,
                _ => self.data[addr] = val,
            }
            if self.data[addr] != prev {
                self.version = self.version.wrapping_add(1);
            }
        }
        self.eecr &= !0x02; // clear EEPE
        self.next_due = NEVER;
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.eecr & 0x08 != 0 && self.eecr & 0x02 == 0 // EERIE && !EEPE
    }
}

// ---------- Watchdog ----------
#[derive(Clone, Debug)]
pub struct Watchdog {
    pub wdtcsr: u8,
    wdce_until: u64,
    pub next_due: u64,
    forced_on: bool,
    irq_latched: bool,
}

impl Watchdog {
    pub fn new(fuses: Fuses) -> Self {
        let forced_on = fuses.wdton();
        let wdtcsr = if forced_on { 0x08 } else { 0 };
        Self { wdtcsr, wdce_until: 0, next_due: NEVER, forced_on, irq_latched: false }
    }

    #[inline]
    pub fn timeout_cycles(&self) -> u64 {
        let wdp = (((self.wdtcsr >> 5) & 1) << 3) | (self.wdtcsr & 0x07);
        let wdt_ticks = 2048u64 << wdp.min(9); // 16 ms .. 8 s @ 128 kHz
        // Independent 128 kHz oscillator scaled to 16 MHz base clock (125 cycles per tick).
        wdt_ticks * 125
    }

    pub fn reset_timer(&mut self, now: u64) {
        if self.wdtcsr & 0x48 != 0 || self.forced_on {
            self.next_due = now + self.timeout_cycles();
        } else {
            self.next_due = NEVER;
        }
    }

    pub fn write(&mut self, val: u8, now: u64, clk_shift: u32, wdrf_set: bool) {
        if val & 0x80 != 0 {
            self.wdtcsr &= !0x80; // WDIF is write-1-to-clear
            self.irq_latched = false;
        }
        let wdce_write = val & 0x18 == 0x18;
        if wdce_write {
            self.wdce_until = now + (4u64 << clk_shift);
            self.wdtcsr |= 0x10;
            return;
        }
        let can_change = now <= self.wdce_until && !self.forced_on && !wdrf_set;
        if can_change {
            self.wdtcsr = (self.wdtcsr & 0x80) | (val & 0x6F);
        } else {
            // Only WDIE is freely writable; WDE stays set if forced or WDRF=1.
            self.wdtcsr = (self.wdtcsr & 0xBF) | (val & 0x40);
            if val & 0x08 != 0 {
                self.wdtcsr |= 0x08;
            }
        }
        if self.forced_on {
            self.wdtcsr |= 0x08;
        }
        self.reset_timer(now);
    }

    /// Returns `true` if the timeout triggers a watchdog reset.
    pub fn sync(&mut self, now: u64) -> bool {
        if self.next_due > now {
            return false;
        }
        let wdie = self.wdtcsr & 0x40 != 0;
        let wde = self.wdtcsr & 0x08 != 0;
        if wdie {
            self.wdtcsr |= 0x80; // WDIF
            self.irq_latched = true;
            if wde {
                // First timeout fires interrupt and clears WDIE; second resets chip.
                self.wdtcsr &= !0x40;
            }
            self.reset_timer(now);
            false
        } else if wde {
            self.next_due = NEVER;
            true
        } else {
            self.next_due = NEVER;
            false
        }
    }

    pub fn clear_irq(&mut self) {
        self.wdtcsr &= !0x80;
        self.irq_latched = false;
    }

    #[inline]
    pub fn has_irq(&self) -> bool {
        self.irq_latched || (self.wdtcsr & 0xC0 == 0xC0) // latched first-shot or WDIF && WDIE
    }
}
