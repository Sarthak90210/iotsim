//! Flash, RTC memory, reset information and deep sleep of the NONOS SDK.
use super::keep::{reason, Keep, PARAMS, RTC, SECTOR};
use super::{Machine, NEVER, US};

const MS: u64 = 1000 * US;
/// `system_deep_sleep` first lets the SDK shut its tasks down.
const SHUTDOWN: u64 = 100 * MS;
/// How long the RTC timer holds GPIO16 low when it ends.
const WAKE_PULSE: u64 = MS;

pub(super) const HOOKS: &[&str] = &[
    "spi_flash_read",
    "spi_flash_write",
    "spi_flash_erase_sector",
    "spi_flash_get_id",
    "SPIRead",
    "SPIWrite",
    "SPIEraseSector",
    "system_rtc_mem_read",
    "system_rtc_mem_write",
    "system_get_rst_info",
    "system_rtc_clock_cali_proc",
    "system_get_rtc_time",
    "system_deep_sleep_set_option",
    "system_deep_sleep",
    "system_deep_sleep_instant",
    "ets_isr_mask",
    "ets_isr_unmask",
    "ets_isr_attach",
    "ets_update_cpu_frequency",
    "ets_install_putc1",
    "ets_set_idle_cb",
    "system_soft_wdt_feed",
    "system_soft_wdt_stop",
    "system_soft_wdt_restart",
    "system_phy_set_max_tpw",
    "system_phy_set_tpw_via_vdd33",
    "system_phy_set_rfoption",
    "system_phy_set_powerup_option",
    "MD5Init",
    "MD5Update",
    "MD5Final",
];

/// Everything but the RTC is off. Its timer can only pull GPIO16 low, so the
/// board wakes when that pin is wired to RST, or when RST goes low otherwise.
#[derive(Clone, Copy)]
pub(super) struct Sleep {
    begins: u64,
    wake: u64,
    pulse_ends: u64,
    pub asleep: bool,
    pub missed: bool,
}
impl Sleep {
    pub fn due(&self) -> u64 {
        if self.asleep {
            self.wake.min(self.pulse_ends)
        } else {
            self.begins
        }
    }
    /// Milliseconds until the timer ends, unless there is none.
    pub fn left(&self, now: u64) -> Option<u64> {
        (self.wake != NEVER).then(|| self.wake.saturating_sub(now) / MS)
    }
}

impl Machine {
    pub(super) fn asleep(&self) -> bool {
        self.sleep.is_some_and(|s| s.asleep)
    }
    pub(super) fn into_keep(mut self, why: u32) -> Keep {
        let mut keep = std::mem::take(&mut self.mem.keep);
        if self.asleep() {
            keep.reason = reason::DEEP_SLEEP;
        } else {
            keep.reason = why;
            keep.radio_off = false;
        }
        keep
    }
    /// Moves through going to sleep and waking. True while nothing else runs.
    pub(super) fn slumber(&mut self, now: u64) -> bool {
        let Some(mut s) = self.sleep else {
            return false;
        };
        if !s.asleep && now >= s.begins {
            s.asleep = true;
            self.waves = [None; 17];
            self.callbacks = Default::default();
            self.radio = super::radio::Radio::new(self.radio.mac);
            self.station.power_off();
            self.mem.rx.clear();
            self.serial = super::serial::Serial::new(now);
            // The digital pads let go. The RTC holds GPIO16 high.
            self.mem.gpio = super::memory::Gpio {
                input: self.mem.gpio.input,
                adc: self.mem.gpio.adc,
                boot_mode: self.mem.gpio.boot_mode,
                enabled: 1 << 16,
                output: 1 << 16,
                ..Default::default()
            };
            self.publish();
        }
        if s.asleep && now >= s.wake {
            (s.wake, s.pulse_ends) = (NEVER, now + WAKE_PULSE);
            self.mem.gpio.level(16, false);
            self.publish();
        } else if s.asleep && now >= s.pulse_ends {
            (s.pulse_ends, s.missed) = (NEVER, true);
            self.mem.gpio.level(16, true);
            self.publish();
        }
        self.sleep = Some(s);
        s.asleep
    }
    pub(super) fn system_call(&mut self, name: &str, now: u64) -> Result<u32, String> {
        let [a, b, c] = [2, 3, 4].map(|r| self.cpu.get_ar(r));
        let m = &mut self.mem;
        let bad = |_| format!("Invalid buffer ({a:#x}, {b:#x}, {c:#x}).");
        Ok(match name {
            "spi_flash_read" | "SPIRead" => {
                if a % 4 != 0 || c % 4 != 0 || c as usize > m.dram.len() {
                    return Ok(1);
                }
                let mut data = vec![0; c as usize];
                if !m.keep.flash.read(&m.spi_image, a as usize, &mut data) {
                    return Ok(1);
                }
                m.data_mut(b, data.len()).map_err(bad)?.copy_from_slice(&data);
                // 40 MHz dual I/O, with the cache off for the whole transfer
                self.next += US + u64::from(c) * US / 8;
                0
            }
            "spi_flash_write" | "SPIWrite" => {
                if c as usize > m.dram.len() {
                    return Ok(1);
                }
                let data = m.data(b, c as usize).map_err(bad)?.to_vec();
                if !m.keep.flash.write(&m.spi_image, a as usize, &data) {
                    return Ok(1);
                }
                self.next += (u64::from(c).div_ceil(256) * 700) * US;
                0
            }
            "spi_flash_erase_sector" | "SPIEraseSector" => {
                if !m.keep.flash.erase(&m.spi_image, a as usize) {
                    return Ok(1);
                }
                self.next += 45 * MS;
                0
            }
            "spi_flash_get_id" => 0x1640ef, // Winbond W25Q32, 4 MB
            // Addresses count 4-byte blocks. The SDK owns the first 256 bytes.
            "system_rtc_mem_read" | "system_rtc_mem_write" => {
                let (at, len) = (a as usize * 4, c as usize);
                if a < 64 || a > 191 || b % 4 != 0 || at + len > RTC {
                    return Ok(0);
                }
                if name.ends_with("read") {
                    let data = m.keep.rtc[at..at + len].to_vec();
                    m.data_mut(b, len).map_err(bad)?.copy_from_slice(&data);
                } else {
                    let data = m.data(b, len).map_err(bad)?.to_vec();
                    m.keep.rtc[at..at + len].copy_from_slice(&data);
                }
                1
            }
            "system_get_rst_info" => self.program.reset_info.unwrap_or(0),
            // microseconds of one RTC cycle, with 12 fractional bits
            "system_rtc_clock_cali_proc" => 0x5c00,
            "system_get_rtc_time" => (now / US * 0x1000 / 0x5c00) as u32,
            "system_deep_sleep_set_option" => {
                if a > 4 {
                    return Ok(0);
                }
                m.keep.radio_off = a == 4;
                1
            }
            "system_deep_sleep" | "system_deep_sleep_instant" => {
                let us = u64::from(a) | u64::from(b) << 32;
                let begins = now + if name.ends_with("instant") { US } else { SHUTDOWN };
                self.sleep = Some(Sleep {
                    begins,
                    wake: if us == 0 {
                        NEVER
                    } else {
                        begins.saturating_add(us.saturating_mul(US))
                    },
                    pulse_ends: NEVER,
                    asleep: false,
                    missed: false,
                });
                1
            }
            // The UART and the SDK's timers have no interrupt lines of their own here.
            "ets_isr_mask" | "ets_isr_unmask" | "ets_isr_attach" | "ets_update_cpu_frequency"
            | "ets_install_putc1" | "ets_set_idle_cb" => 0,
            "system_soft_wdt_feed" | "system_soft_wdt_stop" | "system_soft_wdt_restart" => 0,
            "MD5Init" => {
                super::ota::md5_init(m.data_mut(a, super::ota::MD5_CTX_LEN).map_err(bad)?);
                0
            }
            "MD5Update" => {
                let data = m.data(b, (c & 0xffff) as usize).map_err(bad)?.to_vec();
                super::ota::md5_update(m.data_mut(a, super::ota::MD5_CTX_LEN).map_err(bad)?, &data);
                0
            }
            "MD5Final" => {
                let digest = super::ota::md5_final(m.data_mut(b, super::ota::MD5_CTX_LEN).map_err(bad)?);
                m.data_mut(a, 16).map_err(bad)?.copy_from_slice(&digest);
                0
            }
            _ => 1, // transmit power and calibration options have no effect here
        })
    }
    /// The station configuration that `WiFi.persistent(true)` writes.
    pub(super) fn saved_station(&self) -> Option<Vec<u8>> {
        let mut data = vec![0; 4 + super::station::CONFIG];
        let ok = self.mem.keep.flash.read(&[], PARAMS * SECTOR, &mut data);
        (ok && data[..4] == *b"STA1").then(|| data.split_off(4))
    }
    pub(super) fn save_station(&mut self, config: &[u8]) {
        if self.saved_station().as_deref() == Some(config) {
            return;
        }
        let flash = &mut self.mem.keep.flash;
        flash.erase(&[], PARAMS);
        flash.write(&[], PARAMS * SECTOR, &[b"STA1", config].concat());
        self.next += 50 * MS;
    }
}
