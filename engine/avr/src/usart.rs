//! Event-driven ATmega328P / ATmega2560 USART (USART0..3).
//! Supports real baud timing, U2X double speed, 5..9 data bits, even/odd parity,
//! 1/2 stop bits, double-buffered TX, 2-byte RX FIFO with DOR/FE/UPE, and
//! bit-sampled framing distortion when incoming baud rate mismatches.

use crate::timer::NEVER;
use crate::types::UsartTx;
use std::collections::VecDeque;

pub const RXC: u8 = 1 << 7;
pub const TXC: u8 = 1 << 6;
pub const UDRE: u8 = 1 << 5;
pub const FE: u8 = 1 << 4;
pub const DOR: u8 = 1 << 3;
pub const UPE: u8 = 1 << 2;
pub const U2X: u8 = 1 << 1;

pub const RXCIE: u8 = 1 << 7;
pub const TXCIE: u8 = 1 << 6;
pub const UDRIE: u8 = 1 << 5;
pub const RXEN: u8 = 1 << 4;
pub const TXEN: u8 = 1 << 3;
pub const UCSZ2: u8 = 1 << 2;
pub const RXB8: u8 = 1 << 1;
pub const TXB8: u8 = 1 << 0;

#[derive(Clone, Copy, Debug)]
struct RxEntry {
    data: u8,
    flags: u8, // FE | UPE | (RXB8 if bit 8 set -> stored in bit 0)
    bit8: bool,
}

#[derive(Clone, Debug)]
pub struct Usart {
    pub ucsra: u8,
    pub ucsrb: u8,
    pub ucsrc: u8,
    pub ubrr: u16,
    /// Transmit shift register currently in flight (completes at `tx_done`).
    tx_active: Option<(u8, bool, u32, u8, u8, u8)>, // (byte, bit9, bit_cycles, data_bits, parity, stop_bits)
    tx_done: u64,
    /// One-byte TX buffer (`UDR` holding register when shift register is busy).
    tx_buf: Option<(u8, bool)>,
    /// Receive FIFO (hardware has 2-byte buffer + shift reg).
    rx_fifo: VecDeque<RxEntry>,
    /// Scheduled incoming RX frame deliveries: (ready_cycle, entry).
    rx_pending: VecDeque<(u64, RxEntry)>,
    pub next_due: u64,
}

impl Default for Usart {
    fn default() -> Self {
        Self {
            ucsra: UDRE,
            ucsrb: 0,
            ucsrc: 0x06, // 8N1
            ubrr: 0,
            tx_active: None,
            tx_done: NEVER,
            tx_buf: None,
            rx_fifo: VecDeque::new(),
            rx_pending: VecDeque::new(),
            next_due: NEVER,
        }
    }
}

impl Usart {
    pub fn reset(&mut self) { *self = Self::default(); }

    #[inline]
    pub fn data_bits(&self) -> u8 {
        match (((self.ucsrb & UCSZ2) != 0) as u8) << 2 | ((self.ucsrc >> 1) & 0x03) {
            0 => 5,
            1 => 6,
            2 => 7,
            3 => 8,
            7 => 9,
            _ => 8,
        }
    }

    #[inline]
    pub fn parity(&self) -> u8 {
        let upm = (self.ucsrc >> 4) & 0x03;
        if upm == 2 || upm == 3 { upm } else { 0 }
    }

    #[inline]
    pub fn stop_bits(&self) -> u8 {
        if self.ucsrc & (1 << 3) != 0 { 2 } else { 1 }
    }

    #[inline]
    pub fn bit_cycles(&self, clk_shift: u32) -> u32 {
        let mult = if self.ucsrc & 0xC0 == 0x40 {
            2u32 // synchronous USART
        } else if self.ucsra & U2X != 0 {
            8u32
        } else {
            16u32
        };
        (mult * (self.ubrr as u32 + 1)) << clk_shift
    }

    #[inline]
    pub fn baud(&self, clock_hz: u32, clk_shift: u32) -> u32 {
        let bc = self.bit_cycles(clk_shift).max(1);
        clock_hz / bc
    }

    #[inline]
    fn frame_bits(&self) -> u32 {
        1 + self.data_bits() as u32 + u32::from(self.parity() != 0) + self.stop_bits() as u32
    }

    #[inline]
    pub fn recompute_due(&mut self) {
        let rx_due = self.rx_pending.front().map_or(NEVER, |(c, _)| *c);
        self.next_due = self.tx_done.min(rx_due);
    }

    pub fn read_ucsra(&self) -> u8 {
        self.ucsra
    }

    pub fn write_ucsra(&mut self, val: u8) {
        // TXC is write-1-to-clear; U2X and MPCM are writable.
        if val & TXC != 0 {
            self.ucsra &= !TXC;
        }
        self.ucsra = (self.ucsra & !(U2X | 1)) | (val & (U2X | 1));
    }

    pub fn write_ucsrb(&mut self, val: u8) {
        let was_rx = self.ucsrb & RXEN != 0;
        let was_tx = self.ucsrb & TXEN != 0;
        self.ucsrb = val;
        if was_rx && val & RXEN == 0 {
            self.rx_fifo.clear();
            self.rx_pending.clear();
            self.ucsra &= !(RXC | FE | DOR | UPE);
            self.ucsrb &= !RXB8;
        }
        if was_tx && val & TXEN == 0 {
            self.tx_active = None;
            self.tx_buf = None;
            self.tx_done = NEVER;
            self.ucsra |= UDRE;
        }
        self.recompute_due();
    }

    pub fn write_udr(&mut self, val: u8, now: u64, clk_shift: u32, prr_off: bool) {
        if prr_off || self.ucsrb & TXEN == 0 {
            return;
        }
        let bit9 = self.ucsrb & TXB8 != 0;
        if self.tx_active.is_none() {
            let bc = self.bit_cycles(clk_shift);
            let db = self.data_bits();
            let par = self.parity();
            let sb = self.stop_bits();
            let frame_cycles = bc as u64 * (1 + db as u64 + u64::from(par != 0) + sb as u64);
            self.tx_active = Some((val, bit9, bc, db, par, sb));
            self.tx_done = now.saturating_add(frame_cycles);
            self.ucsra &= !TXC;
            self.ucsra |= UDRE;
        } else if self.tx_buf.is_none() {
            self.tx_buf = Some((val, bit9));
            self.ucsra &= !UDRE;
        }
        self.recompute_due();
    }

    pub fn read_udr(&mut self) -> u8 {
        if let Some(entry) = self.rx_fifo.pop_front() {
            if let Some(next) = self.rx_fifo.front() {
                self.ucsra = (self.ucsra & !(FE | UPE)) | next.flags | RXC;
                if next.bit8 { self.ucsrb |= RXB8; } else { self.ucsrb &= !RXB8; }
            } else {
                self.ucsra &= !(RXC | FE | DOR | UPE);
                self.ucsrb &= !RXB8;
            }
            entry.data
        } else {
            0
        }
    }

    /// Queue an incoming byte at `start_cycle` with the sender's actual baud rate.
    /// If the sender baud differs from receiver baud by >4%, bit-samples the incoming
    /// frame at the receiver's clock rate so framing errors and garbage match real silicon.
    pub fn queue_rx_byte(
        &mut self,
        start_cycle: u64,
        byte: u8,
        sender_baud: u32,
        clock_hz: u32,
        clk_shift: u32,
    ) {
        if self.ucsrb & RXEN == 0 {
            return;
        }
        let rx_bc = self.bit_cycles(clk_shift).max(1) as u64;
        let rx_baud = self.baud(clock_hz, clk_shift).max(1);
        let db = self.data_bits();
        let par = self.parity();
        let sb = self.stop_bits();
        let frame_bits = self.frame_bits() as u64;
        let tx_bc = (clock_hz as u64 / sender_baud.max(1) as u64).max(1);

        let entry = if sender_baud == 0 || diff_pct(sender_baud, rx_baud) <= 4 {
            RxEntry { data: byte & mask_bits(db), flags: 0, bit8: (byte as u16 >> 8) & 1 != 0 }
        } else {
            sample_mismatched_frame(byte, tx_bc, rx_bc, db, par, sb)
        };
        let ready = start_cycle.saturating_add(rx_bc * frame_bits);
        let pos = self.rx_pending.iter().position(|(c, _)| *c > ready).unwrap_or(self.rx_pending.len());
        self.rx_pending.insert(pos, (ready, entry));
        self.recompute_due();
    }

    /// Advance completed TX/RX events up to `now`.
    pub fn sync<F: FnMut(UsartTx)>(
        &mut self,
        id: u8,
        now: u64,
        clock_hz: u32,
        clk_shift: u32,
        prr_off: bool,
        mut on_tx: F,
    ) {
        if prr_off {
            self.recompute_due();
            return;
        }
        while self.tx_done <= now {
            let done_at = self.tx_done;
            if let Some((byte, _bit9, bc, db, par, sb)) = self.tx_active.take() {
                let baud = clock_hz / bc.max(1);
                on_tx(UsartTx {
                    usart: id,
                    byte: byte & mask_bits(db),
                    cycle: done_at,
                    baud,
                    data_bits: db,
                    parity: par,
                    stop_bits: sb,
                    bit_cycles: bc,
                });
            }
            if let Some((next_b, next_9)) = self.tx_buf.take() {
                let bc = self.bit_cycles(clk_shift);
                let db = self.data_bits();
                let par = self.parity();
                let sb = self.stop_bits();
                let frame_cycles = bc as u64 * (1 + db as u64 + u64::from(par != 0) + sb as u64);
                self.tx_active = Some((next_b, next_9, bc, db, par, sb));
                self.tx_done = done_at.saturating_add(frame_cycles);
                self.ucsra |= UDRE;
            } else {
                self.tx_done = NEVER;
                self.ucsra |= UDRE | TXC;
                break;
            }
        }
        while let Some(&(ready, _)) = self.rx_pending.front() {
            if ready > now {
                break;
            }
            let (_, entry) = self.rx_pending.pop_front().unwrap();
            if self.rx_fifo.len() >= 2 {
                self.ucsra |= DOR;
            } else {
                let was_empty = self.rx_fifo.is_empty();
                self.rx_fifo.push_back(entry);
                if was_empty {
                    self.ucsra = (self.ucsra & !(FE | UPE)) | entry.flags | RXC;
                    if entry.bit8 { self.ucsrb |= RXB8; } else { self.ucsrb &= !RXB8; }
                }
            }
        }
        self.recompute_due();
    }

    pub fn has_rx_irq(&self) -> bool { self.ucsrb & RXCIE != 0 && self.ucsra & RXC != 0 }
    pub fn has_udre_irq(&self) -> bool { self.ucsrb & UDRIE != 0 && self.ucsra & UDRE != 0 }
    pub fn has_tx_irq(&self) -> bool { self.ucsrb & TXCIE != 0 && self.ucsra & TXC != 0 }
}

#[inline]
fn mask_bits(db: u8) -> u8 {
    if db >= 8 { 0xFF } else { (1u8 << db) - 1 }
}

#[inline]
fn diff_pct(a: u32, b: u32) -> u32 {
    let hi = a.max(b) as u64;
    let lo = a.min(b) as u64;
    ((hi - lo) * 100 / hi) as u32
}

/// Bit-sample an 8N1 sender waveform using the receiver's mismatched bit period.
fn sample_mismatched_frame(byte: u8, tx_bc: u64, rx_bc: u64, db: u8, par: u8, sb: u8) -> RxEntry {
    let tx_line = |t: u64| -> bool {
        let idx = t / tx_bc;
        if idx == 0 {
            false // start bit
        } else if idx <= 8 {
            (byte >> (idx - 1)) & 1 != 0
        } else {
            true // idle / stop bit
        }
    };
    let mut data = 0u8;
    let mut ones = 0u8;
    for i in 0..db.min(8) {
        let sample_t = rx_bc * (i as u64 + 1) + rx_bc / 2;
        if tx_line(sample_t) {
            data |= 1 << i;
            ones += 1;
        }
    }
    let mut flags = 0u8;
    let mut slot = db as u64 + 1;
    if par != 0 {
        let pbit = tx_line(rx_bc * slot + rx_bc / 2);
        let expect_odd = par == 3;
        if ((ones & 1) != 0) ^ expect_odd != pbit {
            flags |= UPE;
        }
        slot += 1;
    }
    for s in 0..sb {
        if !tx_line(rx_bc * (slot + s as u64) + rx_bc / 2) {
            flags |= FE;
        }
    }
    RxEntry { data, flags, bit8: false }
}
