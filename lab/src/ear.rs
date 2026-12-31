//! A UART receiver that listens to the level of a wire, for serial data that a sketch makes with a plain pin
//! (SoftwareSerial). Bytes of the hardware UARTs travel as whole bytes and never come through here.
use crate::parts::HZ;

pub struct Ear {
    baud: u32,
    level: bool,
    /// when the start bit fell, how many bits are in, and the bits
    frame: Option<(u64, u32, u16)>,
}
impl Default for Ear { fn default() -> Self { Ear { baud: 0, level: true, frame: None } } }
impl Ear {
    /// The receiver's speed. 0 switches it off.
    pub fn tune(&mut self, baud: u32) { if self.baud != baud { self.baud = baud; self.frame = None; } }
    pub fn baud(&self) -> u32 { self.baud }
    /// Takes in the bits whose middle has passed at `t`. Returns the byte and when its stop bit ended.
    pub fn until(&mut self, t: u64) -> Option<(u64, u8)> {
        if self.baud == 0 { return None; }
        let (start, mut n, mut bits) = self.frame?;
        let middle = |n: u32| start + (2 * u64::from(n) + 1) * HZ / (2 * u64::from(self.baud));
        while n < 10 && middle(n) <= t { bits |= u16::from(self.level) << n; n += 1; }
        // a start bit that is gone at its middle was only a spike
        if n > 0 && bits & 1 != 0 { self.frame = None; return None; }
        if n < 10 { self.frame = Some((start, n, bits)); return None; }
        self.frame = None;
        (bits >> 9 & 1 != 0).then(|| (start + 10 * HZ / u64::from(self.baud), (bits >> 1) as u8))
    }
    /// The wire changes to `level` at `t`.
    pub fn hear(&mut self, t: u64, level: bool) -> Option<(u64, u8)> {
        let byte = self.until(t);
        if self.level && !level && self.frame.is_none() && self.baud != 0 { self.frame = Some((t, 0, 0)); }
        self.level = level;
        byte
    }
}

/// The levels of one byte on a wire from `start` on, with the times at which they begin.
pub fn wave(start: u64, baud: u32, byte: u8) -> impl Iterator<Item = (u64, bool)> {
    let line = u16::from(byte) << 1 | 1 << 9;
    (0..10u32).map(move |i| (start + u64::from(i) * HZ / u64::from(baud.max(1)), line >> i & 1 != 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bytes_come_back_from_their_wave_at_a_slightly_different_speed() {
        for (sent, heard) in [(9600, 9600), (9600, 9800), (57600, 56500), (115200, 115200)] {
            let mut ear = Ear::default(); ear.tune(heard);
            let mut got = Vec::new();
            for (i, b) in [0u8, 0xff, 0x55, 0xa3, b'k'].into_iter().enumerate() {
                for (t, level) in wave(1000 + i as u64 * 10 * HZ / sent, sent as u32, b) { got.extend(ear.hear(t, level)); }
            }
            got.extend(ear.until(HZ));
            assert_eq!(got.iter().map(|g| g.1).collect::<Vec<_>>(), [0, 0xff, 0x55, 0xa3, b'k'], "{sent} heard at {heard}");
        }
    }
    #[test]
    fn a_spike_is_no_byte() {
        let mut ear = Ear::default(); ear.tune(9600);
        assert!(ear.hear(0, false).is_none() && ear.hear(HZ / 100_000, true).is_none() && ear.until(HZ).is_none());
    }
}
