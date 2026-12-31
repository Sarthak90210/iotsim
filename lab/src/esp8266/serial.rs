//! The two UARTs. The core keeps what it knows about a port in a `uart_t` in the sketch's own memory, so its
//! `swap()`, `set_tx()` and `operator bool` run as they are. Bytes leave as whole frames with a time and a pin.
use super::{services::invalid, Machine, NEVER, US};
use emu_core::Bus;
use crate::ear::{wave, Ear};
use crate::parts::HZ;
use std::collections::VecDeque;

pub(super) const HOOKS: &[&str] = &[
    "uart_init",
    "uart_uninit",
    "uart_set_baudrate",
    "uart_resize_rx_buffer",
    "uart_rx_available",
    "uart_peek_char",
    "uart_peek_available",
    "uart_peek_buffer",
    "uart_peek_consume",
    "uart_read_char",
    "uart_read",
    "uart_write_char",
    "uart_write",
    "uart_tx_free",
    "uart_wait_tx_empty",
    "uart_flush",
    "uart_has_overrun",
    "uart_has_rx_error",
    "ets_uart_putc1",
    "uart_set_debug",
];
/// The layout of `uart_t` in the core's uart.cpp.
const BAUD: u32 = 4;
const RX_ON: u32 = 8;
const TX_ON: u32 = 9;
const OVERRUN: u32 = 10;
const RX_PIN: u32 = 12;
const TX_PIN: u32 = 13;
const RX_BUFFER: u32 = 16;
const NO_PIN: u8 = 255;
const FIFO: u64 = 128;
/// How long before its start bit a byte is handed to the wire.
const LEAD: u64 = 2000 * US;

/// One byte on its way out: when its start bit falls, the GPIO, the speed and the byte.
pub(crate) type Sent = (u64, u8, u32, u8);

pub(super) struct Serial {
    /// the `uart_t` of each port the sketch has open
    ports: [u32; 2],
    pub(super) free: [u64; 2],
    /// what each port still has to send, in order
    pub out: [VecDeque<Sent>; 2],
    ear: Ear,
    /// bytes from a wire, with the end of their stop bit
    arriving: VecDeque<(u64, u8)>,
    /// levels that another board's UART puts on pins the sketch reads itself
    levels: VecDeque<(u64, u8, bool)>,
    /// the pins whose level comes from `levels` at the moment
    pub held: u32,
}
impl Serial {
    pub fn new(now: u64) -> Self {
        Serial { ports: [0; 2], free: [now; 2], out: Default::default(), ear: Ear::default(), arriving: VecDeque::new(), levels: VecDeque::new(), held: 0 }
    }
    pub fn due(&self) -> u64 {
        let leaves = self.out.iter().filter_map(|q| q.front()).map(|s| s.0.saturating_sub(LEAD)).min();
        self.levels.front().map_or(NEVER, |l| l.0).min(leaves.unwrap_or(NEVER))
    }
    /// Takes the bytes that go on the wire now or very soon. A long print leaves at the speed of
    /// the port, so that whoever listens never gets more at once than a wire could carry.
    pub fn leaving(&mut self, now: u64) -> Vec<Sent> {
        let mut out = Vec::new();
        for q in &mut self.out { while let Some(s) = q.pop_front_if(|s| s.0 <= now + LEAD) { out.push(s); } }
        out.sort_by_key(|s| s.0);
        out
    }
}

impl Machine {
    fn uart_byte(&self, port: usize, at: u32) -> u8 { self.mem.data(self.serial.ports[port] + at, 1).map_or(0, |b| b[0]) }
    fn uart_word(&self, at: u32) -> u32 { self.mem.data(at, 4).map_or(0, |b| u32::from_le_bytes(b.try_into().unwrap())) }
    fn put(&mut self, at: u32, bytes: &[u8]) { if let Ok(m) = self.mem.data_mut(at, bytes.len()) { m.copy_from_slice(bytes); } }
    fn port_of(&self, uart: u32) -> Option<usize> { (uart != 0).then(|| self.serial.ports.iter().position(|p| *p == uart))? }
    /// The GPIO on which a port sends, while it is open.
    pub(super) fn tx_pin(&self, port: usize) -> Option<u8> {
        (self.serial.ports[port] != 0 && self.uart_byte(port, TX_ON) != 0).then(|| self.uart_byte(port, TX_PIN)).filter(|p| *p < 16)
    }
    /// The GPIO that Serial listens to. Only UART0 can receive.
    pub(super) fn rx_pin(&self) -> Option<u8> {
        (self.serial.ports[0] != 0 && self.uart_byte(0, RX_ON) != 0).then(|| self.uart_byte(0, RX_PIN)).filter(|p| *p < 16)
    }
    /// The USB chip of the board sits on GPIO1 and GPIO3.
    pub(super) fn usb_hears(&self) -> bool { self.serial.ports[0] == 0 || self.rx_pin() == Some(3) }
    fn baud_of(&self, port: usize) -> u32 { if self.serial.ports[port] == 0 { 115_200 } else { self.uart_word(self.serial.ports[port] + BAUD).clamp(300, 4_000_000) } }
    fn rx_room(&self) -> usize { self.uart_word(self.uart_word(self.serial.ports[0] + RX_BUFFER)) as usize + FIFO as usize }

    /// Sends bytes. A full FIFO holds the sketch up, so that long prints cannot flood the host.
    fn uart_send(&mut self, now: u64, port: usize, bytes: &[u8]) {
        let baud = self.baud_of(port);
        let frame = 10 * HZ / u64::from(baud);
        let pin = if self.serial.ports[port] == 0 { Some(1) } else { self.tx_pin(port) };
        for &byte in bytes {
            let start = self.serial.free[port].max(now);
            self.serial.free[port] = start + frame;
            if pin == Some(1) { self.mem.transmit(byte); }
            if let Some(pin) = pin { self.serial.out[port].push_back((start, pin, baud, byte)); }
        }
        self.next = self.next.max(self.serial.free[port].saturating_sub(frame * FIFO));
    }

    /// A byte that another board's UART puts on the wire of `pin`.
    pub(super) fn wire_byte(&mut self, pin: u8, start: u64, baud: u32, byte: u8) {
        if self.rx_pin() == Some(pin) {
            for (t, level) in wave(start, baud, byte) { self.ear_hears(t, level); }
            self.ear_until(start + 10 * HZ / u64::from(baud.max(1)));
        } else if self.mem.gpio.enabled >> pin & 1 == 0 && self.serial.levels.len() < 65536 {
            let after = self.serial.levels.back().map_or(0, |l| l.0);
            self.serial.levels.extend(wave(start, baud, byte).map(|(t, level)| (t.max(after), pin, level)));
        }
    }
    pub(super) fn ear_hears(&mut self, t: u64, level: bool) { let byte = self.serial.ear.hear(t, level); self.serial.arriving.extend(byte); }
    pub(super) fn ear_until(&mut self, t: u64) { let byte = self.serial.ear.until(t); self.serial.arriving.extend(byte); }
    /// Takes in the bytes that are complete at `now`. What the buffer cannot hold is lost.
    fn uart_arrive(&mut self, now: u64) {
        self.ear_until(now);
        let room = self.rx_room();
        while let Some((_, byte)) = self.serial.arriving.pop_front_if(|a| a.0 <= now) {
            if self.mem.rx.len() < room { self.mem.rx.push_back(byte); } else { self.put(self.serial.ports[0] + OVERRUN, &[1]); }
        }
    }
    /// Puts the levels that are due on the pins.
    pub(super) fn wire_levels(&mut self, now: u64) {
        while let Some((t, pin, level)) = self.serial.levels.pop_front_if(|l| l.0 <= now) {
            let (old, bit) = (self.mem.gpio.input, 1 << pin);
            self.mem.gpio.input = if level { old | bit } else { old & !bit };
            self.callbacks.edges(t, old, self.mem.gpio.input);
        }
        self.serial.held = self.serial.levels.iter().fold(0, |held, l| held | 1 << l.1);
    }

    pub(super) fn uart_service(&mut self, name: &str, now: u64) -> Result<u32, String> {
        let [a, b, c, d, e, f] = [2, 3, 4, 5, 6, 7].map(|r| self.cpu.get_ar(r));
        let bad = invalid(a, b, c);
        // The SDK prints nothing here that a sketch could switch on or off.
        if name == "uart_set_debug" { return Ok(0); }
        if name == "ets_uart_putc1" { self.uart_send(now, 0, &[a as u8]); return Ok(1); }
        if name == "uart_init" {
            // (number, baud, config, mode, tx pin, size of the receive buffer, invert)
            if a > 1 { return Ok(0); }
            let (port, takes, sends, room) = (a as usize, a == 0 && d != 2, d != 1, f.min(0x8000));
            let uart = self.mem.alloc(36 + if takes { room } else { 0 }, true);
            if uart == 0 { return Ok(0); }
            for (at, word) in [(0, a), (BAUD, b.clamp(300, 4_000_000)), (RX_BUFFER, if takes { uart + 20 } else { 0 }), (20, room), (32, uart + 36)] { self.put(uart + at, &word.to_le_bytes()); }
            let tx = if !sends { NO_PIN } else if port == 1 || e == 2 { 2 } else { 1 };
            for (at, byte) in [(RX_ON, u8::from(takes)), (TX_ON, u8::from(sends)), (RX_PIN, if takes { 3 } else { NO_PIN }), (TX_PIN, tx)] { self.put(uart + at, &[byte]); }
            let _ = self.mem.write32(0x6000_0020 + 0xf00 * a, c);
            self.serial.ports[port] = uart;
            self.serial.free[port] = self.serial.free[port].max(now);
            if port == 0 { self.serial.ear.tune(if takes { b.clamp(300, 4_000_000) } else { 0 }); }
            self.mem.gpio.changed = true;
            return Ok(uart);
        }
        let Some(port) = self.port_of(a) else { return Ok(if matches!(name, "uart_read_char" | "uart_peek_char") { u32::MAX } else { 0 }) };
        let takes = port == 0 && self.uart_byte(0, RX_ON) != 0;
        if takes { self.uart_arrive(now); }
        let frame = 10 * HZ / u64::from(self.baud_of(port));
        Ok(match name {
            "uart_uninit" => {
                self.serial.ports[port] = 0;
                if port == 0 { self.serial.ear.tune(0); self.serial.arriving.clear(); self.mem.rx.clear(); }
                let data = self.uart_word(a + 32);
                if data != a + 36 { self.mem.free(data); }
                self.mem.free(a);
                self.mem.gpio.changed = true;
                0
            }
            "uart_set_baudrate" => {
                self.put(a + BAUD, &b.clamp(300, 4_000_000).to_le_bytes());
                if takes { self.serial.ear.tune(b.clamp(300, 4_000_000)); }
                0
            }
            "uart_flush" => { if port == 0 { self.mem.rx.clear(); self.serial.arriving.clear(); } 0 }
            // Like the core: a new buffer replaces the old one, or the old size stays if memory is short.
            "uart_resize_rx_buffer" => {
                if !takes { return Ok(0); }
                let head = self.uart_word(a + RX_BUFFER);
                let (was, old) = (self.uart_word(head), self.uart_word(head + 12));
                let data = if b == was || b > 0x8000 { 0 } else { self.mem.alloc(b, true) };
                if data == 0 { return Ok(was); }
                if old != a + 36 { self.mem.free(old); }
                self.put(head, &b.to_le_bytes());
                self.put(head + 12, &data.to_le_bytes());
                self.mem.rx.truncate(b as usize);
                b
            }
            "uart_has_overrun" => { let was = self.uart_byte(port, OVERRUN); self.put(a + OVERRUN, &[0]); u32::from(was) }
            "uart_has_rx_error" => 0,
            "uart_wait_tx_empty" => { self.next = self.next.max(self.serial.free[port]); 0 }
            "uart_tx_free" => if self.uart_byte(port, TX_ON) == 0 { 0 } else { (FIFO - self.serial.free[port].saturating_sub(now).div_ceil(frame).min(FIFO)) as u32 },
            "uart_write_char" | "uart_write" => {
                if self.uart_byte(port, TX_ON) == 0 { return Ok(0); }
                let bytes = if name == "uart_write" { self.mem.data(b, c.min(65536) as usize).map_err(bad)?.to_vec() } else { vec![b as u8] };
                self.uart_send(now, port, &bytes);
                bytes.len() as u32
            }
            _ if !takes => if matches!(name, "uart_read_char" | "uart_peek_char") { u32::MAX } else { 0 },
            "uart_rx_available" => self.mem.rx.len() as u32,
            "uart_peek_char" => self.mem.rx.front().map_or(u32::MAX, |b| u32::from(*b)),
            "uart_read_char" => self.mem.rx.pop_front().map_or(u32::MAX, u32::from),
            "uart_read" => {
                let input = self.mem.rx.iter().copied().take(c as usize).collect::<Vec<_>>();
                if !input.is_empty() { self.mem.data_mut(b, input.len()).map_err(bad)?.copy_from_slice(&input); self.mem.rx.drain(..input.len()); }
                input.len() as u32
            }
            "uart_peek_buffer" => self.uart_word(self.uart_word(a + RX_BUFFER) + 12),
            "uart_peek_available" => {
                let buffer = self.uart_word(a + RX_BUFFER);
                let input = self.mem.rx.iter().copied().take((self.uart_word(buffer) as usize).min(256)).collect::<Vec<_>>();
                self.put(self.uart_word(buffer + 12), &input);
                input.len() as u32
            }
            "uart_peek_consume" => { let n = self.mem.rx.len().min(b as usize); self.mem.rx.drain(..n); 0 }
            _ => return Err(format!("Unknown serial service {name} at {} us", now / US)),
        })
    }
}
