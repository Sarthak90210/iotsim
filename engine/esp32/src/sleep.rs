//! Classic deep and light sleep with timer, EXT0, EXT1, touch and GPIO wake sources.
//! Sources: ESP-IDF v5.5.4 components/soc/esp32/register/soc/{rtc_cntl_reg,sens_reg,gpio_reg}.h
//! and components/esp_hw_support/port/esp32/rtc_sleep.c.
//! Entry is synchronous at SLEEP_EN; analog sequencing/delays are not simulated.
use crate::bus::SocBus;

/// RTC IO channel index (0..18) to GPIO number (IDF rtc_io_channel.h).
const RTCIO_PINS: [u8; 18] = [36, 37, 38, 39, 34, 35, 25, 26, 33, 32, 4, 0, 2, 15, 13, 12, 14, 27];
const RTC_EXT0_TRIG_EN: u32 = 1 << 0;
const RTC_EXT1_TRIG_EN: u32 = 1 << 1;
const RTC_GPIO_TRIG_EN: u32 = 1 << 2;
const RTC_TIMER_TRIG_EN: u32 = 1 << 3;
const RTC_TOUCH_TRIG_EN: u32 = 1 << 8;

impl SocBus {
    #[inline(never)]
    pub(crate) fn enter_deep_sleep(&mut self) {
        let rtc = &self.periph.rtc.0.ram;
        if rtc.read(0x84) & (1 << 31) == 0 {
            // DIG_PWC.DG_WRAP_PD_EN == 0: light sleep keeps CPU, SRAM, and interrupt enables.
            self.periph.rtc.0.deep_sleep = true;
            self.light_sleep = true;
            self.light_woken.set(false);
            self.irq_dirty = true;
            self.ext0_wake();
            self.timer_wake();
            return;
        }
        // PWC: SLOWMEM PD_EN/FORCE_PU/FORCE_PD = 17/16/15;
        // FASTMEM = 14/13/12 (rtc_cntl_reg.h:1153-1188).
        // Powered-down RAM becomes zero: deterministic model choice, not silicon contents.
        let pwc = rtc.read(0x80);
        if pwc & (1 << 15) != 0 || pwc & (1 << 17) != 0 && pwc & (1 << 16) == 0 {
            self.rtc_slow.fill(0);
            self.written(0x5000_0000, self.rtc_slow.len());
        }
        if pwc & (1 << 12) != 0 || pwc & (1 << 14) != 0 && pwc & (1 << 13) == 0 {
            self.rtc_fast.fill(0);
            self.written(0x400c_0000, self.rtc_fast.len());
        }
        // The powered-down digital domain cannot keep running a timer watchdog
        // or DMA/radio/PWM engines. Use their existing reset/clock gates once at
        // entry; no sleep condition is added to any device tick.
        self.periph.timg = std::array::from_fn(crate::timers::ClassicTimer::new);
        self.periph.wifi.clock_enabled = false;
        self.periph.ledc.clock_enabled = false;
        self.periph.rmt.clock_enabled = false;
        for i2s in &mut self.periph.i2s {
            i2s.clock_enabled = false;
        }
        // The RTC watchdog keeps counting unless WDT_PAUSE_IN_SLP, but its CPU and system-reset stages
        // reset nothing: two D0WDQ6 v1.0 boards sleep through them to the timer wake (EX276).
        self.periph.rtc.0.deep_sleep = true;
        self.deep_sleep = true;
        self.ext0_wake();
        self.timer_wake();
    }

    fn sleeping(&self) -> bool { self.deep_sleep || self.light_sleep }

    fn rtc_periph_powered(&self) -> bool {
        let pwc = self.periph.rtc.0.ram.read(0x80);
        !(pwc & (1 << 18) != 0 || (pwc & (1 << 20) != 0 && pwc & (1 << 19) == 0))
    }

    /// Called on entry and from the tick while asleep.
    pub(crate) fn timer_wake(&mut self) {
        if !self.sleeping() { return; }
        if self.periph.rtc.sleep_ticks_left() == Some(0) {
            self.wake(RTC_TIMER_TRIG_EN);
            return;
        }
        self.touch_wake();
    }

    fn wake(&mut self, cause: u32) {
        let rtc = &mut self.periph.rtc.0;
        rtc.ram.write(0x34, (rtc.ram.read(0x34) & !0x7ff) | cause);
        rtc.ram.write(0x18, rtc.ram.read(0x18) & !(1 << 31));
        rtc.ram.write(0x44, rtc.ram.read(0x44) | 1); // SLP_WAKEUP_INT_RAW
        if self.light_sleep {
            // Return from esp_light_sleep_start() without resetting the chip.
            self.periph.rtc.0.deep_sleep = false;
            self.light_sleep = false;
            self.light_woken.set(true);
        } else {
            rtc.reset_cause = 5; // esp_rom/esp32/include/esp32/rom/rtc.h DEEPSLEEP_RESET
            rtc.sw_reset = true;
        }
        self.irq_dirty = true;
    }

    /// Called on entry and GPIO input changes. Checks EXT0, EXT1, touch, and (in light sleep) GPIO.
    pub(crate) fn ext0_wake(&mut self) {
        if !self.sleeping() {
            return;
        }
        let ena = (self.periph.rtc.0.ram.read(0x34) >> 11) & 0x7ff;
        if ena & RTC_EXT0_TRIG_EN != 0 && self.rtc_periph_powered() {
            if let Some(pin) = self.periph.adc.ext0_pad() {
                let high = self.periph.rtc.0.ram.read(0x60) & (1 << 30) != 0; // EXT_WAKEUP0_LV
                if (self.periph.gpio.gpio.input & (1 << pin) != 0) == high {
                    self.wake(RTC_EXT0_TRIG_EN);
                    return;
                }
            }
        }
        if ena & RTC_EXT1_TRIG_EN != 0 {
            let sel = self.periph.rtc.0.ram.read(0xcc) & 0x3_ffff;
            if sel != 0 {
                let any_high = self.periph.rtc.0.ram.read(0x60) & (1 << 31) != 0; // EXT_WAKEUP1_LV
                let input = self.periph.gpio.gpio.input;
                let mut high_mask = 0u32;
                let mut any_low = false;
                for (ch, &pin) in RTCIO_PINS.iter().enumerate() {
                    if sel & (1 << ch) != 0 {
                        if input & (1u64 << pin) != 0 { high_mask |= 1 << ch; } else { any_low = true; }
                    }
                }
                if (any_high && high_mask != 0) || (!any_high && !any_low) {
                    self.periph.rtc.0.ram.write(0xd0, if any_high { high_mask } else { sel });
                    self.wake(RTC_EXT1_TRIG_EN);
                    return;
                }
            }
        }
        if self.touch_wake() {
            return;
        }
        if self.light_sleep && ena & RTC_GPIO_TRIG_EN != 0 {
            let input = self.periph.gpio.gpio.input;
            for pin in 0..40usize {
                let cfg = self.periph.gpio.gpio.pin[pin];
                if cfg & (1 << 10) == 0 { continue; } // GPIO_PINn_WAKEUP_ENABLE
                let high = input & (1u64 << pin) != 0;
                match (cfg >> 7) & 7 {
                    4 if !high => { self.wake(RTC_GPIO_TRIG_EN); return; } // GPIO_INTR_LOW_LEVEL
                    5 if high => { self.wake(RTC_GPIO_TRIG_EN); return; }  // GPIO_INTR_HIGH_LEVEL
                    _ => {}
                }
            }
        }
    }

    fn touch_wake(&mut self) -> bool {
        let ena = (self.periph.rtc.0.ram.read(0x34) >> 11) & 0x7ff;
        if ena & RTC_TOUCH_TRIG_EN == 0 || !self.rtc_periph_powered() {
            return false;
        }
        let ctrl1 = self.periph.adc.read_sens(0x58);
        let one_set = ctrl1 & (1 << 25) != 0; // SENS_TOUCH_OUT_1EN
        let greater = ctrl1 & (1 << 24) != 0; // SENS_TOUCH_OUT_SEL
        let en = self.periph.adc.read_sens(0x8c);
        let set1 = (en >> 20) & 0x3ff;
        let set2 = (en >> 10) & 0x3ff;
        let mut hit1 = false;
        let mut hit2 = false;
        for ch in 0..10u32 {
            let pair = self.periph.adc.read_sens(0x70 + (ch / 2) * 4);
            let thres_pair = self.periph.adc.read_sens(0x5c + (ch / 2) * 4);
            let (count, thres) = if ch & 1 == 0 {
                (pair >> 16, thres_pair >> 16)
            } else {
                (pair & 0xffff, thres_pair & 0xffff)
            };
            if count == 0 { continue; }
            let touched = if greater { count > thres } else { count < thres };
            if touched {
                if set1 & (1 << ch) != 0 { hit1 = true; }
                if set2 & (1 << ch) != 0 { hit2 = true; }
            }
        }
        if hit1 && (one_set || hit2) {
            self.wake(RTC_TOUCH_TRIG_EN);
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use emu_core::Bus as _;

    fn asleep_with_alarm_at(b: &mut SocBus, target: u64) {
        b.write32(0x3ff4_8004, target as u32).unwrap(); // RTC_CNTL_SLP_TIMER0_REG
        b.write32(0x3ff4_8008, (target >> 32) as u32).unwrap(); // no MAIN_TIMER_ALARM_EN, as IDF
        b.write32(0x3ff4_8038, 1 << (11 + 3)).unwrap(); // WAKEUP_ENA: RTC_TIMER_TRIG_EN
        b.write32(0x3ff4_8084, 1 << 31).unwrap();
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
    }

    #[test]
    fn the_rtc_timer_wakes_deep_sleep_at_its_alarm() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        asleep_with_alarm_at(&mut b, 100);
        assert!(b.deep_sleep);
        b.periph.rtc.0.slow_ticks = 99;
        b.tick(1);
        assert!(!b.periph.rtc.0.sw_reset, "not before the alarm");
        b.periph.rtc.0.slow_ticks = 100;
        b.tick(1);
        assert!(b.periph.rtc.0.sw_reset);
        assert_eq!(b.periph.rtc.0.reset_cause, 5);
        assert_eq!(b.read32(0x3ff4_8038).unwrap() & 0x7ff, 1 << 3, "WAKEUP_CAUSE");
        assert_eq!(b.read32(0x3ff4_8018).unwrap() & (1 << 31), 0, "SLEEP_EN clears");
    }

    #[test]
    fn an_alarm_already_past_wakes_at_once() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.periph.rtc.0.slow_ticks = 500;
        asleep_with_alarm_at(&mut b, 100);
        assert!(b.periph.rtc.0.sw_reset);
    }

    #[test]
    fn the_timer_wakes_nothing_unless_enabled_as_a_source() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        asleep_with_alarm_at(&mut b, 100);
        b.write32(0x3ff4_8038, 0).unwrap();
        b.periph.rtc.0.slow_ticks = 500;
        b.periph.rtc.0.sw_reset = false;
        b.tick(1);
        assert!(!b.periph.rtc.0.sw_reset);
    }

    #[test]
    fn a_target_never_written_wakes_nothing() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.write32(0x3ff4_8084, 1 << 31).unwrap();
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
        b.periph.rtc.0.slow_ticks = 500;
        b.tick(1);
        assert!(b.deep_sleep);
        assert!(!b.periph.rtc.0.sw_reset);
    }

    #[test]
    fn a_chip_awake_has_no_alarm_pending() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.write32(0x3ff4_8004, 100).unwrap();
        b.write32(0x3ff4_8038, 1 << (11 + 3)).unwrap();
        assert_eq!(b.periph.rtc.sleep_ticks_left(), None);
    }

    #[test]
    fn an_alarm_past_32_bits_waits_for_its_high_word() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        asleep_with_alarm_at(&mut b, 1 << 32 | 5);
        b.periph.rtc.0.slow_ticks = 5;
        b.tick(1);
        assert!(!b.periph.rtc.0.sw_reset, "the low word alone is not the alarm");
        b.periph.rtc.0.slow_ticks = 1 << 32 | 5;
        b.tick(1);
        assert!(b.periph.rtc.0.sw_reset);
    }

    #[test]
    fn a_timer_wake_keeps_the_wake_enables() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        asleep_with_alarm_at(&mut b, 100);
        b.periph.rtc.0.slow_ticks = 100;
        b.tick(1);
        assert_eq!(b.read32(0x3ff4_8038).unwrap(), 1 << (11 + 3) | 1 << 3, "WAKEUP_ENA kept, WAKEUP_CAUSE timer");
    }

    /// RTC watchdog, WDTCONFIG0..4 at 0x8c..0x9c and WDTWPROTECT at 0xa4: IDF v5.5.5
    /// soc/esp32/register/soc/rtc_cntl_reg.h:1615,1730,1746; stage actions RTC_WDT_STG_SEL_* :1700-1704.
    fn arm_rwdt(b: &mut SocBus, stg0: u32, t0: u32, stg1: u32, t1: u32, pause_in_sleep: bool) {
        b.write32(0x3ff4_80a4, 0x50d8_3aa1).unwrap();
        b.write32(0x3ff4_8090, t0).unwrap();
        b.write32(0x3ff4_8094, t1).unwrap();
        b.write32(0x3ff4_808c, 1 << 31 | stg0 << 28 | stg1 << 25 | u32::from(pause_in_sleep) << 7).unwrap();
    }

    fn slow_ticks(b: &mut SocBus, n: u64) {
        let end = b.periph.rtc.0.slow_ticks + n;
        while b.periph.rtc.0.slow_ticks < end && !b.periph.rtc.0.sw_reset { b.tick(1600); }
    }

    #[test]
    fn a_system_reset_stage_in_deep_sleep_resets_nothing_and_the_next_stage_runs() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        arm_rwdt(&mut b, 3, 100, 4, 200, false);
        asleep_with_alarm_at(&mut b, 10_000);
        slow_ticks(&mut b, 150);
        assert!(!b.periph.rtc.0.sw_reset, "RESET_SYSTEM expired at 100 ticks without a reset");
        slow_ticks(&mut b, 200);
        assert!(b.periph.rtc.0.sw_reset, "stage 1 counted from stage 0's expiry");
        assert_eq!(b.periph.rtc.0.reset_cause, esp_periph::RST_RTCWDT_RTC);
        assert!((300..310).contains(&b.periph.rtc.0.slow_ticks), "{}", b.periph.rtc.0.slow_ticks);
    }

    #[test]
    fn a_cpu_reset_stage_in_deep_sleep_resets_nothing() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        arm_rwdt(&mut b, 2, 100, 0, 0, false);
        asleep_with_alarm_at(&mut b, 1_000);
        slow_ticks(&mut b, 900);
        assert!(!b.periph.rtc.0.sw_reset, "nine CPU-reset stages expired");
        slow_ticks(&mut b, 200);
        assert_eq!(b.periph.rtc.0.reset_cause, 5, "the timer wake, not RTCWDT_CPU_RESET");
    }

    #[test]
    fn an_rtc_reset_stage_ends_deep_sleep() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        arm_rwdt(&mut b, 4, 100, 0, 0, false);
        asleep_with_alarm_at(&mut b, 1_000);
        slow_ticks(&mut b, 101);
        assert!(b.periph.rtc.0.sw_reset);
        assert_eq!(b.periph.rtc.0.reset_cause, esp_periph::RST_RTCWDT_RTC);
    }

    #[test]
    fn pause_in_sleep_holds_the_rtc_watchdog_until_the_timer_wake() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        arm_rwdt(&mut b, 4, 100, 0, 0, true);
        asleep_with_alarm_at(&mut b, 1_000);
        slow_ticks(&mut b, 1_001);
        assert_eq!(b.periph.rtc.0.reset_cause, 5);
    }

    #[test]
    fn awake_the_rtc_watchdog_still_resets_the_system_with_pause_in_sleep_set() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        arm_rwdt(&mut b, 3, 100, 0, 0, true);
        slow_ticks(&mut b, 101);
        assert!(b.periph.rtc.0.sw_reset);
        assert_eq!(b.periph.rtc.0.reset_cause, esp_periph::RST_RTCWDT_SYS);
    }

    #[test]
    fn digital_engines_stop_on_power_down() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.write32(0x3ff0_00c0, (1 << 4) | (1 << 21) | (1 << 11) | (1 << 9))
            .unwrap();
        b.write32(0x3ff0_00cc, 0x406).unwrap();
        b.write32(
            0x3ff5_f000,
            (1 << 31) | (1 << 30) | (1 << 11) | (1 << 10) | (2 << 13),
        )
        .unwrap();
        b.write32(0x3ff5_f010, 10).unwrap();
        b.write32(0x3ff5_f098, 1).unwrap();
        assert!(b.periph.wifi.clock_enabled);
        assert!(b.periph.ledc.clock_enabled);
        assert!(b.periph.rmt.clock_enabled);
        assert!(b.periph.i2s.iter().all(|i| i.clock_enabled));
        b.write32(0x3ff4_8084, 1 << 31).unwrap();
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
        b.tick(4096);
        assert_eq!(b.read32(0x3ff5_f09c).unwrap(), 0);
        assert!(!b.periph.wifi.clock_enabled);
        assert!(!b.periph.ledc.clock_enabled);
        assert!(!b.periph.rmt.clock_enabled);
        assert!(b.periph.i2s.iter().all(|i| !i.clock_enabled));
    }

    #[test]
    fn light_sleep_returns_with_timer_cause_without_reset() {
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.write32(0x3ff4_8004, 100).unwrap();
        b.write32(0x3ff4_8038, 1 << (11 + 3)).unwrap();
        b.write32(0x3ff4_8084, 0).unwrap(); // DG_WRAP_PD_EN = 0 -> light sleep
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
        assert!(b.light_sleep && !b.deep_sleep);
        b.periph.rtc.0.slow_ticks = 100;
        b.tick(1);
        assert!(!b.light_sleep && b.light_woken.get() && !b.periph.rtc.0.sw_reset);
        assert_eq!(b.read32(0x3ff4_8038).unwrap() & 0x7ff, 1 << 3);
        assert_eq!(b.read32(0x3ff4_8018).unwrap() & (1 << 31), 0);
        assert_ne!(b.read32(0x3ff4_8040).unwrap() & 1, 0, "SLP_WAKEUP_INT_RAW");
    }

    #[test]
    fn light_sleep_gpio_and_ext1_and_touch_wake() {
        use esp_soc::SocBus as _;
        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.write32(0x3ff4_4088 + 4 * 25, (1 << 10) | (5 << 7)).unwrap();
        b.gpio_set_input(25, false);
        b.write32(0x3ff4_8038, 1 << (11 + 2)).unwrap();
        b.write32(0x3ff4_8084, 0).unwrap();
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
        assert!(b.light_sleep);
        b.gpio_set_input(25, true);
        assert!(!b.light_sleep && b.light_woken.get() && !b.periph.rtc.0.sw_reset);
        assert_eq!(b.read32(0x3ff4_8038).unwrap() & 0x7ff, 1 << 2);

        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.gpio_set_input(32, false);
        b.gpio_set_input(33, false);
        b.write32(0x3ff4_8060, 1 << 31).unwrap();
        b.write32(0x3ff4_80cc, (1 << 8) | (1 << 9)).unwrap();
        b.write32(0x3ff4_8038, 1 << (11 + 1)).unwrap();
        b.write32(0x3ff4_8084, 1 << 31).unwrap();
        b.write32(0x3ff4_8018, 1 << 31).unwrap();
        assert!(b.deep_sleep && !b.periph.rtc.0.sw_reset);
        b.gpio_set_input(32, true);
        assert!(b.periph.rtc.0.sw_reset);
        assert_eq!(b.read32(0x3ff4_8038).unwrap() & 0x7ff, 1 << 1);
        assert_eq!(b.read32(0x3ff4_80d0).unwrap() & 0x3_ffff, 1 << 9);

        let mut b = SocBus::new(4 << 20, [0; 6]);
        b.periph.adc.rtc_io.write(0x94, (4 << 23) | (1 << 19));
        b.periph.adc.touch_timer = true;
        b.write32(0x3ff4_885c, 500 << 16).unwrap();
        b.write32(0x3ff4_8884, 1 << 11).unwrap();
        b.write32(0x3ff4_888c, (1 << 20) | 1).unwrap();
        b.write32(0x3ff4_8038, 1 << (11 + 8)).unwrap();
        b.write32(0x3ff4_8084, 1 << 31).unwrap();
        b.write32(0x3ff4_8018, 1 << 31 | 1 << 23).unwrap();
        assert!(b.deep_sleep && !b.periph.rtc.0.sw_reset);
        b.periph.adc.set_touch_input(4, true);
        b.tick(1);
        assert!(b.periph.rtc.0.sw_reset);
        assert_eq!(b.read32(0x3ff4_8038).unwrap() & 0x7ff, 1 << 8);
    }
}
