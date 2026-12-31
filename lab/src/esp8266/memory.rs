//! LX106 address spaces. Only the simulated RAM and implemented peripheral
//! registers are writable. No guest addresses are ever used as host pointers.
use emu_core::{Bus, Fault};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

pub const DRAM: u32 = 0x3ffe8000;
pub const IRAM: u32 = 0x40100000;
pub const IROM: u32 = 0x40200000;
pub const STACK: u32 = 0x3fffff00;
const HEAP_END: u32 = 0x3fffc000;
const MUX: [usize; 16] = [
    0x834, 0x818, 0x838, 0x814, 0x83c, 0x840, 0x81c, 0x820, 0x824, 0x828, 0x82c, 0x830, 0x804,
    0x808, 0x80c, 0x810,
];
const BASE: u32 = 0x60000000;
const RTC_RAM: u32 = 0x60001000;

#[derive(Clone)]
pub struct Gpio {
    pub enabled: u32,
    pub output: u32,
    pub input: u32,
    pub pull_up: u32,
    pub pull_down: u32,
    pub open_drain: u32,
    pub adc: u32,
    /// Strapping pins latched at boot (`(GPIO15 << 2) | (GPIO0 << 1) | GPIO2`), exposed in `GPI[19:16]`.
    pub boot_mode: u8,
    pub changed: bool,
}
impl Default for Gpio {
    fn default() -> Self {
        Self {
            enabled: 0,
            output: 0,
            input: 0,
            pull_up: 0,
            pull_down: 0,
            open_drain: 0,
            adc: 0,
            boot_mode: 3,
            changed: false,
        }
    }
}
impl Gpio {
    pub fn level(&mut self, pin: usize, high: bool) {
        let old = self.output;
        set(&mut self.output, pin, high);
        self.changed |= old != self.output;
    }
}
pub fn set(field: &mut u32, pin: usize, high: bool) {
    let mask = 1u32 << pin;
    *field = (*field & !mask) | if high { mask } else { 0 };
}

#[derive(Clone)]
pub struct Memory {
    pub dram: Vec<u8>,
    pub iram: Vec<u8>,
    /// the program as it is mapped into the address space
    pub flash: Arc<Vec<u8>>,
    /// the flash image layout as read by `spi_flash_read` (`.bin` with eboot + app segments)
    pub spi_image: Arc<Vec<u8>>,
    pub(super) keep: super::keep::Keep,
    pub gpio: Gpio,
    pub(super) spi: super::spi::Spi,
    pub rx: VecDeque<u8>,
    pub tx: Vec<u8>,
    pub heap_start: u32,
    pub last_access: u32,
    pub micros: u32,
    allocations: BTreeMap<u32, u32>,
    regs: Vec<u32>,
    /// which peripherals changed their pins; the serial ports ask the core's own notes instead
    pin_swap: u32,
    rng: u32,
}
impl Memory {
    pub fn new() -> Self {
        Self {
            dram: vec![0; 0x18000],
            iram: vec![0; 0x10000],
            flash: Arc::default(),
            spi_image: Arc::default(),
            keep: Default::default(),
            gpio: Gpio::default(),
            spi: Default::default(),
            rx: VecDeque::new(),
            tx: Vec::new(),
            allocations: BTreeMap::new(),
            heap_start: DRAM,
            last_access: 0,
            micros: 0,
            regs: vec![0; 0x1000 / 4],
            pin_swap: 0,
            rng: 0x8266cafe,
        }
    }

    pub fn data(&self, a: u32, len: usize) -> Result<&[u8], Fault> {
        let (v, base) = match a {
            DRAM..=0x3fffffff => (&self.dram, DRAM),
            IRAM..=0x4010ffff => (&self.iram, IRAM),
            IROM..=0x402fffff => (self.flash.as_ref(), IROM),
            _ => return Err(Fault::Unmapped),
        };
        v.get((a - base) as usize..)
            .and_then(|x| x.get(..len))
            .ok_or(Fault::Unmapped)
    }
    pub fn data_mut(&mut self, a: u32, len: usize) -> Result<&mut [u8], Fault> {
        let (v, base) = match a {
            DRAM..=0x3fffffff => (&mut self.dram, DRAM),
            IRAM..=0x4010ffff => (&mut self.iram, IRAM),
            _ => return Err(Fault::Prohibited),
        };
        v.get_mut((a - base) as usize..)
            .and_then(|x| x.get_mut(..len))
            .ok_or(Fault::Unmapped)
    }
    pub fn string(&self, a: u32, max: usize) -> Result<&[u8], Fault> {
        self.data(a, 0)?;
        let end = match a {
            DRAM..=0x3fffffff => 0x40000000,
            IRAM..=0x4010ffff => 0x40110000,
            _ => IROM + self.flash.len() as u32,
        };
        let s = self.data(a, max.min((end - a) as usize))?;
        Ok(&s[..s.iter().position(|b| *b == 0).unwrap_or(s.len())])
    }
    pub fn free_bytes(&self) -> u32 {
        HEAP_END
            .saturating_sub(self.heap_start)
            .saturating_sub(self.allocations.values().sum())
    }
    pub fn free(&mut self, p: u32) {
        self.allocations.remove(&p);
    }
    pub fn largest_free(&self) -> u32 {
        let mut at = (self.heap_start + 7) & !7;
        let mut best = 0;
        for (&start, &len) in &self.allocations {
            best = best.max(start - at);
            at = start + len;
        }
        best.max(HEAP_END.saturating_sub(at))
    }
    fn rtc(&mut self, a: u32) -> Option<&mut [u8]> {
        let at = a.checked_sub(RTC_RAM).filter(|at| at % 4 == 0)? as usize;
        self.keep.rtc.get_mut(at..at + 4)
    }
    pub fn alloc(&mut self, size: u32, clear: bool) -> u32 {
        if size == 0 || size > HEAP_END - DRAM {
            return 0;
        }
        let n = (size + 7) & !7;
        let mut p = (self.heap_start + 7) & !7;
        for (&start, &len) in &self.allocations {
            if p + n <= start {
                break;
            }
            p = start + len;
        }
        if p + n > HEAP_END {
            return 0;
        }
        self.allocations.insert(p, n);
        if clear {
            self.dram[(p - DRAM) as usize..(p + n - DRAM) as usize].fill(0);
        }
        p
    }
    pub fn realloc(&mut self, old: u32, n: u32) -> u32 {
        if old == 0 {
            return self.alloc(n, false);
        }
        if n == 0 {
            self.free(old);
            return 0;
        }
        let Some(&prev) = self.allocations.get(&old) else {
            return 0;
        };
        if prev >= n {
            return old;
        }
        let p = self.alloc(n, false);
        if p != 0 {
            self.dram.copy_within(
                (old - DRAM) as usize..(old + prev - DRAM) as usize,
                (p - DRAM) as usize,
            );
            self.free(old);
        }
        p
    }
    pub fn transmit(&mut self, byte: u8) {
        if self.tx.len() < 65536 {
            self.tx.push(byte);
        }
    }

    fn reg(&mut self, offset: usize) -> Result<u32, Fault> {
        let g = &self.gpio;
        Ok(match offset {
            0x000 => self.rx.pop_front().unwrap_or(0) as u32,
            0x01c => self.rx.len().min(127) as u32,
            0x100..=0x17c => self.spi.read(offset),
            0x300 => g.output & 0xffff,
            0x30c => g.enabled & 0xffff,
            0x318 => (g.input & 0xffff) | (u32::from(g.boot_mode & 0xf) << 16),
            0x768 => g.output >> 16,
            0x774 => g.enabled >> 16,
            0x78c => g.input >> 16,
            0x020 | 0xf20 | 0x304..=0x314 | 0x31c..=0x364 | 0x790 | 0x7a0 | 0x800..=0x840 => self.regs[offset / 4],
            _ => return Err(Fault::Unmapped),
        })
    }
    fn put_reg(&mut self, offset: usize, v: u32) -> Result<(), Fault> {
        let g = &mut self.gpio;
        let prev = (g.output, g.enabled, g.pull_up, g.pull_down, g.open_drain);
        match offset {
            0x000 => {
                self.transmit(v as u8);
                return Ok(());
            }
            0x100..=0x17c => self.spi.write(offset, v, g),
            0x800 => (),
            0x300 => g.output = (g.output & 0x10000) | (v & 0xffff),
            0x304 => g.output |= v & 0xffff,
            0x308 => g.output &= !(v & 0xffff),
            0x30c => g.enabled = (g.enabled & 0x10000) | (v & 0xffff),
            0x310 => g.enabled |= v & 0xffff,
            0x314 => g.enabled &= !(v & 0xffff),
            0x020 | 0xf20 | 0x31c | 0x790 => (),
            0x320 => self.regs[0x31c / 4] |= v,
            0x324 => self.regs[0x31c / 4] &= !v,
            0x328..=0x364 => set(&mut g.open_drain, (offset - 0x328) / 4, v & 4 != 0),
            0x768 => set(&mut g.output, 16, v & 1 != 0),
            0x774 => set(&mut g.enabled, 16, v & 1 != 0),
            0x7a0 => set(&mut g.pull_down, 16, v & 8 != 0),
            0x804..=0x840 => {
                let pin = MUX
                    .iter()
                    .position(|o| *o == offset)
                    .ok_or(Fault::Unmapped)?;
                self.spi.mux(pin, v & 0x130 == 0x20, g);
                set(&mut g.pull_up, pin, v & 128 != 0);
                set(&mut g.pull_down, pin, v & 64 != 0);
            }
            _ => return Err(Fault::Unmapped),
        }
        self.regs[offset / 4] = v;
        g.changed |= prev != (g.output, g.enabled, g.pull_up, g.pull_down, g.open_drain);
        Ok(())
    }
}

impl Bus for Memory {
    fn note_code_page(&mut self, _: u32) {}
    fn fetch(&mut self, pc: u32) -> Result<[u8; 4], Fault> {
        if !(IRAM..=0x4010ffff).contains(&pc) && !(IROM..=0x402fffff).contains(&pc) {
            return Err(Fault::Prohibited);
        }
        Ok(self.data(pc, 4)?.try_into().unwrap())
    }
    fn read8(&mut self, a: u32) -> Result<u8, Fault> {
        self.last_access = a;
        Ok(self.data(a, 1)?[0])
    }
    fn read16(&mut self, a: u32) -> Result<u16, Fault> {
        self.last_access = a;
        Ok(u16::from_le_bytes(self.data(a, 2)?.try_into().unwrap()))
    }
    fn read32(&mut self, a: u32) -> Result<u32, Fault> {
        self.last_access = a;
        match a {
            BASE..=0x60000fff if a % 4 == 0 => self.reg((a - BASE) as usize),
            RTC_RAM..=0x600012ff => {
                let word = self.rtc(a).ok_or(Fault::Unmapped)?;
                Ok(u32::from_le_bytes((&*word).try_into().unwrap()))
            }
            0x3ff00014 => Ok(0), // 80 MHz
            0x3ff00028 => Ok(self.pin_swap),
            0x3ff00050 | 0x3ff00058 => Ok(0), // the fuses of an ESP8266EX without flash inside
            0x3ff20e44 => {
                self.rng ^= self.rng << 13;
                self.rng ^= self.rng >> 17;
                self.rng ^= self.rng << 5;
                Ok(self.rng)
            }
            0x3ff20c00 => Ok(self.micros),
            _ => Ok(u32::from_le_bytes(self.data(a, 4)?.try_into().unwrap())),
        }
    }
    fn write8(&mut self, a: u32, v: u8) -> Result<(), Fault> {
        self.last_access = a;
        self.data_mut(a, 1)?[0] = v;
        Ok(())
    }
    fn write16(&mut self, a: u32, v: u16) -> Result<(), Fault> {
        self.last_access = a;
        self.data_mut(a, 2)?.copy_from_slice(&v.to_le_bytes());
        Ok(())
    }
    fn write32(&mut self, a: u32, v: u32) -> Result<(), Fault> {
        self.last_access = a;
        if (BASE..=0x60000fff).contains(&a) && a % 4 == 0 {
            return self.put_reg((a - BASE) as usize, v);
        }
        if a == 0x3ff00028 {
            self.pin_swap = v;
            self.gpio.changed = true;
            return Ok(());
        }
        if let Some(word) = self.rtc(a) {
            word.copy_from_slice(&v.to_le_bytes());
            return Ok(());
        }
        self.data_mut(a, 4)?.copy_from_slice(&v.to_le_bytes());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn flash_and_heap_boundaries_are_isolated_per_processor() {
        let mut first = Memory::new();
        first.flash = Arc::new(vec![0xa5; 8]);
        let mut other = first.clone();
        assert!(first.write32(IROM, 0xffff).is_err());
        assert_eq!(first.read32(IROM).unwrap(), 0xa5a5a5a5);
        for addr in [0, DRAM - 2, 0x3ffffffe, IRAM + 0xfffe, IROM + 6, u32::MAX] {
            assert!(first.read32(addr).is_err());
            assert!(first.write32(addr, 0).is_err());
        }
        let p = first.alloc(6, true);
        first.write32(p, 0xdeadbeef).unwrap();
        assert_eq!(other.read32(p).unwrap(), 0);
        assert_eq!(first.realloc(p, u32::MAX), 0);
        assert_eq!(first.read32(p).unwrap(), 0xdeadbeef);
        first.free(p);
        assert_eq!(first.alloc(4, true), p);
        assert_eq!(first.read32(p).unwrap(), 0);
    }
}
