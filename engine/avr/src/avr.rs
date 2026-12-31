//! Cycle-exact, event-driven ATmega328P / ATmega2560 core and peripheral engine.

use crate::bus::{Adc, AnalogComp, Eeprom, Twi, Spi, Watchdog};
use crate::decode::decode_flash_range;
use crate::hex::parse_intel_hex;
use crate::op::{Insn, Op};
use crate::spec::{chip_spec, reg, Chip, ChipSpec, Fuses, MAX_PORTS, MAX_TIMERS, MAX_USARTS, NO_PIN};
use crate::timer::{OcChange, Timer, NEVER};
use crate::types::{
    Fault, FaultKind, Host, Inspect, NullHost, PinEvent, PinState, ResetCause, RunStop, SleepMode,
    TimerInspect, UsartInspect, UsartTx,
};
use crate::usart::Usart;
use std::collections::VecDeque;

const CLOCK_HZ: u32 = 16_000_000;
const SPL_OFFSET: usize = 0x5D;
const SPH_OFFSET: usize = 0x5E;
const SREG_OFFSET: usize = 0x5F;

const FLAG_C: u8 = 1 << 0;
const FLAG_Z: u8 = 1 << 1;
const FLAG_N: u8 = 1 << 2;
const FLAG_V: u8 = 1 << 3;
const FLAG_S: u8 = 1 << 4;
const FLAG_H: u8 = 1 << 5;
const FLAG_T: u8 = 1 << 6;
const FLAG_I: u8 = 1 << 7;

#[derive(Clone, Copy, Debug)]
struct ExtPinEdge {
    cycle: u64,
    port: u8,
    bit: u8,
    high: bool,
}

pub struct Avr {
    pub spec: &'static ChipSpec,
    pub fuses: Fuses,
    pub lock_bits: u8,

    // Hot CPU state
    pub r: [u8; 32],
    pub sreg: u8,
    pub sp: u16,
    pub pc: u32, // word address
    pub rampz: u8,
    pub eind: u8,
    pub cycles: u64, // 16 MHz base-clock cycles
    pub instructions: u64,

    // Memory (flash, pre-decoded ops, SRAM indexed directly from 0..=sram_end)
    pub flash: Vec<u8>,
    decoded: Vec<Insn>,
    pub mem: Vec<u8>,
    temp_page: Vec<u8>,

    // GPIO
    port_ddr: [u8; MAX_PORTS],
    port_out: [u8; MAX_PORTS],
    port_ext_in: [u8; MAX_PORTS],
    port_ext_driven: [u8; MAX_PORTS],
    port_oc_mask: [u8; MAX_PORTS],
    port_oc_val: [u8; MAX_PORTS],
    port_last_state: [[PinState; 8]; MAX_PORTS],
    pin_volts: [[f64; 8]; MAX_PORTS],
    pin_events: Vec<PinEvent>,
    pin_watch_mask: [u8; MAX_PORTS],
    pin_break: bool,
    ext_edges: VecDeque<ExtPinEdge>,
    oc_scratch: Vec<OcChange>,

    // System control
    pub smcr: u8,
    pub mcusr: u8,
    pub mcucr: u8,
    pub gpior: [u8; 3],
    pub clkpr: u8,
    clkpce_until: u64,
    pub osccal: u8,
    pub prr0: u8,
    pub prr1: u8,
    pub gtccr: u8,
    pub spmcsr: u8,
    spm_armed_until: u64,
    spm_op_due: u64,
    spm_pending_op: u8,
    spm_pending_page: usize,
    flash_version: u64,
    pub assr: u8,
    prescaler_sync_base: u64,
    prescaler_asy_base: u64,

    // External interrupts
    pub eicra: u8,
    pub eicrb: u8,
    pub eimsk: u8,
    pub eifr: u8,
    pub pcicr: u8,
    pub pcifr: u8,
    pub pcmsk: [u8; 3],
    int_last_levels: u8,
    pcint_last_levels: u32,

    // Peripherals
    pub timers: [Timer; MAX_TIMERS],
    pub usarts: [Usart; MAX_USARTS],
    usart_tx_buf: Vec<UsartTx>,
    pub twi: Twi,
    pub spi: Spi,
    pub adc: Adc,
    pub ac: AnalogComp,
    pub eeprom: Eeprom,
    pub wdt: Watchdog,

    // Scheduling / execution state
    next_event: u64,
    irq_pending: bool,
    irq_delay: bool,
    pub sleeping: bool,
    pub vcc: f64,
    brown_out: bool,
    pub last_reset_cause: ResetCause,
    pub fault: Option<Fault>,
    pub breakpoints: Vec<u32>,
    ivce_until: u64,
    bodse_until: u64,
}

impl Avr {
    pub fn new(chip: Chip) -> Self {
        let spec = chip_spec(chip);
        let flash = vec![0xFFu8; spec.flash_bytes];
        let mut decoded = vec![Insn::ILLEGAL; spec.flash_words()];
        decode_flash_range(&flash, &mut decoded, spec, 0, spec.flash_words());
        let mem = vec![0u8; spec.sram_end as usize + 1];
        let fuses = spec.default_fuses;
        let mut avr = Self {
            spec,
            fuses,
            lock_bits: 0xFF,
            r: [0; 32],
            sreg: 0,
            sp: spec.sram_end,
            pc: 0,
            rampz: 0,
            eind: 0,
            cycles: 0,
            instructions: 0,
            flash,
            decoded,
            mem,
            temp_page: vec![0xFFu8; spec.page_bytes],
            port_ddr: [0; MAX_PORTS],
            port_out: [0; MAX_PORTS],
            port_ext_in: [0; MAX_PORTS],
            port_ext_driven: [0; MAX_PORTS],
            port_oc_mask: [0; MAX_PORTS],
            port_oc_val: [0; MAX_PORTS],
            port_last_state: [[PinState::Input; 8]; MAX_PORTS],
            pin_volts: [[0.0; 8]; MAX_PORTS],
            pin_events: Vec::new(),
            pin_watch_mask: [0; MAX_PORTS],
            pin_break: false,
            ext_edges: VecDeque::new(),
            oc_scratch: Vec::with_capacity(8),
            smcr: 0,
            mcusr: ResetCause::PowerOn.mcusr_bit(),
            mcucr: 0,
            gpior: [0; 3],
            clkpr: if fuses.ckdiv8() { 3 } else { 0 },
            clkpce_until: 0,
            osccal: 0x80,
            prr0: 0,
            prr1: 0,
            gtccr: 0,
            spmcsr: 0,
            spm_armed_until: 0,
            spm_op_due: NEVER,
            spm_pending_op: 0,
            spm_pending_page: 0,
            flash_version: 0,
            assr: 0,
            prescaler_sync_base: 0,
            prescaler_asy_base: 0,
            eicra: 0,
            eicrb: 0,
            eimsk: 0,
            eifr: 0,
            pcicr: 0,
            pcifr: 0,
            pcmsk: [0; 3],
            int_last_levels: 0,
            pcint_last_levels: 0,
            timers: [Timer::default(); MAX_TIMERS],
            usarts: [
                Usart::default(),
                Usart::default(),
                Usart::default(),
                Usart::default(),
            ],
            usart_tx_buf: Vec::new(),
            twi: Twi::default(),
            spi: Spi::default(),
            adc: Adc::default(),
            ac: AnalogComp::default(),
            eeprom: Eeprom::new(spec.eeprom_bytes),
            wdt: Watchdog::new(fuses),
            next_event: NEVER,
            irq_pending: false,
            irq_delay: false,
            sleeping: false,
            vcc: 5.0,
            brown_out: false,
            last_reset_cause: ResetCause::PowerOn,
            fault: None,
            breakpoints: Vec::new(),
            ivce_until: 0,
            bodse_until: 0,
        };
        avr.mem[SPL_OFFSET] = (spec.sram_end & 0xFF) as u8;
        avr.mem[SPH_OFFSET] = (spec.sram_end >> 8) as u8;
        avr.recompute_next_event();
        avr
    }

    pub fn with_fuses(mut self, fuses: Fuses) -> Self {
        self.fuses = fuses;
        self.clkpr = if fuses.ckdiv8() { 3 } else { 0 };
        self.wdt = Watchdog::new(fuses);
        self.recompute_next_event();
        self
    }

    pub fn load_hex(&mut self, hex: &str) -> Result<(), String> {
        let img = parse_intel_hex(hex, self.spec.flash_bytes)?;
        self.load_flash(&img);
        Ok(())
    }

    pub fn load_flash(&mut self, bytes: &[u8]) {
        self.flash.fill(0xFF);
        let n = bytes.len().min(self.spec.flash_bytes);
        self.flash[..n].copy_from_slice(&bytes[..n]);
        decode_flash_range(&self.flash, &mut self.decoded, self.spec, 0, self.spec.flash_words());
        self.flash_version = 0;
        self.reset(ResetCause::PowerOn);
    }

    pub fn flash_version(&self) -> u64 { self.flash_version }
    pub fn eeprom_version(&self) -> u64 { self.eeprom.version }

    pub fn set_pin_watch(&mut self, port: usize, mask: u8) {
        if port < MAX_PORTS {
            self.pin_watch_mask[port] = mask;
        }
    }

    pub fn clear_pin_watch(&mut self) {
        self.pin_watch_mask = [0; MAX_PORTS];
        self.pin_break = false;
    }

    pub fn has_pin_break(&self) -> bool { self.pin_break }

    pub fn power_cycle(&mut self) {
        self.mem.fill(0);
        self.mcusr = ResetCause::PowerOn.mcusr_bit();
        self.eeprom.reset_regs();
        self.reset_inner(ResetCause::PowerOn, true);
    }

    pub fn reset(&mut self, cause: ResetCause) {
        self.reset_inner(cause, false);
    }

    fn reset_inner(&mut self, cause: ResetCause, clear_mcusr: bool) {
        let prev_mcusr = if clear_mcusr { 0 } else { self.mcusr };
        self.mcusr = prev_mcusr | cause.mcusr_bit();
        self.last_reset_cause = cause;
        self.r = [0; 32];
        self.sreg = 0;
        self.sp = self.spec.sram_end;
        self.mem[SPL_OFFSET] = (self.sp & 0xFF) as u8;
        self.mem[SPH_OFFSET] = (self.sp >> 8) as u8;
        self.mem[SREG_OFFSET] = 0;
        self.pc = 0; // Arduino sketches boot directly at 0x0000 (no bootloader delay).
        self.rampz = 0;
        self.eind = 0;
        self.smcr = 0;
        self.mcucr = 0;
        self.gpior = [0; 3];
        self.clkpr = if self.fuses.ckdiv8() { 3 } else { 0 };
        self.clkpce_until = 0;
        self.prr0 = 0;
        self.prr1 = 0;
        self.gtccr = 0;
        self.spmcsr = 0;
        self.spm_armed_until = 0;
        self.spm_op_due = NEVER;
        self.spm_pending_op = 0;
        self.assr = 0;
        self.prescaler_sync_base = self.cycles;
        self.prescaler_asy_base = self.cycles;
        self.eicra = 0;
        self.eicrb = 0;
        self.eimsk = 0;
        self.eifr = 0;
        self.pcicr = 0;
        self.pcifr = 0;
        self.pcmsk = [0; 3];
        self.sleeping = false;
        self.irq_delay = false;
        self.irq_pending = false;
        self.fault = None;
        self.ivce_until = 0;
        self.bodse_until = 0;
        self.temp_page.fill(0xFF);

        // Reset outputs to high-Z input (preserving external voltages/levels).
        self.port_ddr = [0; MAX_PORTS];
        self.port_out = [0; MAX_PORTS];
        self.port_oc_mask = [0; MAX_PORTS];
        self.port_oc_val = [0; MAX_PORTS];
        for p in 0..self.spec.ports.len() {
            self.emit_port_changes(p, 0xFF);
        }

        for t in &mut self.timers {
            *t = Timer { last_cycle: self.cycles, ..Timer::default() };
        }
        for u in &mut self.usarts {
            u.reset();
        }
        self.twi.reset();
        self.spi.reset();
        self.adc.reset();
        self.ac.reset();
        self.eeprom.reset_regs();
        self.wdt = Watchdog::new(self.fuses);
        if self.mcusr & ResetCause::Watchdog.mcusr_bit() != 0 {
            self.wdt.wdtcsr |= 0x08;
            self.wdt.reset_timer(self.cycles);
        }
        self.int_last_levels = self.sample_int_levels();
        self.pcint_last_levels = self.sample_pcint_levels();
        self.recompute_irq_pending();
        self.recompute_next_event();
    }

    pub fn set_vcc(&mut self, volts: f64) {
        self.vcc = volts;
        if let Some(thr) = self.fuses.bod_volts() {
            if volts < thr {
                self.brown_out = true;
            } else if self.brown_out {
                self.brown_out = false;
                self.reset(ResetCause::BrownOut);
            }
        } else {
            self.brown_out = false;
        }
    }

    #[inline(always)]
    fn clk_shift(&self) -> u32 {
        let ps = self.clkpr & 0x0F;
        if ps <= 8 { ps as u32 } else { 0 }
    }

    #[inline]
    fn prr_off(&self, idx: u8, bit: u8) -> bool {
        let reg = if idx == 0 { self.prr0 } else { self.prr1 };
        (reg >> bit) & 1 != 0
    }

    // ---------- Pin & external event interface ----------

    pub fn pin_state(&self, port: u8, bit: u8) -> PinState {
        let p = port as usize;
        if p >= self.spec.ports.len() || bit >= 8 {
            return PinState::Input;
        }
        let mask = 1u8 << bit;
        let ddr = self.port_ddr[p];
        let out = if self.port_oc_mask[p] & mask != 0 {
            self.port_oc_val[p]
        } else {
            self.port_out[p]
        };
        if ddr & mask != 0 {
            if out & mask != 0 { PinState::High } else { PinState::Low }
        } else if out & mask != 0 && self.mcucr & 0x10 == 0 {
            PinState::InputPullUp
        } else {
            PinState::Input
        }
    }

    fn emit_port_changes(&mut self, p: usize, mask: u8) {
        let valid = self.spec.ports[p].valid_mask & mask;
        if valid == 0 {
            return;
        }
        let ddr = self.port_ddr[p];
        let out = (self.port_out[p] & !self.port_oc_mask[p]) | (self.port_oc_val[p] & self.port_oc_mask[p]);
        let pud = self.mcucr & 0x10 != 0;
        let mut bits = valid;
        while bits != 0 {
            let b = bits.trailing_zeros() as usize;
            bits &= bits - 1;
            let bm = 1u8 << b;
            let state = if ddr & bm != 0 {
                if out & bm != 0 { PinState::High } else { PinState::Low }
            } else if out & bm != 0 && !pud {
                PinState::InputPullUp
            } else {
                PinState::Input
            };
            if self.port_last_state[p][b] != state {
                self.port_last_state[p][b] = state;
                self.pin_events.push(PinEvent {
                    cycle: self.cycles,
                    port: p as u8,
                    bit: b as u8,
                    state,
                });
                if self.pin_watch_mask[p] & bm != 0 {
                    self.pin_break = true;
                }
            }
        }
    }

    pub fn drain_pin_events(&mut self) -> Vec<PinEvent> {
        self.pin_break = false;
        std::mem::take(&mut self.pin_events)
    }

    pub fn drain_usart_tx(&mut self) -> Vec<UsartTx> {
        std::mem::take(&mut self.usart_tx_buf)
    }

    pub fn set_pin_level(&mut self, port: u8, bit: u8, high: bool) {
        let p = port as usize;
        if p >= self.spec.ports.len() || bit >= 8 {
            return;
        }
        self.apply_ext_pin_level(p, bit, high, self.cycles);
        self.recompute_irq_pending();
        self.recompute_next_event();
    }

    pub fn set_pin_voltage(&mut self, port: u8, bit: u8, volts: f64) {
        let p = port as usize;
        if p >= self.spec.ports.len() || bit >= 8 {
            return;
        }
        self.pin_volts[p][bit as usize] = volts;
        // Also mirror into ADC voltage slot if mapped.
        for (ch, &(ap, ab)) in self.spec.adc_pins.iter().enumerate() {
            if ap == port && ab == bit && ch < 16 {
                self.adc.volts[ch] = volts;
            }
        }
        let high = volts >= self.vcc * 0.5;
        self.apply_ext_pin_level(p, bit, high, self.cycles);
        self.update_analog_comp(self.cycles);
        self.recompute_irq_pending();
        self.recompute_next_event();
    }

    pub fn set_adc_voltage(&mut self, channel: u8, volts: f64) {
        if (channel as usize) < 16 {
            self.adc.volts[channel as usize] = volts;
            if let Some(&(p, b)) = self.spec.adc_pins.get(channel as usize) {
                if (p, b) != NO_PIN {
                    self.pin_volts[p as usize][b as usize] = volts;
                }
            }
        }
    }

    pub fn schedule_pin_level(&mut self, cycle: u64, port: u8, bit: u8, high: bool) {
        let pos = self.ext_edges.iter().position(|e| e.cycle > cycle).unwrap_or(self.ext_edges.len());
        self.ext_edges.insert(pos, ExtPinEdge { cycle, port, bit, high });
        if cycle < self.next_event {
            self.next_event = cycle;
        }
    }

    pub fn feed_usart_rx(&mut self, usart: usize, byte: u8, sender_baud: u32, start_cycle: u64) {
        if usart < self.spec.usarts.len() {
            let prr = self.prr_off(self.spec.usarts[usart].prr_idx, self.spec.usarts[usart].prr_bit);
            if !prr {
                self.usarts[usart].queue_rx_byte(start_cycle, byte, sender_baud, CLOCK_HZ, self.clk_shift());
                self.recompute_irq_pending();
                self.recompute_next_event();
            }
        }
    }

    // Slave helpers so two AVR boards can talk I2C/SPI on the bench.
    pub fn twi_slave_start(&mut self, addr: u8, read: bool) -> bool {
        let ok = self.twi.slave_start(addr, read);
        if ok { self.recompute_irq_pending(); }
        ok
    }
    pub fn twi_slave_write(&mut self, byte: u8) -> bool {
        let ok = self.twi.slave_write(byte);
        self.recompute_irq_pending();
        ok
    }
    pub fn twi_slave_read(&mut self, master_ack: bool) -> u8 {
        let b = self.twi.slave_read(master_ack);
        self.recompute_irq_pending();
        b
    }
    pub fn twi_slave_stop(&mut self) {
        self.twi.slave_stop();
        self.recompute_irq_pending();
    }
    pub fn spi_slave_transfer(&mut self, tx: u8) -> u8 {
        let b = self.spi.slave_transfer(tx);
        self.recompute_irq_pending();
        b
    }

    pub fn clear_pin_drive(&mut self, port: u8, bit: u8) {
        let p = port as usize;
        if p >= self.spec.ports.len() || bit >= 8 { return; }
        self.port_ext_driven[p] &= !(1u8 << bit);
        self.port_ext_in[p] &= !(1u8 << bit);
        self.refresh_pin_feedback(p, 1u8 << bit);
        self.recompute_next_event();
    }

    fn apply_ext_pin_level(&mut self, p: usize, bit: u8, high: bool, now: u64) {
        let bm = 1u8 << bit;
        let prev_in = self.read_pin_bit(p, bit);
        self.port_ext_driven[p] |= bm;
        if high { self.port_ext_in[p] |= bm; } else { self.port_ext_in[p] &= !bm; }
        let ddr_out = self.port_ddr[p] & bm != 0;
        if prev_in == high && !ddr_out {
            return;
        }

        // SPI SS mode fault when SS is input and driven low.
        if (p as u8, bit) == self.spec.spi_ss && !ddr_out && !high {
            self.spi.ss_mode_fault();
        }

        // INTn edge detection
        for (idx, &(ip, ib)) in self.spec.int_pins.iter().enumerate() {
            if ip == p as u8 && ib == bit {
                let prev = (self.int_last_levels >> idx) & 1 != 0;
                if high { self.int_last_levels |= 1 << idx; } else { self.int_last_levels &= !(1 << idx); }
                if prev != high {
                    let isc = if idx < 4 {
                        (self.eicra >> (idx * 2)) & 3
                    } else {
                        (self.eicrb >> ((idx - 4) * 2)) & 3
                    };
                    let hit = match (isc, high) {
                        (1, _) | (2, false) | (3, true) => true,
                        _ => false,
                    };
                    if hit {
                        self.eifr |= 1 << idx;
                        if idx == 0 {
                            self.maybe_adc_auto_trigger(2, now);
                        }
                    }
                }
            }
        }

        // PCINT edge detection
        for (idx, &(pp, pb)) in self.spec.pcint_pins.iter().enumerate() {
            if pp == p as u8 && pb == bit {
                let prev = (self.pcint_last_levels >> idx) & 1 != 0;
                if high { self.pcint_last_levels |= 1 << idx; } else { self.pcint_last_levels &= !(1 << idx); }
                if prev != high {
                    let group = idx / 8;
                    let gbit = idx % 8;
                    if (self.pcmsk[group] >> gbit) & 1 != 0 {
                        self.pcifr |= 1 << group;
                    }
                }
            }
        }

        // Timer external clock (Tn) and Input Capture (ICPn)
        let clk_shift = self.clk_shift();
        let t2_async = self.assr & 0x20 != 0;
        let tsm_halted = self.gtccr & 0x80 != 0;
        let mut oc_buf = std::mem::take(&mut self.oc_scratch);
        for (ti, tspec) in self.spec.timers.iter().enumerate() {
            if tspec.ext_clk == (p as u8, bit) {
                let prr = self.prr_off(tspec.prr_idx, tspec.prr_bit);
                if !prr {
                    self.timers[ti].on_ext_clk_edge(tspec, high, &mut oc_buf);
                }
            }
            if tspec.icp == (p as u8, bit) && self.ac.acsr & 0x04 == 0 {
                let prr = self.prr_off(tspec.prr_idx, tspec.prr_bit);
                if !prr {
                    let base = if tspec.is_async { self.prescaler_asy_base } else { self.prescaler_sync_base };
                    self.timers[ti].sync(tspec, now, false, clk_shift, t2_async, tsm_halted, base, &mut oc_buf);
                    self.timers[ti].on_icp_edge(tspec, now, high, clk_shift);
                    if self.timers[ti].tifr & 0x20 != 0 && ti == 1 {
                        self.maybe_adc_auto_trigger(7, now);
                    }
                }
            }
        }
        self.apply_oc_changes(&oc_buf);
        oc_buf.clear();
        self.oc_scratch = oc_buf;
    }

    fn update_analog_comp(&mut self, now: u64) {
        let pos_v = if self.ac.acsr & 0x40 != 0 {
            1.1
        } else {
            self.pin_volts[self.spec.ain0.0 as usize][self.spec.ain0.1 as usize]
        };
        let neg_v = if self.ac.acsr & 0x00 == 0 && self.adc.adcsrb & 0x40 != 0 && self.adc.adcsra & 0x80 == 0 {
            let ch = self.adc.channel(self.spec) as usize;
            self.adc.volts.get(ch).copied().unwrap_or(0.0)
        } else {
            self.pin_volts[self.spec.ain1.0 as usize][self.spec.ain1.1 as usize]
        };
        if let Some(level) = self.ac.update(pos_v, neg_v) {
            if self.ac.acsr & 0x04 != 0 && self.spec.timers.len() > 1 {
                let tspec = &self.spec.timers[1];
                let clk_shift = self.clk_shift();
                self.timers[1].on_icp_edge(tspec, now, level, clk_shift);
            }
            if self.ac.acsr & 0x10 != 0 {
                self.maybe_adc_auto_trigger(1, now);
            }
        }
    }

    fn maybe_adc_auto_trigger(&mut self, src: u8, now: u64) {
        if self.adc.adcsra & 0x20 != 0 && (self.adc.adcsrb & 0x07) == src {
            let prr = self.prr_off(0, 0);
            self.adc.start(self.spec, now, self.clk_shift(), prr);
        }
    }

    fn sample_int_levels(&self) -> u8 {
        let mut out = 0u8;
        for (i, &(p, b)) in self.spec.int_pins.iter().enumerate() {
            if self.read_pin_bit(p as usize, b) {
                out |= 1 << i;
            }
        }
        out
    }

    fn sample_pcint_levels(&self) -> u32 {
        let mut out = 0u32;
        for (i, &(p, b)) in self.spec.pcint_pins.iter().enumerate() {
            if (p, b) != NO_PIN && self.read_pin_bit(p as usize, b) {
                out |= 1 << i;
            }
        }
        out
    }

    #[inline(always)]
    fn read_pin_bit(&self, p: usize, b: u8) -> bool {
        let bm = 1u8 << b;
        let out = (self.port_out[p] & !self.port_oc_mask[p]) | (self.port_oc_val[p] & self.port_oc_mask[p]);
        let val = if self.port_ddr[p] & bm != 0 {
            out
        } else {
            let pullup = if self.mcucr & 0x10 == 0 { out } else { 0 };
            let driven = self.port_ext_driven[p];
            (self.port_ext_in[p] & driven) | (pullup & !driven)
        };
        val & bm != 0
    }

    fn apply_oc_changes(&mut self, changes: &[OcChange]) {
        if changes.is_empty() {
            return;
        }
        for ch in changes {
            let p = ch.port as usize;
            let bm = 1u8 << ch.bit;
            // Recompute from all active timers targeting this pin (handles ATmega2560 PB7 OC0A/OC1C).
            let mut active = false;
            let mut level = false;
            for (ti, tspec) in self.spec.timers.iter().enumerate() {
                let nch = if tspec.has_c { 3 } else { 2 };
                for c in 0..nch {
                    let pin = match c { 0 => tspec.oc_a, 1 => tspec.oc_b, _ => tspec.oc_c };
                    if pin == (ch.port, ch.bit) {
                        if let Some(v) = self.timers[ti].oc_out[c] {
                            active = true;
                            level |= v;
                        }
                    }
                }
            }
            if active {
                self.port_oc_mask[p] |= bm;
                if level { self.port_oc_val[p] |= bm; } else { self.port_oc_val[p] &= !bm; }
            } else {
                self.port_oc_mask[p] &= !bm;
                self.port_oc_val[p] &= !bm;
            }
            self.emit_port_changes(p, bm);
        }
    }

    // ---------- Interrupts & event scheduling ----------

    fn recompute_next_event(&mut self) {
        let sleep_mode = if self.sleeping { SleepMode::from_smcr(self.smcr) } else { SleepMode::Idle };
        let sync_timers_run = matches!(sleep_mode, SleepMode::Idle);
        let async_t2_run = matches!(sleep_mode, SleepMode::Idle | SleepMode::AdcNoiseReduction | SleepMode::PowerSave | SleepMode::ExtStandby);
        let t2_async = self.assr & 0x20 != 0;
        let usart_run = matches!(sleep_mode, SleepMode::Idle);
        let adc_run = matches!(sleep_mode, SleepMode::Idle | SleepMode::AdcNoiseReduction);

        let mut next = self.ext_edges.front().map_or(NEVER, |e| e.cycle);
        next = next.min(self.spm_op_due);
        next = next.min(self.twi.next_due);
        if sync_timers_run {
            next = next.min(self.spi.next_due);
        }
        if adc_run {
            next = next.min(self.adc.next_due);
        }
        next = next.min(self.eeprom.next_due);
        next = next.min(self.wdt.next_due);
        for ti in 0..self.spec.timers.len() {
            let allow = if self.spec.timers[ti].is_async && t2_async { async_t2_run } else { sync_timers_run };
            if allow {
                next = next.min(self.timers[ti].next_due);
            }
        }
        if usart_run {
            for ui in 0..self.spec.usarts.len() {
                next = next.min(self.usarts[ui].next_due);
            }
        }
        self.next_event = next;
    }

    #[inline]
    fn has_level_int(&self) -> bool {
        let masked = self.eimsk & self.spec.int_mask;
        if masked == 0 {
            return false;
        }
        let mut bits = masked;
        while bits != 0 {
            let i = bits.trailing_zeros() as usize;
            bits &= bits - 1;
            let isc = if i < 4 {
                (self.eicra >> (i * 2)) & 3
            } else {
                (self.eicrb >> ((i - 4) * 2)) & 3
            };
            if isc == 0 {
                let (p, b) = self.spec.int_pins[i];
                if !self.read_pin_bit(p as usize, b) {
                    return true;
                }
            }
        }
        false
    }

    fn recompute_irq_pending(&mut self) {
        let mut p = (self.eifr & self.eimsk & self.spec.int_mask) != 0;
        p |= (self.pcifr & self.pcicr & 0x07) != 0;
        p |= self.wdt.has_irq();
        p |= self.spi.has_irq();
        p |= self.twi.has_irq();
        p |= self.adc.has_irq();
        p |= self.ac.has_irq();
        p |= self.eeprom.has_irq();
        p |= self.spmcsr & 0x80 != 0 && self.spm_op_due == NEVER && self.spmcsr & 0x01 == 0;
        for ti in 0..self.spec.timers.len() {
            p |= (self.timers[ti].tifr & self.timers[ti].timsk & 0x2F) != 0;
        }
        for ui in 0..self.spec.usarts.len() {
            let u = &self.usarts[ui];
            p |= u.has_rx_irq() || u.has_udre_irq() || u.has_tx_irq();
        }
        if !p {
            p = self.has_level_int();
        }
        self.irq_pending = p;
    }

    /// Find highest-priority pending interrupt vector (lowest vector number wins).
    fn find_pending_irq(&mut self) -> Option<u8> {
        let mut best: Option<u8> = None;
        let mut consider = |v: u8| {
            if best.map_or(true, |b| v < b) {
                best = Some(v);
            }
        };
        // INTn
        let masked = self.eimsk & self.spec.int_mask;
        for i in 0..self.spec.int_pins.len() {
            if (masked >> i) & 1 == 0 {
                continue;
            }
            let isc = if i < 4 { (self.eicra >> (i * 2)) & 3 } else { (self.eicrb >> ((i - 4) * 2)) & 3 };
            let level_low = isc == 0 && !self.read_pin_bit(self.spec.int_pins[i].0 as usize, self.spec.int_pins[i].1);
            if (self.eifr >> i) & 1 != 0 || level_low {
                consider(self.spec.vec_int0 + i as u8);
            }
        }
        // PCINTn
        let pm = self.pcifr & self.pcicr & 0x07;
        for g in 0..3u8 {
            if (pm >> g) & 1 != 0 {
                consider(self.spec.vec_pcint0 + g);
            }
        }
        if self.wdt.has_irq() { consider(self.spec.vec_wdt); }
        for (ti, tspec) in self.spec.timers.iter().enumerate() {
            let f = self.timers[ti].tifr & self.timers[ti].timsk;
            if f & 0x20 != 0 && tspec.vec_capt != 0 { consider(tspec.vec_capt); }
            if f & 0x02 != 0 { consider(tspec.vec_compa); }
            if f & 0x04 != 0 { consider(tspec.vec_compb); }
            if f & 0x08 != 0 && tspec.vec_compc != 0 { consider(tspec.vec_compc); }
            if f & 0x01 != 0 { consider(tspec.vec_ovf); }
        }
        if self.spi.has_irq() { consider(self.spec.vec_spi); }
        for (ui, uspec) in self.spec.usarts.iter().enumerate() {
            let u = &self.usarts[ui];
            if u.has_rx_irq() { consider(uspec.vec_rx); }
            if u.has_udre_irq() { consider(uspec.vec_udre); }
            if u.has_tx_irq() { consider(uspec.vec_tx); }
        }
        if self.ac.has_irq() { consider(self.spec.vec_ac); }
        if self.adc.has_irq() { consider(self.spec.vec_adc); }
        if self.eeprom.has_irq() { consider(self.spec.vec_ee); }
        if self.twi.has_irq() { consider(self.spec.vec_twi); }
        if self.spmcsr & 0x80 != 0 && self.spm_op_due == NEVER && self.spmcsr & 0x01 == 0 {
            consider(self.spec.vec_spm);
        }
        best
    }

    fn dispatch_irq(&mut self, vec: u8) -> bool {
        // Clear hardware auto-cleared flag for the dispatched vector.
        if vec >= self.spec.vec_int0 && vec < self.spec.vec_int0 + self.spec.int_pins.len() as u8 {
            let i = (vec - self.spec.vec_int0) as usize;
            let isc = if i < 4 { (self.eicra >> (i * 2)) & 3 } else { (self.eicrb >> ((i - 4) * 2)) & 3 };
            if isc != 0 {
                self.eifr &= !(1 << i);
            }
        } else if vec >= self.spec.vec_pcint0 && vec < self.spec.vec_pcint0 + 3 {
            self.pcifr &= !(1 << (vec - self.spec.vec_pcint0));
        } else if vec == self.spec.vec_wdt {
            self.wdt.clear_irq();
        } else if vec == self.spec.vec_spi {
            self.spi.spsr &= !0x80;
        } else if vec == self.spec.vec_ac {
            self.ac.acsr &= !0x10;
        } else if vec == self.spec.vec_adc {
            self.adc.adcsra &= !0x10;
        } else {
            for (ti, tspec) in self.spec.timers.iter().enumerate() {
                if vec == tspec.vec_capt && tspec.vec_capt != 0 { self.timers[ti].tifr &= !0x20; break; }
                if vec == tspec.vec_compa { self.timers[ti].tifr &= !0x02; break; }
                if vec == tspec.vec_compb { self.timers[ti].tifr &= !0x04; break; }
                if vec == tspec.vec_compc && tspec.vec_compc != 0 { self.timers[ti].tifr &= !0x08; break; }
                if vec == tspec.vec_ovf { self.timers[ti].tifr &= !0x01; break; }
            }
            for (ui, uspec) in self.spec.usarts.iter().enumerate() {
                if vec == uspec.vec_tx {
                    self.usarts[ui].ucsra &= !0x40; // TXC auto-clears on IRQ
                    break;
                }
            }
        }

        let ret_pc = self.pc;
        if !self.push_pc(ret_pc) {
            return false;
        }
        self.sreg &= !FLAG_I;
        self.mem[SREG_OFFSET] = self.sreg;
        let base = if self.mcucr & 0x02 != 0 {
            self.spec.boot_word_addr(self.fuses.boot_sz())
        } else {
            0
        };
        self.pc = base + (vec as u32) * 2;
        let entry_cycles = if self.spec.pc_bytes == 3 { 5u64 } else { 4u64 };
        self.cycles = self.cycles.saturating_add(entry_cycles << self.clk_shift());
        let was_sleeping = self.sleeping;
        self.sleeping = false;
        self.recompute_irq_pending();
        if was_sleeping {
            self.recompute_next_event();
        }
        true
    }

    fn sync_events(&mut self, now: u64, host: &mut impl Host) {
        // Apply any scheduled external pin edges due by `now`.
        while let Some(&edge) = self.ext_edges.front() {
            if edge.cycle > now {
                break;
            }
            self.ext_edges.pop_front();
            self.apply_ext_pin_level(edge.port as usize, edge.bit, edge.high, edge.cycle);
        }

        // In deeper sleep modes, gate peripheral clocks per ATmega328P/2560 datasheet Table 9-1 / 11-1.
        let sleep_mode = if self.sleeping { SleepMode::from_smcr(self.smcr) } else { SleepMode::Idle };
        let sync_timers_run = matches!(sleep_mode, SleepMode::Idle);
        let async_t2_run = matches!(sleep_mode, SleepMode::Idle | SleepMode::AdcNoiseReduction | SleepMode::PowerSave | SleepMode::ExtStandby);
        let usart_run = matches!(sleep_mode, SleepMode::Idle);
        let adc_run = matches!(sleep_mode, SleepMode::Idle | SleepMode::AdcNoiseReduction);

        let clk_shift = self.clk_shift();
        let t2_async = self.assr & 0x20 != 0;
        let tsm_halted = self.gtccr & 0x80 != 0;
        let mut oc_buf = std::mem::take(&mut self.oc_scratch);
        for (ti, tspec) in self.spec.timers.iter().enumerate() {
            let allow = if tspec.is_async && t2_async { async_t2_run } else { sync_timers_run };
            if allow && self.timers[ti].next_due <= now {
                let prr = self.prr_off(tspec.prr_idx, tspec.prr_bit);
                let prev_tifr = self.timers[ti].tifr;
                let base = if tspec.is_async { self.prescaler_asy_base } else { self.prescaler_sync_base };
                self.timers[ti].sync(tspec, now, prr, clk_shift, t2_async, tsm_halted, base, &mut oc_buf);
                let new_flags = self.timers[ti].tifr & !prev_tifr;
                if ti == 0 && new_flags & 0x02 != 0 { self.maybe_adc_auto_trigger(3, now); }
                if ti == 0 && new_flags & 0x01 != 0 { self.maybe_adc_auto_trigger(4, now); }
                if ti == 1 && new_flags & 0x04 != 0 { self.maybe_adc_auto_trigger(5, now); }
                if ti == 1 && new_flags & 0x01 != 0 { self.maybe_adc_auto_trigger(6, now); }
                if ti == 1 && new_flags & 0x20 != 0 { self.maybe_adc_auto_trigger(7, now); }
            }
        }
        self.apply_oc_changes(&oc_buf);
        oc_buf.clear();
        self.oc_scratch = oc_buf;

        if usart_run {
            for (ui, uspec) in self.spec.usarts.iter().enumerate() {
                if self.usarts[ui].next_due <= now {
                    let prr = self.prr_off(uspec.prr_idx, uspec.prr_bit);
                    let tx_out = &mut self.usart_tx_buf;
                    self.usarts[ui].sync(uspec.id, now, CLOCK_HZ, clk_shift, prr, |ev| {
                        host.usart_tx(ev);
                        tx_out.push(ev);
                    });
                }
            }
        }
        if self.twi.next_due <= now {
            self.twi.sync(now, self.prr_off(0, 7), host);
        }
        if sync_timers_run && self.spi.next_due <= now {
            self.spi.sync(now, self.prr_off(0, 2), host);
        }
        if adc_run && self.adc.next_due <= now {
            self.adc.sync(self.spec, now, self.vcc, clk_shift, self.prr_off(0, 0), host);
        }
        if self.eeprom.next_due <= now {
            self.eeprom.sync(now);
        }
        if self.spm_op_due <= now {
            self.finish_spm();
        }
        if self.wdt.next_due <= now && self.wdt.sync(now) {
            self.reset(ResetCause::Watchdog);
            return;
        }
        self.recompute_irq_pending();
        self.recompute_next_event();
    }

    fn finish_spm(&mut self) {
        self.spm_op_due = NEVER;
        let op = self.spm_pending_op;
        let page = self.spm_pending_page;
        let ps = self.spec.page_bytes;
        let start = page * ps;
        let end = (start + ps).min(self.spec.flash_bytes);
        if op == 1 {
            // PGERS
            self.flash[start..end].fill(0xFF);
            decode_flash_range(&self.flash, &mut self.decoded, self.spec, start / 2, end / 2);
            self.flash_version = self.flash_version.wrapping_add(1);
        } else if op == 2 {
            // PGWRT (AND with erased flash bits as NOR flash does)
            for i in 0..(end - start) {
                self.flash[start + i] &= self.temp_page[i];
            }
            decode_flash_range(&self.flash, &mut self.decoded, self.spec, start / 2, end / 2);
            self.temp_page.fill(0xFF);
            self.flash_version = self.flash_version.wrapping_add(1);
        }
        self.spm_pending_op = 0;
        self.spmcsr &= !0x07; // clear PGWRT/PGERS/SPMEN
    }

    // ---------- Stack & memory helpers ----------

    #[inline(always)]
    fn push_byte(&mut self, val: u8) -> bool {
        if self.sp < self.spec.sram_start || self.sp > self.spec.sram_end {
            self.set_fault(
                FaultKind::StackOverflow,
                format!("Stack overflow at SP={:#06x} (RAM {:#06x}..={:#06x})", self.sp, self.spec.sram_start, self.spec.sram_end),
            );
            return false;
        }
        self.mem[self.sp as usize] = val;
        self.sp = self.sp.wrapping_sub(1);
        true
    }

    #[inline(always)]
    fn pop_byte(&mut self) -> Option<u8> {
        let next = self.sp.wrapping_add(1);
        if next < self.spec.sram_start || next > self.spec.sram_end {
            self.set_fault(
                FaultKind::StackUnderflow,
                format!("Stack underflow at SP={:#06x} (RAM {:#06x}..={:#06x})", self.sp, self.spec.sram_start, self.spec.sram_end),
            );
            return None;
        }
        self.sp = next;
        Some(self.mem[next as usize])
    }

    #[inline(always)]
    fn push_pc(&mut self, pc: u32) -> bool {
        if !self.push_byte((pc & 0xFF) as u8) { return false; }
        if !self.push_byte(((pc >> 8) & 0xFF) as u8) { return false; }
        if self.spec.pc_bytes == 3 {
            if !self.push_byte(((pc >> 16) & 0x3F) as u8) { return false; }
        }
        true
    }

    #[inline(always)]
    fn pop_pc(&mut self) -> Option<u32> {
        let hi2 = if self.spec.pc_bytes == 3 { self.pop_byte()? as u32 } else { 0 };
        let hi = self.pop_byte()? as u32;
        let lo = self.pop_byte()? as u32;
        Some((hi2 << 16) | (hi << 8) | lo)
    }

    #[inline(always)]
    fn read_mem(&mut self, addr: u16, host: &mut impl Host) -> Option<u8> {
        if addr >= self.spec.sram_start {
            if addr > self.spec.sram_end {
                self.set_fault(
                    FaultKind::AddressOutOfBounds,
                    format!("Data read out of bounds at {addr:#06x}"),
                );
                return None;
            }
            return Some(self.mem[addr as usize]);
        }
        if addr < 0x20 {
            return Some(self.r[addr as usize]);
        }
        Some(self.read_io(addr, host))
    }

    #[inline(always)]
    fn write_mem(&mut self, addr: u16, val: u8, host: &mut impl Host) -> bool {
        if addr >= self.spec.sram_start {
            if addr > self.spec.sram_end {
                self.set_fault(
                    FaultKind::AddressOutOfBounds,
                    format!("Data write out of bounds at {addr:#06x}"),
                );
                return false;
            }
            self.mem[addr as usize] = val;
            return true;
        }
        if addr < 0x20 {
            self.r[addr as usize] = val;
            return true;
        }
        self.write_io(addr, val, host);
        true
    }

    #[inline(always)]
    fn read_pair(&self, lo: usize) -> u16 {
        (self.r[lo] as u16) | ((self.r[lo + 1] as u16) << 8)
    }

    #[inline(always)]
    fn write_pair(&mut self, lo: usize, val: u16) {
        self.r[lo] = val as u8;
        self.r[lo + 1] = (val >> 8) as u8;
    }

    #[inline(never)]
    fn set_fault(&mut self, kind: FaultKind, detail: String) {
        let pc_byte = self.pc * 2;
        self.fault = Some(Fault { kind, pc_byte, detail: format!("{detail} at {pc_byte:#08x}") });
    }

    // ---------- IO Register Map (iom328p.h / iomxx0_1.h) ----------

    #[inline(never)]
    fn read_io(&mut self, addr: u16, host: &mut impl Host) -> u8 {
        // Hot path registers checked first (micros/millis/SREG/SP/Timer0).
        match addr {
            reg::SREG => return self.sreg,
            0x46 => {
                // TCNT0 on both ATmega328P and ATmega2560
                self.sync_one_timer(0);
                return (self.timers[0].tcnt & 0xFF) as u8;
            }
            reg::TIFR0 => {
                self.sync_one_timer(0);
                return self.timers[0].tifr;
            }
            reg::SPL => return (self.sp & 0xFF) as u8,
            reg::SPH => return (self.sp >> 8) as u8,
            reg::RAMPZ if self.spec.has_rampz => return self.rampz,
            reg::EIND if self.spec.has_eind => return self.eind,
            reg::GPIOR0 => return self.gpior[0],
            reg::GPIOR1 => return self.gpior[1],
            reg::GPIOR2 => return self.gpior[2],
            reg::SMCR => return self.smcr,
            reg::MCUSR => return self.mcusr,
            reg::MCUCR => return self.mcucr,
            reg::SPMCSR => return self.spmcsr,
            reg::PCIFR => return self.pcifr,
            reg::EIFR => return self.eifr,
            reg::EIMSK => return self.eimsk,
            reg::PCICR => return self.pcicr,
            reg::EICRA => return self.eicra,
            reg::EICRB if self.spec.has_eicrb => return self.eicrb,
            reg::PCMSK0 => return self.pcmsk[0],
            reg::PCMSK1 => return self.pcmsk[1],
            reg::PCMSK2 => return self.pcmsk[2],
            reg::EECR => { self.eeprom.sync(self.cycles); return self.eeprom.read_eecr(self.cycles); }
            reg::EEDR => return self.eeprom.eedr,
            reg::EEARL => return (self.eeprom.eear & 0xFF) as u8,
            reg::EEARH => return ((self.eeprom.eear >> 8) & 0xFF) as u8,
            reg::GTCCR => return self.gtccr,
            reg::SPCR => return self.spi.spcr,
            reg::SPSR => { self.spi.sync(self.cycles, self.prr_off(0, 2), host); return self.spi.read_spsr(); }
            reg::SPDR => { self.spi.sync(self.cycles, self.prr_off(0, 2), host); let v = self.spi.read_spdr(); self.recompute_irq_pending(); return v; }
            reg::ACSR => { self.update_analog_comp(self.cycles); return self.ac.acsr; }
            reg::WDTCSR => return self.wdt.wdtcsr,
            reg::CLKPR => return self.clkpr,
            reg::PRR0 => return self.prr0,
            reg::PRR1 if self.spec.has_prr1 => return self.prr1,
            reg::OSCCAL => return self.osccal,
            reg::ADCL => { self.adc.sync(self.spec, self.cycles, self.vcc, self.clk_shift(), self.prr_off(0, 0), host); return self.adc.read_adcl(); }
            reg::ADCH => { self.adc.sync(self.spec, self.cycles, self.vcc, self.clk_shift(), self.prr_off(0, 0), host); return self.adc.read_adch(); }
            reg::ADCSRA => { self.adc.sync(self.spec, self.cycles, self.vcc, self.clk_shift(), self.prr_off(0, 0), host); return self.adc.adcsra; }
            reg::ADCSRB => return self.adc.adcsrb,
            reg::ADMUX => return self.adc.admux,
            reg::DIDR0 => return self.adc.didr0,
            reg::DIDR1 => return self.ac.didr1,
            reg::DIDR2 if self.spec.has_didr2 => return self.adc.didr2,
            reg::ASSR => return self.assr,
            reg::TWBR => return self.twi.twbr,
            reg::TWSR => { self.twi.sync(self.cycles, self.prr_off(0, 7), host); return self.twi.twsr; }
            reg::TWAR => return self.twi.twar,
            reg::TWDR => { self.twi.sync(self.cycles, self.prr_off(0, 7), host); return self.twi.twdr; }
            reg::TWCR => { self.twi.sync(self.cycles, self.prr_off(0, 7), host); return self.twi.twcr; }
            reg::TWAMR => return self.twi.twamr,
            _ => {}
        }

        // Ports
        for (p, ps) in self.spec.ports.iter().enumerate() {
            if addr == ps.pin_addr {
                let out = (self.port_out[p] & !self.port_oc_mask[p]) | (self.port_oc_val[p] & self.port_oc_mask[p]);
                let pullup = if self.mcucr & 0x10 == 0 { out } else { 0 };
                let driven = self.port_ext_driven[p];
                let in_val = (self.port_ext_in[p] & driven) | (pullup & !driven);
                return ((out & self.port_ddr[p]) | (in_val & !self.port_ddr[p])) & ps.valid_mask;
            }
            if addr == ps.ddr_addr { return self.port_ddr[p]; }
            if addr == ps.port_addr { return self.port_out[p]; }
        }

        // Timers
        for (ti, ts) in self.spec.timers.iter().enumerate() {
            if addr == ts.tccra { return self.timers[ti].tccra; }
            if addr == ts.tccrb { return self.timers[ti].tccrb; }
            if ts.tccrc != 0 && addr == ts.tccrc { return self.timers[ti].tccrc; }
            if addr == ts.timsk { return self.timers[ti].timsk; }
            if addr == ts.tifr {
                self.sync_one_timer(ti);
                return self.timers[ti].tifr;
            }
            if addr == ts.tcnt {
                self.sync_one_timer(ti);
                if ts.is_16bit {
                    self.timers[ti].temp = (self.timers[ti].tcnt >> 8) as u8;
                }
                return (self.timers[ti].tcnt & 0xFF) as u8;
            }
            if ts.is_16bit && addr == ts.tcnt + 1 { return self.timers[ti].temp; }
            if ts.icr != 0 && addr == ts.icr {
                self.sync_one_timer(ti);
                self.timers[ti].temp = (self.timers[ti].icr >> 8) as u8;
                return (self.timers[ti].icr & 0xFF) as u8;
            }
            if ts.icr != 0 && addr == ts.icr + 1 { return self.timers[ti].temp; }
            if addr == ts.ocra {
                return (self.timers[ti].ocra_buf & 0xFF) as u8;
            }
            if ts.is_16bit && addr == ts.ocra + 1 { return (self.timers[ti].ocra_buf >> 8) as u8; }
            if addr == ts.ocrb { return (self.timers[ti].ocrb_buf & 0xFF) as u8; }
            if ts.is_16bit && addr == ts.ocrb + 1 { return (self.timers[ti].ocrb_buf >> 8) as u8; }
            if ts.has_c && addr == ts.ocrc { return (self.timers[ti].ocrc_buf & 0xFF) as u8; }
            if ts.has_c && addr == ts.ocrc + 1 { return (self.timers[ti].ocrc_buf >> 8) as u8; }
        }

        // USARTs
        for (ui, us) in self.spec.usarts.iter().enumerate() {
            if addr == us.ucsra {
                self.sync_one_usart(ui, host);
                return self.usarts[ui].read_ucsra();
            }
            if addr == us.ucsrb { return self.usarts[ui].ucsrb; }
            if addr == us.ucsrc { return self.usarts[ui].ucsrc; }
            if addr == us.ubrrl { return (self.usarts[ui].ubrr & 0xFF) as u8; }
            if addr == us.ubrrh { return ((self.usarts[ui].ubrr >> 8) & 0x0F) as u8; }
            if addr == us.udr {
                self.sync_one_usart(ui, host);
                let v = self.usarts[ui].read_udr();
                self.recompute_irq_pending();
                return v;
            }
        }
        0
    }

    #[inline(never)]
    fn write_io(&mut self, addr: u16, val: u8, host: &mut impl Host) {
        match addr {
            reg::SREG => {
                let was_i = self.sreg & FLAG_I != 0;
                self.sreg = val;
                self.mem[SREG_OFFSET] = val;
                if !was_i && val & FLAG_I != 0 && self.irq_pending {
                    self.irq_delay = true;
                }
                return;
            }
            reg::SPL => { self.sp = (self.sp & 0xFF00) | val as u16; self.mem[SPL_OFFSET] = val; return; }
            reg::SPH => {
                let hi_max = (self.spec.sram_end >> 8) as u8;
                let mask = if hi_max == 0 { 0 } else { (1u16 << (8 - hi_max.leading_zeros())) as u8 - 1 };
                let hi = val & mask;
                self.sp = (self.sp & 0x00FF) | ((hi as u16) << 8);
                self.mem[SPH_OFFSET] = hi;
                return;
            }
            reg::RAMPZ if self.spec.has_rampz => { self.rampz = val & 0x03; return; }
            reg::EIND if self.spec.has_eind => { self.eind = val & 0x01; return; }
            reg::GPIOR0 => { self.gpior[0] = val; return; }
            reg::GPIOR1 => { self.gpior[1] = val; return; }
            reg::GPIOR2 => { self.gpior[2] = val; return; }
            reg::SMCR => { self.smcr = val & 0x0F; return; }
            reg::MCUSR => { self.mcusr &= val; return; } // write 0 clears flag
            reg::MCUCR => {
                let old_pud = self.mcucr & 0x10;
                if val & 0x01 != 0 {
                    self.ivce_until = self.cycles + (4u64 << self.clk_shift());
                }
                if val & 0x20 != 0 && val & 0x40 != 0 {
                    self.bodse_until = self.cycles + (4u64 << self.clk_shift());
                }
                let ivsel = if self.cycles <= self.ivce_until { val & 0x02 } else { self.mcucr & 0x02 };
                self.mcucr = (val & 0xFC) | ivsel;
                if self.mcucr & 0x10 != old_pud {
                    for p in 0..self.spec.ports.len() {
                        self.emit_port_changes(p, 0xFF);
                    }
                }
                return;
            }
            reg::SPMCSR => {
                self.spmcsr = (self.spmcsr & 0x40) | (val & 0xBF); // RWWSB is read-only
                if val & 0x01 != 0 {
                    self.spm_armed_until = self.cycles + (4u64 << self.clk_shift());
                }
                self.recompute_irq_pending();
                return;
            }
            reg::PCIFR => { self.pcifr &= !val; self.recompute_irq_pending(); return; }
            reg::EIFR => { self.eifr &= !val; self.recompute_irq_pending(); return; }
            reg::EIMSK => { self.eimsk = val & self.spec.int_mask; self.recompute_irq_pending(); return; }
            reg::PCICR => { self.pcicr = val & 0x07; self.recompute_irq_pending(); return; }
            reg::EICRA => { self.eicra = val; self.recompute_irq_pending(); return; }
            reg::EICRB if self.spec.has_eicrb => { self.eicrb = val; self.recompute_irq_pending(); return; }
            reg::PCMSK0 => { self.pcmsk[0] = val; return; }
            reg::PCMSK1 => { self.pcmsk[1] = val; return; }
            reg::PCMSK2 => { self.pcmsk[2] = val; return; }
            reg::EECR => {
                self.eeprom.sync(self.cycles);
                let stall = self.eeprom.write_eecr(val, self.cycles, self.clk_shift());
                self.cycles = self.cycles.saturating_add(stall);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            reg::EEDR => { self.eeprom.eedr = val; return; }
            reg::EEARL => { self.eeprom.eear = ((self.eeprom.eear & 0xFF00) | val as u16) & self.spec.eear_mask; return; }
            reg::EEARH => { self.eeprom.eear = ((self.eeprom.eear & 0x00FF) | ((val as u16) << 8)) & self.spec.eear_mask; return; }
            reg::GTCCR => {
                self.sync_all_timers();
                let tsm = val & 0x80 != 0;
                if val & 0x01 != 0 {
                    self.prescaler_sync_base = self.cycles;
                }
                if val & 0x02 != 0 {
                    self.prescaler_asy_base = self.cycles;
                }
                self.gtccr = if tsm { val & 0x83 } else { 0 };
                self.recompute_all_timers();
                self.recompute_next_event();
                return;
            }
            reg::SPCR => {
                let prev_mstr = self.spi.is_master();
                self.spi.spcr = val;
                if !prev_mstr && self.spi.is_master() {
                    let (p, b) = self.spec.spi_ss;
                    if self.port_ddr[p as usize] & (1 << b) == 0 && !self.read_pin_bit(p as usize, b) {
                        self.spi.ss_mode_fault();
                    }
                }
                self.recompute_irq_pending();
                return;
            }
            reg::SPSR => { self.spi.spsr = (self.spi.spsr & !1) | (val & 1); return; }
            reg::SPDR => {
                self.spi.sync(self.cycles, self.prr_off(0, 2), host);
                self.spi.write_spdr(val, self.cycles, self.clk_shift(), self.prr_off(0, 2));
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            reg::ACSR => {
                let clear_aci = val & 0x10 != 0;
                self.ac.acsr = (self.ac.acsr & 0x30) | (val & 0xCF);
                if clear_aci { self.ac.acsr &= !0x10; }
                self.update_analog_comp(self.cycles);
                self.recompute_irq_pending();
                return;
            }
            reg::WDTCSR => {
                self.wdt.write(val, self.cycles, self.clk_shift(), self.mcusr & 0x08 != 0);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            reg::CLKPR => {
                if val & 0x80 != 0 {
                    self.clkpce_until = self.cycles + (4u64 << self.clk_shift());
                    self.clkpr |= 0x80;
                } else if self.cycles <= self.clkpce_until {
                    self.sync_all_timers();
                    self.clkpr = val & 0x0F;
                    self.clkpce_until = 0;
                    self.recompute_all_timers();
                    self.recompute_next_event();
                }
                return;
            }
            reg::PRR0 => { self.sync_all_timers(); self.prr0 = val; self.recompute_all_timers(); self.recompute_next_event(); return; }
            reg::PRR1 if self.spec.has_prr1 => { self.sync_all_timers(); self.prr1 = val; self.recompute_all_timers(); self.recompute_next_event(); return; }
            reg::OSCCAL => { self.osccal = val; return; }
            reg::ADCSRA => {
                self.adc.sync(self.spec, self.cycles, self.vcc, self.clk_shift(), self.prr_off(0, 0), host);
                self.adc.write_adcsra(self.spec, val, self.cycles, self.clk_shift(), self.prr_off(0, 0));
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            reg::ADCSRB => { self.adc.adcsrb = val; return; }
            reg::ADMUX => { self.adc.admux = val; return; }
            reg::DIDR0 => { self.adc.didr0 = val; return; }
            reg::DIDR1 => { self.ac.didr1 = val; return; }
            reg::DIDR2 if self.spec.has_didr2 => { self.adc.didr2 = val; return; }
            reg::ASSR => {
                self.sync_all_timers();
                self.assr = val & 0x60;
                self.recompute_all_timers();
                self.recompute_next_event();
                return;
            }
            reg::TWBR => { self.twi.twbr = val; return; }
            reg::TWSR => { self.twi.twsr = (self.twi.twsr & 0xF8) | (val & 0x03); return; }
            reg::TWAR => { self.twi.twar = val; return; }
            reg::TWDR => { self.twi.write_twdr(val); return; }
            reg::TWCR => {
                self.twi.write_twcr(val, self.cycles, self.clk_shift(), self.prr_off(0, 7), host);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            reg::TWAMR => { self.twi.twamr = val & 0xFE; return; }
            _ => {}
        }

        // Ports
        for (p, ps) in self.spec.ports.iter().enumerate() {
            if addr == ps.pin_addr {
                let toggle = val & ps.valid_mask;
                if toggle != 0 {
                    self.port_out[p] ^= toggle;
                    self.emit_port_changes(p, toggle);
                    self.refresh_pin_feedback(p, toggle);
                }
                return;
            }
            if addr == ps.ddr_addr {
                let nv = val & ps.valid_mask;
                let diff = self.port_ddr[p] ^ nv;
                if diff != 0 {
                    self.port_ddr[p] = nv;
                    self.emit_port_changes(p, diff);
                    self.refresh_pin_feedback(p, diff);
                }
                return;
            }
            if addr == ps.port_addr {
                let nv = val & ps.valid_mask;
                let diff = self.port_out[p] ^ nv;
                if diff != 0 {
                    self.port_out[p] = nv;
                    self.emit_port_changes(p, diff);
                    self.refresh_pin_feedback(p, diff);
                }
                return;
            }
        }

        // Timers
        for (ti, ts) in self.spec.timers.iter().enumerate() {
            if addr == ts.tccra {
                self.sync_one_timer(ti);
                self.timers[ti].tccra = val;
                let mut oc_buf = std::mem::take(&mut self.oc_scratch);
                self.timers[ti].refresh_com_pins(ts, &mut oc_buf);
                self.apply_oc_changes(&oc_buf);
                oc_buf.clear();
                self.oc_scratch = oc_buf;
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if addr == ts.tccrb {
                self.sync_one_timer(ti);
                self.timers[ti].tccrb = val;
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.tccrc != 0 && addr == ts.tccrc {
                self.sync_one_timer(ti);
                let mut oc_buf = std::mem::take(&mut self.oc_scratch);
                if val & 0x80 != 0 { self.timers[ti].force_compare(ts, 0, &mut oc_buf); }
                if val & 0x40 != 0 { self.timers[ti].force_compare(ts, 1, &mut oc_buf); }
                if ts.has_c && val & 0x20 != 0 { self.timers[ti].force_compare(ts, 2, &mut oc_buf); }
                self.apply_oc_changes(&oc_buf);
                oc_buf.clear();
                self.oc_scratch = oc_buf;
                return;
            }
            if addr == ts.timsk {
                self.sync_one_timer(ti);
                self.timers[ti].timsk = val & 0x2F;
                self.recompute_one_timer(ti);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            if addr == ts.tifr {
                self.sync_one_timer(ti);
                self.timers[ti].tifr &= !val;
                self.recompute_irq_pending();
                return;
            }
            if addr == ts.tcnt {
                self.sync_one_timer(ti);
                self.timers[ti].tcnt = if ts.is_16bit {
                    ((self.timers[ti].temp as u16) << 8) | val as u16
                } else {
                    val as u16
                };
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.is_16bit && addr == ts.tcnt + 1 { self.timers[ti].temp = val; return; }
            if ts.icr != 0 && addr == ts.icr {
                self.sync_one_timer(ti);
                self.timers[ti].icr = ((self.timers[ti].temp as u16) << 8) | val as u16;
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.icr != 0 && addr == ts.icr + 1 { self.timers[ti].temp = val; return; }
            if addr == ts.ocra {
                self.sync_one_timer(ti);
                let v = if ts.is_16bit { ((self.timers[ti].temp as u16) << 8) | val as u16 } else { val as u16 };
                self.timers[ti].write_ocr(ts, 0, v);
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.is_16bit && addr == ts.ocra + 1 { self.timers[ti].temp = val; return; }
            if addr == ts.ocrb {
                self.sync_one_timer(ti);
                let v = if ts.is_16bit { ((self.timers[ti].temp as u16) << 8) | val as u16 } else { val as u16 };
                self.timers[ti].write_ocr(ts, 1, v);
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.is_16bit && addr == ts.ocrb + 1 { self.timers[ti].temp = val; return; }
            if ts.has_c && addr == ts.ocrc {
                self.sync_one_timer(ti);
                let v = ((self.timers[ti].temp as u16) << 8) | val as u16;
                self.timers[ti].write_ocr(ts, 2, v);
                self.recompute_one_timer(ti);
                self.recompute_next_event();
                return;
            }
            if ts.has_c && addr == ts.ocrc + 1 { self.timers[ti].temp = val; return; }
        }

        // USARTs
        for (ui, us) in self.spec.usarts.iter().enumerate() {
            if addr == us.ucsra {
                self.sync_one_usart(ui, host);
                self.usarts[ui].write_ucsra(val);
                self.recompute_irq_pending();
                return;
            }
            if addr == us.ucsrb {
                self.sync_one_usart(ui, host);
                self.usarts[ui].write_ucsrb(val);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
            if addr == us.ucsrc { self.usarts[ui].ucsrc = val; return; }
            if addr == us.ubrrl { self.usarts[ui].ubrr = (self.usarts[ui].ubrr & 0x0F00) | val as u16; return; }
            if addr == us.ubrrh { self.usarts[ui].ubrr = (self.usarts[ui].ubrr & 0x00FF) | (((val & 0x0F) as u16) << 8); return; }
            if addr == us.udr {
                self.sync_one_usart(ui, host);
                let prr = self.prr_off(us.prr_idx, us.prr_bit);
                self.usarts[ui].write_udr(val, self.cycles, self.clk_shift(), prr);
                self.recompute_irq_pending();
                self.recompute_next_event();
                return;
            }
        }
    }

    fn refresh_pin_feedback(&mut self, p: usize, mask: u8) {
        // Software-driven output toggling on INTn/PCINTn pins also triggers interrupts on AVR hardware!
        let mut bits = mask;
        while bits != 0 {
            let b = bits.trailing_zeros() as u8;
            bits &= bits - 1;
            let high = self.read_pin_bit(p, b);
            for (idx, &(ip, ib)) in self.spec.int_pins.iter().enumerate() {
                if ip == p as u8 && ib == b {
                    let prev = (self.int_last_levels >> idx) & 1 != 0;
                    if high { self.int_last_levels |= 1 << idx; } else { self.int_last_levels &= !(1 << idx); }
                    if prev != high {
                        let isc = if idx < 4 { (self.eicra >> (idx * 2)) & 3 } else { (self.eicrb >> ((idx - 4) * 2)) & 3 };
                        if matches!((isc, high), (1, _) | (2, false) | (3, true)) {
                            self.eifr |= 1 << idx;
                        }
                    }
                }
            }
            for (idx, &(pp, pb)) in self.spec.pcint_pins.iter().enumerate() {
                if pp == p as u8 && pb == b {
                    let prev = (self.pcint_last_levels >> idx) & 1 != 0;
                    if high { self.pcint_last_levels |= 1 << idx; } else { self.pcint_last_levels &= !(1 << idx); }
                    if prev != high && (self.pcmsk[idx / 8] >> (idx % 8)) & 1 != 0 {
                        self.pcifr |= 1 << (idx / 8);
                    }
                }
            }
        }
        self.recompute_irq_pending();
    }

    fn sync_one_timer(&mut self, ti: usize) {
        let ts = &self.spec.timers[ti];
        let prr = self.prr_off(ts.prr_idx, ts.prr_bit);
        let clk_shift = self.clk_shift();
        let t2_async = self.assr & 0x20 != 0;
        let tsm_halted = self.gtccr & 0x80 != 0;
        let base = if ts.is_async { self.prescaler_asy_base } else { self.prescaler_sync_base };
        let mut oc_buf = std::mem::take(&mut self.oc_scratch);
        self.timers[ti].sync(ts, self.cycles, prr, clk_shift, t2_async, tsm_halted, base, &mut oc_buf);
        self.apply_oc_changes(&oc_buf);
        oc_buf.clear();
        self.oc_scratch = oc_buf;
    }

    fn recompute_one_timer(&mut self, ti: usize) {
        let ts = &self.spec.timers[ti];
        let prr = self.prr_off(ts.prr_idx, ts.prr_bit);
        let base = if ts.is_async { self.prescaler_asy_base } else { self.prescaler_sync_base };
        self.timers[ti].recompute_due(ts, prr, self.clk_shift(), self.assr & 0x20 != 0, self.gtccr & 0x80 != 0, base);
    }

    fn sync_all_timers(&mut self) {
        for ti in 0..self.spec.timers.len() { self.sync_one_timer(ti); }
    }

    fn recompute_all_timers(&mut self) {
        for ti in 0..self.spec.timers.len() { self.recompute_one_timer(ti); }
    }

    fn sync_one_usart(&mut self, ui: usize, host: &mut impl Host) {
        let us = &self.spec.usarts[ui];
        let prr = self.prr_off(us.prr_idx, us.prr_bit);
        let clk_shift = self.clk_shift();
        let cycles = self.cycles;
        let tx_out = &mut self.usart_tx_buf;
        self.usarts[ui].sync(us.id, cycles, CLOCK_HZ, clk_shift, prr, |ev| {
            host.usart_tx(ev);
            tx_out.push(ev);
        });
    }

    // ---------- LPM / ELPM / SPM ----------

    fn read_program_byte(&self, byte_addr: usize) -> u8 {
        if self.spmcsr & 0x21 == 0x21 {
            // SIGRD + SPMEN: read device signature bytes.
            return match byte_addr {
                0 => self.spec.signature[0],
                2 => self.spec.signature[1],
                4 => self.spec.signature[2],
                _ => 0,
            };
        }
        if self.spmcsr & 0x09 == 0x09 {
            // BLBSET + SPMEN: lock and fuse bytes.
            return match byte_addr {
                0 => self.fuses.low,
                1 => self.lock_bits,
                2 => self.fuses.ext,
                3 => self.fuses.high,
                _ => 0xFF,
            };
        }
        if self.spmcsr & 0x40 != 0 && byte_addr < self.spec.rww_end_byte() {
            return 0xFF; // RWW busy
        }
        self.flash.get(byte_addr).copied().unwrap_or(0xFF)
    }

    #[inline(never)]
    fn exec_spm(&mut self, inc: bool) {
        if self.cycles > self.spm_armed_until {
            return;
        }
        self.spm_armed_until = 0;
        let z = self.read_pair(30) as usize;
        let full_byte = if self.spec.has_rampz {
            ((self.rampz as usize) << 16) | z
        } else {
            z
        };
        let ps = self.spec.page_bytes;
        let page = (full_byte / ps) % (self.spec.flash_bytes / ps);
        let cmd = self.spmcsr & 0x1F;
        if cmd & 0x10 != 0 {
            // RWWSRE: re-enable RWW section
            self.spmcsr &= !0x40;
        } else if cmd & 0x02 != 0 {
            // PGERS: erase flash page (4.5 ms @ 16 MHz)
            self.spm_pending_op = 1;
            self.spm_pending_page = page;
            self.spm_op_due = self.cycles + 72_000;
            if full_byte < self.spec.rww_end_byte() {
                self.spmcsr |= 0x40; // RWWSB
            }
            self.recompute_next_event();
        } else if cmd & 0x04 != 0 {
            // PGWRT: write temporary buffer to page (4.5 ms @ 16 MHz)
            self.spm_pending_op = 2;
            self.spm_pending_page = page;
            self.spm_op_due = self.cycles + 72_000;
            if full_byte < self.spec.rww_end_byte() {
                self.spmcsr |= 0x40;
            }
            self.recompute_next_event();
        } else if cmd & 0x01 != 0 {
            // SPMEN: fill temporary page buffer with R1:R0
            let off = (z & (ps - 1)) & !1;
            self.temp_page[off] = self.r[0];
            self.temp_page[off + 1] = self.r[1];
            self.spmcsr &= !0x01;
        }
        if inc {
            let nz = z.wrapping_add(2) as u16;
            self.write_pair(30, nz);
        }
    }

    // ---------- Arithmetic flag helpers ----------

    #[inline(always)]
    fn add_flags(&mut self, a: u8, b: u8, c_in: u8) -> u8 {
        let sum = a as u16 + b as u16 + c_in as u16;
        let res = sum as u8;
        let h = ((a & b) | (b & !res) | (!res & a)) & 0x08 != 0;
        let v = ((a & b & !res) | (!a & !b & res)) & 0x80 != 0;
        let n = res & 0x80 != 0;
        let c = sum > 0xFF;
        let z = res == 0;
        let s = n ^ v;
        (self.sreg & (FLAG_I | FLAG_T))
            | (if h { FLAG_H } else { 0 })
            | (if s { FLAG_S } else { 0 })
            | (if v { FLAG_V } else { 0 })
            | (if n { FLAG_N } else { 0 })
            | (if z { FLAG_Z } else { 0 })
            | (if c { FLAG_C } else { 0 })
    }

    #[inline(always)]
    fn sub_flags(&mut self, a: u8, b: u8, c_in: u8, prev_z: bool) -> u8 {
        let res = a.wrapping_sub(b).wrapping_sub(c_in);
        let h = ((!a & b) | (b & res) | (res & !a)) & 0x08 != 0;
        let v = ((a & !b & !res) | (!a & b & res)) & 0x80 != 0;
        let n = res & 0x80 != 0;
        let c = (a as u16) < (b as u16 + c_in as u16);
        let z = if prev_z { res == 0 && (self.sreg & FLAG_Z != 0) } else { res == 0 };
        let s = n ^ v;
        (self.sreg & (FLAG_I | FLAG_T))
            | (if h { FLAG_H } else { 0 })
            | (if s { FLAG_S } else { 0 })
            | (if v { FLAG_V } else { 0 })
            | (if n { FLAG_N } else { 0 })
            | (if z { FLAG_Z } else { 0 })
            | (if c { FLAG_C } else { 0 })
    }

    #[inline(always)]
    fn logic_flags(&mut self, res: u8) {
        let n = res & 0x80 != 0;
        let z = res == 0;
        self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C))
            | (if n { FLAG_N | FLAG_S } else { 0 })
            | (if z { FLAG_Z } else { 0 });
    }

    // ---------- Single instruction execution ----------

    #[inline(always)]
    fn exec_one(&mut self, host: &mut impl Host) -> bool {
        let pc = self.pc as usize;
        if pc >= self.decoded.len() {
            self.set_fault(FaultKind::PcOutOfBounds, format!("PC {pc:#x} past flash"));
            return false;
        }
        let insn = self.decoded[pc];
        self.pc += 1;
        self.instructions += 1;
        let clk_shift = self.clk_shift();
        let mut cyc = 1u64;

        match insn.op {
            Op::Nop => {}
            Op::Illegal => {
                let b = pc * 2;
                let w = u16::from_le_bytes([self.flash[b], self.flash[b + 1]]);
                self.pc = pc as u32;
                self.set_fault(FaultKind::IllegalOpcode, format!("Illegal opcode {w:#06x}"));
                return false;
            }
            Op::Add => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                self.sreg = self.add_flags(a, b, 0);
                self.r[insn.rd as usize] = a.wrapping_add(b);
            }
            Op::Adc => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                let c = self.sreg & FLAG_C;
                self.sreg = self.add_flags(a, b, c);
                self.r[insn.rd as usize] = a.wrapping_add(b).wrapping_add(c);
            }
            Op::Sub => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                self.sreg = self.sub_flags(a, b, 0, false);
                self.r[insn.rd as usize] = a.wrapping_sub(b);
            }
            Op::Sbc => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                let c = self.sreg & FLAG_C;
                self.sreg = self.sub_flags(a, b, c, true);
                self.r[insn.rd as usize] = a.wrapping_sub(b).wrapping_sub(c);
            }
            Op::Cp => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                self.sreg = self.sub_flags(a, b, 0, false);
            }
            Op::Cpc => {
                let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]);
                let c = self.sreg & FLAG_C;
                self.sreg = self.sub_flags(a, b, c, true);
            }
            Op::And => {
                let v = self.r[insn.rd as usize] & self.r[insn.rr as usize];
                self.r[insn.rd as usize] = v;
                self.logic_flags(v);
            }
            Op::Or => {
                let v = self.r[insn.rd as usize] | self.r[insn.rr as usize];
                self.r[insn.rd as usize] = v;
                self.logic_flags(v);
            }
            Op::Eor => {
                let v = self.r[insn.rd as usize] ^ self.r[insn.rr as usize];
                self.r[insn.rd as usize] = v;
                self.logic_flags(v);
            }
            Op::Mov => {
                self.r[insn.rd as usize] = self.r[insn.rr as usize];
            }
            Op::Movw => {
                let d = insn.rd as usize;
                let s = insn.rr as usize;
                self.r[d] = self.r[s];
                self.r[d + 1] = self.r[s + 1];
            }
            Op::Ldi => {
                self.r[insn.rd as usize] = insn.imm as u8;
            }
            Op::Subi => {
                let a = self.r[insn.rd as usize];
                let k = insn.imm as u8;
                self.sreg = self.sub_flags(a, k, 0, false);
                self.r[insn.rd as usize] = a.wrapping_sub(k);
            }
            Op::Sbci => {
                let a = self.r[insn.rd as usize];
                let k = insn.imm as u8;
                let c = self.sreg & FLAG_C;
                self.sreg = self.sub_flags(a, k, c, true);
                self.r[insn.rd as usize] = a.wrapping_sub(k).wrapping_sub(c);
            }
            Op::Cpi => {
                let a = self.r[insn.rd as usize];
                let k = insn.imm as u8;
                self.sreg = self.sub_flags(a, k, 0, false);
            }
            Op::Andi => {
                let v = self.r[insn.rd as usize] & (insn.imm as u8);
                self.r[insn.rd as usize] = v;
                self.logic_flags(v);
            }
            Op::Ori => {
                let v = self.r[insn.rd as usize] | (insn.imm as u8);
                self.r[insn.rd as usize] = v;
                self.logic_flags(v);
            }
            Op::Adiw => {
                let d = insn.rd as usize;
                let a = self.read_pair(d);
                let k = insn.imm as u16;
                let res = a.wrapping_add(k);
                self.write_pair(d, res);
                let v = (!a & res) & 0x8000 != 0;
                let c = (!res & a) & 0x8000 != 0;
                let n = res & 0x8000 != 0;
                let z = res == 0;
                let s = n ^ v;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Sbiw => {
                let d = insn.rd as usize;
                let a = self.read_pair(d);
                let k = insn.imm as u16;
                let res = a.wrapping_sub(k);
                self.write_pair(d, res);
                let v = (a & !res) & 0x8000 != 0;
                let c = (res & !a) & 0x8000 != 0;
                let n = res & 0x8000 != 0;
                let z = res == 0;
                let s = n ^ v;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Com => {
                let v = !self.r[insn.rd as usize];
                self.r[insn.rd as usize] = v;
                let n = v & 0x80 != 0;
                let z = v == 0;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | FLAG_C
                    | (if n { FLAG_N | FLAG_S } else { 0 })
                    | (if z { FLAG_Z } else { 0 });
            }
            Op::Neg => {
                let a = self.r[insn.rd as usize];
                let res = 0u8.wrapping_sub(a);
                self.r[insn.rd as usize] = res;
                let h = (res | a) & 0x08 != 0;
                let v = res == 0x80;
                let n = res & 0x80 != 0;
                let z = res == 0;
                let c = res != 0;
                let s = n ^ v;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T))
                    | (if h { FLAG_H } else { 0 })
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
            }
            Op::Swap => {
                let v = self.r[insn.rd as usize];
                self.r[insn.rd as usize] = (v >> 4) | (v << 4);
            }
            Op::Inc => {
                let res = self.r[insn.rd as usize].wrapping_add(1);
                self.r[insn.rd as usize] = res;
                let v = res == 0x80;
                let n = res & 0x80 != 0;
                let z = res == 0;
                let s = n ^ v;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 });
            }
            Op::Dec => {
                let res = self.r[insn.rd as usize].wrapping_sub(1);
                self.r[insn.rd as usize] = res;
                let v = res == 0x7F;
                let n = res & 0x80 != 0;
                let z = res == 0;
                let s = n ^ v;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 });
            }
            Op::Asr => {
                let a = self.r[insn.rd as usize];
                let res = ((a as i8) >> 1) as u8;
                self.r[insn.rd as usize] = res;
                let c = a & 1 != 0;
                let n = res & 0x80 != 0;
                let v = n ^ c;
                let s = n ^ v;
                let z = res == 0;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
            }
            Op::Lsr => {
                let a = self.r[insn.rd as usize];
                let res = a >> 1;
                self.r[insn.rd as usize] = res;
                let c = a & 1 != 0;
                let v = c; // N is always 0, so V = N ^ C = C
                let s = v;
                let z = res == 0;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
            }
            Op::Ror => {
                let a = self.r[insn.rd as usize];
                let c_in = self.sreg & FLAG_C;
                let res = (a >> 1) | (c_in << 7);
                self.r[insn.rd as usize] = res;
                let c = a & 1 != 0;
                let n = res & 0x80 != 0;
                let v = n ^ c;
                let s = n ^ v;
                let z = res == 0;
                self.sreg = (self.sreg & (FLAG_I | FLAG_T | FLAG_H))
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
            }
            Op::Mul => {
                let prod = (self.r[insn.rd as usize] as u16) * (self.r[insn.rr as usize] as u16);
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if prod & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Muls => {
                let prod = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i8 as i16)) as u16;
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if prod & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Mulsu => {
                let prod = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i16)) as u16;
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if prod & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Fmul => {
                let raw = (self.r[insn.rd as usize] as u16) * (self.r[insn.rr as usize] as u16);
                let prod = raw << 1;
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Fmuls => {
                let raw = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i8 as i16)) as u16;
                let prod = raw << 1;
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Fmulsu => {
                let raw = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i16)) as u16;
                let prod = raw << 1;
                self.write_pair(0, prod);
                self.sreg = (self.sreg & !(FLAG_Z | FLAG_C))
                    | (if prod == 0 { FLAG_Z } else { 0 })
                    | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                cyc = 2;
            }
            Op::Rjmp => {
                self.pc = insn.imm;
                cyc = 2;
            }
            Op::Rcall => {
                let ret = self.pc;
                if !self.push_pc(ret) { return false; }
                self.pc = insn.imm;
                cyc = if self.spec.pc_bytes == 3 { 4 } else { 3 };
            }
            Op::Jmp => {
                self.pc = insn.imm;
                cyc = 3;
            }
            Op::Call => {
                let ret = self.pc + 1;
                if !self.push_pc(ret) { return false; }
                self.pc = insn.imm;
                cyc = if self.spec.pc_bytes == 3 { 5 } else { 4 };
            }
            Op::Ijmp => {
                self.pc = self.read_pair(30) as u32;
                cyc = 2;
            }
            Op::Icall => {
                let ret = self.pc;
                if !self.push_pc(ret) { return false; }
                self.pc = self.read_pair(30) as u32;
                cyc = if self.spec.pc_bytes == 3 { 4 } else { 3 };
            }
            Op::Eijmp => {
                self.pc = ((self.eind as u32) << 16) | self.read_pair(30) as u32;
                cyc = 2;
            }
            Op::Eicall => {
                let ret = self.pc;
                if !self.push_pc(ret) { return false; }
                self.pc = ((self.eind as u32) << 16) | self.read_pair(30) as u32;
                cyc = 4;
            }
            Op::Ret => {
                let Some(dest) = self.pop_pc() else { return false };
                self.pc = dest;
                cyc = if self.spec.pc_bytes == 3 { 5 } else { 4 };
            }
            Op::Reti => {
                let Some(dest) = self.pop_pc() else { return false };
                self.pc = dest;
                self.sreg |= FLAG_I;
                self.mem[SREG_OFFSET] = self.sreg;
                self.irq_delay = true;
                cyc = if self.spec.pc_bytes == 3 { 5 } else { 4 };
            }
            Op::Brbs => {
                if (self.sreg >> insn.rd) & 1 != 0 {
                    self.pc = insn.imm;
                    cyc = 2;
                }
            }
            Op::Brbc => {
                if (self.sreg >> insn.rd) & 1 == 0 {
                    self.pc = insn.imm;
                    cyc = 2;
                }
            }
            Op::Cpse => {
                if self.r[insn.rd as usize] == self.r[insn.rr as usize] {
                    let skip_w = if self.decoded.get(self.pc as usize).map_or(false, |d| d.is_32bit != 0) { 2 } else { 1 };
                    self.pc += skip_w as u32;
                    cyc = 1 + skip_w as u64;
                }
            }
            Op::Sbrc => {
                if (self.r[insn.rd as usize] >> insn.rr) & 1 == 0 {
                    let skip_w = if self.decoded.get(self.pc as usize).map_or(false, |d| d.is_32bit != 0) { 2 } else { 1 };
                    self.pc += skip_w as u32;
                    cyc = 1 + skip_w as u64;
                }
            }
            Op::Sbrs => {
                if (self.r[insn.rd as usize] >> insn.rr) & 1 != 0 {
                    let skip_w = if self.decoded.get(self.pc as usize).map_or(false, |d| d.is_32bit != 0) { 2 } else { 1 };
                    self.pc += skip_w as u32;
                    cyc = 1 + skip_w as u64;
                }
            }
            Op::Sbic => {
                let v = self.read_io(0x20 + insn.rd as u16, host);
                if (v >> insn.rr) & 1 == 0 {
                    let skip_w = if self.decoded.get(self.pc as usize).map_or(false, |d| d.is_32bit != 0) { 2 } else { 1 };
                    self.pc += skip_w as u32;
                    cyc = 1 + skip_w as u64;
                }
            }
            Op::Sbis => {
                let v = self.read_io(0x20 + insn.rd as u16, host);
                if (v >> insn.rr) & 1 != 0 {
                    let skip_w = if self.decoded.get(self.pc as usize).map_or(false, |d| d.is_32bit != 0) { 2 } else { 1 };
                    self.pc += skip_w as u32;
                    cyc = 1 + skip_w as u64;
                }
            }
            Op::Bset => {
                let was_i = self.sreg & FLAG_I != 0;
                self.sreg |= 1 << insn.rd;
                self.mem[SREG_OFFSET] = self.sreg;
                if insn.rd == 7 && !was_i && self.irq_pending {
                    self.irq_delay = true;
                }
            }
            Op::Bclr => {
                self.sreg &= !(1 << insn.rd);
                self.mem[SREG_OFFSET] = self.sreg;
            }
            Op::Bst => {
                let bit = (self.r[insn.rd as usize] >> insn.rr) & 1;
                if bit != 0 { self.sreg |= FLAG_T; } else { self.sreg &= !FLAG_T; }
            }
            Op::Bld => {
                let mask = 1u8 << insn.rr;
                if self.sreg & FLAG_T != 0 {
                    self.r[insn.rd as usize] |= mask;
                } else {
                    self.r[insn.rd as usize] &= !mask;
                }
            }
            Op::Sbi => {
                let addr = 0x20 + insn.rd as u16;
                // PINx toggle and write-1-to-clear flag registers operate on the single bit only.
                let bit_only = self.spec.ports.iter().any(|p| p.pin_addr == addr)
                    || matches!(addr, reg::TIFR0..=reg::EIFR);
                let nv = if bit_only { 1u8 << insn.rr } else { self.read_io(addr, host) | (1u8 << insn.rr) };
                self.write_io(addr, nv, host);
                cyc = 2;
            }
            Op::Cbi => {
                let addr = 0x20 + insn.rd as u16;
                let bit_only = self.spec.ports.iter().any(|p| p.pin_addr == addr)
                    || matches!(addr, reg::TIFR0..=reg::EIFR);
                if !bit_only {
                    let nv = self.read_io(addr, host) & !(1u8 << insn.rr);
                    self.write_io(addr, nv, host);
                }
                cyc = 2;
            }
            Op::In => {
                let io = insn.imm as u16;
                let v = if io == 0x3F { self.sreg } else { self.read_io(0x20 + io, host) };
                self.r[insn.rd as usize] = v;
            }
            Op::Out => {
                let io = insn.imm as u16;
                let val = self.r[insn.rd as usize];
                if io == 0x3F {
                    let was_i = self.sreg & FLAG_I != 0;
                    self.sreg = val;
                    self.mem[SREG_OFFSET] = val;
                    if !was_i && val & FLAG_I != 0 && self.irq_pending {
                        self.irq_delay = true;
                    }
                } else {
                    self.write_io(0x20 + io, val, host);
                }
            }
            Op::Push => {
                if !self.push_byte(self.r[insn.rd as usize]) { return false; }
                cyc = 2;
            }
            Op::Pop => {
                let Some(v) = self.pop_byte() else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::Lds => {
                self.pc += 1;
                let Some(v) = self.read_mem(insn.imm as u16, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::Sts => {
                self.pc += 1;
                if !self.write_mem(insn.imm as u16, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::LdX => {
                let addr = self.read_pair(26);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdXInc => {
                let addr = self.read_pair(26);
                self.write_pair(26, addr.wrapping_add(1));
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdXDec => {
                let addr = self.read_pair(26).wrapping_sub(1);
                self.write_pair(26, addr);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdY => {
                let addr = self.read_pair(28).wrapping_add(insn.imm as u16);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdYInc => {
                let addr = self.read_pair(28);
                self.write_pair(28, addr.wrapping_add(1));
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdYDec => {
                let addr = self.read_pair(28).wrapping_sub(1);
                self.write_pair(28, addr);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdZ => {
                let addr = self.read_pair(30).wrapping_add(insn.imm as u16);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdZInc => {
                let addr = self.read_pair(30);
                self.write_pair(30, addr.wrapping_add(1));
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::LdZDec => {
                let addr = self.read_pair(30).wrapping_sub(1);
                self.write_pair(30, addr);
                let Some(v) = self.read_mem(addr, host) else { return false };
                self.r[insn.rd as usize] = v;
                cyc = 2;
            }
            Op::StX => {
                let addr = self.read_pair(26);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StXInc => {
                let addr = self.read_pair(26);
                self.write_pair(26, addr.wrapping_add(1));
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StXDec => {
                let addr = self.read_pair(26).wrapping_sub(1);
                self.write_pair(26, addr);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StY => {
                let addr = self.read_pair(28).wrapping_add(insn.imm as u16);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StYInc => {
                let addr = self.read_pair(28);
                self.write_pair(28, addr.wrapping_add(1));
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StYDec => {
                let addr = self.read_pair(28).wrapping_sub(1);
                self.write_pair(28, addr);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StZ => {
                let addr = self.read_pair(30).wrapping_add(insn.imm as u16);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StZInc => {
                let addr = self.read_pair(30);
                self.write_pair(30, addr.wrapping_add(1));
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::StZDec => {
                let addr = self.read_pair(30).wrapping_sub(1);
                self.write_pair(30, addr);
                if !self.write_mem(addr, self.r[insn.rd as usize], host) { return false; }
                cyc = 2;
            }
            Op::Lpm0 => {
                let z = self.read_pair(30) as usize;
                self.r[0] = self.read_program_byte(z);
                cyc = 3;
            }
            Op::LpmRd => {
                let z = self.read_pair(30) as usize;
                self.r[insn.rd as usize] = self.read_program_byte(z);
                cyc = 3;
            }
            Op::LpmRdInc => {
                let z = self.read_pair(30) as usize;
                self.r[insn.rd as usize] = self.read_program_byte(z);
                self.write_pair(30, (z as u16).wrapping_add(1));
                cyc = 3;
            }
            Op::Elpm0 => {
                let full = ((self.rampz as usize) << 16) | self.read_pair(30) as usize;
                self.r[0] = self.read_program_byte(full);
                cyc = 3;
            }
            Op::ElpmRd => {
                let full = ((self.rampz as usize) << 16) | self.read_pair(30) as usize;
                self.r[insn.rd as usize] = self.read_program_byte(full);
                cyc = 3;
            }
            Op::ElpmRdInc => {
                let full = ((self.rampz as usize) << 16) | self.read_pair(30) as usize;
                self.r[insn.rd as usize] = self.read_program_byte(full);
                let next = full.wrapping_add(1);
                self.write_pair(30, next as u16);
                self.rampz = ((next >> 16) & 0x03) as u8;
                cyc = 3;
            }
            Op::Spm => { self.exec_spm(false); }
            Op::SpmInc => { self.exec_spm(true); }
            Op::Sleep => {
                if self.smcr & 1 != 0 {
                    self.sleeping = true;
                }
            }
            Op::Wdr => {
                self.wdt.reset_timer(self.cycles);
                self.recompute_next_event();
            }
            Op::Break => {
                self.pc = pc as u32;
                self.set_fault(FaultKind::Break, "BREAK instruction".into());
                return false;
            }
        }
        self.cycles = self.cycles.saturating_add(cyc << clk_shift);
        true
    }

    // ---------- Register-hoisted fast loop (clk_shift == 0, no breakpoints) ----------

    #[inline(never)]
    fn run_fast(&mut self, limit: u64, host: &mut impl Host) -> bool {
        let mut pc = self.pc as usize;
        let mut cycles = self.cycles;
        let mut insns = self.instructions;
        let mut sreg = self.sreg;
        let mut sp = self.sp;
        let sram_start = self.spec.sram_start;
        let sram_end = self.spec.sram_end;
        let sram_len = sram_end - sram_start;
        let is_3byte = self.spec.pc_bytes == 3;
        let call_cyc: u64 = if is_3byte { 5 } else { 4 };
        let rcall_cyc: u64 = if is_3byte { 4 } else { 3 };
        let ret_cyc: u64 = if is_3byte { 5 } else { 4 };

        // Sync helper macros (zero overhead, keep pc/cycles/insns/sreg/sp in CPU regs).
        macro_rules! store {
            () => {{
                self.pc = pc as u32;
                self.cycles = cycles;
                self.instructions = insns;
                self.sreg = sreg;
                self.sp = sp;
            }};
        }
        macro_rules! load {
            () => {{
                pc = self.pc as usize;
                cycles = self.cycles;
                insns = self.instructions;
                sreg = self.sreg;
                sp = self.sp;
            }};
        }
        macro_rules! add_flags {
            ($a:expr, $b:expr, $ci:expr) => {{
                let a = $a; let b = $b; let ci = $ci;
                let sum = a as u16 + b as u16 + ci as u16;
                let res = sum as u8;
                let h = ((a & b) | (b & !res) | (!res & a)) & 0x08 != 0;
                let v = ((a & b & !res) | (!a & !b & res)) & 0x80 != 0;
                let n = res & 0x80 != 0;
                let c = sum > 0xFF;
                let z = res == 0;
                let s = n ^ v;
                sreg = (sreg & (FLAG_I | FLAG_T))
                    | (if h { FLAG_H } else { 0 })
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
                res
            }};
        }
        macro_rules! sub_flags {
            ($a:expr, $b:expr, $ci:expr, $pz:expr) => {{
                let a = $a; let b = $b; let ci = $ci;
                let res = a.wrapping_sub(b).wrapping_sub(ci);
                let h = ((!a & b) | (b & res) | (res & !a)) & 0x08 != 0;
                let v = ((a & !b & !res) | (!a & b & res)) & 0x80 != 0;
                let n = res & 0x80 != 0;
                let c = (a as u16) < (b as u16 + ci as u16);
                let z = if $pz { res == 0 && (sreg & FLAG_Z != 0) } else { res == 0 };
                let s = n ^ v;
                sreg = (sreg & (FLAG_I | FLAG_T))
                    | (if h { FLAG_H } else { 0 })
                    | (if s { FLAG_S } else { 0 })
                    | (if v { FLAG_V } else { 0 })
                    | (if n { FLAG_N } else { 0 })
                    | (if z { FLAG_Z } else { 0 })
                    | (if c { FLAG_C } else { 0 });
                res
            }};
        }
        macro_rules! logic_flags {
            ($res:expr) => {{
                let res = $res;
                let n = res & 0x80 != 0;
                let z = res == 0;
                sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C))
                    | (if n { FLAG_N | FLAG_S } else { 0 })
                    | (if z { FLAG_Z } else { 0 });
            }};
        }
        macro_rules! push_b {
            ($v:expr) => {{
                if sp < sram_start || sp > sram_end {
                    store!();
                    self.set_fault(FaultKind::StackOverflow, format!("Stack overflow at SP={sp:#06x}"));
                    return false;
                }
                self.mem[sp as usize] = $v;
                sp = sp.wrapping_sub(1);
            }};
        }
        macro_rules! pop_b {
            () => {{
                let next = sp.wrapping_add(1);
                if next < sram_start || next > sram_end {
                    store!();
                    self.set_fault(FaultKind::StackUnderflow, format!("Stack underflow at SP={sp:#06x}"));
                    return false;
                }
                sp = next;
                self.mem[next as usize]
            }};
        }
        macro_rules! push_pc_fast {
            ($ret:expr) => {{
                let ret = $ret;
                push_b!((ret & 0xFF) as u8);
                push_b!(((ret >> 8) & 0xFF) as u8);
                if is_3byte { push_b!(((ret >> 16) & 0x3F) as u8); }
            }};
        }
        macro_rules! pop_pc_fast {
            () => {{
                let hi2 = if is_3byte { pop_b!() as u32 } else { 0 };
                let hi = pop_b!() as u32;
                let lo = pop_b!() as u32;
                ((hi2 << 16) | (hi << 8) | lo) as usize
            }};
        }
        macro_rules! ld_mem {
            ($addr:expr) => {{
                let addr = $addr;
                if addr.wrapping_sub(sram_start) <= sram_len {
                    self.mem[addr as usize]
                } else if addr < 0x20 {
                    self.r[addr as usize]
                } else if addr > sram_end {
                    store!();
                    self.set_fault(FaultKind::AddressOutOfBounds, format!("Data read out of bounds at {addr:#06x}"));
                    return false;
                } else {
                    store!();
                    let v = self.read_io(addr, host);
                    load!();
                    v
                }
            }};
        }
        macro_rules! st_mem {
            ($addr:expr, $val:expr) => {{
                let addr = $addr; let val = $val;
                if addr.wrapping_sub(sram_start) <= sram_len {
                    self.mem[addr as usize] = val;
                } else if addr < 0x20 {
                    self.r[addr as usize] = val;
                } else if addr > sram_end {
                    store!();
                    self.set_fault(FaultKind::AddressOutOfBounds, format!("Data write out of bounds at {addr:#06x}"));
                    return false;
                } else {
                    store!();
                    self.write_io(addr, val, host);
                    load!();
                    if self.pin_break || self.next_event < limit || self.irq_delay || (sreg & FLAG_I != 0 && self.irq_pending) {
                        cycles += 2;
                        store!();
                        return true;
                    }
                }
            }};
        }

        let decoded_len = self.decoded.len();
        while cycles < limit {
            if pc >= decoded_len {
                store!();
                self.set_fault(FaultKind::PcOutOfBounds, format!("PC {pc:#x} past flash"));
                return false;
            }
            let insn = self.decoded[pc];
            pc += 1;
            insns += 1;
            let mut cyc = 1u64;

            match insn.op {
                Op::Nop => {}
                Op::Illegal => {
                    pc -= 1;
                    store!();
                    let b = pc * 2;
                    let w = u16::from_le_bytes([self.flash[b], self.flash[b + 1]]);
                    self.set_fault(FaultKind::IllegalOpcode, format!("Illegal opcode {w:#06x}"));
                    return false;
                }
                Op::Add => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); self.r[insn.rd as usize] = add_flags!(a, b, 0); }
                Op::Adc => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); self.r[insn.rd as usize] = add_flags!(a, b, sreg & FLAG_C); }
                Op::Sub => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); self.r[insn.rd as usize] = sub_flags!(a, b, 0, false); }
                Op::Sbc => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); self.r[insn.rd as usize] = sub_flags!(a, b, sreg & FLAG_C, true); }
                Op::Cp => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); let _ = sub_flags!(a, b, 0, false); }
                Op::Cpc => { let (a, b) = (self.r[insn.rd as usize], self.r[insn.rr as usize]); let _ = sub_flags!(a, b, sreg & FLAG_C, true); }
                Op::And => { let v = self.r[insn.rd as usize] & self.r[insn.rr as usize]; self.r[insn.rd as usize] = v; logic_flags!(v); }
                Op::Or => { let v = self.r[insn.rd as usize] | self.r[insn.rr as usize]; self.r[insn.rd as usize] = v; logic_flags!(v); }
                Op::Eor => { let v = self.r[insn.rd as usize] ^ self.r[insn.rr as usize]; self.r[insn.rd as usize] = v; logic_flags!(v); }
                Op::Mov => { self.r[insn.rd as usize] = self.r[insn.rr as usize]; }
                Op::Movw => { let d = insn.rd as usize; let s = insn.rr as usize; self.r[d] = self.r[s]; self.r[d + 1] = self.r[s + 1]; }
                Op::Ldi => { self.r[insn.rd as usize] = insn.imm as u8; }
                Op::Subi => { let a = self.r[insn.rd as usize]; self.r[insn.rd as usize] = sub_flags!(a, insn.imm as u8, 0, false); }
                Op::Sbci => { let a = self.r[insn.rd as usize]; self.r[insn.rd as usize] = sub_flags!(a, insn.imm as u8, sreg & FLAG_C, true); }
                Op::Cpi => { let a = self.r[insn.rd as usize]; let _ = sub_flags!(a, insn.imm as u8, 0, false); }
                Op::Andi => { let v = self.r[insn.rd as usize] & insn.imm as u8; self.r[insn.rd as usize] = v; logic_flags!(v); }
                Op::Ori => { let v = self.r[insn.rd as usize] | insn.imm as u8; self.r[insn.rd as usize] = v; logic_flags!(v); }
                Op::Adiw => {
                    let d = insn.rd as usize;
                    let a = (self.r[d] as u16) | ((self.r[d + 1] as u16) << 8);
                    let res = a.wrapping_add(insn.imm as u16);
                    self.r[d] = res as u8; self.r[d + 1] = (res >> 8) as u8;
                    let v = (!a & res) & 0x8000 != 0; let c = (!res & a) & 0x8000 != 0;
                    let n = res & 0x8000 != 0; let z = res == 0; let s = n ^ v;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 }) | (if c { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Sbiw => {
                    let d = insn.rd as usize;
                    let a = (self.r[d] as u16) | ((self.r[d + 1] as u16) << 8);
                    let res = a.wrapping_sub(insn.imm as u16);
                    self.r[d] = res as u8; self.r[d + 1] = (res >> 8) as u8;
                    let v = (a & !res) & 0x8000 != 0; let c = (res & !a) & 0x8000 != 0;
                    let n = res & 0x8000 != 0; let z = res == 0; let s = n ^ v;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 }) | (if c { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Com => {
                    let v = !self.r[insn.rd as usize]; self.r[insn.rd as usize] = v;
                    let n = v & 0x80 != 0; let z = v == 0;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | FLAG_C | (if n { FLAG_N | FLAG_S } else { 0 }) | (if z { FLAG_Z } else { 0 });
                }
                Op::Neg => {
                    let a = self.r[insn.rd as usize]; let res = 0u8.wrapping_sub(a); self.r[insn.rd as usize] = res;
                    let h = (res | a) & 0x08 != 0; let v = res == 0x80; let n = res & 0x80 != 0;
                    let z = res == 0; let c = res != 0; let s = n ^ v;
                    sreg = (sreg & (FLAG_I | FLAG_T)) | (if h { FLAG_H } else { 0 }) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 }) | (if c { FLAG_C } else { 0 });
                }
                Op::Swap => { let v = self.r[insn.rd as usize]; self.r[insn.rd as usize] = v.rotate_left(4); }
                Op::Inc => {
                    let res = self.r[insn.rd as usize].wrapping_add(1); self.r[insn.rd as usize] = res;
                    let v = res == 0x80; let n = res & 0x80 != 0; let z = res == 0; let s = n ^ v;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 });
                }
                Op::Dec => {
                    let res = self.r[insn.rd as usize].wrapping_sub(1); self.r[insn.rd as usize] = res;
                    let v = res == 0x7F; let n = res & 0x80 != 0; let z = res == 0; let s = n ^ v;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H | FLAG_C)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 });
                }
                Op::Asr => {
                    let a = self.r[insn.rd as usize]; let res = ((a as i8) >> 1) as u8; self.r[insn.rd as usize] = res;
                    let c = a & 1 != 0; let n = res & 0x80 != 0; let v = n ^ c; let s = n ^ v; let z = res == 0;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 }) | (if c { FLAG_C } else { 0 });
                }
                Op::Lsr => {
                    let a = self.r[insn.rd as usize]; let res = a >> 1; self.r[insn.rd as usize] = res;
                    let c = a & 1 != 0; let z = res == 0;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | (if c { FLAG_S | FLAG_V | FLAG_C } else { 0 }) | (if z { FLAG_Z } else { 0 });
                }
                Op::Ror => {
                    let a = self.r[insn.rd as usize]; let res = (a >> 1) | ((sreg & FLAG_C) << 7); self.r[insn.rd as usize] = res;
                    let c = a & 1 != 0; let n = res & 0x80 != 0; let v = n ^ c; let s = n ^ v; let z = res == 0;
                    sreg = (sreg & (FLAG_I | FLAG_T | FLAG_H)) | (if s { FLAG_S } else { 0 }) | (if v { FLAG_V } else { 0 }) | (if n { FLAG_N } else { 0 }) | (if z { FLAG_Z } else { 0 }) | (if c { FLAG_C } else { 0 });
                }
                Op::Mul => {
                    let p = (self.r[insn.rd as usize] as u16) * (self.r[insn.rr as usize] as u16);
                    self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if p & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Muls => {
                    let p = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i8 as i16)) as u16;
                    self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if p & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Mulsu => {
                    let p = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i16)) as u16;
                    self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if p & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Fmul => {
                    let raw = (self.r[insn.rd as usize] as u16) * (self.r[insn.rr as usize] as u16);
                    let p = raw << 1; self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Fmuls => {
                    let raw = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i8 as i16)) as u16;
                    let p = raw << 1; self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Fmulsu => {
                    let raw = ((self.r[insn.rd as usize] as i8 as i16) * (self.r[insn.rr as usize] as i16)) as u16;
                    let p = raw << 1; self.r[0] = p as u8; self.r[1] = (p >> 8) as u8;
                    sreg = (sreg & !(FLAG_Z | FLAG_C)) | (if p == 0 { FLAG_Z } else { 0 }) | (if raw & 0x8000 != 0 { FLAG_C } else { 0 });
                    cyc = 2;
                }
                Op::Rjmp => { pc = insn.imm as usize; cyc = 2; }
                Op::Rcall => { push_pc_fast!(pc as u32); pc = insn.imm as usize; cyc = rcall_cyc; }
                Op::Jmp => { pc = insn.imm as usize; cyc = 3; }
                Op::Call => { push_pc_fast!((pc + 1) as u32); pc = insn.imm as usize; cyc = call_cyc; }
                Op::Ijmp => { pc = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)) as usize; cyc = 2; }
                Op::Icall => { push_pc_fast!(pc as u32); pc = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)) as usize; cyc = rcall_cyc; }
                Op::Eijmp => { pc = ((self.eind as usize) << 16) | ((self.r[30] as usize) | ((self.r[31] as usize) << 8)); cyc = 2; }
                Op::Eicall => { push_pc_fast!(pc as u32); pc = ((self.eind as usize) << 16) | ((self.r[30] as usize) | ((self.r[31] as usize) << 8)); cyc = 4; }
                Op::Ret => { pc = pop_pc_fast!(); cyc = ret_cyc; }
                Op::Reti => {
                    pc = pop_pc_fast!();
                    sreg |= FLAG_I;
                    cycles += ret_cyc;
                    self.irq_delay = self.irq_pending;
                    store!();
                    self.mem[SREG_OFFSET] = sreg;
                    if self.irq_pending { return true; }
                    continue;
                }
                Op::Brbs => { if (sreg >> insn.rd) & 1 != 0 { pc = insn.imm as usize; cyc = 2; } }
                Op::Brbc => { if (sreg >> insn.rd) & 1 == 0 { pc = insn.imm as usize; cyc = 2; } }
                Op::Cpse => {
                    if self.r[insn.rd as usize] == self.r[insn.rr as usize] {
                        let sw = if pc < decoded_len && self.decoded[pc].is_32bit != 0 { 2 } else { 1 };
                        pc += sw; cyc = 1 + sw as u64;
                    }
                }
                Op::Sbrc => {
                    if (self.r[insn.rd as usize] >> insn.rr) & 1 == 0 {
                        let sw = if pc < decoded_len && self.decoded[pc].is_32bit != 0 { 2 } else { 1 };
                        pc += sw; cyc = 1 + sw as u64;
                    }
                }
                Op::Sbrs => {
                    if (self.r[insn.rd as usize] >> insn.rr) & 1 != 0 {
                        let sw = if pc < decoded_len && self.decoded[pc].is_32bit != 0 { 2 } else { 1 };
                        pc += sw; cyc = 1 + sw as u64;
                    }
                }
                Op::Sbic => {
                    store!();
                    let v = self.read_io(0x20 + insn.rd as u16, host);
                    load!();
                    if (v >> insn.rr) & 1 == 0 {
                        let sw = if pc < decoded_len && self.decoded[pc].is_32bit != 0 { 2 } else { 1 };
                        pc += sw; cyc = 1 + sw as u64;
                    }
                }
                Op::Sbis => {
                    store!();
                    let v = self.read_io(0x20 + insn.rd as u16, host);
                    load!();
                    if (v >> insn.rr) & 1 != 0 {
                        let sw = if pc < decoded_len && self.decoded[pc].is_32bit != 0 { 2 } else { 1 };
                        pc += sw; cyc = 1 + sw as u64;
                    }
                }
                Op::Bset => {
                    let was_i = sreg & FLAG_I != 0;
                    sreg |= 1 << insn.rd;
                    if insn.rd == 7 && !was_i && self.irq_pending {
                        cycles += 1;
                        self.irq_delay = true;
                        store!();
                        self.mem[SREG_OFFSET] = sreg;
                        return true;
                    }
                }
                Op::Bclr => { sreg &= !(1 << insn.rd); }
                Op::Bst => { if (self.r[insn.rd as usize] >> insn.rr) & 1 != 0 { sreg |= FLAG_T; } else { sreg &= !FLAG_T; } }
                Op::Bld => { let m = 1u8 << insn.rr; if sreg & FLAG_T != 0 { self.r[insn.rd as usize] |= m; } else { self.r[insn.rd as usize] &= !m; } }
                Op::Sbi => {
                    store!();
                    let addr = 0x20 + insn.rd as u16;
                    let bit_only = self.spec.ports.iter().any(|p| p.pin_addr == addr) || matches!(addr, reg::TIFR0..=reg::EIFR);
                    let nv = if bit_only { 1u8 << insn.rr } else { self.read_io(addr, host) | (1u8 << insn.rr) };
                    self.write_io(addr, nv, host);
                    cycles += 2;
                    self.cycles = cycles;
                    load!();
                    if self.pin_break || self.next_event < limit || (sreg & FLAG_I != 0 && self.irq_pending) { return true; }
                    continue;
                }
                Op::Cbi => {
                    store!();
                    let addr = 0x20 + insn.rd as u16;
                    let bit_only = self.spec.ports.iter().any(|p| p.pin_addr == addr) || matches!(addr, reg::TIFR0..=reg::EIFR);
                    if !bit_only {
                        let nv = self.read_io(addr, host) & !(1u8 << insn.rr);
                        self.write_io(addr, nv, host);
                    }
                    cycles += 2;
                    self.cycles = cycles;
                    load!();
                    if self.pin_break || self.next_event < limit || (sreg & FLAG_I != 0 && self.irq_pending) { return true; }
                    continue;
                }
                Op::In => {
                    let io = insn.imm as u16;
                    if io == 0x3F {
                        self.r[insn.rd as usize] = sreg;
                    } else {
                        store!();
                        let v = self.read_io(0x20 + io, host);
                        load!();
                        self.r[insn.rd as usize] = v;
                    }
                }
                Op::Out => {
                    let io = insn.imm as u16;
                    let val = self.r[insn.rd as usize];
                    if io == 0x3F {
                        let was_i = sreg & FLAG_I != 0;
                        sreg = val;
                        if !was_i && val & FLAG_I != 0 && self.irq_pending {
                            cycles += 1;
                            self.irq_delay = true;
                            store!();
                            self.mem[SREG_OFFSET] = sreg;
                            return true;
                        }
                    } else {
                        store!();
                        self.write_io(0x20 + io, val, host);
                        load!();
                        cycles += 1;
                        self.cycles = cycles;
                        if self.pin_break || self.next_event < limit || (sreg & FLAG_I != 0 && self.irq_pending) { return true; }
                        continue;
                    }
                }
                Op::Push => { push_b!(self.r[insn.rd as usize]); cyc = 2; }
                Op::Pop => { self.r[insn.rd as usize] = pop_b!(); cyc = 2; }
                Op::Lds => { pc += 1; self.r[insn.rd as usize] = ld_mem!(insn.imm as u16); cyc = 2; }
                Op::Sts => { pc += 1; st_mem!(insn.imm as u16, self.r[insn.rd as usize]); cyc = 2; }
                Op::LdX => { let a = (self.r[26] as u16) | ((self.r[27] as u16) << 8); self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdXInc => { let a = (self.r[26] as u16) | ((self.r[27] as u16) << 8); let n = a.wrapping_add(1); self.r[26] = n as u8; self.r[27] = (n >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdXDec => { let a = ((self.r[26] as u16) | ((self.r[27] as u16) << 8)).wrapping_sub(1); self.r[26] = a as u8; self.r[27] = (a >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdY => { let a = ((self.r[28] as u16) | ((self.r[29] as u16) << 8)).wrapping_add(insn.imm as u16); self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdYInc => { let a = (self.r[28] as u16) | ((self.r[29] as u16) << 8); let n = a.wrapping_add(1); self.r[28] = n as u8; self.r[29] = (n >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdYDec => { let a = ((self.r[28] as u16) | ((self.r[29] as u16) << 8)).wrapping_sub(1); self.r[28] = a as u8; self.r[29] = (a >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdZ => { let a = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)).wrapping_add(insn.imm as u16); self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdZInc => { let a = (self.r[30] as u16) | ((self.r[31] as u16) << 8); let n = a.wrapping_add(1); self.r[30] = n as u8; self.r[31] = (n >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::LdZDec => { let a = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)).wrapping_sub(1); self.r[30] = a as u8; self.r[31] = (a >> 8) as u8; self.r[insn.rd as usize] = ld_mem!(a); cyc = 2; }
                Op::StX => { let a = (self.r[26] as u16) | ((self.r[27] as u16) << 8); st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StXInc => { let a = (self.r[26] as u16) | ((self.r[27] as u16) << 8); let n = a.wrapping_add(1); self.r[26] = n as u8; self.r[27] = (n >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StXDec => { let a = ((self.r[26] as u16) | ((self.r[27] as u16) << 8)).wrapping_sub(1); self.r[26] = a as u8; self.r[27] = (a >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StY => { let a = ((self.r[28] as u16) | ((self.r[29] as u16) << 8)).wrapping_add(insn.imm as u16); st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StYInc => { let a = (self.r[28] as u16) | ((self.r[29] as u16) << 8); let n = a.wrapping_add(1); self.r[28] = n as u8; self.r[29] = (n >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StYDec => { let a = ((self.r[28] as u16) | ((self.r[29] as u16) << 8)).wrapping_sub(1); self.r[28] = a as u8; self.r[29] = (a >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StZ => { let a = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)).wrapping_add(insn.imm as u16); st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StZInc => { let a = (self.r[30] as u16) | ((self.r[31] as u16) << 8); let n = a.wrapping_add(1); self.r[30] = n as u8; self.r[31] = (n >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::StZDec => { let a = ((self.r[30] as u16) | ((self.r[31] as u16) << 8)).wrapping_sub(1); self.r[30] = a as u8; self.r[31] = (a >> 8) as u8; st_mem!(a, self.r[insn.rd as usize]); cyc = 2; }
                Op::Lpm0 => { let z = (self.r[30] as usize) | ((self.r[31] as usize) << 8); self.r[0] = self.read_program_byte(z); cyc = 3; }
                Op::LpmRd => { let z = (self.r[30] as usize) | ((self.r[31] as usize) << 8); self.r[insn.rd as usize] = self.read_program_byte(z); cyc = 3; }
                Op::LpmRdInc => { let z = (self.r[30] as u16) | ((self.r[31] as u16) << 8); self.r[insn.rd as usize] = self.read_program_byte(z as usize); let n = z.wrapping_add(1); self.r[30] = n as u8; self.r[31] = (n >> 8) as u8; cyc = 3; }
                Op::Elpm0 => { let f = ((self.rampz as usize) << 16) | (self.r[30] as usize) | ((self.r[31] as usize) << 8); self.r[0] = self.read_program_byte(f); cyc = 3; }
                Op::ElpmRd => { let f = ((self.rampz as usize) << 16) | (self.r[30] as usize) | ((self.r[31] as usize) << 8); self.r[insn.rd as usize] = self.read_program_byte(f); cyc = 3; }
                Op::ElpmRdInc => { let f = ((self.rampz as usize) << 16) | (self.r[30] as usize) | ((self.r[31] as usize) << 8); self.r[insn.rd as usize] = self.read_program_byte(f); let n = f.wrapping_add(1); self.r[30] = n as u8; self.r[31] = (n >> 8) as u8; self.rampz = ((n >> 16) & 3) as u8; cyc = 3; }
                Op::Spm => { store!(); self.exec_spm(false); load!(); }
                Op::SpmInc => { store!(); self.exec_spm(true); load!(); }
                Op::Sleep => {
                    cycles += 1;
                    store!();
                    if self.smcr & 1 != 0 {
                        self.sleeping = true;
                        return true;
                    }
                    continue;
                }
                Op::Wdr => { store!(); self.wdt.reset_timer(cycles); self.recompute_next_event(); if self.next_event < limit { cycles += 1; self.cycles = cycles; return true; } }
                Op::Break => {
                    pc -= 1;
                    store!();
                    self.set_fault(FaultKind::Break, "BREAK instruction".into());
                    return false;
                }
            }
            cycles += cyc;
        }
        store!();
        true
    }

    // ---------- Public run / step / inspect API ----------

    pub fn run_until(&mut self, target: u64) -> RunStop {
        let mut host = NullHost;
        self.run_until_with(target, &mut host)
    }

    pub fn run_until_with(&mut self, target: u64, host: &mut impl Host) -> RunStop {
        if self.brown_out {
            self.cycles = self.cycles.max(target);
            return RunStop::BrownOut;
        }
        if self.fault.is_some() {
            return RunStop::Fault;
        }
        let has_bp = !self.breakpoints.is_empty();

        while self.cycles < target {
            if self.next_event <= self.cycles {
                self.sync_events(self.cycles, host);
                if self.brown_out { return RunStop::BrownOut; }
                if self.pin_break { return RunStop::Target; }
            }
            if self.sleeping {
                if self.sreg & FLAG_I != 0 && self.irq_pending {
                    if let Some(vec) = self.find_pending_irq() {
                        if !self.dispatch_irq(vec) { return RunStop::Fault; }
                        continue;
                    }
                }
                self.recompute_next_event();
                let next = target.min(self.next_event);
                if next > self.cycles {
                    self.cycles = next;
                }
                if self.next_event <= self.cycles {
                    self.sync_events(self.cycles, host);
                    continue;
                }
                return RunStop::Sleeping;
            }
            if self.sreg & FLAG_I != 0 && self.irq_pending {
                if self.irq_delay {
                    self.irq_delay = false;
                    if !self.exec_one(host) { return RunStop::Fault; }
                    continue;
                }
                if let Some(vec) = self.find_pending_irq() {
                    if !self.dispatch_irq(vec) { return RunStop::Fault; }
                    continue;
                }
                self.irq_pending = false;
            }

            if !has_bp {
                let limit = target.min(self.next_event);
                if self.clk_shift() == 0 {
                    if !self.run_fast(limit, host) {
                        return RunStop::Fault;
                    }
                    if self.pin_break { return RunStop::Target; }
                } else {
                    while self.cycles < limit {
                        if !self.exec_one(host) {
                            return RunStop::Fault;
                        }
                        if self.pin_break { return RunStop::Target; }
                        if self.sleeping || self.irq_delay || (self.sreg & FLAG_I != 0 && self.irq_pending) {
                            break;
                        }
                        if self.next_event < limit {
                            break;
                        }
                    }
                }
            } else {
                if self.breakpoints.contains(&self.pc) {
                    return RunStop::Breakpoint(self.pc * 2);
                }
                if !self.exec_one(host) {
                    return RunStop::Fault;
                }
            }
        }
        RunStop::Target
    }

    pub fn step(&mut self) -> RunStop {
        let mut host = NullHost;
        self.step_with(&mut host)
    }

    pub fn step_with(&mut self, host: &mut impl Host) -> RunStop {
        if self.brown_out { return RunStop::BrownOut; }
        if self.fault.is_some() { return RunStop::Fault; }
        if self.next_event <= self.cycles {
            self.sync_events(self.cycles, host);
        }
        if self.sreg & FLAG_I != 0 && self.irq_pending {
            if self.irq_delay {
                self.irq_delay = false;
            } else if let Some(vec) = self.find_pending_irq() {
                return if self.dispatch_irq(vec) { RunStop::Target } else { RunStop::Fault };
            }
        }
        if self.sleeping {
            if self.next_event < NEVER {
                self.cycles = self.next_event;
                self.sync_events(self.cycles, host);
            }
            return RunStop::Sleeping;
        }
        if self.exec_one(host) { RunStop::Target } else { RunStop::Fault }
    }

    /// SRAM checksum (FNV-1a 64-bit) over `sram_start..=sram_end` for oracle verification.
    pub fn sram_checksum(&self) -> u64 {
        let mut h = 0xcbf29ce484222325u64;
        for &b in &self.mem[self.spec.sram_start as usize..=self.spec.sram_end as usize] {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h
    }

    pub fn inspect(&mut self) -> Inspect {
        self.sync_all_timers();
        let timers = (0..self.spec.timers.len())
            .map(|i| {
                let t = &self.timers[i];
                TimerInspect {
                    id: self.spec.timers[i].id,
                    tcnt: t.tcnt,
                    ocra: t.ocra_buf,
                    ocrb: t.ocrb_buf,
                    ocrc: t.ocrc_buf,
                    icr: t.icr,
                    tccra: t.tccra,
                    tccrb: t.tccrb,
                    timsk: t.timsk,
                    tifr: t.tifr,
                }
            })
            .collect();
        let usarts = (0..self.spec.usarts.len())
            .map(|i| {
                let u = &self.usarts[i];
                UsartInspect {
                    id: self.spec.usarts[i].id,
                    ucsra: u.ucsra,
                    ucsrb: u.ucsrb,
                    ucsrc: u.ucsrc,
                    ubrr: u.ubrr,
                    baud: u.baud(CLOCK_HZ, self.clk_shift()),
                }
            })
            .collect();
        Inspect {
            chip: self.spec.name,
            pc_byte: self.pc * 2,
            sreg: self.sreg,
            sp: self.sp,
            r: self.r,
            rampz: self.rampz,
            eind: self.eind,
            cycles: self.cycles,
            instructions: self.instructions,
            sleep_mode: SleepMode::from_smcr(self.smcr),
            sleeping: self.sleeping,
            mcusr: self.mcusr,
            last_reset_cause: self.last_reset_cause,
            fault: self.fault.clone(),
            timers,
            usarts,
        }
    }
}
