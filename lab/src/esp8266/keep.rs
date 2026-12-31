//! What a board holds on to while its processor is off: the flash chip, and
//! for as long as the chip has power, the RTC memory and the reset reason.
use std::collections::BTreeMap;

pub const SECTOR: usize = 4096;
/// Both boards carry a 4 MB chip.
pub const SECTORS: usize = 1024;
/// The SDK keeps the station's saved network here, behind the EEPROM sector.
pub const PARAMS: usize = 0x3fd;
pub const RTC: usize = 768;

pub mod reason {
    pub const POWER_ON: u32 = 0;
    pub const RESTART: u32 = 4;
    pub const DEEP_SLEEP: u32 = 5;
    pub const EXTERNAL: u32 = 6;
}

/// Only sectors that were erased or written are stored. The program itself
/// stays in the shared, read-only image that the upload brought.
#[derive(Clone, Default)]
pub struct Flash {
    sectors: BTreeMap<u16, Vec<u8>>,
    pub version: u64,
}
impl Flash {
    pub fn read(&self, image: &[u8], at: usize, out: &mut [u8]) -> bool {
        if at.checked_add(out.len()).is_none_or(|end| end > SECTORS * SECTOR) {
            return false;
        }
        for (i, b) in out.iter_mut().enumerate() {
            let a = at + i;
            *b = match self.sectors.get(&((a / SECTOR) as u16)) {
                Some(s) => s[a % SECTOR],
                None => image.get(a).copied().unwrap_or(0xff),
            };
        }
        true
    }
    /// The running program occupies the start of the chip.
    fn writable(image: &[u8], sector: usize) -> bool {
        sector < SECTORS && sector * SECTOR >= image.len()
    }
    pub fn erase(&mut self, image: &[u8], sector: usize) -> bool {
        if !Self::writable(image, sector) {
            return false;
        }
        self.sectors.insert(sector as u16, vec![0xff; SECTOR]);
        self.version += 1;
        true
    }
    /// NOR flash: a write can only clear bits. Setting one needs an erase.
    pub fn write(&mut self, image: &[u8], at: usize, data: &[u8]) -> bool {
        let Some(end) = at.checked_add(data.len()).filter(|e| *e <= SECTORS * SECTOR) else {
            return false;
        };
        if at % 4 != 0 || data.len() % 4 != 0 {
            return false;
        }
        if data.is_empty() {
            return true;
        }
        if !(at / SECTOR..=(end - 1) / SECTOR).all(|s| Self::writable(image, s)) {
            return false;
        }
        for (i, b) in data.iter().enumerate() {
            let a = at + i;
            self.sectors
                .entry((a / SECTOR) as u16)
                .or_insert_with(|| vec![0xff; SECTOR])[a % SECTOR] &= b;
        }
        self.version += 1;
        true
    }
    /// The written sectors, without the erased bytes at the end of each.
    pub fn export(&self) -> impl Iterator<Item = (u16, &[u8])> {
        self.sectors.iter().filter_map(|(n, s)| {
            let len = s.iter().rposition(|b| *b != 0xff)? + 1;
            Some((*n, &s[..len]))
        })
    }
    pub fn import(&mut self, sectors: impl IntoIterator<Item = (u16, Vec<u8>)>) {
        self.sectors = sectors
            .into_iter()
            .filter(|(n, s)| usize::from(*n) < SECTORS && s.len() <= SECTOR)
            .map(|(n, mut s)| {
                s.resize(SECTOR, 0xff);
                (n, s)
            })
            .collect();
        self.version += 1;
    }
    /// A larger program covers what was stored where it now lies.
    pub fn program(&mut self, image: &[u8]) {
        let before = self.sectors.len();
        self.sectors.retain(|n, _| Self::writable(image, usize::from(*n)));
        if self.sectors.len() != before {
            self.version += 1;
        }
    }
}

#[derive(Clone)]
pub struct Keep {
    pub flash: Flash,
    pub rtc: Vec<u8>,
    pub reason: u32,
    /// `RF_DISABLED` was asked for the wake-up that comes next
    pub radio_off: bool,
}
impl Default for Keep {
    fn default() -> Self {
        Self {
            flash: Flash::default(),
            rtc: vec![0; RTC],
            reason: reason::POWER_ON,
            radio_off: false,
        }
    }
}
impl Keep {
    /// RTC memory comes up with noise in it. A sketch has to check a marker
    /// or checksum of its own before it trusts the contents.
    pub fn power_lost(&mut self, seed: u32) {
        let mut x = seed | 1;
        for b in &mut self.rtc {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = x as u8;
        }
        self.reason = reason::POWER_ON;
        self.radio_off = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn flash_clears_bits_until_a_sector_is_erased_and_protects_the_program() {
        let image = vec![7; SECTOR + 1];
        let mut f = Flash::default();
        assert!(!f.erase(&image, 0) && !f.erase(&image, 1) && !f.erase(&image, SECTORS));
        assert!(!f.write(&image, SECTOR, &[0; 4]));
        assert!(!f.write(&image, SECTORS * SECTOR - 4, &[0; 8]));
        assert!(!f.write(&image, 2 * SECTOR + 1, &[0; 4]) && !f.write(&image, usize::MAX - 3, &[0; 4]));
        let at = 3 * SECTOR - 4;
        assert!(f.write(&image, at, &[0xf0, 1, 2, 3, 4, 5, 6, 7]));
        assert!(f.write(&image, at, &[0x3c, 0xff, 0xff, 0xff]));
        let mut out = [0; 9];
        assert!(f.read(&image, at, &mut out));
        assert_eq!(out, [0x30, 1, 2, 3, 4, 5, 6, 7, 0xff]);
        let mut copy = Flash::default();
        copy.import(f.export().map(|(n, s)| (n, s.to_vec())).collect::<Vec<_>>());
        assert!(copy.read(&image, at, &mut out) && out[0] == 0x30);
        assert!(f.erase(&image, 2) && f.read(&image, at, &mut out));
        assert_eq!(out[..5], [0xff, 0xff, 0xff, 0xff, 4]);
        assert!(f.read(&image, SECTOR - 1, &mut out[..2]) && out[..2] == [7, 7]);
        copy.program(&vec![0; 3 * SECTOR]);
        assert_eq!(copy.export().map(|(n, _)| n).collect::<Vec<_>>(), [3]);
    }
}
