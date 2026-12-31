//! Arduino Wire master transactions use the same device objects as the ESP32.
//! Callbacks execute on the LX106, with the interrupted registers restored
//! when the guest returns. There are no host callbacks into user code.
use super::{Machine, HZ, NEVER, US};
use emu_core::Core;
use esp_periph::i2c::I2cDevice;
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    rc::Rc,
};
use xtensa_lx7::Lx106;

pub(super) const CALLBACK_RETURN: u32 = 0x40000008;
pub(super) const HOOKS: &[&str] = &[
    "ets_timer_setfn",
    "ets_timer_arm_new",
    "ets_timer_disarm",
    "ets_timer_done",
    "twi_init",
    "twi_setClock",
    "twi_writeTo",
    "twi_readFrom",
    "twi_setClockStretchLimit",
    "twi_status",
    "twi_stop",
    "__attachInterruptFunctionalArg",
    "__detachInterrupt",
    "system_get_cpu_freq",
    "ets_get_cpu_frequency",
    "system_get_vdd33",
    "system_get_chip_id",
];

#[derive(Clone)]
pub(crate) struct Connection {
    pub pins: (u8, u8),
    pub address: u8,
    pub device: Rc<RefCell<dyn I2cDevice>>,
}

#[derive(Default)]
pub(super) struct Wire {
    pub taps: Vec<Connection>,
    pins: Option<(u8, u8)>,
    hz: u32,
}

#[derive(Clone, Copy)]
struct Interrupt {
    call: u32,
    arg: u32,
    mode: u8,
}

// Timer objects remain in guest RAM. Track only the SDK's scheduled
// deadlines and call the compiled sketch's own function with its argument.
struct Timer {
    call: u32,
    arg: u32,
    next: u64,
    period: u64,
}

pub(super) enum Event {
    Timer(u32, u32),
    Pin(usize),
    Received([u8; 6], Vec<u8>),
    Sent([u8; 6], bool),
}

/// Work the SDK does in its own task, by calling into the sketch's program.
pub(super) enum Task {
    Call(u32, Vec<u32>),
    /// a callback whose first argument points at this data, or is null
    Data(u32, Vec<u8>),
    /// `esp2glue_netif_update`: interface index, address, mask and gateway
    Address(u32, u32, [u32; 3], [u8; 6]),
    /// lwIP allocates a buffer, which then goes to its input function for `netif_idx`
    Frame(u32, u32, u32, Vec<u8>),
}
struct Saved {
    cpu: Box<Lx106>,
    next: u64,
    parked: bool,
    frame: Option<(u32, u32, u32, Vec<u8>)>,
}

#[derive(Default)]
pub(super) struct Callbacks {
    tasks: VecDeque<(u64, Task)>,
    /// lwIP is not reentrant. With it running, the SDK's tasks and timers
    /// wait until the sketch yields, as they do on the chip. Pin interrupts
    /// still come at once.
    pub cooperative: bool,
    /// the sketch has yielded or returned from loop()
    pub parked: bool,
    /// it waits for `esp_schedule`, which may also have come already
    pub suspended: bool,
    pub posted: bool,
    /// SDK callback that must finish before the caller's next instruction (e.g. SoftAP netif/dhcps).
    pub immediate: Option<Task>,

    queue: VecDeque<(u64, Event)>,
    handlers: [Option<Interrupt>; 16],
    timers: BTreeMap<u32, Timer>,
    saved: Option<Saved>,
    retired: u64,
    pub dropped: u64,
}
impl Callbacks {
    pub fn push(&mut self, t: u64, e: Event) {
        if self.queue.len() >= 64 {
            self.dropped += 1;
            return;
        }
        let i = self.queue.partition_point(|(time, _)| *time <= t);
        self.queue.insert(i, (t, e));
    }
    pub fn task(&mut self, t: u64, task: Task) {
        let i = self.tasks.partition_point(|(time, _)| *time <= t);
        self.tasks.insert(i, (t, task));
    }
    pub fn waiting_tasks(&self) -> usize {
        self.tasks.len()
    }
    pub fn inside(&self) -> bool {
        self.saved.is_some()
    }
    /// `esp_schedule`: lets the sketch go on from where it was suspended.
    pub fn schedule(&mut self, t: u64) {
        match &mut self.saved {
            Some(s) if self.suspended => {
                s.next = t;
                self.suspended = false;
            }
            _ => self.posted = true,
        }
    }
    fn sdk_may_run(&self) -> bool {
        !self.cooperative || self.parked
    }
    fn first(&self) -> Option<usize> {
        if self.sdk_may_run() {
            return (!self.queue.is_empty()).then_some(0);
        }
        self.queue.iter().position(|(_, e)| matches!(e, Event::Pin(_)))
    }
    pub fn queue_radio_clear(&mut self) {
        self.queue.retain(|(_, e)| matches!(e, Event::Pin(_)));
    }
    pub fn edges(&mut self, t: u64, old: u32, new: u32) {
        let mut changed = (old ^ new) & 0xffff;
        while changed != 0 {
            let pin = changed.trailing_zeros() as usize;
            changed &= changed - 1;
            if let Some(handler) = self.handlers[pin] {
                let rise = new & (1 << pin) != 0;
                if handler.mode == 3 || (handler.mode & 1 != 0) == rise {
                    self.push(t, Event::Pin(pin));
                }
            }
        }
    }
    pub fn due(&self, cpu: &Lx106) -> u64 {
        if self.saved.is_some() || cpu.state().ps & 0xf != 0 {
            return NEVER;
        }
        let queued = self.first().map_or(NEVER, |i| self.queue[i].0);
        if !self.sdk_may_run() {
            return queued;
        }
        let task = self.tasks.front().map_or(NEVER, |(t, _)| *t);
        self.timers.values().map(|v| v.next).fold(queued.min(task), u64::min)
    }
    fn pop(&mut self, now: u64) -> Option<Event> {
        let first = self.first();
        let queued = first.map_or(NEVER, |i| self.queue[i].0);
        let may_run = self.sdk_may_run();
        if let Some(timer) = self
            .timers
            .values_mut()
            .filter(|_| may_run)
            .min_by_key(|v| v.next)
            .filter(|v| v.next <= now && v.next < queued)
        {
            // A masked interrupt should not produce an unbounded burst on
            // return. Skip missed slots without shifting the timer's phase.
            timer.next = if timer.period == 0 {
                NEVER
            } else {
                now.saturating_add(timer.period - (now - timer.next) % timer.period)
            };
            return Some(Event::Timer(timer.call, timer.arg));
        }
        self.queue.remove(first?).filter(|(t, _)| *t <= now).map(|(_, event)| event)
    }
}
impl Machine {
    pub(super) fn instructions(&self) -> u64 {
        self.cpu.insn_count() + self.callbacks.retired
    }
    pub(super) fn dispatch(&mut self, t: u64) -> Result<(), String> {
        if self.callbacks.due(&self.cpu) > t {
            return Ok(());
        }
        let task = self.callbacks.sdk_may_run()
            && self.callbacks.tasks.front().is_some_and(|(due, _)| *due <= t);
        let sp = self
            .cpu
            .get_ar(1)
            .checked_sub(320)
            .ok_or("ESP8266 callback stack exhausted")?
            & !15;
        if task {
            let (_, task) = self.callbacks.tasks.pop_front().unwrap();
            return self.start_task(t, sp, task);
        }
        let Some(event) = self.callbacks.pop(t) else {
            return Ok(());
        };
        let (pc, args) = match event {
            Event::Timer(pc, arg) => (pc, [arg, 0, 0]),
            Event::Pin(pin) => {
                let Some(h) = self.callbacks.handlers[pin] else {
                    return Ok(());
                };
                (h.call, [h.arg, 0, 0])
            }
            Event::Received(mac, bytes) => {
                if !self.radio.on() || self.radio.recv_cb == 0 {
                    return Ok(());
                }
                let dst = self
                    .mem
                    .data_mut(sp, 8 + bytes.len())
                    .map_err(|_| "ESP-NOW receive stack exhausted")?;
                dst[..6].copy_from_slice(&mac);
                dst[8..].copy_from_slice(&bytes);
                (self.radio.recv_cb, [sp, sp + 8, bytes.len() as u32])
            }
            Event::Sent(mac, ack) => {
                if !self.radio.on() || self.radio.sent_cb == 0 {
                    return Ok(());
                }
                self.mem
                    .data_mut(sp, 6)
                    .map_err(|_| "ESP-NOW send stack exhausted")?
                    .copy_from_slice(&mac);
                (self.radio.sent_cb, [sp, u32::from(!ack), 0])
            }
        };
        self.enter(t, sp, pc, &args, None);
        Ok(())
    }
    pub(super) fn run_immediate(&mut self, t: u64, task: Task) -> Result<(), String> {
        let sp = self
            .cpu
            .get_ar(1)
            .checked_sub(320)
            .ok_or("ESP8266 callback stack exhausted")?
            & !15;
        self.start_task(t, sp, task)
    }
    fn start_task(&mut self, t: u64, sp: u32, task: Task) -> Result<(), String> {
        let bad = |_| "ESP8266 system stack exhausted";
        match task {
            Task::Call(pc, args) => self.enter(t, sp, pc, &args, None),
            Task::Data(pc, data) => {
                self.mem.data_mut(sp, data.len()).map_err(bad)?.copy_from_slice(&data);
                let at = if data.is_empty() { 0 } else { sp };
                self.enter(t, sp, pc, &[at, 0], None);
            }
            Task::Address(pc, idx, ip, mac) => {
                // the seventh argument, the MTU, travels on the stack
                let out = self.mem.data_mut(sp, 32).map_err(bad)?;
                out[..4].copy_from_slice(&1500u32.to_le_bytes());
                out[16..22].copy_from_slice(&mac);
                self.enter(t, sp, pc, &[idx, ip[0], ip[1], ip[2], 6, sp + 16], None);
            }
            Task::Frame(pc, input, idx, frame) => {
                self.mem.data_mut(sp, 8).map_err(bad)?.fill(0);
                let args = [frame.len() as u32, sp, sp + 4];
                self.enter(t, sp, pc, &args, Some((input, idx, sp, frame)));
            }
        }
        Ok(())
    }
    /// Interrupts the sketch with a call that returns to `CALLBACK_RETURN`.
    fn enter(&mut self, t: u64, sp: u32, pc: u32, args: &[u32], frame: Option<(u32, u32, u32, Vec<u8>)>) {
        if pc == 0 {
            return;
        }
        self.callbacks.saved = Some(Saved {
            cpu: Box::new(self.cpu.clone()),
            next: self.next,
            parked: std::mem::take(&mut self.callbacks.parked),
            frame,
        });
        self.next = t;
        self.cpu.set_ar(0, CALLBACK_RETURN);
        self.cpu.set_ar(1, sp);
        for (i, arg) in args.iter().enumerate() {
            self.cpu.set_ar(2 + i as u8, *arg);
        }
        self.cpu.set_pc(pc);
    }
    pub(super) fn finish_callback(&mut self) {
        if let Some(mut saved) = self.callbacks.saved.take() {
            if let Some((input, idx, at, frame)) = saved.frame.take() {
                let word = |m: &super::Memory, at| {
                    m.data(at, 4).map_or(0, |b| u32::from_le_bytes(b.try_into().unwrap()))
                };
                let (buffer, data) = (word(&self.mem, at), word(&self.mem, at + 4));
                // Out of memory on the board: the frame is lost, like on the air.
                if buffer != 0 {
                    if let Ok(out) = self.mem.data_mut(data, frame.len()) {
                        out.copy_from_slice(&frame);
                    }
                    self.callbacks.saved = Some(saved);
                    self.cpu.set_ar(0, CALLBACK_RETURN);
                    self.cpu.set_ar(1, at);
                    self.cpu.set_ar(2, idx);
                    self.cpu.set_ar(3, buffer);
                    self.cpu.set_pc(input);
                    return;
                }
                self.station.dropped += 1;
            }
            self.callbacks.retired += self.cpu.insn_count() - saved.cpu.insn_count();
            self.cpu = *saved.cpu;
            self.callbacks.parked = saved.parked;
            self.next = self.next.max(saved.next);
        } else {
            self.fault = Some("Unexpected ESP8266 callback return.".into());
        }
    }
    fn transfer(
        &mut self,
        read: bool,
        addr: u32,
        buf: u32,
        size: u32,
        stop: bool,
    ) -> Result<u32, String> {
        if addr > 0x7f || size > 255 {
            return Ok(1);
        }
        let Some(pins) = self.wire.pins else {
            return Ok(4);
        };
        let clocks = 9 * (u64::from(size) + 1) + u64::from(stop);
        self.next += clocks * HZ / u64::from(self.wire.hz.max(1));
        let Some(tap) = self
            .wire
            .taps
            .iter()
            .find(|x| x.pins == pins && x.address == addr as u8)
        else {
            return Ok(2);
        };
        let mut dev = tap.device.borrow_mut();
        if !dev.start_address(tap.address, addr as u8, read) {
            return Ok(2);
        }
        let mut status = 0;
        if size != 0 && read {
            let dst = self
                .mem
                .data_mut(buf, size as usize)
                .map_err(|_| "Invalid I2C read buffer.")?;
            for b in dst {
                *b = dev.read();
            }
        } else if size != 0 {
            let src = self
                .mem
                .data(buf, size as usize)
                .map_err(|_| "Invalid I2C write buffer.")?;
            for &b in src {
                if !dev.write(b) {
                    status = 3;
                    break;
                }
            }
        }
        if stop || status != 0 {
            dev.stop();
        }
        Ok(status)
    }
    pub(super) fn io_call(&mut self, name: &str, now: u64) -> Result<u32, String> {
        let [a, b, c, d] = [2, 3, 4, 5].map(|r| self.cpu.get_ar(r));
        Ok(match name {
            "ets_timer_setfn" => {
                if !self.callbacks.timers.contains_key(&a) && self.callbacks.timers.len() >= 64 {
                    return Err("ESP8266 timer limit reached. Reuse or release timers.".into());
                }
                self.mem
                    .data_mut(a, 4)
                    .map_err(|_| "Invalid timer address.")?;
                self.callbacks.timers.insert(
                    a,
                    Timer {
                        call: b,
                        arg: c,
                        next: NEVER,
                        period: 0,
                    },
                );
                0
            }
            "ets_timer_arm_new" => {
                let timer = self
                    .callbacks
                    .timers
                    .get_mut(&a)
                    .ok_or("Set the timer callback before starting it.")?;
                let period = u64::from(b.max(1)) * US * if d != 0 { 1000 } else { 1 };
                timer.next = now.saturating_add(period);
                timer.period = if c != 0 { period } else { 0 };
                0
            }
            "ets_timer_disarm" => {
                if let Some(timer) = self.callbacks.timers.get_mut(&a) {
                    timer.next = NEVER;
                }
                0
            }
            "ets_timer_done" => {
                self.callbacks.timers.remove(&a);
                0
            }
            "twi_init" => {
                if a > 16 || b > 16 || a == b {
                    return Err("Wire.begin needs two different exposed GPIO pins.".into());
                }
                self.wire.pins = Some((a as u8, b as u8));
                self.wire.hz = 100_000;
                self.next += US;
                0
            }
            "twi_setClock" => {
                self.wire.hz = a.clamp(1000, 1_000_000);
                0
            }
            "twi_stop" => {
                self.wire.pins = None;
                0
            }
            "twi_status" | "twi_setClockStretchLimit" => 0,
            "twi_readFrom" | "twi_writeTo" => {
                return self.transfer(name == "twi_readFrom", a, b, c, d != 0)
            }
            "__attachInterruptFunctionalArg" => {
                if a > 15 {
                    return Err(
                        "Use GPIO0 through GPIO15 for an ESP8266 external interrupt.".into(),
                    );
                }
                self.callbacks.handlers[a as usize] = (b != 0).then_some(Interrupt {
                    call: b,
                    arg: c,
                    mode: d as u8,
                });
                0
            }
            "__detachInterrupt" => {
                if let Some(h) = self.callbacks.handlers.get_mut(a as usize) {
                    *h = None;
                }
                self.callbacks
                    .queue
                    .retain(|(_, e)| !matches!(e, Event::Pin(pin) if *pin==a as usize));
                0
            }
            "system_get_cpu_freq" | "ets_get_cpu_frequency" => 80,
            "system_get_vdd33" => 3300,
            "system_get_chip_id" => {
                u32::from_be_bytes([0, self.radio.mac[3], self.radio.mac[4], self.radio.mac[5]])
            }
            _ => return Err("Unsupported ESP8266 peripheral.".into()),
        })
    }
}
