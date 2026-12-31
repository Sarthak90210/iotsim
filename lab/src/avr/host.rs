//! Synchronous `avr::Host` bridge connecting `engine/avr` directly to `Fabric` —
//! sharing the same I2C devices, SPI chain traversal, UART delivery, WS2812 decoding,
//! scope probes, and pin-feedback timing as the ESP boards.
use super::{avr_board, AvrBoardSpec, Board, I2cTarget, Ws2812Pin, NO_PORT, SCALE};
use crate::fabric::{Fabric, Signal};
use crate::parts::{HZ, US};
use avr::{Host, PinState, RunStop, TwiOp, TwiReply, UsartTx};
use esp_periph::i2c::I2cDevice;
use std::cell::RefCell;
use std::collections::{BTreeSet, VecDeque};
use std::rc::Rc;

/// How far boards that share wires run before the others catch up. A bit at 115200 baud lasts 8.7 us.
const TURN: u64 = 2 * US;
const MAX_BREAKS_PER_SLICE: usize = 4096;

/// Boards that run by themselves, unlike the parts.
fn is_processor(kind: &str) -> bool { avr_board(kind).is_some() || matches!(kind, "nodemcu" | "d1mini") }

struct AvrHost<'a> {
    fabric: &'a mut Fabric,
    slot_idx: usize,
    spec: &'static AvrBoardSpec,
    origin: u64,
    i2c_active: Vec<I2cTarget>,
    tx_queue: Vec<UsartTx>,
    last_adc: [f64; 16],
    pin_volts: Vec<f64>,
    spi_dirty: bool,
}

impl AvrHost<'_> {
    fn bench_time(&self, cycle: u64) -> u64 {
        self.origin.saturating_add(cycle.saturating_mul(SCALE))
    }

    fn stop_i2c(&mut self) {
        for target in self.i2c_active.drain(..) {
            match target {
                I2cTarget::Part(_, _, dev) => dev.borrow_mut().stop(),
                I2cTarget::Avr(other_id) => {
                    if let Some(other) = self.fabric.avr(&other_id) {
                        if let Some(cpu) = &mut other.cpu {
                            cpu.twi_slave_stop();
                        }
                    }
                }
            }
        }
    }

    fn twi_address(&mut self, addr: u8, read: bool) -> TwiReply {
        self.stop_i2c();
        let (board_gnd, board_sda, board_scl) = {
            let b = &self.fabric.slots[self.slot_idx];
            (b.net("GND"), b.net(self.spec.twi_sda), b.net(self.spec.twi_scl))
        };
        if self.fabric.same_wire(board_sda, board_scl) {
            return TwiReply::Nack;
        }
        let Some(state) = self.fabric.state.as_ref().map(|s| s.inst.clone()) else {
            return TwiReply::Nack;
        };
        let mut selected = Vec::new();
        // Collect candidate parts matching board SDA/SCL, common GND, power, and pull-ups.
        let mut part_candidates: Vec<(String, u8, Rc<RefCell<dyn I2cDevice>>)> = Vec::new();
        for k in 0..self.fabric.slots.len() {
            if k == self.slot_idx { continue; }
            let Some((dev_addr, dev)) = self.fabric.slots[k].with(
                &self.fabric.avg,
                self.fabric.last,
                &self.fabric.rewired,
                |p, cx| p.i2c(cx),
            ) else { continue };
            let s = &self.fabric.slots[k];
            let gnd = s.net("GND");
            let sda = s.net("SDA");
            let scl = s.net("SCL");
            if !state.joined(board_gnd, gnd)
                || !self.fabric.same_wire(board_sda, sda)
                || !self.fabric.same_wire(board_scl, scl)
            {
                continue;
            }
            let supply = if s.kind.pins.iter().any(|p| p == "VCC") { "VCC" } else { "V+" };
            let min_v = s.kind.num(&s.spec, "min_volts").min(2.7);
            if state.across(s.net(supply), gnd) <= min_v { continue; }
            if state.across(sda, gnd) < 1.5 || state.across(scl, gnd) < 1.5 { continue; }
            part_candidates.push((s.spec.id.clone(), dev_addr, dev));
        }
        for (id, dev_addr, dev) in part_candidates {
            if dev.borrow_mut().start_address(dev_addr, addr, read) {
                selected.push(I2cTarget::Part(id, dev_addr, dev));
            }
        }
        // AVR-to-AVR TWI slave check on the same shared bus.
        let avr_slots = self.fabric.avr_slots.clone();
        for k in avr_slots {
            if k == self.slot_idx || k >= self.fabric.slots.len() { continue; }
            let (other_id, other_gnd, other_sda, other_scl) = {
                let s = &mut self.fabric.slots[k];
                let Some(ob) = s.part.avr() else { continue };
                if !ob.is_running() { continue; }
                let spec = ob.spec();
                (s.spec.id.clone(), s.net("GND"), s.net(spec.twi_sda), s.net(spec.twi_scl))
            };
            if !state.joined(board_gnd, other_gnd)
                || !self.fabric.same_wire(board_sda, other_sda)
                || !self.fabric.same_wire(board_scl, other_scl)
            {
                continue;
            }
            if state.across(other_sda, other_gnd) < 1.5 || state.across(other_scl, other_gnd) < 1.5 {
                continue;
            }
            let ack = self.fabric.slots[k]
                .part
                .avr()
                .and_then(|b| b.cpu.as_mut())
                .is_some_and(|c| c.twi_slave_start(addr, read));
            if ack {
                selected.push(I2cTarget::Avr(other_id));
            }
        }
        let ack = !selected.is_empty();
        self.i2c_active = selected;
        if ack { TwiReply::Ack } else { TwiReply::Nack }
    }
}

impl Host for AvrHost<'_> {
    fn read_adc(&mut self, channel: u8, _cycle: u64) -> Option<f64> {
        self.last_adc.get(usize::from(channel)).copied()
    }

    fn read_pin_voltage(&mut self, port: u8, bit: u8, _cycle: u64) -> Option<f64> {
        let idx = self.spec.pin_by_port(port, bit)?;
        self.pin_volts.get(idx).copied()
    }

    fn twi(&mut self, op: TwiOp) -> TwiReply {
        match op {
            TwiOp::Start { repeated, .. } => {
                if !repeated { self.stop_i2c(); }
                TwiReply::Ack
            }
            TwiOp::Address { addr, read, .. } => self.twi_address(addr, read),
            TwiOp::Write { byte, .. } => {
                let mut ack = false;
                let targets = self.i2c_active.clone();
                for target in targets {
                    match target {
                        I2cTarget::Part(_, _, dev) => ack |= dev.borrow_mut().write(byte),
                        I2cTarget::Avr(other_id) => {
                            if let Some(other) = self.fabric.avr(&other_id) {
                                if let Some(cpu) = &mut other.cpu {
                                    ack |= cpu.twi_slave_write(byte);
                                }
                            }
                        }
                    }
                }
                if ack { TwiReply::Ack } else { TwiReply::Nack }
            }
            TwiOp::Read { ack, .. } => {
                let mut byte = 0xFFu8;
                let targets = self.i2c_active.clone();
                for target in targets {
                    match target {
                        I2cTarget::Part(_, _, dev) => byte &= dev.borrow_mut().read(),
                        I2cTarget::Avr(other_id) => {
                            if let Some(other) = self.fabric.avr(&other_id) {
                                if let Some(cpu) = &mut other.cpu {
                                    byte &= cpu.twi_slave_read(ack);
                                }
                            }
                        }
                    }
                }
                TwiReply::Byte(byte)
            }
            TwiOp::Stop { .. } => {
                self.stop_i2c();
                TwiReply::Ack
            }
        }
    }

    fn spi(&mut self, tx: u8, _mode: u8, lsb_first: bool, _divider: u16, cycle: u64) -> u8 {
        let tx_byte = if lsb_first { tx.reverse_bits() } else { tx };
        let at = self.bench_time(cycle);
        let (gnd, sck, mosi, miso) = {
            let b = &self.fabric.slots[self.slot_idx];
            (
                b.net("GND"),
                b.net(self.spec.spi_sck),
                b.net(self.spec.spi_mosi),
                b.net(self.spec.spi_miso),
            )
        };
        let rx = self.fabric.spi_chain(Some(self.slot_idx), at, gnd, sck, mosi, Some(miso), &[tx_byte], 1);
        self.spi_dirty = true;
        let out = rx.first().copied().unwrap_or(0xFF);
        if lsb_first { out.reverse_bits() } else { out }
    }

    fn usart_tx(&mut self, ev: UsartTx) {
        self.tx_queue.push(ev);
    }
}

impl Fabric {
    /// Rebuilds O(1) copper-net equivalence groups from `self.base` near-zero-ohm jumpers.
    pub(crate) fn rebuild_wire_groups(&mut self) {
        fn find(p: &mut [usize], mut x: usize) -> usize {
            while p[x] != x { p[x] = p[p[x]]; x = p[x]; }
            x
        }
        let mut p: Vec<usize> = (0..self.nets).collect();
        for &(a, b) in self.base.jumpers() {
            if a < p.len() && b < p.len() {
                let (ra, rb) = (find(&mut p, a), find(&mut p, b));
                p[ra] = rb;
            }
        }
        for i in 0..p.len() { p[i] = find(&mut p, i); }
        self.wire_group = p;
    }

    pub(crate) fn same_wire(&self, a: usize, b: usize) -> bool {
        if a == b { return true; }
        matches!((self.wire_group.get(a), self.wire_group.get(b)), (Some(x), Some(y)) if x == y)
    }

    /// Full-duplex SPI transfer shared by ESP32, ESP8266, and AVR masters.
    /// Follows daisy-chained slaves (e.g. MAX7219 `DOUT -> DIN`, 74HC595 `Q7S -> DS`)
    /// and AVR SPI slaves on the same SCK line.
    pub(crate) fn spi_chain(
        &mut self,
        master_slot: Option<usize>,
        t: u64,
        master_gnd: usize,
        sck_net: usize,
        mosi_net: usize,
        miso_net: Option<usize>,
        tx: &[u8],
        want: usize,
    ) -> Vec<u8> {
        let Some(sol) = self.state.as_ref().map(|s| s.inst.clone()) else {
            return vec![0xFF; want];
        };
        let mut slaves: Vec<(usize, &'static str, &'static str, &'static str)> = Vec::new();
        for (k, s) in self.slots.iter().enumerate() {
            if Some(k) == master_slot { continue; }
            let Some([sck, input, out]) = s.part.spi_pins() else { continue };
            if !sol.joined(master_gnd, s.net("GND")) { continue; }
            if !self.same_wire(sck_net, s.net(sck)) { continue; }
            slaves.push((k, sck, input, out));
        }

        let mut answer = vec![0xFF; want];
        let mut visited = BTreeSet::new();
        let mut queue: VecDeque<(usize, &'static str, Vec<u8>)> = VecDeque::new();
        for &(k, _, input, out) in &slaves {
            if self.same_wire(mosi_net, self.slots[k].net(input)) {
                visited.insert(k);
                queue.push_back((k, out, tx.to_vec()));
            }
        }
        while let Some((k, out_pin, in_bytes)) = queue.pop_front() {
            let rx = self.slots[k].with(&self.avg, t, &self.rewired, |p, cx| p.spi(cx, &in_bytes, in_bytes.len().max(want)));
            let out_net = self.slots[k].net(out_pin);
            if miso_net.is_some_and(|m| self.same_wire(m, out_net)) && rx.len() >= want {
                answer = rx[rx.len() - want..].to_vec();
            }
            for &(nk, _, n_in, n_out) in &slaves {
                if visited.contains(&nk) { continue; }
                if self.same_wire(out_net, self.slots[nk].net(n_in)) {
                    visited.insert(nk);
                    let chain_tx = if rx.len() >= in_bytes.len() {
                        rx[..in_bytes.len()].to_vec()
                    } else {
                        rx.clone()
                    };
                    queue.push_back((nk, n_out, chain_tx));
                }
            }
        }

        // Also support AVR-to-AVR SPI slave transfers.
        let avr_slots = self.avr_slots.clone();
        for k in avr_slots {
            if Some(k) == master_slot || k >= self.slots.len() { continue; }
            let (other_gnd, other_sck, other_mosi, other_miso, other_ss) = {
                let s = &mut self.slots[k];
                let Some(ob) = s.part.avr() else { continue };
                if !ob.is_running() { continue; }
                let spec = ob.spec();
                (
                    s.net("GND"),
                    s.net(spec.spi_sck),
                    s.net(spec.spi_mosi),
                    s.net(spec.spi_miso),
                    s.net(spec.spi_ss),
                )
            };
            if !sol.joined(master_gnd, other_gnd)
                || !self.same_wire(sck_net, other_sck)
                || !self.same_wire(mosi_net, other_mosi)
            {
                continue;
            }
            // Slave is selected when SS is low (or matches configured slave mode).
            if sol.across(other_ss, other_gnd) > 1.5 { continue; }
            if let Some(cpu) = self.slots[k].part.avr().and_then(|b| b.cpu.as_mut()) {
                if cpu.spi.is_master() { continue; }
                let rx: Vec<u8> = tx.iter().map(|&b| cpu.spi_slave_transfer(b)).collect();
                if miso_net.is_some_and(|m| self.same_wire(m, other_miso)) && want > 0 {
                    let mut out = vec![0xFF; want];
                    let take = rx.len().min(want);
                    out[want - take..].copy_from_slice(&rx[rx.len() - take..]);
                    answer = out;
                }
            }
        }
        answer
    }

    /// Recomputes which AVR pins need immediate cycle-exact breaks (`watch_pins`)
    /// and which feed WS2812 rings (`ws_pins`).
    pub(crate) fn refresh_avr_links(&mut self) {
        if self.avr_slots.is_empty() { return; }
        let avr_slots = self.avr_slots.clone();
        // The data line of a ring usually has a resistor in it.
        let mut through: Vec<(usize, usize)> = Vec::new();
        for (ring, r) in self.slots.iter().enumerate().filter(|(_, s)| s.spec.kind == "ring") {
            let din = r.net("DIN");
            for s in self.slots.iter().filter(|s| s.spec.kind == "resistor" && s.kind.num(&s.spec, "ohms") <= 5000.0) {
                let (a, b) = (s.net("1"), s.net("2"));
                if self.same_wire(a, din) { through.push((ring, b)); } else if self.same_wire(b, din) { through.push((ring, a)); }
            }
        }
        let probe_nets: Vec<usize> = self.probes.iter().flatten().map(|p| p.0).collect();

        for slot_idx in avr_slots {
            if slot_idx >= self.slots.len() { continue; }
            let Some(spec) = self.slots[slot_idx].part.avr().map(|b| b.spec()) else { continue };
            let mut watch = vec![false; spec.pins.len()];
            let mut ws_map: Vec<(usize, &'static str, Vec<String>)> = Vec::new();
            let mut near: Vec<usize> = Vec::new();
            let mut linked = false;

            for (pi, p) in spec.pins.iter().enumerate() {
                if p.port == NO_PORT { continue; }
                let pnet = self.slots[slot_idx].net(p.name);
                if probe_nets.iter().any(|&pn| self.same_wire(pnet, pn)) {
                    watch[pi] = true;
                }
                // Every wired pin counts: a lamp needs the edges of its PWM, and a sensor its trigger.
                for k in 0..self.slots.len() {
                    if k == slot_idx { continue; }
                    let s = &self.slots[k];
                    if s.spec.kind == "ring" {
                        if self.same_wire(pnet, s.net("DIN")) || through.iter().any(|&(ring, net)| ring == k && self.same_wire(pnet, net)) {
                            if let Some((_, _, ids)) = ws_map.iter_mut().find(|(idx, _, _)| *idx == pi) {
                                ids.push(s.spec.id.clone());
                            } else {
                                ws_map.push((pi, p.name, vec![s.spec.id.clone()]));
                            }
                        }
                        continue;
                    }
                    if !s.nets.iter().any(|&n| self.same_wire(pnet, n)) { continue; }
                    watch[pi] = true;
                    if is_processor(&s.spec.kind) {
                        linked = true;
                    } else if !near.contains(&k) {
                        near.push(k);
                    }
                }
                if self.chips.iter().any(|c| c.nets.iter().flatten().any(|&cn| self.same_wire(pnet, cn))) {
                    watch[pi] = true;
                }
            }

            if let Some(board) = self.slots[slot_idx].part.avr() {
                // Preserve in-flight WS2812 state if the same pin stays wired to the same rings.
                let mut old_ws = std::mem::take(&mut board.ws_pins);
                board.ws_pins = ws_map
                    .into_iter()
                    .map(|(pi, name, targets)| {
                        if let Some(pos) = old_ws.iter().position(|w| w.pin_idx == pi) {
                            let mut prev = old_ws.swap_remove(pos);
                            prev.targets = targets;
                            prev
                        } else {
                            Ws2812Pin::new(pi, name, targets)
                        }
                    })
                    .collect();
                board.near = near;
                board.linked = linked;
                let changed = board.watch_pins != watch;
                board.watch_pins = watch;
                if changed {
                    board.apply_watch_masks();
                }
            }
        }
    }

    /// Runs every AVR board from bench time `from` to `to`. Boards that share wires take small turns,
    /// so that each sees the other's edges when they happen.
    pub(crate) fn run_avrs(&mut self, from: u64, to: u64) {
        let mut linked = Vec::new();
        for k in self.avr_slots.clone() {
            if self.slots[k].part.avr().is_some_and(|b| b.linked && b.is_running()) { linked.push(k); } else { self.run_one_avr(k, to); }
        }
        if linked.is_empty() { return; }
        let with_lx = !self.lx_slots.is_empty();
        let mut t = from;
        while t < to {
            t = (t + TURN).min(to);
            for &k in &linked { self.run_one_avr(k, t); }
            if with_lx { self.advance(t, None); }
        }
    }

    fn run_one_avr(&mut self, slot_idx: usize, to: u64) {
        let (mut cpu, spec, origin, i2c_active, last_adc, pin_volts, near) = {
            let Some(board) = self.slots[slot_idx].part.avr() else { return };
            if !board.is_running() { return; }
            let Some(cpu) = board.cpu.take() else { return };
            (
                cpu,
                board.spec,
                board.origin,
                std::mem::take(&mut board.i2c_active),
                board.last_adc,
                board.pin_volts.clone(),
                board.near.clone(),
            )
        };
        let target_avr = to.saturating_sub(origin) / SCALE;
        let mut host = AvrHost {
            fabric: self,
            slot_idx,
            spec,
            origin,
            i2c_active,
            tx_queue: Vec::new(),
            last_adc,
            pin_volts,
            spi_dirty: false,
        };
        let mut ws_frames: Vec<(Vec<String>, Vec<bool>)> = Vec::new();
        let mut breaks = 0usize;

        while cpu.cycles < target_avr && breaks < MAX_BREAKS_PER_SLICE {
            breaks += 1;
            let part_due = near.iter().filter_map(|&k| host.fabric.slots[k].part.due()).min();
            let input = host.fabric.slots[slot_idx].part.avr().and_then(|b| b.feed_pending(&mut cpu));
            let step_target = target_avr
                .min(part_due.map_or(u64::MAX, |d| d.saturating_sub(origin).div_ceil(SCALE)))
                .min(input.unwrap_or(u64::MAX));
            let stop = if cpu.cycles < step_target {
                cpu.run_until_with(step_target, &mut host)
            } else {
                RunStop::Target
            };

            let events = cpu.drain_pin_events();
            let _ = cpu.drain_usart_tx();
            let tx_events = std::mem::take(&mut host.tx_queue);
            let spi_dirty = std::mem::take(&mut host.spi_dirty);

            let mut watched_changed = false;
            let mut latest_ev_bench = origin.saturating_add(cpu.cycles.saturating_mul(SCALE));
            if !events.is_empty() {
                if let Some(ev) = events.last() {
                    latest_ev_bench = origin.saturating_add(ev.cycle.saturating_mul(SCALE));
                }
                if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
                    watched_changed = board.apply_pin_events(&events, &mut ws_frames);
                }
            }

            if !tx_events.is_empty() {
                for ev in tx_events {
                    if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
                        board.push_usart_tx(ev);
                    }
                }
                host.fabric.deliver_avr_uart(slot_idx);
            }

            let part_fired = part_due.is_some_and(|d| d <= origin.saturating_add(cpu.cycles.saturating_mul(SCALE)));
            if watched_changed || spi_dirty || part_fired {
                let at = if let Some(d) = part_due.filter(|_| part_fired) { d } else { latest_ev_bench };
                host.fabric.account(at);
                // Put cpu back temporarily so `settle` can feed updated pin levels into it.
                if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
                    board.cpu = Some(cpu);
                }
                if part_fired {
                    host.fabric.advance_near(&near, at);
                } else {
                    host.fabric.settle(at);
                }
                if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
                    host.last_adc = board.last_adc;
                    host.pin_volts.clone_from(&board.pin_volts);
                    let Some(taken) = board.cpu.take() else {
                        // `settle` halted or reset the board (e.g. RESET pressed or power dropped).
                        for (ids, bits) in ws_frames {
                            for id in ids {
                                if let Some(s) = host.fabric.slots.iter_mut().find(|s| s.spec.id == id) {
                                    s.with(&host.fabric.avg, at, &host.fabric.rewired, |p, cx| p.bits(cx, &bits));
                                }
                            }
                        }
                        return;
                    };
                    cpu = taken;
                } else {
                    return;
                }
                }

            if matches!(stop, RunStop::Fault | RunStop::BrownOut) {
                break;
            }
            if stop == RunStop::Sleeping && part_due.is_none_or(|d| d > to) {
                break;
            }
        }

        // Flush any WS2812 frame whose 50 us reset window finished by `to`.
        if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
            board.flush_ws(target_avr, &mut ws_frames);
            board.i2c_active = host.i2c_active;
            if let Some(f) = &cpu.fault {
                board.fault = Some(format!("{:?} at {:#06x}: {}", f.kind, f.pc_byte, f.detail));
            }
            board.cpu = Some(cpu);
        }

        if !ws_frames.is_empty() {
            for (ids, bits) in ws_frames {
                for id in ids {
                    if let Some(s) = self.slots.iter_mut().find(|s| s.spec.id == id) {
                        s.with(&self.avg, to, &self.rewired, |p, cx| p.bits(cx, &bits));
                    }
                }
            }
        }
    }

    fn advance_near(&mut self, near: &[usize], at: u64) {
        for &k in near {
            if self.slots[k].part.due().is_some_and(|d| d <= at) {
                self.slots[k].with(&self.avg, at, &self.rewired, |p, cx| p.run(cx, at));
            }
        }
        self.settle(at);
    }

    pub(crate) fn deliver_avr_uart(&mut self, from_slot: usize) {
        let (queue, from_gnd) = {
            let s = &mut self.slots[from_slot];
            let gnd = s.net("GND");
            let Some(board) = s.part.avr() else { return };
            (std::mem::take(&mut board.uart_tx_queue), gnd)
        };
        if queue.is_empty() { return; }
        let Some(sol) = self.state.as_ref().map(|s| s.inst.clone()) else { return };
        for (start_bench, tx_pin, baud, byte) in queue {
            // Show UART frame on scope probes watching this net.
            let vcc = sol.across(self.slots[from_slot].net("5V"), from_gnd).max(0.0);
            self.byte_from_slot(from_slot, tx_pin, vcc, baud, start_bench, byte);
        }
    }
    /// The same for the UARTs of an ESP8266.
    pub(crate) fn deliver_lx_uart(&mut self, from_slot: usize, at: u64) {
        let sent = self.slots[from_slot].part.lx106().map(|b| b.take_sent(at)).unwrap_or_default();
        for (start, pin, baud, byte) in sent { self.byte_from_slot(from_slot, pin, 3.3, baud, start, byte); }
    }
    /// Shows a byte that a board sends on `pin` to the probes and brings it to every other board on that wire.
    fn byte_from_slot(&mut self, from_slot: usize, pin: &str, vcc: f64, baud: u32, start_bench: u64, byte: u8) {
        let Some(sol) = self.state.as_ref().map(|s| s.inst.clone()) else { return };
        let (tx_net, from_gnd) = (self.slots[from_slot].net(pin), self.slots[from_slot].net("GND"));
        let bit = HZ / u64::from(baud.max(1));
        let end = start_bench + 10 * bit;
        let on: Vec<usize> = (0..self.probes.len())
            .filter(|&i| self.probes[i].is_some_and(|p| self.same_wire(p.0, tx_net)))
            .collect();
        if !on.is_empty() {
            let mut t = start_bench;
            for (high, ticks) in std::iter::once((false, bit))
                .chain((0..8).map(|i| ((byte >> i) & 1 != 0, bit)))
                .chain([(true, bit)])
            {
                for &i in &on { self.saw(t, i, Signal::Volts(if high { vcc } else { 0.0 })); }
                t += ticks;
            }
        }
        self.byte_to_slots(Some(from_slot), from_gnd, tx_net, baud, start_bench, byte);
        // Forward to ESP32 chips sharing this wire and ground.
        for c in &self.chips {
            if !sol.joined(from_gnd, c.gnd) { continue; }
            for (pin, net) in c.nets.iter().enumerate().filter_map(|(p, n)| n.map(|n| (p as u8, n))) {
                if self.same_wire(tx_net, net) && c.pads.driven >> pin & 1 == 0 {
                    c.hear_byte(start_bench, end, pin, baud, byte);
                }
            }
        }
    }

    /// Brings a byte that a UART sends on the wire `tx_net` to the AVR and ESP8266 boards on that wire.
    pub(crate) fn byte_to_slots(&mut self, from: Option<usize>, from_gnd: usize, tx_net: usize, baud: u32, start: u64, byte: u8) {
        if self.avr_slots.is_empty() && self.lx_slots.is_empty() { return; }
        let Some(sol) = self.state.as_ref().map(|s| s.inst.clone()) else { return };
        for k in self.lx_slots.clone() {
            if Some(k) == from || !sol.joined(from_gnd, self.slots[k].net("GND")) { continue; }
            for (pin, _) in crate::esp8266::PINS {
                if !self.same_wire(tx_net, self.slots[k].net(pin)) { continue; }
                if let Some(b) = self.slots[k].part.lx106() { b.wire_byte(pin, start, baud, byte); }
            }
        }
        for k in self.avr_slots.clone() {
            if Some(k) == from || !sol.joined(from_gnd, self.slots[k].net("GND")) { continue; }
            let Some(spec) = self.slots[k].part.avr().map(|b| b.spec()) else { continue };
            for (idx, p) in spec.pins.iter().enumerate() {
                if p.port == NO_PORT || !self.same_wire(tx_net, self.slots[k].net(p.name)) { continue; }
                if let Some(b) = self.slots[k].part.avr() { b.hear_byte(idx, start, baud, byte); }
            }
        }
    }

    pub(crate) fn check_avr_pin_currents(&mut self) {
        if self.avr_slots.is_empty() { return; }
        let Some(sol) = self.state.as_ref().map(|s| s.inst.clone()) else { return };
        let avr_slots = self.avr_slots.clone();
        for k in avr_slots {
            if k >= self.slots.len() { continue; }
            let gnd = self.slots[k].net("GND");
            let (mut over, vcc) = (Vec::<(&'static str, f64)>::new(), sol.across(self.slots[k].net("5V"), gnd).clamp(0.0, 5.5));
            let s = &mut self.slots[k];
            let pin_nets = &s.nets;
            let pin_names = &s.kind.pins;
            let get_net = |name: &str| pin_nets[pin_names.iter().position(|p| p == name).expect("listed pin")];
            if let Some(b) = s.part.avr() {
                if !b.is_running() || b.fault.is_some() { continue; }
                let spec = b.spec;
                let hi_v = if vcc >= 0.5 { vcc } else { 5.0 };
                for (i, st) in b.last_states.iter().enumerate() {
                    let p = spec.pins[i];
                    if p.port == NO_PORT { continue; }
                    let net = get_net(p.name);
                    let ma = match st {
                        PinState::High => ((hi_v - sol.across(net, gnd)) / 25.0 * 1000.0).max(0.0),
                        PinState::Low => (sol.across(net, gnd) / 25.0 * 1000.0).max(0.0),
                        _ => 0.0,
                    };
                    if ma > 40.5 {
                        over.push((p.name, ma));
                    }
                }
                for (name, ma) in over {
                    b.warn_pin_ma(name, ma);
                }
            }
        }
    }

    pub(crate) fn step_avr(&mut self, id: &str) -> bool {
        let Some(slot_idx) = self.slots.iter_mut().position(|s| s.spec.id == id && s.part.avr().is_some()) else {
            return false;
        };
        let (mut cpu, spec, origin, i2c_active, last_adc, pin_volts) = {
            let Some(board) = self.slots[slot_idx].part.avr() else { return false };
            if !board.is_running() { return false; }
            let Some(cpu) = board.cpu.take() else { return false };
            (
                cpu,
                board.spec,
                board.origin,
                std::mem::take(&mut board.i2c_active),
                board.last_adc,
                board.pin_volts.clone(),
            )
        };
        let mut host = AvrHost {
            fabric: self,
            slot_idx,
            spec,
            origin,
            i2c_active,
            tx_queue: Vec::new(),
            last_adc,
            pin_volts,
            spi_dirty: false,
        };
        let _ = cpu.step_with(&mut host);
        let events = cpu.drain_pin_events();
        let _ = cpu.drain_usart_tx();
        let tx_events = std::mem::take(&mut host.tx_queue);
        let mut ws_frames = Vec::new();
        let at = origin.saturating_add(cpu.cycles.saturating_mul(SCALE));
        if let Some(board) = host.fabric.slots[slot_idx].part.avr() {
            board.apply_pin_events(&events, &mut ws_frames);
            for ev in tx_events { board.push_usart_tx(ev); }
            board.i2c_active = host.i2c_active;
            if let Some(f) = &cpu.fault {
                board.fault = Some(format!("{:?} at {:#06x}: {}", f.kind, f.pc_byte, f.detail));
            }
            board.cpu = Some(cpu);
        }
        host.fabric.deliver_avr_uart(slot_idx);
        host.fabric.settle(at);
        for (ids, bits) in ws_frames {
            for target_id in ids {
                if let Some(s) = host.fabric.slots.iter_mut().find(|s| s.spec.id == target_id) {
                    s.with(&host.fabric.avg, at, &host.fabric.rewired, |p, cx| p.bits(cx, &bits));
                }
            }
        }
        true
    }

    pub(crate) fn avr(&mut self, id: &str) -> Option<&mut Board> {
        self.slots.iter_mut().find(|s| s.spec.id == id)?.part.avr()
    }

    pub(crate) fn avr_boards(&mut self) -> impl Iterator<Item = (&mut Board, &crate::catalog::PartSpec)> {
        self.slots.iter_mut().filter_map(|s| Some((s.part.avr()?, &s.spec))).filter(|(b, _)| b.programmable())
    }

    pub(crate) fn load_avr_hex(&mut self, id: &str, kind: Option<&str>, hex: &str) -> Result<(), String> {
        let now = self.last;
        let board = self
            .slots
            .iter_mut()
            .find(|s| s.spec.id == id && kind.is_none_or(|k| s.spec.kind == k))
            .and_then(|s| s.part.avr())
            .ok_or("AVR target changed during the build. Select the board and upload again.")?;
        board.upload_hex(hex, now)?;
        self.refresh_avr_links();
        self.resample();
        Ok(())
    }

    pub fn take_avr_serial(&mut self) -> Vec<(String, Vec<u8>)> {
        self.slots
            .iter_mut()
            .filter_map(|s| {
                let out = s.part.avr()?.take_serial();
                (!out.is_empty()).then(|| (s.spec.id.clone(), out))
            })
            .collect()
    }

    pub(crate) fn inspect_avr(&mut self, id: &str) -> Option<serde_json::Value> {
        let now = self.last;
        self.avr(id)?.look(now)
    }
}
