//! Call0 ABI services absent from a stand-alone sketch ELF. Keep the official
//! core's digital I/O, Print formatting, Servo and user code on the guest CPU.
use super::{NEVER, Machine, CYCLE, US};
use emu_core::Fault;

pub(super) const HOOKS: &[&str] = &[
    "millis",
    "micros",
    "micros64",
    "system_get_time",
    "delay",
    "delayMicroseconds",
    "ets_delay_us",
    "yield",
    "esp_yield",
    "can_yield",
    "optimistic_yield",
    "system_adc_read",
    "system_get_free_heap_size",
    "_setPWM",
    "_setPWMFreq",
    "_stopPWM",
    "startWaveform",
    "startWaveformClockCycles",
    "stopWaveform",
    "memcpy",
    "memmove",
    "memset",
    "memcmp",
    "strlen",
    "strcmp",
    "strncmp",
    "strstr",
    "ets_memcpy",
    "ets_memmove",
    "ets_memset",
    "ets_memcmp",
    "ets_strlen",
    "ets_strcmp",
    "ets_strncmp",
    "ets_strcpy",
    "ets_strncpy",
    "ets_bzero",
    "malloc",
    "calloc",
    "free",
    "realloc",
    "pvPortMalloc",
    "pvPortZalloc",
    "pvPortZallocIram",
    "pvPortCalloc",
    "pvPortCallocIram",
    "pvPortRealloc",
    "vPortFree",
    "xPortGetFreeHeapSize",
    "umm_free_heap_size_lw",
    "umm_free_heap_size",
    "umm_max_block_size",
    "umm_max_free_block_size",
    "esp_delay",
    "__esp_delay",
    "esp_suspend",
    "__esp_suspend",
    "esp_schedule",
    "_malloc_r",
    "_calloc_r",
    "_free_r",
    "_realloc_r",
    "__divsi3",
    "__udivsi3",
    "__umodsi3",
    "__divdi3",
    "__udivdi3",
    "__umoddi3",
    "__muldi3",
    "__umulsidi3",
    "__addsf3",
    "__subsf3",
    "__mulsf3",
    "__fixunssfsi",
    "__adddf3",
    "__subdf3",
    "__muldf3",
    "__divdf3",
    "__fixdfsi",
    "__fixunsdfsi",
    "__truncdfsf2",
    "__extendsfdf2",
    "__floatunsisf",
    "__floatsisf",
    "__floatunsidf",
    "__floatsidf",
    "abort",
    "__stack_chk_fail",
    "panic",
    "system_restart",
];
pub(super) fn invalid(a: u32, b: u32, c: u32) -> impl Fn(Fault) -> String + Copy {
    move |_| format!("Invalid guest memory or length ({a:#010x}, {b:#010x}, {c:#010x}).")
}
fn pair(a: u32, b: u32) -> u64 {
    u64::from(a) | (u64::from(b) << 32)
}

impl Machine {
    fn wide(&mut self, v: u64) -> u32 {
        self.cpu.set_ar(3, (v >> 32) as u32);
        v as u32
    }
    pub(super) fn service(&mut self, name: &str, now: u64) -> Result<u32, String> {
        let [a, b, c, d] = [2, 3, 4, 5].map(|r| self.cpu.get_ar(r));
        let us = now.saturating_sub(self.start) / US;
        let x = pair(a, b);
        let y = pair(c, d);
        let invalid = invalid(a, b, c);
        // Cap a single host-side operation even if a corrupted guest passes UINT_MAX.
        let size = c as usize;
        let m = &mut self.mem;
        Ok(match name {
            "millis" => (us / 1000) as u32,
            "micros" | "system_get_time" => us as u32,
            "micros64" => self.wide(us),
            "delay" | "delayMicroseconds" | "ets_delay_us" => {
                let dt = u64::from(a) * if name == "delay" { 1000 * US } else { US };
                self.next = now + dt.max(CYCLE);
                self.callbacks.parked = name == "delay";
                0
            }
            "can_yield" => u32::from(!self.callbacks.inside()),
            "optimistic_yield" => {
                // yields once the sketch has run for the given time
                if now.saturating_sub(self.resumed) > u64::from(a) * US {
                    self.next += 10 * US;
                    self.callbacks.parked = true;
                }
                0
            }
            "yield" | "esp_yield" => {
                self.next += 10 * US;
                self.callbacks.parked = true;
                0
            }
            "esp_schedule" => {
                self.callbacks.schedule(now);
                0
            }
            "esp_delay" | "__esp_delay" | "esp_suspend" | "__esp_suspend" => {
                // Neither does anything when it is called from an SDK task.
                if self.callbacks.inside() {
                    return Ok(0);
                }
                self.callbacks.parked = true;
                if name.ends_with("delay") && a == 0 || std::mem::take(&mut self.callbacks.posted) {
                    self.next += 10 * US;
                } else {
                    self.callbacks.suspended = true;
                    self.next = if name.ends_with("delay") {
                        now + u64::from(a) * 1000 * US
                    } else {
                        NEVER
                    };
                }
                0
            }
            "system_adc_read" => m.gpio.adc,
            "system_get_free_heap_size" | "xPortGetFreeHeapSize" | "umm_free_heap_size_lw"
            | "umm_free_heap_size" => m.free_bytes(),
            "umm_max_block_size" | "umm_max_free_block_size" => m.largest_free(),
            "_setPWMFreq" => {
                self.pwm_hz = a.clamp(100, 60000);
                let period = 1_000_000 * US / u64::from(self.pwm_hz);
                for wave in self.waves.iter_mut().flatten().filter(|w| w.pwm) {
                    let (hi, lo) = wave.pending.unwrap_or((wave.high, wave.low));
                    let on = ((period * hi + ((hi + lo) / 2)) / (hi + lo)).clamp(1, period - 1);
                    wave.pending = Some((on, period - on));
                }
                0
            }
            "_setPWM" => {
                if c == 0 || a > 16 {
                    return Ok(0);
                }
                let period = 1_000_000 * US / u64::from(self.pwm_hz);
                let high = period * u64::from(b.min(c)) / u64::from(c);
                self.wave(a, high, period - high, 0, true, now)
            }
            "startWaveform" | "startWaveformClockCycles" => {
                let unit = if name == "startWaveform" { US } else { CYCLE };
                self.wave(
                    a,
                    u64::from(b) * unit,
                    u64::from(c) * unit,
                    u64::from(d) * unit,
                    false,
                    now,
                )
            }
            "stopWaveform" | "_stopPWM" => {
                if let Some(w) = self.waves.get_mut(a as usize) {
                    if w.is_some_and(|w| w.pwm == (name == "_stopPWM")) {
                        *w = None;
                    }
                }
                1
            }
            "malloc" | "pvPortMalloc" => m.alloc(a, false),
            "pvPortZalloc" | "pvPortZallocIram" => m.alloc(a, true),
            "calloc" | "pvPortCalloc" | "pvPortCallocIram" => m.alloc(a.saturating_mul(b), true),
            "free" | "vPortFree" => {
                m.free(a);
                0
            }
            "realloc" | "pvPortRealloc" => m.realloc(a, b),
            "_malloc_r" => m.alloc(b, false),
            "_calloc_r" => m.alloc(b.saturating_mul(c), true),
            "_free_r" => {
                m.free(b);
                0
            }
            "_realloc_r" => m.realloc(b, c),
            "memcpy" | "memmove" | "ets_memcpy" | "ets_memmove" => {
                if size > 0 {
                    if size > m.dram.len() {
                        return Err(invalid(Fault::Prohibited));
                    }
                    let src = m.data(b, size).map_err(invalid)?.to_vec();
                    m.data_mut(a, size).map_err(invalid)?.copy_from_slice(&src);
                }
                a
            }
            "memset" | "ets_memset" | "ets_bzero" => {
                let (n, v) = if name == "ets_bzero" {
                    (b as usize, 0)
                } else {
                    (size, b as u8)
                };
                if n > 0 {
                    m.data_mut(a, n).map_err(invalid)?.fill(v);
                }
                a
            }
            "strlen" | "ets_strlen" => m.string(a, 1 << 20).map_err(invalid)?.len() as u32,
            "strcmp" | "strncmp" | "ets_strcmp" | "ets_strncmp" | "memcmp" | "ets_memcmp" => {
                let read = |addr| {
                    if name.contains("mem") {
                        m.data(addr, size)
                    } else {
                        m.string(addr, if name.contains("ncmp") { size } else { 1 << 20 })
                    }
                };
                if size == 0 && !name.ends_with("strcmp") {
                    return Ok(0);
                }
                read(a).map_err(invalid)?.cmp(read(b).map_err(invalid)?) as i32 as u32
            }
            "ets_strcpy" | "ets_strncpy" => {
                let src = m
                    .string(
                        b,
                        if name.ends_with("strcpy") {
                            1 << 20
                        } else {
                            size
                        },
                    )
                    .map_err(invalid)?
                    .to_vec();
                let n = if name.ends_with("strcpy") {
                    src.len() + 1
                } else {
                    size
                };
                let dst = m.data_mut(a, n).map_err(invalid)?;
                dst.fill(0);
                dst[..src.len()].copy_from_slice(&src);
                a
            }
            "strstr" => {
                let src = m.string(a, 1 << 20).map_err(invalid)?;
                let needle = m.string(b, 1 << 20).map_err(invalid)?;
                if needle.is_empty() {
                    a
                } else {
                    if src.len().saturating_mul(needle.len()) > 8 * 1024 * 1024 {
                        return Err("String search too large.".into());
                    }
                    src.windows(needle.len())
                        .position(|w| w == needle)
                        .map_or(0, |i| a + i as u32)
                }
            }
            "__udivsi3" => a.checked_div(b).ok_or("Division by zero")?,
            "__divsi3" => (a as i32)
                .checked_div(b as i32)
                .ok_or("Invalid signed division")? as u32,
            "__umodsi3" => a.checked_rem(b).ok_or("Division by zero")?,
            "__divdi3" => self.wide(
                (x as i64)
                    .checked_div(y as i64)
                    .ok_or("Invalid signed division")? as u64,
            ),
            "__udivdi3" => self.wide(x.checked_div(y).ok_or("Division by zero")?),
            "__umoddi3" => self.wide(x.checked_rem(y).ok_or("Division by zero")?),
            "__muldi3" => self.wide(x.wrapping_mul(y)),
            "__umulsidi3" => self.wide(u64::from(a) * u64::from(b)),
            "__addsf3" => (f32::from_bits(a) + f32::from_bits(b)).to_bits(),
            "__subsf3" => (f32::from_bits(a) - f32::from_bits(b)).to_bits(),
            "__mulsf3" => (f32::from_bits(a) * f32::from_bits(b)).to_bits(),
            "__fixunssfsi" => f32::from_bits(a) as u32,
            "__adddf3" => self.wide((f64::from_bits(x) + f64::from_bits(y)).to_bits()),
            "__subdf3" => self.wide((f64::from_bits(x) - f64::from_bits(y)).to_bits()),
            "__muldf3" => self.wide((f64::from_bits(x) * f64::from_bits(y)).to_bits()),
            "__divdf3" => self.wide((f64::from_bits(x) / f64::from_bits(y)).to_bits()),
            "__fixdfsi" => f64::from_bits(x) as i32 as u32,
            "__fixunsdfsi" => f64::from_bits(x) as u32,
            "__truncdfsf2" => (f64::from_bits(x) as f32).to_bits(),
            "__extendsfdf2" => self.wide((f32::from_bits(a) as f64).to_bits()),
            "__floatunsisf" => (a as f32).to_bits(),
            "__floatsisf" => (a as i32 as f32).to_bits(),
            "__floatunsidf" => self.wide((a as f64).to_bits()),
            "__floatsidf" => self.wide((a as i32 as f64).to_bits()),
            n if super::serial::HOOKS.contains(&n) => return self.uart_service(n, now),
            n if super::radio::HOOKS.contains(&n) => return self.radio_call(n, now),
            n if super::peripherals::HOOKS.contains(&n) => return self.io_call(n, now),
            n if super::station::HOOKS.contains(&n) => return self.station_call(n, now),
            n if super::system::HOOKS.contains(&n) => return self.system_call(n, now),
            "abort" | "__stack_chk_fail" | "panic" => {
                return Err("The sketch aborted. Check memory use and the serial monitor.".into())
            }
            _ => return Err("This ESP8266 SDK service is unavailable.".into()),
        })
    }
}
