//! Arduino-on-LX106 execution for the NodeMCU and D1 mini. The linked sketch
//! and its libraries execute on the interpreter. The simulator supplies the
//! services normally provided by the boot ROM and the NONOS scheduler.
mod board;
mod keep;
mod memory;
mod ota;
mod serial;
mod peripherals;
mod radio;
mod services;
mod spi;
mod station;
mod system;
pub(crate) use board::PINS;
pub(crate) use peripherals::Connection;
pub(crate) use radio::Packet;

use crate::parts::{HZ, US};
pub use board::Board;
pub use ota::verify_image;
use emu_core::{Bus, Core, StepKind};
use memory::{Memory, DRAM, IRAM, IROM, STACK};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use xtensa_lx7::Lx106;

const CYCLE: u64 = HZ / 80_000_000;
const ROM: u32 = 0x4000_0000;
const CODE_END: u32 = 0x4030_0000;
const RETURN: u32 = 0x4000_0004;
const NEVER: u64 = u64::MAX;

pub struct Program {
    initial: Memory,
    start: Vec<u32>,
    /// what one turn of the core's loop task calls, loop() first
    turn: Vec<u32>,
    glue: Option<station::Glue>,
    reset_info: Option<u32>,
    /// the SDK's pointer to the board's network name, which the core writes through
    hostname: Option<u32>,
    hooks: HashMap<u32, &'static str>,
    /// one bit per address that has a hook, checked before every instruction
    hooked: Vec<u64>,
    symbols: BTreeMap<u32, String>,
}

impl Program {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        Self::parse_with_bin(bytes, None)
    }
    pub fn parse_with_bin(bytes: &[u8], bin: Option<&[u8]>) -> Result<Self, String> {
        if bytes.len() > 16 * 1024 * 1024 || bytes.get(16..20) != Some(&[2, 0, 94, 0]) {
            return Err("Expected an Arduino ESP8266 Xtensa executable ELF (up to 16 MiB).".into());
        }
        let elf = esp_soc::elf::parse(bytes)?;
        let mut mem = Memory::new();
        let mut ranges = Vec::new();
        for segment in &elf.segments {
            let addr = segment.vaddr;
            let len = segment.memsz as usize;
            if len == 0 {
                continue;
            }
            let end = addr
                .checked_add(segment.memsz)
                .ok_or("Overflow in ELF segment")?;
            if ranges.iter().any(|&(a, b)| addr < b && end > a) {
                return Err("Overlapping ELF segments".into());
            }
            ranges.push((addr, end));
            let buf = if addr >= IROM && end <= IROM + 0x100000 {
                let flash = Arc::make_mut(&mut mem.flash);
                flash.resize(flash.len().max((end - IROM) as usize + 4), 0);
                &mut flash[(addr - IROM) as usize..(end - IROM) as usize]
            } else {
                if addr >= DRAM && end <= 0x40000000 {
                    mem.heap_start = mem.heap_start.max(end);
                }
                mem.data_mut(addr, len)
                    .map_err(|_| format!("Unsupported LX106 segment at {addr:#010x}"))?
            };
            buf[..segment.data.len()].copy_from_slice(&segment.data);
        }
        let valid = |pc: u32| pc >= IRAM && ranges.iter().any(|&(a, b)| pc >= a && pc < b);
        let required = |name: &str| {
            elf.by_name
                .get(name)
                .copied()
                .filter(|x| valid(*x))
                .ok_or_else(|| {
                    format!(
                        "Missing ESP8266 {name} symbol. Recompile the Arduino sketch with symbols."
                    )
                })
        };
        let mut start = Vec::new();
        if let (Some(&lo), Some(&hi)) = (
            elf.by_name.get("__init_array_start"),
            elf.by_name.get("__init_array_end"),
        ) {
            if hi < lo || hi - lo > 4096 || (hi - lo) % 4 != 0 {
                return Err("Invalid ESP8266 constructor list".into());
            }
            for entry in mem
                .data(lo, (hi - lo) as usize)
                .map_err(|_| "Missing constructor list")?
                .chunks_exact(4)
                .rev()
            {
                let pc = u32::from_le_bytes(entry.try_into().unwrap());
                if !valid(pc) {
                    return Err("Invalid ESP8266 constructor address".into());
                }
                start.push(pc);
            }
        }
        // The SDK starts lwIP before it calls the sketch's constructors.
        let glue = station::Glue::find(&elf.by_name);
        if let Some(glue) = &glue {
            start.insert(0, glue.init);
        }
        start.push(required("setup")?);
        let mut turn = vec![required("loop")?];
        turn.extend(
            ["_Z23run_scheduled_functionsv", "_Z33run_scheduled_recurrent_functionsv", "_Z14serialEventRunv"]
                .iter()
                .filter_map(|n| elf.by_name.get(*n).copied().filter(|x| valid(*x))),
        );
        let reset_info = elf.by_name.get("resetInfo").copied().filter(|a| mem.data(*a, 28).is_ok());
        let hostname = elf.by_name.get("wifi_station_hostname").copied().filter(|a| mem.data(*a, 4).is_ok());
        let hooks = services::HOOKS
            .iter()
            .chain(serial::HOOKS)
            .chain(peripherals::HOOKS)
            .chain(radio::HOOKS)
            .chain(station::HOOKS)
            .chain(system::HOOKS)
            .filter_map(|&name| {
                let &addr = elf.by_name.get(name)?;
                (ROM..CODE_END).contains(&addr).then_some((addr, name))
            })
            .collect::<HashMap<u32, &'static str>>();
        let mut hooked = vec![0; (CODE_END - ROM) as usize / 64];
        for at in hooks.keys() {
            hooked[(at - ROM) as usize / 64] |= 1 << (at % 64);
        }
        if let Some(bin) = bin.filter(|b| b.len() >= 4) {
            let flash = Arc::make_mut(&mut mem.flash);
            let hdr_len = bin.len().min(0x1018);
            flash.resize(flash.len().max(hdr_len), 0);
            flash[..hdr_len].copy_from_slice(&bin[..hdr_len]);
            mem.spi_image = Arc::new(bin.to_vec());
        } else {
            let flash = Arc::make_mut(&mut mem.flash);
            if flash.len() < 4 {
                flash.resize(4, 0);
            }
            if flash[0] == 0 {
                flash[..4].copy_from_slice(&[0xe9, 0x02, 0x02, 0x40]);
            }
            mem.spi_image = mem.flash.clone();
        }
        Ok(Self {
            initial: mem,
            start,
            turn,
            glue,
            reset_info,
            hostname,
            hooks,
            hooked,
            symbols: elf.symbols,
        })
    }
    #[inline]
    fn hook(&self, pc: u32) -> Option<&'static str> {
        let word = self.hooked.get(pc.wrapping_sub(ROM) as usize / 64)?;
        if word >> (pc % 64) & 1 == 0 {
            return None;
        }
        self.hooks.get(&pc).copied()
    }
    fn function(&self, pc: u32) -> String {
        if let Some(name) = self.hooks.get(&pc) {
            return name.to_string();
        }
        let Some((&at, name)) = self.symbols.range(..=pc).next_back() else {
            return String::new();
        };
        if pc - at > 0x2000 {
            return String::new();
        }
        let pretty = cpp_demangle::Symbol::new(name)
            .ok()
            .map(|s| s.to_string())
            .unwrap_or_else(|| name.clone());
        pretty.chars().take(120).collect()
    }
}

#[derive(Clone, Copy)]
struct Wave {
    high: u64,
    low: u64,
    next: u64,
    end: u64,
    pwm: bool,
    pending: Option<(u64, u64)>,
}

struct Machine {
    program: Arc<Program>,
    ota: Arc<HashMap<[u8; 32], Arc<Program>>>,
    callbacks: peripherals::Callbacks,
    radio: radio::Radio,
    station: station::Station,
    sleep: Option<system::Sleep>,
    wire: peripherals::Wire,
    cpu: Lx106,
    decoded: xtensa_lx7::DecodeCache,
    mem: Memory,
    // A CPU burst may discover an output write a few cycles ahead. Publish
    // it at the instruction timestamp, never at the start of the burst.
    visible: memory::Gpio,
    /// something the circuit can feel happened since it last looked
    felt: bool,
    publish_at: u64,
    ran_at: u64,
    entry: usize,
    start: u64,
    next: u64,
    /// when the sketch last went on after yielding
    resumed: u64,
    waves: [Option<Wave>; 17],
    pwm_hz: u32,
    serial: serial::Serial,
    fault: Option<String>,
    measured: (u64, u64),
}
impl Machine {
    fn new(
        program: Arc<Program>,
        ota: Arc<HashMap<[u8; 32], Arc<Program>>>,
        now: u64,
        mac: [u8; 6],
        keep: keep::Keep,
        boot_mode: u8,
    ) -> Self {
        let mut cpu = Lx106::new();
        cpu.set_approximate_cpi(1);
        cpu.write_sr(230, 0);
        cpu.set_ar(1, STACK);
        cpu.set_ar(0, RETURN);
        cpu.set_pc(program.start[0]);
        let mut mem = program.initial.clone();
        mem.keep = keep;
        mem.gpio.boot_mode = boot_mode;
        if let Some(at) = program.reset_info {
            let reason = mem.keep.reason.to_le_bytes();
            if let Ok(out) = mem.data_mut(at, 4) {
                out.copy_from_slice(&reason);
            }
        }
        let mut callbacks = peripherals::Callbacks::default();
        callbacks.cooperative = program.glue.is_some();
        let mut machine = Self {
            mem,
            cpu,
            decoded: Default::default(),
            program,
            ota,
            callbacks,
            station: Default::default(),
            sleep: None,
            resumed: now,
            radio: radio::Radio::new(mac),
            wire: Default::default(),
            entry: 0,
            ran_at: now,
            start: now,
            next: now,
            visible: Default::default(),
            felt: true,
            publish_at: NEVER,
            waves: [None; 17],
            pwm_hz: 1000,
            serial: serial::Serial::new(now),
            fault: None,
            measured: (0, now),
        };
        let saved = machine.saved_station();
        machine.station.load(saved);
        machine.name_station();
        machine
    }
    fn publish(&mut self) {
        self.visible = self.mem.gpio.clone();
        self.felt = true;
    }
    fn due(&self) -> Option<u64> {
        if self.fault.is_some() {
            return None;
        }
        let sleep = self.sleep.map_or(NEVER, |s| s.due());
        if self.asleep() {
            return (sleep != NEVER).then(|| sleep.max(self.ran_at));
        }
        let due =
            self.waves
                .iter()
                .flatten()
                .fold(
                    self.next
                        .min(self.publish_at)
                        .min(self.mem.spi.due())
                        .min(self.serial.due())
                        .min(sleep)
                        .min(self.station.due())
                        .min(self.callbacks.due(&self.cpu)),
                    |t, w| t.min(w.next).min(w.end),
                );
        (due != NEVER).then(|| due.max(self.ran_at))
    }
    fn wave(&mut self, pin: u32, high: u64, low: u64, duration: u64, pwm: bool, now: u64) -> u32 {
        let pin = pin as usize;
        if pin >= 17 {
            return 0;
        }
        let end = if duration == 0 {
            NEVER
        } else {
            now.saturating_add(duration)
        };
        // Servo and PWM writes inside loop() must not insert a second edge
        // or keep extending the current pulse. Latch updates on the next rise.
        if let Some(w) = &mut self.waves[pin] {
            if w.end == NEVER && end == NEVER && pwm == w.pwm && high != 0 && low != 0 {
                w.pending = ((high, low) != (w.high, w.low)).then_some((high, low));
                return 1;
            }
        }
        self.mem.gpio.level(pin, high != 0);
        self.waves[pin] = if high == 0 || low == 0 {
            None
        } else {
            Some(Wave {
                high,
                low,
                next: now + high,
                end,
                pwm,
                pending: None,
            })
        };
        1
    }
    fn run(&mut self, now: u64, one: bool) {
        if self.fault.is_some() {
            return;
        }
        self.ran_at = now;
        if self.slumber(now) {
            return;
        }
        if self.station.due() <= now {
            self.station_step(now);
        }
        if now >= self.publish_at || one {
            self.publish();
            self.publish_at = NEVER;
        }
        self.mem.gpio.changed = false;
        self.mem.spi.edge(now, &mut self.mem.gpio);
        for (pin, wave) in self.waves.iter_mut().enumerate() {
            let Some(w) = wave else {
                continue;
            };
            if now >= w.end {
                self.mem.gpio.level(pin, false);
                *wave = None;
            } else if now >= w.next {
                let high = self.mem.gpio.output & (1 << pin) == 0;
                if high {
                    if let Some((h, l)) = w.pending.take() {
                        w.high = h;
                        w.low = l;
                    }
                }
                self.mem.gpio.level(pin, high);
                w.next = now + if high { w.high } else { w.low };
            }
        }
        if self.mem.gpio.changed {
            self.publish();
        }
        self.wire_levels(now);
        if let Err(msg) = self.dispatch(now) {
            self.fault = Some(msg);
            return;
        }
        if now < self.next && !one {
            return;
        }
        let elapsed = now.saturating_sub(self.start) / CYCLE;
        let adjust = (elapsed as u32).wrapping_sub(self.cpu.state().ccount);
        if !one {
            self.cpu.advance_cycles(adjust);
        }
        self.mem.gpio.changed = false;
        self.next = now;
        if std::mem::take(&mut self.callbacks.parked) {
            self.resumed = now;
            self.callbacks.suspended = false;
        }
        // Only a hook or a change of the interrupt level moves this deadline.
        let mut level = self.cpu.state().ps & 15;
        let mut stop = self.interruption();
        let bound = if one { 1 } else { 256 };
        for _ in 0..bound {
            let t = self.next;
            let pc = self.cpu.pc();
            self.mem.micros = (t.saturating_sub(self.start) / US) as u32;
            self.next += CYCLE;
            if let Some(name) = self.program.hook(pc) {
                if name == "system_restart" {
                    // Preserve the external bus connections and bytes already
                    // sent to the host. All guest RAM, timers and radio state reset.
                    let mut keep = std::mem::take(&mut self.mem.keep);
                    let mut next_prog = self.program.clone();
                    let mut eboot_msg: Option<&'static str> = None;
                    match ota::apply_eboot(&mut keep.rtc, &keep.flash, &self.mem.spi_image, &self.ota) {
                        ota::ApplyResult::None => {}
                        ota::ApplyResult::Updated(prog, _staged) => {
                            keep.flash.program(&prog.initial.spi_image);
                            next_prog = prog;
                            eboot_msg = Some("@cp:0\nld\n");
                        }
                        ota::ApplyResult::Failed(msg) => {
                            eboot_msg = Some(msg);
                        }
                    }
                    keep.reason = keep::reason::RESTART;
                    let mut fresh = Self::new(
                        next_prog,
                        self.ota.clone(),
                        t,
                        self.radio.mac,
                        keep,
                        self.mem.gpio.boot_mode,
                    );
                    fresh.wire.taps = std::mem::take(&mut self.wire.taps);
                    fresh.station.ap = self.station.ap.take();
                    fresh.station.signal = self.station.signal;
                    fresh.station.heard = std::mem::take(&mut self.station.heard);
                    fresh.mem.tx = std::mem::take(&mut self.mem.tx);
                    fresh.serial.out = std::mem::take(&mut self.serial.out);
                    // the characters on their way keep the line busy
                    fresh.serial.free = self.serial.free;
                    if let Some(msg) = eboot_msg {
                        fresh.mem.tx.extend_from_slice(msg.as_bytes());
                    }
                    fresh.next = t + 1000 * US;
                    *self = fresh;
                    break;
                }
                match self.service(name, t) {
                    Ok(v) => {
                        self.cpu.return_from_stub(&mut self.mem, v);
                        if let Some(task) = self.callbacks.immediate.take() {
                            if let Err(e) = self.run_immediate(t, task) {
                                self.fault = Some(format!("ESP8266 {name} at {pc:#010x}. {e}"));
                                break;
                            }
                            self.next = t;
                        }
                        stop = self.interruption();
                    }
                    Err(e) => {
                        self.fault = Some(format!("ESP8266 {name} at {pc:#010x}. {e}"));
                        break;
                    }
                }
            } else {
                let kind = self.cpu.step_cached(&mut self.mem, &mut self.decoded);
                if !matches!(kind, StepKind::Retired) {
                    self.fault=Some(format!("LX106 stopped in {} at {pc:#010x} ({:?}, last address {:#010x}). Check the sketch or peripheral support.",self.program.function(pc),kind,self.mem.last_access));
                    break;
                }
            }
            if let Some(end) = self.mem.spi.begin(t, &mut self.mem.gpio) {
                self.next = end;
            }
            if self.cpu.pc() == peripherals::CALLBACK_RETURN {
                self.finish_callback();
                break;
            }
            if self.cpu.pc() == RETURN {
                self.entry = self.entry.saturating_add(1);
                let (start, turn) = (&self.program.start, &self.program.turn);
                let at = self.entry.saturating_sub(start.len()) % turn.len();
                let pc = start.get(self.entry).copied().unwrap_or(turn[at]);
                self.cpu.set_ar(0, RETURN);
                self.cpu.set_pc(pc);
                // Return control to the cooperative SDK between loop() calls.
                if self.entry > self.program.start.len() && at == 0 {
                    self.next += 50 * US;
                    self.callbacks.parked = true;
                }
            }
            if self.mem.gpio.changed {
                if t <= now || one {
                    self.publish();
                } else {
                    self.publish_at = t;
                }
                break;
            }
            if self.cpu.state().ps & 15 != level {
                level = self.cpu.state().ps & 15;
                stop = self.interruption();
            }
            if one || self.next > t + CYCLE || stop <= self.next {
                break;
            }
        }
    }
    /// When something other than the next instruction has to happen.
    fn interruption(&self) -> u64 {
        let waves = self.waves.iter().flatten().map(|w| w.next.min(w.end));
        waves.fold(self.callbacks.due(&self.cpu).min(self.mem.spi.due()).min(self.serial.due()), u64::min)
    }
    fn look(&mut self, now: u64) -> Value {
        let pc = self.cpu.pc();
        let mut at = pc;
        let mut code = Vec::new();
        for _ in 0..9 {
            let Ok(bytes) = self.mem.fetch(at) else {
                break;
            };
            code.push(json!([format!("{at:08x}"), self.cpu.disasm(at, bytes)]));
            at += Lx106::insn_len(bytes);
        }
        let insns = self.instructions();
        let dt = now.saturating_sub(self.measured.1);
        let rate = if dt == 0 {
            0.
        } else {
            (insns - self.measured.0) as f64 * 240.0 / dt as f64
        };
        self.measured = (insns, now);
        json!({"cores":[{"pc":format!("{pc:08x}"),"in":self.program.function(pc),"from":self.program.function(self.cpu.get_ar(0).saturating_sub(3)),"a":(0..16).map(|r|format!("{:08x}",self.cpu.get_ar(r))).collect::<Vec<_>>(),"ps":format!("{:08x}",self.cpu.state().ps),"waiting":self.next>now.saturating_add(256*CYCLE),"code":code}],
            "mips":(rate*10.).round()/10.,"cycles":now.saturating_sub(self.start)/CYCLE,"instructions":insns,"arch":"LX106","fault":self.fault})
    }
}
