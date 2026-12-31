//! Event-driven ATmega328P / ATmega2560 timers (8-bit T0/T2 and 16-bit T1/T3/T4/T5).
//! Covers all WGM modes, COM output-compare actions, double-buffered OCRnx, shared
//! 16-bit TEMP register, prescaler phase/GTCCR, async T2 clock, external clock
//! inputs (Tn), and input capture (ICPn + noise canceler).

use crate::spec::{TimerSpec, NO_PIN};

pub const NEVER: u64 = u64::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Normal,
    PwmPc8,
    PwmPc9,
    PwmPc10,
    CtcOcrA,
    FastPwm8,
    FastPwm9,
    FastPwm10,
    PwmPfcIcr,
    PwmPfcOcrA,
    PwmPcIcr,
    PwmPcOcrA,
    CtcIcr,
    FastPwmIcr,
    FastPwmOcrA,
    Reserved,
}

#[derive(Clone, Copy, Debug)]
pub struct Timer {
    pub tccra: u8,
    pub tccrb: u8,
    pub tccrc: u8,
    pub tcnt: u16,
    pub icr: u16,
    pub ocra: u16,
    pub ocrb: u16,
    pub ocrc: u16,
    pub ocra_buf: u16,
    pub ocrb_buf: u16,
    pub ocrc_buf: u16,
    pub timsk: u8,
    pub tifr: u8,
    pub temp: u8,
    pub up: bool,
    pub last_cycle: u64,
    pub next_due: u64,
    /// Pending output-compare override levels per channel A/B/C: `Some(high)` when COM != 0.
    pub oc_out: [Option<bool>; 3],
    /// External input-capture noise-canceler pending edge (cycle, level).
    pub icp_pending: Option<(u64, bool)>,
    /// Last latched value of external clock pin (Tn).
    pub ext_last: bool,
    /// Last latched value of ICP pin.
    pub icp_last: bool,
    /// Accumulator for async/prescaler fractional ticks when clock changes mid-period.
    pub phase_base: u64,
    /// Whether Timer2 AS2 clock is externally ticked (32.768 kHz oscillator = 16MHz/32768).
    pub async_phase: u64,
    pub async_rem: u64,
}

impl Default for Timer {
    fn default() -> Self {
        Self {
            tccra: 0,
            tccrb: 0,
            tccrc: 0,
            tcnt: 0,
            icr: 0,
            ocra: 0,
            ocrb: 0,
            ocrc: 0,
            ocra_buf: 0,
            ocrb_buf: 0,
            ocrc_buf: 0,
            timsk: 0,
            tifr: 0,
            temp: 0,
            up: true,
            last_cycle: 0,
            next_due: NEVER,
            oc_out: [None; 3],
            icp_pending: None,
            ext_last: false,
            icp_last: false,
            phase_base: 0,
            async_phase: 0,
            async_rem: 0,
        }
    }
}

pub struct OcChange {
    pub port: u8,
    pub bit: u8,
    pub high: Option<bool>,
}

impl Timer {
    #[inline]
    fn cs(&self) -> u8 { self.tccrb & 0x07 }

    #[inline]
    fn wgm(&self, spec: &TimerSpec) -> u8 {
        if spec.is_16bit {
            ((self.tccrb & 0x18) >> 1) | (self.tccra & 0x03)
        } else {
            ((self.tccrb & 0x08) >> 1) | (self.tccra & 0x03)
        }
    }

    #[inline]
    fn mode(&self, spec: &TimerSpec) -> Mode {
        if !spec.is_16bit {
            match self.wgm(spec) {
                0 => Mode::Normal,
                1 => Mode::PwmPc8,
                2 => Mode::CtcOcrA,
                3 => Mode::FastPwm8,
                5 => Mode::PwmPcOcrA,
                7 => Mode::FastPwmOcrA,
                _ => Mode::Reserved,
            }
        } else {
            match self.wgm(spec) {
                0 => Mode::Normal,
                1 => Mode::PwmPc8,
                2 => Mode::PwmPc9,
                3 => Mode::PwmPc10,
                4 => Mode::CtcOcrA,
                5 => Mode::FastPwm8,
                6 => Mode::FastPwm9,
                7 => Mode::FastPwm10,
                8 => Mode::PwmPfcIcr,
                9 => Mode::PwmPfcOcrA,
                10 => Mode::PwmPcIcr,
                11 => Mode::PwmPcOcrA,
                12 => Mode::CtcIcr,
                14 => Mode::FastPwmIcr,
                15 => Mode::FastPwmOcrA,
                _ => Mode::Reserved,
            }
        }
    }

    #[inline]
    fn is_pwm(m: Mode) -> bool {
        !matches!(m, Mode::Normal | Mode::CtcOcrA | Mode::CtcIcr | Mode::Reserved)
    }

    #[inline]
    fn is_fast_pwm(m: Mode) -> bool {
        matches!(m, Mode::FastPwm8 | Mode::FastPwm9 | Mode::FastPwm10 | Mode::FastPwmIcr | Mode::FastPwmOcrA)
    }

    #[inline]
    fn is_dual_slope(m: Mode) -> bool {
        matches!(
            m,
            Mode::PwmPc8
                | Mode::PwmPc9
                | Mode::PwmPc10
                | Mode::PwmPfcIcr
                | Mode::PwmPfcOcrA
                | Mode::PwmPcIcr
                | Mode::PwmPcOcrA
        )
    }

    #[inline]
    fn top(&self, spec: &TimerSpec, m: Mode) -> u16 {
        match m {
            Mode::Normal | Mode::Reserved => if spec.is_16bit { 0xFFFF } else { 0xFF },
            Mode::PwmPc8 | Mode::FastPwm8 => 0xFF,
            Mode::PwmPc9 | Mode::FastPwm9 => 0x1FF,
            Mode::PwmPc10 | Mode::FastPwm10 => 0x3FF,
            Mode::CtcOcrA | Mode::PwmPfcOcrA | Mode::PwmPcOcrA | Mode::FastPwmOcrA => self.ocra,
            Mode::CtcIcr | Mode::PwmPfcIcr | Mode::PwmPcIcr | Mode::FastPwmIcr => self.icr,
        }
    }

    /// Update OCR double-buffer immediately in non-PWM modes; queue otherwise.
    #[inline]
    fn ocr_double_buffered(spec: &TimerSpec, m: Mode) -> bool {
        let _ = spec;
        Self::is_pwm(m)
    }

    #[inline]
    fn ocr_update_at_bottom(m: Mode) -> bool {
        matches!(
            m,
            Mode::FastPwm8
                | Mode::FastPwm9
                | Mode::FastPwm10
                | Mode::FastPwmIcr
                | Mode::FastPwmOcrA
                | Mode::PwmPfcIcr
                | Mode::PwmPfcOcrA
        )
    }

    #[inline]
    pub fn com(&self, ch: usize) -> u8 {
        match ch {
            0 => (self.tccra >> 6) & 3,
            1 => (self.tccra >> 4) & 3,
            _ => (self.tccra >> 2) & 3,
        }
    }

    #[inline(always)]
    fn prescaler_shift(&self, spec: &TimerSpec) -> Option<u32> {
        let cs = self.cs();
        if spec.is_async {
            match cs {
                0 => None,
                1 => Some(0),
                2 => Some(3),
                3 => Some(5),
                4 => Some(6),
                5 => Some(7),
                6 => Some(8),
                _ => Some(10),
            }
        } else {
            match cs {
                0 => None,
                1 => Some(0),
                2 => Some(3),
                3 => Some(6),
                4 => Some(8),
                5 => Some(10),
                _ => None, // 6/7 = external clock pin Tn
            }
        }
    }

    #[inline]
    fn uses_ext_clk(&self, spec: &TimerSpec) -> bool {
        !spec.is_async && self.cs() >= 6
    }

    #[inline]
    fn oc_pin(spec: &TimerSpec, ch: usize) -> (u8, u8) {
        match ch {
            0 => spec.oc_a,
            1 => spec.oc_b,
            _ => spec.oc_c,
        }
    }

    #[inline]
    fn ocr(&self, ch: usize) -> u16 {
        match ch {
            0 => self.ocra,
            1 => self.ocrb,
            _ => self.ocrc,
        }
    }

    #[inline]
    fn ocf_bit(ch: usize) -> u8 {
        1u8 << (ch + 1) // OCFxA=1, OCFxB=2, OCFxC=3
    }

    #[inline]
    fn latch_buffers(&mut self) {
        self.ocra = self.ocra_buf;
        self.ocrb = self.ocrb_buf;
        self.ocrc = self.ocrc_buf;
    }

    #[inline]
    fn apply_com_match(
        &mut self,
        spec: &TimerSpec,
        m: Mode,
        ch: usize,
        up_dir: bool,
        out: &mut Vec<OcChange>,
    ) {
        let pin = Self::oc_pin(spec, ch);
        if pin == NO_PIN {
            return;
        }
        let com = self.com(ch);
        if com == 0 {
            return;
        }
        let cur = self.oc_out[ch].unwrap_or(false);
        let next = if !Self::is_pwm(m) {
            match com {
                1 => !cur,
                2 => false,
                _ => true,
            }
        } else if Self::is_fast_pwm(m) {
            match com {
                1 => {
                    if ch == 0
                        && matches!(m, Mode::FastPwmIcr | Mode::FastPwmOcrA)
                    {
                        !cur
                    } else {
                        return;
                    }
                }
                2 => false,
                _ => true,
            }
        } else {
            // Dual-slope phase-correct / PFC PWM
            match com {
                1 => {
                    if ch == 0 && matches!(m, Mode::PwmPfcOcrA | Mode::PwmPcOcrA) {
                        !cur
                    } else {
                        return;
                    }
                }
                2 => !up_dir, // clear on up-count, set on down-count
                _ => up_dir,  // set on up-count, clear on down-count
            }
        };
        if self.oc_out[ch] != Some(next) {
            self.oc_out[ch] = Some(next);
            out.push(OcChange { port: pin.0, bit: pin.1, high: Some(next) });
        }
    }

    #[inline]
    fn apply_com_bottom(&mut self, spec: &TimerSpec, m: Mode, out: &mut Vec<OcChange>) {
        if !Self::is_fast_pwm(m) {
            return;
        }
        let nch = if spec.has_c { 3 } else { 2 };
        for ch in 0..nch {
            let pin = Self::oc_pin(spec, ch);
            if pin == NO_PIN {
                continue;
            }
            let com = self.com(ch);
            let next = match com {
                2 => Some(true),
                3 => Some(false),
                _ => None,
            };
            if let Some(level) = next {
                if self.oc_out[ch] != Some(level) {
                    self.oc_out[ch] = Some(level);
                    out.push(OcChange { port: pin.0, bit: pin.1, high: Some(level) });
                }
            }
        }
    }

    /// Update OC disconnect flags whenever TCCRA changes.
    pub fn refresh_com_pins(&mut self, spec: &TimerSpec, out: &mut Vec<OcChange>) {
        let nch = if spec.has_c { 3 } else { 2 };
        for ch in 0..nch {
            let pin = Self::oc_pin(spec, ch);
            if pin == NO_PIN {
                continue;
            }
            if self.com(ch) == 0 {
                if self.oc_out[ch].take().is_some() {
                    out.push(OcChange { port: pin.0, bit: pin.1, high: None });
                }
            } else if self.oc_out[ch].is_none() {
                self.oc_out[ch] = Some(false);
                out.push(OcChange { port: pin.0, bit: pin.1, high: Some(false) });
            }
        }
    }

    /// Advance one timer clock tick (used for fast single-step or external clock pin edge).
    pub fn step_one_tick(&mut self, spec: &TimerSpec, out: &mut Vec<OcChange>) {
        let m = self.mode(spec);
        let top = self.top(spec, m);
        let max_val = if spec.is_16bit { 0xFFFFu16 } else { 0xFFu16 };
        let nch = if spec.has_c { 3 } else { 2 };

        if !Self::is_dual_slope(m) {
            let prev = self.tcnt;
            let hit_top = prev == top;
            let next = if hit_top && !matches!(m, Mode::Normal | Mode::Reserved) {
                0
            } else {
                prev.wrapping_add(1) & max_val
            };
            self.tcnt = next;
            // Compare match fires on the transition entering OCR (matches hardware and avoids
            // a spurious OCF latch on the first tick 0->1 out of reset when OCR==0).
            for ch in 0..nch {
                if next == self.ocr(ch) {
                    self.tifr |= Self::ocf_bit(ch);
                    self.apply_com_match(spec, m, ch, true, out);
                }
            }
            if hit_top {
                if matches!(m, Mode::Normal | Mode::Reserved | Mode::FastPwm8 | Mode::FastPwm9 | Mode::FastPwm10 | Mode::FastPwmIcr | Mode::FastPwmOcrA) {
                    self.tifr |= 1; // TOV
                }
                if matches!(m, Mode::CtcIcr | Mode::FastPwmIcr) {
                    self.tifr |= 1 << 5; // ICF on TOP=ICR per datasheet
                }
                if Self::is_fast_pwm(m) {
                    self.latch_buffers();
                    self.apply_com_bottom(spec, m, out);
                }
            } else if prev == max_val {
                self.tifr |= 1;
            }
        } else {
            // Dual-slope PWM (up to TOP, down to 0)
            let prev = self.tcnt;
            if top == 0 {
                self.tifr |= 1;
                self.latch_buffers();
                return;
            }
            let dir_up;
            let next;
            if self.up {
                dir_up = true;
                next = prev.wrapping_add(1) & max_val;
                if next >= top {
                    self.up = false;
                    if !Self::ocr_update_at_bottom(m) {
                        self.latch_buffers();
                    }
                }
            } else {
                dir_up = false;
                next = prev.saturating_sub(1);
                if next == 0 {
                    self.up = true;
                    self.tifr |= 1; // TOV at BOTTOM
                    if Self::ocr_update_at_bottom(m) {
                        self.latch_buffers();
                    }
                }
            }
            self.tcnt = next;
            for ch in 0..nch {
                if next == self.ocr(ch) {
                    self.tifr |= Self::ocf_bit(ch);
                    self.apply_com_match(spec, m, ch, dir_up, out);
                }
            }
        }
    }

    /// Force Output Compare (FOCnA/B/C) in non-PWM modes without setting OCF flag.
    pub fn force_compare(&mut self, spec: &TimerSpec, ch: usize, out: &mut Vec<OcChange>) {
        let m = self.mode(spec);
        if Self::is_pwm(m) {
            return;
        }
        self.apply_com_match(spec, m, ch, true, out);
    }

    /// Advance timer from `last_cycle` to `now` in O(1) for long quiet stretches,
    /// firing compare/overflow events exactly on their cycle timestamps.
    pub fn sync(
        &mut self,
        spec: &TimerSpec,
        now: u64,
        prr_off: bool,
        clk_shift: u32,
        t2_async: bool,
        tsm_halted: bool,
        prescaler_base: u64,
        out: &mut Vec<OcChange>,
    ) {
        if let Some((due, level)) = self.icp_pending {
            if due <= now {
                self.icp_pending = None;
                self.capture(spec, level);
            }
        }
        if now <= self.last_cycle {
            self.recompute_due(spec, prr_off, clk_shift, t2_async, tsm_halted, prescaler_base);
            return;
        }
        if prr_off || self.uses_ext_clk(spec) || (tsm_halted && !spec.is_async) {
            self.last_cycle = now;
            self.recompute_due(spec, prr_off, clk_shift, t2_async, tsm_halted, prescaler_base);
            return;
        }
        let Some(psh) = self.prescaler_shift(spec) else {
            self.last_cycle = now;
            self.next_due = NEVER;
            return;
        };
        let total_ticks = if t2_async && spec.is_async {
            // 32.768 kHz watch crystal on TOSC1/2 relative to 16 MHz base clock.
            let dt = now - self.last_cycle;
            let num = dt.saturating_mul(32_768).saturating_add(self.async_rem);
            let osc_ticks = num / 16_000_000;
            self.async_rem = num % 16_000_000;
            let prev_a = self.async_phase;
            self.async_phase = prev_a.wrapping_add(osc_ticks);
            (self.async_phase >> psh) - (prev_a >> psh)
        } else {
            let eff_sh = psh + clk_shift;
            let prev_rel = self.last_cycle.saturating_sub(prescaler_base);
            let cur_rel = now.saturating_sub(prescaler_base);
            (cur_rel >> eff_sh) - (prev_rel >> eff_sh)
        };
        self.last_cycle = now;
        if total_ticks == 0 {
            if self.next_due <= now {
                self.recompute_due(spec, prr_off, clk_shift, t2_async, tsm_halted, prescaler_base);
            }
            return;
        }

        let m = self.mode(spec);
        let top = self.top(spec, m);
        let nch = if spec.has_c { 3 } else { 2 };
        let mut rem = total_ticks;

        // Jump straight to the next compare/overflow/TOP boundary in O(1) per event.
        while rem > 0 {
            let max_val = if spec.is_16bit { 0xFFFFu16 } else { 0xFFu16 };
            if !Self::is_dual_slope(m) {
                let mut dist = if self.tcnt < top {
                    (top - self.tcnt) as u64
                } else if self.tcnt == top {
                    0
                } else {
                    (max_val - self.tcnt) as u64
                };
                for ch in 0..nch {
                    let ocr = self.ocr(ch);
                    if ocr > self.tcnt {
                        dist = dist.min((ocr - self.tcnt - 1) as u64);
                    }
                }
                if dist == 0 {
                    self.step_one_tick(spec, out);
                    rem -= 1;
                } else if rem < dist {
                    self.tcnt = self.tcnt.wrapping_add(rem as u16) & max_val;
                    rem = 0;
                } else {
                    self.tcnt = self.tcnt.wrapping_add(dist as u16) & max_val;
                    rem -= dist;
                }
            } else {
                if top == 0 {
                    self.tifr |= 1;
                    self.latch_buffers();
                    break;
                }
                let mut dist = if self.up {
                    if self.tcnt + 1 < top { (top - self.tcnt - 1) as u64 } else { 0 }
                } else if self.tcnt > 1 {
                    (self.tcnt - 1) as u64
                } else {
                    0
                };
                for ch in 0..nch {
                    let ocr = self.ocr(ch);
                    if self.up && ocr > self.tcnt && ocr <= top {
                        dist = dist.min((ocr - self.tcnt - 1) as u64);
                    } else if !self.up && ocr < self.tcnt {
                        dist = dist.min((self.tcnt - ocr - 1) as u64);
                    }
                }
                if dist == 0 {
                    self.step_one_tick(spec, out);
                    rem -= 1;
                } else if rem < dist {
                    if self.up {
                        self.tcnt += rem as u16;
                    } else {
                        self.tcnt -= rem as u16;
                    }
                    rem = 0;
                } else {
                    if self.up {
                        self.tcnt += dist as u16;
                    } else {
                        self.tcnt -= dist as u16;
                    }
                    rem -= dist;
                }
            }
        }
        self.recompute_due(spec, prr_off, clk_shift, t2_async, tsm_halted, prescaler_base);
    }

    pub fn recompute_due(
        &mut self,
        spec: &TimerSpec,
        prr_off: bool,
        clk_shift: u32,
        t2_async: bool,
        tsm_halted: bool,
        prescaler_base: u64,
    ) {
        let mut due = self.icp_pending.map_or(NEVER, |(c, _)| c);
        if prr_off || self.uses_ext_clk(spec) || (tsm_halted && !spec.is_async) {
            self.next_due = due;
            return;
        }
        let Some(psh) = self.prescaler_shift(spec) else {
            self.next_due = due;
            return;
        };
        let nch = if spec.has_c { 3 } else { 2 };
        let any_oc = (0..nch).any(|ch| self.com(ch) != 0 && Self::oc_pin(spec, ch) != NO_PIN);
        let any_irq = self.timsk & 0x2F != 0;
        if !any_oc && !any_irq {
            // No interrupt or pin output active; sync() lazily updates TCNT/TIFR on read/write.
            self.next_due = due;
            return;
        }

        let m = self.mode(spec);
        let top = self.top(spec, m);
        let max_val = if spec.is_16bit { 0xFFFFu16 } else { 0xFFu16 };
        let mut min_ticks = u64::MAX;

        if !Self::is_dual_slope(m) {
            let need_top = any_oc && Self::is_fast_pwm(m)
                || (self.timsk & 1 != 0)
                || (matches!(m, Mode::CtcIcr | Mode::FastPwmIcr) && self.timsk & 0x20 != 0);
            if need_top {
                let d = if self.tcnt <= top {
                    (top - self.tcnt) as u64 + 1
                } else {
                    (max_val - self.tcnt) as u64 + 1
                };
                min_ticks = min_ticks.min(d);
            }
            for ch in 0..nch {
                let need_ch = (self.timsk & Self::ocf_bit(ch) != 0)
                    || (self.com(ch) != 0 && Self::oc_pin(spec, ch) != NO_PIN);
                if need_ch {
                    let ocr = self.ocr(ch);
                    let d = if ocr > self.tcnt {
                        (ocr - self.tcnt) as u64
                    } else if self.tcnt <= top && !matches!(m, Mode::Normal | Mode::Reserved) {
                        (top - self.tcnt) as u64 + 1 + ocr as u64
                    } else {
                        (max_val - self.tcnt) as u64 + 1 + ocr as u64
                    };
                    min_ticks = min_ticks.min(d);
                }
            }
        } else {
            if top == 0 {
                min_ticks = 1;
            } else {
                if self.timsk & 1 != 0 {
                    let d = if self.up {
                        (top - self.tcnt) as u64 + top as u64
                    } else {
                        self.tcnt.max(1) as u64
                    };
                    min_ticks = min_ticks.min(d);
                }
                for ch in 0..nch {
                    let need_ch = (self.timsk & Self::ocf_bit(ch) != 0)
                        || (self.com(ch) != 0 && Self::oc_pin(spec, ch) != NO_PIN);
                    if need_ch {
                        let ocr = self.ocr(ch);
                        if ocr <= top {
                            let d = if self.up {
                                if ocr > self.tcnt {
                                    (ocr - self.tcnt) as u64
                                } else {
                                    (top - self.tcnt) as u64 + (top - ocr) as u64
                                }
                            } else if ocr < self.tcnt {
                                (self.tcnt - ocr) as u64
                            } else {
                                self.tcnt as u64 + ocr as u64
                            };
                            min_ticks = min_ticks.min(d.max(1));
                        }
                    }
                }
            }
        }

        if min_ticks != u64::MAX {
            let cyc = if t2_async && spec.is_async {
                let target_osc = ((self.async_phase >> psh) + min_ticks) << psh;
                let need_osc = target_osc.saturating_sub(self.async_phase);
                let num = need_osc.saturating_mul(16_000_000).saturating_sub(self.async_rem);
                self.last_cycle.saturating_add((num + 32_767) / 32_768).max(self.last_cycle + 1)
            } else {
                let eff_sh = psh + clk_shift;
                let rel = self.last_cycle.saturating_sub(prescaler_base);
                let cur_tick = rel >> eff_sh;
                let target_rel = cur_tick.saturating_add(min_ticks) << eff_sh;
                prescaler_base.saturating_add(target_rel).max(self.last_cycle + 1)
            };
            due = due.min(cyc);
        }
        self.next_due = due;
    }

    pub fn write_ocr(&mut self, spec: &TimerSpec, ch: usize, val: u16) {
        let m = self.mode(spec);
        match ch {
            0 => {
                self.ocra_buf = val;
                if !Self::ocr_double_buffered(spec, m) {
                    self.ocra = val;
                }
            }
            1 => {
                self.ocrb_buf = val;
                if !Self::ocr_double_buffered(spec, m) {
                    self.ocrb = val;
                }
            }
            _ => {
                self.ocrc_buf = val;
                if !Self::ocr_double_buffered(spec, m) {
                    self.ocrc = val;
                }
            }
        }
    }

    pub fn capture(&mut self, spec: &TimerSpec, _level: bool) {
        if !spec.is_16bit {
            return;
        }
        let m = self.mode(spec);
        // Modes using ICR as TOP ignore external input capture.
        if matches!(m, Mode::CtcIcr | Mode::PwmPfcIcr | Mode::PwmPcIcr | Mode::FastPwmIcr) {
            return;
        }
        self.icr = self.tcnt;
        self.tifr |= 1 << 5; // ICF
    }

    pub fn on_icp_edge(&mut self, spec: &TimerSpec, now: u64, high: bool, clk_shift: u32) {
        if !spec.is_16bit || high == self.icp_last {
            return;
        }
        self.icp_last = high;
        let rising = (self.tccrb & 0x40) != 0; // ICESn
        if high != rising {
            self.icp_pending = None;
            return;
        }
        if (self.tccrb & 0x80) != 0 {
            // ICNCn: 4 system-clock cycles noise canceler delay.
            let due = now + (4u64 << clk_shift);
            self.icp_pending = Some((due, high));
            self.next_due = self.next_due.min(due);
        } else {
            self.capture(spec, high);
        }
    }

    pub fn on_ext_clk_edge(&mut self, spec: &TimerSpec, high: bool, out: &mut Vec<OcChange>) {
        if spec.is_async || high == self.ext_last {
            return;
        }
        self.ext_last = high;
        match self.cs() {
            6 if !high => self.step_one_tick(spec, out), // falling edge
            7 if high => self.step_one_tick(spec, out),  // rising edge
            _ => {}
        }
    }
}
