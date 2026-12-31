//! ESP8266 HSPI master on the normal D5/D6/D7 header. The Arduino SPI library
//! programs the real register layout and FIFO. Edges reach the same solver
//! and listeners as bit-banged GPIO, including the MISO input and scope.
use super::{memory::Gpio, CYCLE, NEVER};

const CMD: usize = 0;
const CTRL: usize = 2;
const CLOCK: usize = 6;
const USER: usize = 7;
const LENGTH: usize = 8;
const PIN: usize = 11;
const FIFO: usize = 16;
const BUSY: u32 = 1 << 18;
const MISO: usize = 12;
const MOSI: usize = 13;
const CLK: usize = 14;
const CS: usize = 15;

#[derive(Clone, Default)]
pub(super) struct Spi {
    regs: [u32; 32],
    mux: u32,
    transfer: Option<Shift>,
}

#[derive(Clone)]
struct Shift {
    period: u64,
    next: u64,
    count: usize,
    bits: usize,
    first: bool,
    cpol: bool,
    cpha: bool,
    lsb_write: bool,
    lsb_read: bool,
    tx: [u32; 16],
    rx: [u32; 16],
}

impl Shift {
    fn offset(&self, lsb: bool) -> (usize, u32) {
        let pos = if lsb { self.count } else { self.count ^ 7 };
        (pos / 32, 1 << (pos % 32))
    }
    fn output(&self) -> bool {
        let (i, mask) = self.offset(self.lsb_write);
        self.tx[i] & mask != 0
    }
}

impl Spi {
    pub fn read(&self, off: usize) -> u32 {
        self.regs[(off - 0x100) / 4]
    }
    pub fn mux(&mut self, pin: usize, enabled: bool, gpio: &mut Gpio) {
        if !(MISO..=CS).contains(&pin) {
            return;
        }
        if enabled {
            self.mux |= 1 << pin;
            if pin != MISO {
                gpio.enabled |= 1 << pin;
                gpio.level(
                    pin,
                    pin == CS || (pin == CLK && self.regs[PIN] & (1 << 29) != 0),
                );
            }
        } else if self.mux & (1 << pin) != 0 {
            self.mux &= !(1 << pin);
            gpio.enabled &= !(1 << pin);
        }
    }
    pub fn write(&mut self, off: usize, value: u32, gpio: &mut Gpio) {
        let idx = (off - 0x100) / 4;
        self.regs[idx] = value;
        if idx == PIN && self.mux & (1 << CLK) != 0 && self.transfer.is_none() {
            gpio.level(CLK, value & (1 << 29) != 0);
        }
    }
    pub fn due(&self) -> u64 {
        self.transfer.as_ref().map_or(NEVER, |x| x.next)
    }
    pub fn begin(&mut self, now: u64, gpio: &mut Gpio) -> Option<u64> {
        if self.regs[CMD] & BUSY == 0 || self.transfer.is_some() {
            return None;
        }
        let clk = self.regs[CLOCK];
        let divider = if clk >> 31 != 0 {
            1
        } else {
            (1 + ((clk >> 18) & 8191)) * (1 + ((clk >> 12) & 63))
        };
        let period = CYCLE * u64::from(divider);
        let bits = 1 + ((self.regs[LENGTH] >> 17) & 511) as usize;
        let cpol = self.regs[PIN] & (1 << 29) != 0;
        let cpha = (self.regs[USER] & (1 << 7) != 0) ^ cpol;
        let shift = Shift {
            period,
            bits,
            count: 0,
            next: now + period / 2,
            first: true,
            cpol,
            cpha,
            lsb_write: self.regs[CTRL] & (1 << 26) != 0,
            lsb_read: self.regs[CTRL] & (1 << 25) != 0,
            tx: self.regs[FIFO..].try_into().unwrap(),
            rx: [0; 16],
        };
        if self.mux & (1 << CS) != 0 {
            gpio.level(CS, false);
        }
        if self.mux & (1 << CLK) != 0 {
            gpio.level(CLK, cpol);
        }
        if !cpha && self.mux & (1 << MOSI) != 0 {
            gpio.level(MOSI, shift.output());
        }
        self.transfer = Some(shift);
        // Advance through the busy wait in SPI.transfer without spending
        // host CPU cycles polling a flag we already know the end time for.
        Some(now + period * bits as u64)
    }
    pub fn edge(&mut self, now: u64, gpio: &mut Gpio) {
        let Some(x) = &mut self.transfer else {
            return;
        };
        if now < x.next {
            return;
        }
        if self.mux & (1 << CLK) != 0 {
            gpio.level(CLK, x.cpol ^ x.first);
        }
        if x.first != x.cpha {
            let (i, mask) = x.offset(x.lsb_read);
            if self.mux & (1 << MISO) != 0 && gpio.input & (1 << MISO) != 0 {
                x.rx[i] |= mask;
            }
            x.count += 1;
        } else if x.count < x.bits && self.mux & (1 << MOSI) != 0 {
            gpio.level(MOSI, x.output());
        }
        if !x.first && x.count == x.bits {
            if self.mux & (1 << CS) != 0 {
                gpio.level(CS, true);
            }
            let words = x.bits.div_ceil(32);
            self.regs[FIFO..FIFO + words].copy_from_slice(&x.rx[..words]);
            self.regs[CMD] &= !BUSY;
            self.transfer = None;
        } else {
            x.next += if x.first {
                x.period - x.period / 2
            } else {
                x.period / 2
            };
            x.first = !x.first;
        }
    }
}
