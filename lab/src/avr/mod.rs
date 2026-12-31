//! Native ATmega328P / ATmega2560 boards (Uno, Nano, Pro Mini, Mega 2560) backed by `engine/avr`.
//! Runs synchronously beside the circuit solver in `Fabric`, sharing the same I2C, SPI, ADC,
//! UART, WS2812, scope, and persistent-storage paths as the ESP boards.
pub mod boards;
mod host;

use crate::bench::persistent::{image_id, AvrSnapshot};
use crate::circuit::{Circuit, Solution};
use crate::parts::{Cx, Drive, How, Part, Say, HZ};
use avr::{Avr, PinEvent, PinState, ResetCause, SleepMode, UsartTx};
pub use boards::{avr_board, AvrBoardSpec, NO_PORT};
use esp_soc::devices::ws2812::{MAX_HIGH_NS, MIN_PULSE_NS, ONE_HIGH_NS, RESET_US};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, VecDeque};

/// Exact ratio between bench time (240 MHz) and AVR clock (16 MHz).
pub const SCALE: u64 = HZ / 16_000_000;

/// Per-pin WS2812 pulse decoder driven directly by exact AVR GPIO edges.
#[derive(Default)]
pub struct Ws2812Pin {
    pub pin_idx: usize,
    pub pin_name: &'static str,
    pub targets: Vec<String>,
    high_since: Option<u64>,
    low_since: Option<u64>,
    bits: Vec<bool>,
    invalid: bool,
}

impl Ws2812Pin {
    pub fn new(pin_idx: usize, pin_name: &'static str, targets: Vec<String>) -> Self {
        Self { pin_idx, pin_name, targets, ..Default::default() }
    }

    pub fn drive(&mut self, cycle: u64, hz: u32, enabled: bool, high: bool, out_frames: &mut Vec<(Vec<String>, Vec<bool>)>) {
        if !enabled {
            *self = Self::new(self.pin_idx, self.pin_name, std::mem::take(&mut self.targets));
            return;
        }
        self.flush(cycle, hz, out_frames);
        if high {
            if self.high_since.is_none() {
                if let Some(start) = self.low_since {
                    let ns = cycle.saturating_sub(start).saturating_mul(1_000_000_000) / u64::from(hz);
                    if ns < MIN_PULSE_NS {
                        self.invalid = true;
                    }
                }
                self.high_since = Some(cycle);
                self.low_since = None;
            }
        } else if let Some(start) = self.high_since.take() {
            let ns = cycle.saturating_sub(start).saturating_mul(1_000_000_000) / u64::from(hz);
            if !(MIN_PULSE_NS..=MAX_HIGH_NS).contains(&ns) {
                self.invalid = true;
            }
            if !self.invalid && self.bits.len() < 4096 * 24 {
                self.bits.push(ns >= ONE_HIGH_NS);
            }
            self.low_since = Some(cycle);
        }
    }

    pub fn flush(&mut self, cycle: u64, hz: u32, out_frames: &mut Vec<(Vec<String>, Vec<bool>)>) {
        if self.low_since.is_some_and(|start| {
            cycle.saturating_sub(start).saturating_mul(1_000_000) >= RESET_US * u64::from(hz)
        }) {
            let bits = std::mem::take(&mut self.bits);
            if !self.invalid && bits.len() >= 24 {
                out_frames.push((self.targets.clone(), bits));
            }
            self.invalid = false;
            self.low_since = None;
        }
    }
}

/// Active I2C target selected during a TWI transaction.
#[derive(Clone)]
pub enum I2cTarget {
    Part(String, u8, std::rc::Rc<std::cell::RefCell<dyn esp_periph::i2c::I2cDevice>>),
    Avr(String),
}

pub struct Board {
    pub(crate) spec: &'static AvrBoardSpec,
    firmware: bool,
    usb: bool,
    manual_button: bool,
    pub(crate) reset_held: bool,
    pub(crate) resets: u64,
    supplied: bool,
    powered: bool,
    vcc: f64,
    raw_volts: f64,
    raw_amps: f64,
    five_el: Option<usize>,
    v33_el: Option<usize>,
    /// 5 V comes from the board's regulator and not from USB
    outside: bool,
    pin_drive_warn: Vec<(String, f64)>,

    baseline_flash: Option<Vec<u8>>,
    /// Which program that is.
    image: String,
    saved_eeprom: Vec<u8>,
    /// The pages a program wrote over itself, and the program they belong to.
    saved_flash_diff: BTreeMap<u16, Vec<u8>>,
    saved_image: String,
    last_cpu_ee_ver: u64,
    last_cpu_fl_ver: u64,
    pub(crate) persist_version: u64,

    pub(crate) cpu: Option<Box<Avr>>,
    pub(crate) origin: u64,
    pub(crate) last_states: Vec<PinState>,
    pub(crate) last_known_in: Vec<Option<bool>>,
    /// Input levels that changed at a time this processor has not reached yet, in order: its cycle,
    /// the pin, and the level or nothing for a wire that nobody holds.
    pending_in: VecDeque<(u64, usize, Option<bool>)>,
    ears: [crate::ear::Ear; 4],
    /// The parts on this board's wires, which must act while it runs.
    pub(crate) near: Vec<usize>,
    /// Shares a signal wire with another AVR or ESP8266 board, so they run in small turns.
    pub(crate) linked: bool,
    pub(crate) last_adc: [f64; 16],
    pub(crate) pin_volts: Vec<f64>,
    pub(crate) watch_pins: Vec<bool>,
    pub(crate) ws_pins: Vec<Ws2812Pin>,
    pub(crate) i2c_active: Vec<I2cTarget>,
    pub(crate) serial_out: Vec<u8>,
    pub(crate) uart_tx_queue: Vec<(u64, &'static str, u32, u8)>,
    pub(crate) uart_line_free: [u64; 4],
    pub(crate) fault: Option<String>,
    pub(crate) pending_upload: Option<u64>,
    measured: (u64, u64),
    total_insns_retired: u64,
    total_cycles_retired: u64,
    step_dirty: bool,
}

impl Board {
    pub fn new(kind: &str) -> Self {
        let spec = avr_board(kind).unwrap_or_else(|| panic!("unknown AVR board kind: {kind}"));
        let n = spec.pins.len();
        let ee_len = spec.chip_spec().eeprom_bytes;
        Self {
            spec,
            firmware: false,
            usb: true,
            manual_button: false,
            reset_held: false,
            resets: 0,
            supplied: false,
            powered: false,
            vcc: 0.0,
            raw_volts: 0.0,
            raw_amps: 0.0,
            five_el: None,
            v33_el: None,
            outside: false,
            pin_drive_warn: Vec::new(),
            baseline_flash: None,
            image: String::new(),
            saved_eeprom: vec![0xFF; ee_len],
            saved_flash_diff: BTreeMap::new(),
            saved_image: String::new(),
            last_cpu_ee_ver: 0,
            last_cpu_fl_ver: 0,
            persist_version: 0,
            cpu: None,
            origin: 0,
            last_states: vec![PinState::Input; n],
            last_known_in: vec![None; n],
            pending_in: VecDeque::new(),
            ears: Default::default(),
            near: Vec::new(),
            linked: false,
            last_adc: [0.0; 16],
            pin_volts: vec![0.0; n],
            watch_pins: vec![false; n],
            ws_pins: Vec::new(),
            i2c_active: Vec::new(),
            serial_out: Vec::new(),
            uart_tx_queue: Vec::new(),
            uart_line_free: [0; 4],
            fault: None,
            pending_upload: None,
            measured: (0, 0),
            total_insns_retired: 0,
            total_cycles_retired: 0,
            step_dirty: false,
        }
    }

    pub fn spec(&self) -> &'static AvrBoardSpec { self.spec }
    pub fn programmable(&self) -> bool { self.firmware }
    pub fn is_running(&self) -> bool { self.firmware && self.powered && !self.reset_held && self.cpu.is_some() }

    pub fn upload_hex(&mut self, hex: &str, now: u64) -> Result<(), String> {
        if !self.firmware {
            return Err("Enable firmware mode on this AVR board first.".into());
        }
        let max_bytes = self.spec.chip_spec().flash_bytes;
        let img = avr::parse_intel_hex(hex, max_bytes)?;
        self.halt(now);
        self.image = image_id(&img);
        self.baseline_flash = Some(img);
        // Pages that this very program wrote come back with it. Those of any other mean nothing here.
        if self.saved_image != self.image { self.forget_pages(); }
        self.last_cpu_fl_ver = 0;
        self.fault = None;
        self.spawn_cpu(now, ResetCause::PowerOn);
        Ok(())
    }

    fn forget_pages(&mut self) {
        if !self.saved_flash_diff.is_empty() {
            self.saved_flash_diff.clear();
            self.persist_version = self.persist_version.wrapping_add(1);
        }
        self.saved_image.clear();
    }
    /// Takes the program off the board. EEPROM and the pages it wrote stay for the project.
    pub fn unload(&mut self, now: u64) {
        self.halt(now);
        self.baseline_flash = None;
        self.image.clear();
        self.fault = None;
    }

    pub fn restart(&mut self, now: u64) {
        if !self.firmware || self.baseline_flash.is_none() {
            return;
        }
        self.sync_from_cpu();
        self.resets = self.resets.wrapping_add(1);
        if self.powered && !self.reset_held {
            self.fault = None;
            if let Some(cpu) = &mut self.cpu {
                cpu.reset(ResetCause::External);
                self.origin = now.saturating_sub(cpu.cycles.saturating_mul(SCALE));
                self.reset_io_caches();
            } else {
                self.spawn_cpu(now, ResetCause::External);
            }
        }
    }

    fn reset_io_caches(&mut self) {
        self.last_states.fill(PinState::Input);
        self.last_known_in.fill(None);
        self.pending_in.clear();
        self.i2c_active.clear();
        self.uart_tx_queue.clear();
        self.uart_line_free = [0; 4];
        for ws in &mut self.ws_pins {
            *ws = Ws2812Pin::new(ws.pin_idx, ws.pin_name, std::mem::take(&mut ws.targets));
        }
        self.apply_watch_masks();
    }

    fn spawn_cpu(&mut self, now: u64, cause: ResetCause) {
        if !self.firmware || !self.powered || self.reset_held {
            return;
        }
        let Some(base) = &self.baseline_flash else { return };
        let mut cpu = Box::new(Avr::new(self.spec.chip).with_fuses(self.spec.fuses));
        let mut img = base.clone();
        let page_bytes = self.spec.chip_spec().page_bytes;
        for (&page, data) in self.saved_flash_diff.iter().filter(|_| self.saved_image == self.image) {
            let start = usize::from(page) * page_bytes;
            let end = (start + data.len()).min(img.len());
            if start < img.len() {
                img[start..end].copy_from_slice(&data[..end - start]);
            }
        }
        cpu.load_flash(&img);
        let ee_len = cpu.eeprom.data.len();
        cpu.eeprom.data.copy_from_slice(&self.saved_eeprom[..ee_len]);
        cpu.reset(cause);
        cpu.set_vcc(if self.vcc > 0.5 { self.vcc } else { 5.0 });
        self.last_cpu_ee_ver = cpu.eeprom_version();
        self.last_cpu_fl_ver = cpu.flash_version();
        self.origin = now;
        self.measured = (0, now);
        self.fault = None;
        self.cpu = Some(cpu);
        self.reset_io_caches();
        // Push already-sampled inputs and ADC voltages immediately.
        if let Some(cpu) = &mut self.cpu {
            for (ch, &v) in self.last_adc.iter().enumerate() {
                cpu.set_adc_voltage(ch as u8, v);
            }
        }
    }

    fn halt(&mut self, _now: u64) {
        self.sync_from_cpu();
        if let Some(cpu) = self.cpu.take() {
            self.total_insns_retired = self.total_insns_retired.saturating_add(cpu.instructions);
            self.total_cycles_retired = self.total_cycles_retired.saturating_add(cpu.cycles);
        }
        self.last_states.fill(PinState::Input);
        self.last_known_in.fill(None);
        self.pending_in.clear();
        self.i2c_active.clear();
        self.uart_tx_queue.clear();
        self.uart_line_free = [0; 4];
        for ws in &mut self.ws_pins {
            *ws = Ws2812Pin::new(ws.pin_idx, ws.pin_name, std::mem::take(&mut ws.targets));
        }
    }

    pub(crate) fn apply_watch_masks(&mut self) {
        let Some(cpu) = &mut self.cpu else { return };
        cpu.clear_pin_watch();
        let mut masks = [0u8; 11];
        for (i, &w) in self.watch_pins.iter().enumerate() {
            if w {
                let p = self.spec.pins[i];
                if p.port != NO_PORT && (p.port as usize) < masks.len() {
                    masks[p.port as usize] |= 1u8 << p.bit;
                }
            }
        }
        for (port, &mask) in masks.iter().enumerate() {
            if mask != 0 {
                cpu.set_pin_watch(port, mask);
            }
        }
    }

    pub(crate) fn sync_from_cpu(&mut self) {
        let Some(cpu) = &self.cpu else { return };
        let ee_ver = cpu.eeprom_version();
        if ee_ver != self.last_cpu_ee_ver {
            self.last_cpu_ee_ver = ee_ver;
            if cpu.eeprom.data != self.saved_eeprom {
                self.saved_eeprom.copy_from_slice(&cpu.eeprom.data);
                self.persist_version = self.persist_version.wrapping_add(1);
            }
        }
        let fl_ver = cpu.flash_version();
        if fl_ver != self.last_cpu_fl_ver {
            self.last_cpu_fl_ver = fl_ver;
            if let Some(base) = &self.baseline_flash {
                let page_bytes = self.spec.chip_spec().page_bytes;
                let mut diff = BTreeMap::new();
                for (pi, (live, orig)) in cpu.flash.chunks_exact(page_bytes).zip(base.chunks_exact(page_bytes)).enumerate() {
                    if live != orig {
                        diff.insert(pi as u16, live.to_vec());
                    }
                }
                if diff != self.saved_flash_diff {
                    self.saved_flash_diff = diff;
                    self.saved_image = self.image.clone();
                    self.persist_version = self.persist_version.wrapping_add(1);
                }
            }
        }
    }

    pub fn export_persistent(&mut self) -> AvrSnapshot {
        self.sync_from_cpu();
        AvrSnapshot::from_live(self.spec.kind, &self.saved_eeprom, self.saved_flash_diff.clone(), &self.saved_image)
    }

    pub fn import_persistent(&mut self, snap: Option<AvrSnapshot>, now: u64) {
        let ee_len = self.spec.chip_spec().eeprom_bytes;
        self.saved_eeprom = vec![0xFF; ee_len];
        self.saved_flash_diff.clear();
        self.saved_image.clear();
        if let Some(s) = snap {
            let n = s.eeprom.len().min(ee_len);
            self.saved_eeprom[..n].copy_from_slice(&s.eeprom[..n]);
            self.saved_flash_diff = s.flash;
            self.saved_image = s.image.unwrap_or_default();
        }
        self.persist_version = self.persist_version.wrapping_add(1);
        if self.cpu.is_some() {
            self.spawn_cpu(now, ResetCause::PowerOn);
        }
    }

    pub fn serial_input(&mut self, bytes: &[u8], now: u64) {
        let Some(cpu) = &mut self.cpu else { return };
        let baud = cpu.usarts[0].baud(self.spec.clock_hz, 0).max(300);
        let bit_cycles = (self.spec.clock_hz / baud).max(1) as u64;
        let frame_cycles = bit_cycles * 10;
        let start = now.saturating_sub(self.origin) / SCALE;
        let mut at = start.max(self.uart_line_free[0]);
        for &b in bytes.iter().take(4096) {
            cpu.feed_usart_rx(0, b, baud, at);
            at += frame_cycles;
        }
        self.uart_line_free[0] = at;
    }

    pub fn take_serial(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.serial_out)
    }

    pub fn push_usart_tx(&mut self, ev: UsartTx) {
        if ev.usart == 0 {
            self.serial_out.push(ev.byte);
        }
        if let Some(&(_, tx_pin)) = self.spec.usarts.get(usize::from(ev.usart)) {
            let start = self.origin.saturating_add(ev.cycle.saturating_mul(SCALE));
            self.uart_tx_queue.push((start, tx_pin, ev.baud, ev.byte));
        }
    }

    pub fn feed_uart_byte(&mut self, usart: usize, byte: u8, baud: u32, start_bench: u64) {
        let Some(cpu) = &mut self.cpu else { return };
        if usart >= self.spec.usarts.len() { return; }
        let start_avr = start_bench.saturating_sub(self.origin) / SCALE;
        cpu.feed_usart_rx(usart, byte, baud, start_avr);
    }

    pub fn apply_pin_events(&mut self, events: &[PinEvent], ws_frames: &mut Vec<(Vec<String>, Vec<bool>)>) -> bool {
        let mut watched_changed = false;
        for ev in events {
            let Some(idx) = self.spec.pin_by_port(ev.port, ev.bit) else { continue };
            self.last_states[idx] = ev.state;
            if let Some(ws) = self.ws_pins.iter_mut().find(|w| w.pin_idx == idx) {
                let (en, hi) = match ev.state {
                    PinState::High => (true, true),
                    PinState::Low => (true, false),
                    PinState::Input | PinState::InputPullUp => (false, false),
                };
                ws.drive(ev.cycle, self.spec.clock_hz, en, hi, ws_frames);
            }
            if self.watch_pins[idx] {
                watched_changed = true;
            }
        }
        watched_changed
    }

    pub fn flush_ws(&mut self, cycle: u64, ws_frames: &mut Vec<(Vec<String>, Vec<bool>)>) {
        for ws in &mut self.ws_pins {
            ws.flush(cycle, self.spec.clock_hz, ws_frames);
        }
    }

    /// What the circuit does to a pin from bench time `t` on.
    pub fn set_pin_voltage_from_solve(&mut self, idx: usize, v: f64, high: Option<bool>, t: u64) {
        if let Some(slot) = self.pin_volts.get_mut(idx) {
            *slot = v;
        }
        let p = self.spec.pins[idx];
        if let Some(ch) = p.adc {
            self.last_adc[usize::from(ch)] = v;
        }
        let Some(cpu) = &mut self.cpu else { return };
        if let Some(ch) = p.adc {
            cpu.set_adc_voltage(ch, v);
        }
        if p.port == NO_PORT {
            return;
        }
        // The level of a pin that the AVR drives itself is its own affair.
        if matches!(self.last_states[idx], PinState::High | PinState::Low) {
            self.last_known_in[idx] = None;
            return;
        }
        if self.last_known_in[idx] == high {
            return;
        }
        self.last_known_in[idx] = high;
        // A sketch on another board may send serial data with a plain pin.
        if let Some(usart) = self.spec.usart_rx_for_pin(p.name) {
            if let Some(byte) = self.ears[usart].hear(t, high.unwrap_or(true)) { self.heard(usart, byte); }
        }
        self.feed_level(idx, high, t);
    }

    fn heard(&mut self, usart: usize, (end, byte): (u64, u8)) {
        let baud = self.ears[usart].baud();
        self.feed_uart_byte(usart, byte, baud, end.saturating_sub(10 * HZ / u64::from(baud)));
    }

    /// Ends the bytes whose last bit nothing followed, and notes how fast the USARTs listen.
    pub(crate) fn hear_out(&mut self, t: u64) {
        for usart in 0..self.spec.usarts.len() {
            if let Some(byte) = self.ears[usart].until(t) { self.heard(usart, byte); }
            let Some(cpu) = &self.cpu else { continue };
            let u = &cpu.usarts[usart];
            let baud = if u.ucsrb & avr::RXEN != 0 { u.baud(self.spec.clock_hz, 0) } else { 0 };
            self.ears[usart].tune(baud);
        }
    }

    /// A byte that another board's UART sends on the wire of pin `idx`.
    pub(crate) fn hear_byte(&mut self, idx: usize, start: u64, baud: u32, byte: u8) {
        if let Some(usart) = self.spec.usart_rx_for_pin(self.spec.pins[idx].name).filter(|u| self.ears[*u].baud() != 0) {
            self.feed_uart_byte(usart, byte, baud, start);
        } else if !matches!(self.last_states[idx], PinState::High | PinState::Low) {
            for (t, level) in crate::ear::wave(start, baud, byte) { self.feed_level(idx, Some(level), t); }
            self.last_known_in[idx] = Some(true);
        }
    }

    fn feed_level(&mut self, idx: usize, high: Option<bool>, t: u64) {
        let p = self.spec.pins[idx];
        let Some(cpu) = &mut self.cpu else { return };
        let cycle = t.saturating_sub(self.origin) / SCALE;
        let after = self.pending_in.iter().rev().find(|e| e.1 == idx).map(|e| e.0);
        if cycle <= cpu.cycles && after.is_none() {
            Self::feed_pin(cpu, p.port, p.bit, high);
            return;
        }
        let cycle = cycle.max(after.unwrap_or(0));
        let at = self.pending_in.iter().rposition(|e| e.0 <= cycle).map_or(0, |i| i + 1);
        self.pending_in.insert(at, (cycle, idx, high));
    }

    fn feed_pin(cpu: &mut Avr, port: u8, bit: u8, high: Option<bool>) {
        match high {
            Some(h) => cpu.set_pin_level(port, bit, h),
            None => cpu.clear_pin_drive(port, bit),
        }
    }

    /// Gives `cpu` the input levels that are due, and says at which cycle the next one is.
    pub(crate) fn feed_pending(&mut self, cpu: &mut Avr) -> Option<u64> {
        while let Some(&(cycle, idx, high)) = self.pending_in.front() {
            if cycle > cpu.cycles {
                return Some(cycle);
            }
            self.pending_in.pop_front();
            if !matches!(self.last_states[idx], PinState::High | PinState::Low) {
                Self::feed_pin(cpu, self.spec.pins[idx].port, self.spec.pins[idx].bit, high);
            }
        }
        None
    }

    pub fn step_one(&mut self, now: u64) -> bool {
        if self.cpu.is_some() {
            self.step_dirty = true;
            let _ = now;
            return true;
        }
        false
    }

    pub(crate) fn warn_pin_ma(&mut self, pin: &str, ma: f64) {
        self.pin_drive_warn.push((pin.into(), ma));
    }

    pub fn take_step_dirty(&mut self) -> bool {
        std::mem::take(&mut self.step_dirty)
    }

    pub fn look(&mut self, now: u64) -> Option<Value> {
        let cpu = self.cpu.as_mut()?;
        let info = cpu.inspect();
        let dt = now.saturating_sub(self.measured.1);
        let rate = if dt == 0 {
            0.0
        } else {
            info.instructions.saturating_sub(self.measured.0) as f64 * (HZ as f64 / 1_000_000.0) / dt as f64
        };
        self.measured = (info.instructions, now);

        let mut code = Vec::new();
        let mut word_pc = (info.pc_byte / 2) as usize;
        for _ in 0..9 {
            let byte_at = word_pc * 2;
            if byte_at + 1 >= cpu.flash.len() { break; }
            let w1 = u16::from_le_bytes([cpu.flash[byte_at], cpu.flash[byte_at + 1]]);
            let (words, text) = disasm_word(&cpu.flash, word_pc);
            code.push(json!([format!("{byte_at:06x}"), format!("{w1:04x}  {text}")]));
            word_pc += usize::from(words);
        }
        let regs: Vec<String> = info.r.iter().map(|v| format!("{v:02x}")).collect();
        let timers: Vec<Value> = info.timers.iter().map(|t| json!({
            "id": t.id, "tcnt": t.tcnt, "ocra": t.ocra, "ocrb": t.ocrb, "ocrc": t.ocrc,
            "tccra": t.tccra, "tccrb": t.tccrb, "timsk": t.timsk, "tifr": t.tifr,
        })).collect();
        let usarts: Vec<Value> = info.usarts.iter().map(|u| json!({
            "id": u.id, "baud": u.baud, "ucsra": u.ucsra, "ucsrb": u.ucsrb, "ucsrc": u.ucsrc, "ubrr": u.ubrr,
        })).collect();
        let sleep_name = match info.sleep_mode {
            SleepMode::Idle => "idle",
            SleepMode::AdcNoiseReduction => "adc",
            SleepMode::PowerDown => "power-down",
            SleepMode::PowerSave => "power-save",
            SleepMode::Standby => "standby",
            SleepMode::ExtStandby => "ext-standby",
        };
        let reset_name = match info.last_reset_cause {
            ResetCause::PowerOn => "power-on",
            ResetCause::External => "external",
            ResetCause::BrownOut => "brown-out",
            ResetCause::Watchdog => "watchdog",
            ResetCause::Software => "software",
        };
        let fault = info.fault.as_ref().map(|f| format!("{:?} at {:#06x}: {}", f.kind, f.pc_byte, f.detail));
        if fault.is_some() { self.fault = fault.clone(); }

        Some(json!({
            "arch": info.chip,
            "hz": 16,
            "cores": [{
                "pc": format!("{:06x}", info.pc_byte),
                "sp": format!("{:04x}", info.sp),
                "sreg": format!("{:02x}", info.sreg),
                "ps": format!("sreg={:02x} sp={:04x}", info.sreg, info.sp),
                "a": regs,
                "in": format!("{reset_name} reset"),
                "from": "",
                "waiting": info.sleeping,
                "sleep": sleep_name,
                "code": code,
            }],
            "mips": (rate * 10.0).round() / 10.0,
            "cycles": info.cycles,
            "instructions": info.instructions,
            "mcusr": info.mcusr,
            "lastReset": reset_name,
            "sleepMode": sleep_name,
            "timers": timers,
            "usarts": usarts,
            "fault": fault,
        }))
    }
}

/// Compact AVR opcode summary for the chip view disassembly pane.
fn disasm_word(flash: &[u8], word_pc: usize) -> (u8, String) {
    let at = word_pc * 2;
    let w = u16::from_le_bytes([flash[at], flash[at + 1]]);
    let rd = (w >> 4) & 0x1F;
    let rr = (w & 0x0F) | ((w >> 5) & 0x10);
    let rdi = 16 + ((w >> 4) & 0x0F);
    let k8 = ((w >> 4) & 0xF0) | (w & 0x0F);
    let w2 = if at + 3 < flash.len() { u16::from_le_bytes([flash[at + 2], flash[at + 3]]) } else { 0 };
    match w {
        0x0000 => (1, "nop".into()),
        0x9508 => (1, "ret".into()),
        0x9518 => (1, "reti".into()),
        0x9588 => (1, "sleep".into()),
        0x95A8 => (1, "wdr".into()),
        0x9598 => (1, "break".into()),
        0x9478 => (1, "sei".into()),
        0x94F8 => (1, "cli".into()),
        _ if (w & 0xFE0E) == 0x940C => (2, format!("jmp {:#06x}", (((((w >> 3) & 0x3E) | (w & 1)) as u32) << 16 | w2 as u32) * 2)),
        _ if (w & 0xFE0E) == 0x940E => (2, format!("call {:#06x}", (((((w >> 3) & 0x3E) | (w & 1)) as u32) << 16 | w2 as u32) * 2)),
        _ if (w & 0xF000) == 0xC000 => (1, format!("rjmp {:+}", (((w & 0x0FFF) as i16) << 4 >> 4) * 2)),
        _ if (w & 0xF000) == 0xD000 => (1, format!("rcall {:+}", (((w & 0x0FFF) as i16) << 4 >> 4) * 2)),
        _ if (w & 0xF000) == 0xE000 => (1, format!("ldi r{rdi}, {k8:#04x}")),
        _ if (w & 0xF800) == 0xB800 => (1, format!("out {:#04x}, r{rd}", ((w >> 5) & 0x30) | (w & 0x0F))),
        _ if (w & 0xF800) == 0xB000 => (1, format!("in r{rd}, {:#04x}", ((w >> 5) & 0x30) | (w & 0x0F))),
        _ if (w & 0xFF00) == 0x9A00 => (1, format!("sbi {:#04x}, {}", (w >> 3) & 0x1F, w & 7)),
        _ if (w & 0xFF00) == 0x9800 => (1, format!("cbi {:#04x}, {}", (w >> 3) & 0x1F, w & 7)),
        _ if (w & 0xFE0F) == 0x9200 => (2, format!("sts {w2:#06x}, r{rd}")),
        _ if (w & 0xFE0F) == 0x9000 => (2, format!("lds r{rd}, {w2:#06x}")),
        _ if (w & 0xFE0F) == 0x920F => (1, format!("push r{rd}")),
        _ if (w & 0xFE0F) == 0x900F => (1, format!("pop r{rd}")),
        _ if (w & 0xFC00) == 0x2C00 => (1, format!("mov r{rd}, r{rr}")),
        _ if (w & 0xFC00) == 0x0C00 => (1, format!("add r{rd}, r{rr}")),
        _ if (w & 0xFC00) == 0x1800 => (1, format!("sub r{rd}, r{rr}")),
        _ if (w & 0xFC00) == 0x1400 => (1, format!("cp r{rd}, r{rr}")),
        _ if (w & 0xF000) == 0x3000 => (1, format!("cpi r{rdi}, {k8:#04x}")),
        _ if (w & 0xFC00) == 0xF000 => (1, format!("brbs {}, {:+}", w & 7, ((((w >> 3) & 0x7F) as i8) << 1 >> 1) as i16 * 2)),
        _ if (w & 0xFC00) == 0xF400 => (1, format!("brbc {}, {:+}", w & 7, ((((w >> 3) & 0x7F) as i8) << 1 >> 1) as i16 * 2)),
        _ if (w & 0xFC00) == 0x2400 => (1, format!("eor r{rd}, r{rr}")),
        _ if (w & 0xFC00) == 0x2000 => (1, format!("and r{rd}, r{rr}")),
        _ if (w & 0xFC00) == 0x2800 => (1, format!("or r{rd}, r{rr}")),
        _ => (1, format!("op {w:#06x}")),
    }
}

impl Part for Board {
    fn avr(&mut self) -> Option<&mut Board> { Some(self) }

    fn touch(&mut self, cx: &Cx, value: &Value) {
        if let Some(down) = value["RESET"].as_bool().filter(|_| cx.flag("firmware")) {
            self.manual_button = down;
            cx.rewired.set(true);
        }
    }

    fn sample_board(&mut self, cx: &Cx, solved: &Solution) -> bool {
        let ground = cx.net("GND");
        let five_net = cx.net("5V");
        let raw_net = cx.net(self.spec.regulator.pin);
        let raw_v = if solved.joined(raw_net, ground) { solved.across(raw_net, ground) } else { 0.0 };
        if (raw_v - self.raw_volts).abs() > 0.25 || ((raw_v > 1.0) != (self.raw_volts > 1.0)) {
            self.raw_volts = raw_v;
            cx.rewired.set(true);
        }
        if !self.firmware {
            return false;
        }
        let vcc = if solved.joined(five_net, ground) { solved.across(five_net, ground) } else { 0.0 };
        self.vcc = vcc;
        let supplied = vcc >= if self.usb || self.raw_volts > 1.0 { 1.8 } else { 2.7 };
        let reset_net = cx.net("RESET");
        let reset_v = if solved.joined(reset_net, ground) { solved.across(reset_net, ground) } else { vcc };
        let held = supplied && (self.manual_button || reset_v < if self.reset_held { 3.0 } else { 1.5 });
        let mut changed = false;

        if supplied != self.supplied {
            self.supplied = supplied;
            self.powered = supplied;
            changed = true;
            if supplied {
                if !held { self.spawn_cpu(cx.now, ResetCause::PowerOn); }
            } else {
                self.halt(cx.now);
            }
        } else if supplied {
            if let Some(cpu) = &mut self.cpu {
                cpu.set_vcc(vcc);
            }
        }

        if held != self.reset_held {
            self.reset_held = held;
            changed = true;
            if held {
                self.halt(cx.now);
                self.resets = self.resets.wrapping_add(1);
            } else if supplied {
                self.spawn_cpu(cx.now, ResetCause::External);
            }
        }

        if self.cpu.is_some() {
            for i in 0..self.spec.pins.len() {
                let p = self.spec.pins[i];
                let net = cx.net(p.name);
                let joined = solved.joined(net, ground);
                let v = if joined { solved.across(net, ground) } else { 0.0 };
                let high = if joined && solved.anchored.get(net) == Some(&true) {
                    let was = self.last_known_in[i].unwrap_or(false);
                    if v > vcc * 0.65 || (was && v > vcc * 0.3) {
                        Some(true)
                    } else if v < vcc * 0.35 || (!was && v < vcc * 0.7) {
                        Some(false)
                    } else {
                        Some(was)
                    }
                } else {
                    None
                };
                self.set_pin_voltage_from_solve(i, v, high, cx.now);
            }
        }
        changed
    }

    fn stamp(&mut self, cx: &Cx, c: &mut Circuit) {
        let ground = cx.net("GND");
        for &(alias, target) in self.spec.aliases {
            if cx.net(alias) != cx.net(target) {
                c.resistor(cx.net(alias), cx.net(target), 0.02);
            }
        }
        let firmware = cx.flag("firmware");
        let usb = cx.flag("usb");
        if self.firmware && !firmware {
            self.halt(cx.now);
            self.pending_upload = None;
            self.baseline_flash = None;
            self.manual_button = false;
            self.reset_held = false;
            self.powered = false;
            self.supplied = false;
        }
        self.firmware = firmware;
        self.usb = usb;
        self.five_el = None;
        self.v33_el = None;

        // An outside supply of 6.6 V or more takes over from USB, as on the real boards.
        let reg = &self.spec.regulator;
        let raw_on = self.raw_volts > if usb { 6.6 } else { 1.0 };
        if raw_on {
            let out = (self.raw_volts - reg.drop).clamp(0.0, 5.0);
            self.five_el = Some(c.limited(cx.net("5V"), ground, out, 0.2, reg.max_ma / 1000.0));
            c.resistor(cx.net(reg.pin), ground, self.raw_volts.max(0.5) / (self.raw_amps + 0.002));
        } else if usb {
            self.five_el = Some(c.limited(cx.net("5V"), ground, 5.0, 0.15, self.spec.supply_max_ma / 1000.0));
        }
        self.outside = raw_on;
        if self.spec.has_3v3 && (usb || raw_on || self.vcc > 4.0) {
            self.v33_el = Some(c.limited(cx.net("3V3"), ground, 3.3, 0.15, self.spec.v33_max_ma / 1000.0));
        }

        if firmware && (usb || raw_on || self.supplied) {
            c.resistor(cx.net("RESET"), cx.net("5V"), 10_000.0);
            if self.manual_button {
                c.resistor(cx.net("RESET"), ground, 0.1);
            }
            return;
        }
        if firmware {
            self.manual_button = false;
            self.reset_held = false;
            return;
        }
        if !usb && !raw_on {
            return;
        }
        // Manual I/O mode (firmware == false).
        let Some(pin) = cx.text("output") else { return };
        if !pin.starts_with('D') || !cx.kind.pins.iter().any(|p| p == pin) { return; }
        match cx.text("level") {
            Some("High") => { c.limited(cx.net(pin), ground, 5.0, 25.0, 0.04); }
            Some("Low") => { c.limited(ground, cx.net(pin), 0.0, 25.0, 0.04); }
            _ => {}
        }
    }

    fn drives(&self, cx: &Cx, out: &mut Vec<Drive>) {
        if !self.firmware || !self.powered || self.reset_held || self.cpu.is_none() || self.fault.is_some() {
            return;
        }
        let gnd = cx.net("GND");
        let vcc = cx.net("5V");
        let hi_v = if self.vcc >= 0.5 { self.vcc.min(5.5) } else { 5.0 };
        for (i, state) in self.last_states.iter().enumerate() {
            let p = self.spec.pins[i];
            if p.port == NO_PORT { continue; }
            let net = cx.net(p.name);
            match state {
                PinState::Low => out.push(Drive { net: gnd, to: net, volts: 0.0, ohms: 25.0, how: How::Gpio40ma }),
                PinState::High => out.push(Drive { net, to: gnd, volts: hi_v, ohms: 25.0, how: How::Gpio40ma }),
                PinState::InputPullUp => out.push(Drive { net, to: vcc, volts: 0.0, ohms: 30_000.0, how: How::Contact }),
                PinState::Input => {}
            }
        }
    }

    fn tick(&mut self, cx: &Cx, _: f64, say: &mut Say) {
        if let Some(el) = self.five_el {
            let amps = cx.amps(el).max(0.0);
            self.raw_amps = amps;
            let ma = amps * 1000.0;
            if self.outside {
                let reg = &self.spec.regulator;
                if ma > reg.max_ma * 0.99 { say.warn(format!("{ma:.0} mA from the board's 5 V regulator, which gives {:.0} mA at most. Feed heavy loads from their own supply.", reg.max_ma)); }
            } else if ma > self.spec.supply_max_ma * 0.99 {
                say.warn(format!("{ma:.0} mA from USB 5 V. The fuse limits it to {:.0} mA, so feed heavy loads from their own supply.", self.spec.supply_max_ma));
            }
        } else {
            self.raw_amps = 0.0;
        }
        if let Some(el) = self.v33_el {
            let ma = cx.amps(el).max(0.0) * 1000.0;
            if ma > self.spec.v33_max_ma * 0.99 {
                say.warn(format!("{ma:.0} mA from the 3.3 V pin, which gives {:.0} mA at most.", self.spec.v33_max_ma));
            }
        }
        let reg = &self.spec.regulator;
        if self.raw_volts > reg.high + 0.5 {
            say.warn(format!("{:.1} V on {} is above the {:.0} V limit of the board's regulator.", self.raw_volts, reg.pin, reg.high));
        } else if !self.usb && self.raw_volts > 0.5 && self.raw_volts < reg.low - 0.1 {
            say.warn(format!("{:.1} V on {} is too low for the board's 5 V regulator, which needs {:.0} to {:.0} V.", self.raw_volts, reg.pin, reg.low, reg.high));
        }
        if let Some(fault) = &self.fault {
            say.warn(fault.clone());
        }
        for (pin, ma) in self.pin_drive_warn.drain(..) {
            say.warn(format!("pin {pin}: {ma:.0} mA. An AVR pin gives 40 mA at most."));
        }
        self.sync_from_cpu();
    }

    fn show(&self, _cx: &Cx, out: &mut Map<String, Value>) {
        if !self.firmware { return; }
        out.insert("cpu".into(), json!(self.spec.chip_spec().name));
        out.insert("powered".into(), json!(self.powered && !self.reset_held));
        out.insert("loaded".into(), json!(self.baseline_flash.is_some()));
        out.insert("resetHeld".into(), json!(self.reset_held));
        out.insert("resetCount".into(), json!(self.resets));
        if let Some(cpu) = &self.cpu {
            out.insert("instructions".into(), json!(cpu.instructions));
            if cpu.sleeping {
                out.insert("asleep".into(), json!("Until an interrupt"));
            }
        }
        if let Some(fault) = &self.fault {
            out.insert("fault".into(), json!(fault));
        }
    }
}
