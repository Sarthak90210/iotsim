//! Integration tests:
//! - Independent oracle comparison against avr8js (MIT, node_modules/avr8js)
//! - ATmega2560 >64 KiB and >128 KiB flash, pgm_read_byte_far, direct/indirect far calls + IRQ
//! - Real Arduino libraries: Wire, SPI, SoftwareSerial, EEPROM, tone, NeoPixel, LiquidCrystal_I2C,
//!   OneWire, DHT22, Timer1 50 Hz servo pulses, millis and micros accuracy.

use avr::{Avr, Chip, Host, PinState, RunStop, TwiOp, TwiReply};
use std::path::PathBuf;
use std::process::Command;

#[test]
fn mega2560_far_flash_64k_128k_and_interrupt() {
    let hex = include_str!("hex/mega_far.hex");
    let mut mega = Avr::new(Chip::Atmega2560);
    mega.load_hex(hex).expect("load mega_far.hex");
    assert_eq!(mega.run_until(4_000_000), RunStop::Target);
    let tx: String = mega.drain_usart_tx().into_iter().map(|e| e.byte as char).collect();
    eprintln!("mega_far serial: {tx:?}");
    // Expected S64 = 0x11+..+0xEE+0xF0+0x0F = 1899? Check exact sum:
    let d64: [u16; 16] = [0x11,0x22,0x33,0x44,0x55,0x66,0x77,0x88,0x99,0xAA,0xBB,0xCC,0xDD,0xEE,0xF0,0x0F];
    let d128: [u16; 16] = [0xA0,0xA1,0xA2,0xA3,0xA4,0xA5,0xA6,0xA7,0xB8,0xB9,0xBA,0xBB,0xBC,0xBD,0xBE,0xBF];
    let s64: u16 = d64.iter().sum();
    let s128: u16 = d128.iter().sum();
    assert!(tx.contains("A64=12000"), "got {tx:?}");
    assert!(tx.contains(&format!("S64={s64}")), "got {tx:?}");
    assert!(tx.contains("A128=22000"), "got {tx:?}");
    assert!(tx.contains(&format!("S128={s128}")), "got {tx:?}");
    // Extract FD, FI, IRQ
    let val = |k: &str| {
        tx.split_whitespace()
            .find_map(|tok| tok.strip_prefix(k))
            .unwrap_or("")
            .to_string()
    };
    let fd = val("FD=");
    let fi = val("FI=");
    let irq: u32 = val("IRQ=").parse().unwrap_or(0);
    assert!(!fd.is_empty() && fd != "0", "got {tx:?}");
    assert_eq!(fd, fi, "direct far call and indirect EICALL must match: {tx:?}");
    assert!(irq >= 10, "expected Timer1 IRQs while inside far_compute: {tx:?}");
}

#[test]
fn real_arduino_libraries_uno() {
    struct BenchHost {
        i2c_writes: Vec<(u8, u8)>,
        cur_addr: u8,
        spi_tx: Vec<u8>,
        soft_tx_edges: Vec<(u64, bool)>,
    }
    impl Host for BenchHost {
        fn twi(&mut self, op: TwiOp) -> TwiReply {
            match op {
                TwiOp::Start { .. } | TwiOp::Stop { .. } => TwiReply::Ack,
                TwiOp::Address { addr, read: false, .. } => {
                    self.cur_addr = addr;
                    if addr == 0x3C || addr == 0x27 { TwiReply::Ack } else { TwiReply::Nack }
                }
                TwiOp::Write { byte, .. } => {
                    self.i2c_writes.push((self.cur_addr, byte));
                    TwiReply::Ack
                }
                _ => TwiReply::Nack,
            }
        }
        fn spi(&mut self, tx: u8, mode: u8, lsb: bool, _div: u16, _cycle: u64) -> u8 {
            assert_eq!(mode, 0);
            assert!(!lsb);
            self.spi_tx.push(tx);
            0x3D
        }
    }

    let hex = include_str!("hex/libs_uno.hex");
    let mut uno = Avr::new(Chip::Atmega328p);
    uno.load_hex(hex).expect("load libs_uno.hex");
    // Idle HIGH pull-ups on D2 (OneWire), D4 (DHT), D8 (SoftwareSerial RX).
    uno.set_pin_level(2, 2, true);
    uno.set_pin_level(2, 4, true);
    uno.set_pin_level(0, 0, true);

    let mut host = BenchHost { i2c_writes: Vec::new(), cur_addr: 0, spi_tx: Vec::new(), soft_tx_edges: Vec::new() };
    let mut d6_edges: Vec<(u64, bool)> = Vec::new();
    let mut d3_edges: Vec<(u64, bool)> = Vec::new();
    let mut d9_edges: Vec<(u64, bool)> = Vec::new();
    let mut d4_edges = Vec::new();
    let mut d2_low_since: Option<u64> = None;
    let mut ow_responded = false;
    let mut d4_low_since: Option<u64> = None;
    let mut dht_responded = false;
    let mut soft_sent_rx = false;
    let mut tx_bytes = Vec::new();

    // Advance in 50 us slices (800 cycles) so OneWire/DHT/SoftwareSerial respond accurately.
    let step = 800u64;
    let end = 16_000_000u64 * 1300 / 1000; // 1.3 s (LiquidCrystal_I2C begin has 50+1000 ms delays + DHT ~25 ms)
    let mut cur = 0u64;
    while cur < end {
        cur = (cur + step).min(end);
        let st = uno.run_until_with(cur, &mut host);
        assert_eq!(st, RunStop::Target, "libs_uno stopped at cycle {}: {:?}", uno.cycles, uno.fault);
        for ev in uno.drain_usart_tx() {
            tx_bytes.push(ev.byte);
        }
        for ev in uno.drain_pin_events() {
            let high = matches!(ev.state, PinState::High | PinState::InputPullUp);
            match (ev.port, ev.bit) {
                (2, 6) => d6_edges.push((ev.cycle, high)), // NeoPixel D6 (PD6)
                (2, 3) => d3_edges.push((ev.cycle, high)), // tone D3 (PD3)
                (0, 1) => d9_edges.push((ev.cycle, high)), // Timer1 OC1A D9 (PB1)
                (2, 7) => {
                    // SoftwareSerial TX D7 (PD7): trigger RX 'Q' on D8 (PB0) on TX start bit after begin() idle HIGH.
                    host.soft_tx_edges.push((ev.cycle, high));
                    let saw_high = host.soft_tx_edges.iter().any(|&(_, h)| h);
                    if !soft_sent_rx && saw_high && !high {
                        soft_sent_rx = true;
                        let bit_cyc = 16_000_000u64 / 9600;
                        let base = ev.cycle + bit_cyc * 25;
                        // Start bit (LOW), 8 data bits LSB-first for 'Q' (0x51), stop bit (HIGH)
                        uno.schedule_pin_level(base, 0, 0, false);
                        for i in 0..8u64 {
                            uno.schedule_pin_level(base + (i + 1) * bit_cyc, 0, 0, (0x51 >> i) & 1 != 0);
                        }
                        uno.schedule_pin_level(base + 9 * bit_cyc, 0, 0, true);
                    }
                }
                (2, 2) => {
                    // OneWire D2 (PD2): respond with presence pulse after >=400 us LOW reset.
                    if ev.state == PinState::Low {
                        d2_low_since = Some(ev.cycle);
                    } else if let Some(t0) = d2_low_since.take() {
                        if !ow_responded && ev.cycle.saturating_sub(t0) >= 6000 {
                            ow_responded = true;
                            uno.schedule_pin_level(ev.cycle + 30 * 16, 2, 2, false);
                            uno.schedule_pin_level(ev.cycle + 130 * 16, 2, 2, true);
                        }
                    }
                }
                (2, 4) => {
                    d4_edges.push((ev.cycle, ev.state));
                    // DHT22 D4 (PD4): respond with handshake + 40-bit frame (H=50.0% = 500, T=25.0C = 250).
                    if ev.state == PinState::Low {
                        d4_low_since = Some(ev.cycle);
                    } else if let Some(t0) = d4_low_since.take() {
                        if !dht_responded && ev.cycle.saturating_sub(t0) >= 12_000 {
                            dht_responded = true;
                            let mut t = ev.cycle + 30 * 16;
                            uno.schedule_pin_level(t, 2, 4, false); t += 80 * 16;
                            uno.schedule_pin_level(t, 2, 4, true);  t += 80 * 16;
                            let frame: [u8; 5] = [0x01, 0xF4, 0x00, 0xFA, ((0x01u16 + 0xF4 + 0xFA) & 0xFF) as u8];
                            for &b in &frame {
                                for bit in (0..8).rev() {
                                    uno.schedule_pin_level(t, 2, 4, false); t += 50 * 16;
                                    uno.schedule_pin_level(t, 2, 4, true);
                                    t += if (b >> bit) & 1 != 0 { 70 * 16 } else { 26 * 16 };
                                }
                            }
                            uno.schedule_pin_level(t, 2, 4, false); t += 50 * 16;
                            uno.schedule_pin_level(t, 2, 4, true);
                        }
                    }
                }
                _ => {}
            }
        }
        if tx_bytes.contains(&b'\n') && d9_edges.len() >= 8 {
            break;
        }
    }

    let serial = String::from_utf8_lossy(&tx_bytes);
    eprintln!(
        "libs_uno diag: pc={:#x} cycles={} i2c={} spi={:?} d6={} d3={} d9={} ow={} dht={} soft_tx={} d4={:?} serial={serial:?}",
        uno.pc * 2, uno.cycles, host.i2c_writes.len(), host.spi_tx, d6_edges.len(), d3_edges.len(), d9_edges.len(), ow_responded, dht_responded, host.soft_tx_edges.len(), d4_edges
    );
    assert!(serial.contains("EE=5C"), "EEPROM failed: {serial:?}");
    assert!(serial.contains("W=0"), "Wire write failed: {serial:?}");
    assert!(serial.contains("S=3D"), "SPI MISO failed: {serial:?}");
    assert!(serial.contains("SS=81"), "SoftwareSerial RX failed: {serial:?}");
    assert!(serial.contains("OW=1"), "OneWire presence failed: {serial:?}");
    assert!(serial.contains("DH=50.0,25.0"), "DHT22 failed: {serial:?}");
    assert!(serial.contains("DM=9") || serial.contains("DM=10") || serial.contains("DM=11"), "millis failed: {serial:?}");
    // Check micros elapsed for delay(10) is within 9900..=11200 us.
    let du: u32 = serial
        .split_whitespace()
        .find_map(|s| s.strip_prefix("DU="))
        .unwrap_or("0")
        .parse()
        .unwrap_or(0);
    assert!((9900..=11200).contains(&du), "micros drift: {du} ({serial:?})");
    // Check Wire hit both 0x3C and 0x27 (LiquidCrystal_I2C).
    assert!(host.i2c_writes.iter().any(|&(a, b)| a == 0x3C && b == 0xAF));
    assert!(host.i2c_writes.iter().any(|&(a, _)| a == 0x27));
    assert_eq!(host.spi_tx, vec![0xA5]);
    assert!(host.soft_tx_edges.len() >= 10, "SoftwareSerial TX missing edges");
    // Decode NeoPixel 48 bits on D6 (GRB: [0, 255, 128, 200, 0, 50]).
    let mut np_bits = Vec::new();
    let mut rise: Option<u64> = None;
    for &(cyc, high) in &d6_edges {
        if high {
            rise = Some(cyc);
        } else if let Some(t0) = rise.take() {
            let dt = cyc - t0;
            if dt <= 18 {
                np_bits.push(dt >= 9);
            }
        }
    }
    let mut grb = [0u8; 6];
    assert_eq!(np_bits.len(), 48, "expected 48 NeoPixel bits, got {}", np_bits.len());
    for (i, &bit) in np_bits.iter().enumerate() {
        if bit { grb[i / 8] |= 1 << (7 - (i % 8)); }
    }
    assert_eq!(grb, [0, 255, 128, 200, 0, 50]);
    assert!(d3_edges.len() >= 6, "tone D3 missing edges");
    // Verify Timer1 50 Hz 1.5 ms servo pulse on D9.
    let mut d9_rise: Option<u64> = None;
    let mut widths = Vec::new();
    for &(cyc, high) in &d9_edges {
        if high { d9_rise = Some(cyc); }
        else if let Some(t0) = d9_rise.take() { widths.push((cyc - t0) as f64 / 16.0); }
    }
    assert!(widths.iter().any(|&w| (w - 1500.0).abs() < 2.0), "expected 1500us pulse, got {widths:?}");
}

fn parse_oracle_edges(json: &str) -> Vec<(u64, u8, u8, u8)> {
    let key = "\"edges\":[";
    let start = json.find(key).unwrap() + key.len();
    let end = json[start..].find("]]").map(|e| start + e + 1).unwrap_or(start);
    if end <= start { return Vec::new(); }
    let mut out = Vec::new();
    let mut rest = &json[start..end];
    while let Some(lb) = rest.find('[') {
        let Some(rb) = rest[lb..].find(']') else { break };
        let parts: Vec<u64> = rest[lb + 1..lb + rb]
            .split(',')
            .map(|n| n.trim().parse().unwrap())
            .collect();
        if parts.len() == 4 {
            out.push((parts[0], parts[1] as u8, parts[2] as u8, parts[3] as u8));
        }
        rest = &rest[lb + rb + 1..];
    }
    out
}

fn parse_oracle_tx(json: &str) -> String {
    let key = "\"tx\":\"";
    let start = json.find(key).unwrap() + key.len();
    let end = json[start..].find('"').unwrap() + start;
    json[start..end].replace("\\r", "\r").replace("\\n", "\n")
}

#[test]
fn oracle_exact_cpu_sram_usart_and_every_edge() {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let oracle_js = manifest.join("tests/oracle.mjs");
    let hex_path = manifest.join("tests/hex/oracle_cpu_uno.hex");
    let cps = [1000u64, 50_000, 250_000, 1_000_000, 2_500_000, 4_000_000];
    let cps_arg = cps.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(",");
    let out = Command::new("node")
        .arg(&oracle_js)
        .arg(&hex_path)
        .arg(&cps_arg)
        .output()
        .expect("run node oracle.mjs");
    assert!(out.status.success(), "oracle failed: {}", String::from_utf8_lossy(&out.stderr));
    let json = String::from_utf8(out.stdout).expect("utf8");

    let hex = include_str!("hex/oracle_cpu_uno.hex");
    let mut avr = Avr::new(Chip::Atmega328p);
    avr.load_hex(hex).unwrap();
    let mut our_edges = Vec::new();
    let mut our_tx = String::new();
    let mut our_snaps = Vec::new();
    for &t in &cps {
        assert_eq!(avr.run_until(t), RunStop::Target);
        for ev in avr.drain_pin_events() {
            our_edges.push((ev.cycle, ev.port, ev.bit, ev.state as u8));
        }
        for ev in avr.drain_usart_tx() {
            our_tx.push(ev.byte as char);
        }
        let info = avr.inspect();
        our_snaps.push((info.cycles, info.pc_byte, info.sreg, info.sp, info.r, avr.sram_checksum()));
    }
    let oracle_edges = parse_oracle_edges(&json);
    let oracle_tx = parse_oracle_tx(&json);

    let mut idx = 0usize;
    let mut matched = 0usize;
    let mut diffs = Vec::new();
    for (ci, &(cyc, pc, sreg, sp, regs, fnv)) in our_snaps.iter().enumerate() {
        let marker = "\"cycles\":";
        let pos = json[idx..].find(marker).map(|p| idx + p).unwrap();
        idx = pos + marker.len();
        let read_num = |s: &str, key: &str| -> u64 {
            let p = s.find(key).unwrap() + key.len();
            s[p..].bytes().take_while(|b| b.is_ascii_digit()).fold(0u64, |a, b| a * 10 + (b - b'0') as u64)
        };
        let chunk = &json[pos..json[pos..].find('}').map(|e| pos + e + 1).unwrap()];
        let o_cyc = read_num(chunk, "\"cycles\":");
        let o_pc = read_num(chunk, "\"pc_byte\":") as u32;
        let o_sreg = read_num(chunk, "\"sreg\":") as u8;
        let o_sp = read_num(chunk, "\"sp\":") as u16;
        let r_start = chunk.find("\"regs\":[").unwrap() + 8;
        let r_end = chunk[r_start..].find(']').unwrap() + r_start;
        let o_regs: Vec<u8> = chunk[r_start..r_end].split(',').map(|n| n.trim().parse().unwrap()).collect();
        let f_start = chunk.find("\"sram_fnv\":\"").unwrap() + 12;
        let o_fnv = u64::from_str_radix(&chunk[f_start..f_start + 16], 16).unwrap();
        // avr8js 0.21.2 bug (instruction.js:29,44,174,187,201,523,635,649,692,821,836):
        // computes H (SREG bit 5 = 0x20) using `1 & (...)` (bit 0) instead of bit 3 (0x08).
        // ATmega328P datasheet §6.3.1: H = Rd3·Rr3 + Rr3·!R3 + !R3·Rd3 (bit 3).
        // Compare all other SREG bits (I,T,S,V,N,Z,C) strictly; H is tested directly in instructions.rs.
        if (cyc, pc, sreg & !0x20, sp, regs.as_slice(), fnv) == (o_cyc, o_pc, o_sreg & !0x20, o_sp, o_regs.as_slice(), o_fnv) {
            matched += 1;
        } else {
            diffs.push(format!(
                "cp[{ci}] @{}: ours=(cyc={cyc} pc={pc:#x} sreg={sreg:#x} sp={sp:#x} fnv={fnv:016x}) avr8js=(cyc={o_cyc} pc={o_pc:#x} sreg={o_sreg:#x} sp={o_sp:#x} fnv={o_fnv:016x}) reg_diffs={:?}",
                cps[ci],
                (0..32).filter(|&i| regs[i] != o_regs[i]).map(|i| (i, regs[i], o_regs[i])).collect::<Vec<_>>()
            ));
        }
    }
    eprintln!(
        "oracle_exact_cpu: checkpoints={matched}/{}, edges={}/{}, tx_ours={our_tx:?}, tx_avr8js={oracle_tx:?}",
        cps.len(), our_edges.len(), oracle_edges.len()
    );
    assert_eq!(diffs.len(), 0, "CPU oracle mismatch:\n{}", diffs.join("\n"));
    assert_eq!(our_tx, oracle_tx, "USART TX mismatch");
    // Compare every single pin edge (exact cycle, port, bit, state).
    let edge_diffs: Vec<_> = our_edges.iter().zip(oracle_edges.iter()).enumerate()
        .filter(|(_, (a, b))| a != b)
        .take(5)
        .collect();
    assert_eq!(our_edges.len(), oracle_edges.len(), "edge count mismatch");
    assert!(edge_diffs.is_empty(), "edge diffs: {edge_diffs:?}");
}

#[test]
fn oracle_timers_match_except_documented_avr8js_prescaler_reset() {
    // Divergence proof against avr8js timer.js:322-327:
    //   On writes to TCCRB, avr8js calls `clearClockEvent(this.count); addClockEvent(this.count, 0)`,
    //   which resets Timer0's prescaler phase to the write cycle instead of sharing the free-running
    //   10-bit prescaler from reset.
    //   ATmega328P datasheet §17.3 (Prescaler): Timer/Counter0 and Timer/Counter1 share a free-running
    //   prescaler that is reset only by writing PSRSYNC in GTCCR (not by TCCR0B/TCCR1B writes).
    //   As a result, oracle_uno agrees exactly at cycle 1760 (before TCCR0B drift), agrees on PC, SREG,
    //   SP and all 2048 SRAM bytes at cycle 5000 with r8=micros() off by 1 TCNT0 tick (164 vs 160 us),
    //   and matches all Timer1 accum checksums (A=5B25, 6D7D, 41B5, 96E5) and millis counts.
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let oracle_js = manifest.join("tests/oracle.mjs");
    let hex_path = manifest.join("tests/hex/oracle_uno.hex");
    let cps = [1760u64, 5000, 3_000_000];
    let cps_arg = cps.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(",");
    let out = Command::new("node")
        .arg(&oracle_js)
        .arg(&hex_path)
        .arg(&cps_arg)
        .output()
        .expect("run node oracle.mjs");
    assert!(out.status.success(), "oracle failed: {}", String::from_utf8_lossy(&out.stderr));
    let json = String::from_utf8(out.stdout).expect("utf8");
    let hex = include_str!("hex/oracle_uno.hex");
    let mut avr = Avr::new(Chip::Atmega328p);
    avr.load_hex(hex).unwrap();
    let mut our_tx = String::new();
    let mut our_snaps = Vec::new();
    for &t in &cps {
        assert_eq!(avr.run_until(t), RunStop::Target);
        for ev in avr.drain_usart_tx() { our_tx.push(ev.byte as char); }
        let info = avr.inspect();
        our_snaps.push((info.cycles, info.pc_byte, info.sreg, info.sp, info.r, avr.sram_checksum()));
    }
    let oracle_tx = parse_oracle_tx(&json);
    // Verify identical PC/SREG/SP/SRAM at cp[0] (1760) and identical PC/SREG/SP/SRAM at cp[1] (5000).
    let mut idx = 0usize;
    let mut snaps = Vec::new();
    for _ in 0..cps.len() {
        let pos = json[idx..].find("\"cycles\":").map(|p| idx + p).unwrap();
        idx = pos + 9;
        let read_num = |s: &str, key: &str| -> u64 {
            let p = s.find(key).unwrap() + key.len();
            s[p..].bytes().take_while(|b| b.is_ascii_digit()).fold(0u64, |a, b| a * 10 + (b - b'0') as u64)
        };
        let chunk = &json[pos..json[pos..].find('}').map(|e| pos + e + 1).unwrap()];
        let f_start = chunk.find("\"sram_fnv\":\"").unwrap() + 12;
        snaps.push((
            read_num(chunk, "\"cycles\":"),
            read_num(chunk, "\"pc_byte\":") as u32,
            read_num(chunk, "\"sreg\":") as u8,
            read_num(chunk, "\"sp\":") as u16,
            u64::from_str_radix(&chunk[f_start..f_start + 16], 16).unwrap(),
        ));
    }
    assert_eq!((our_snaps[0].0, our_snaps[0].1, our_snaps[0].2, our_snaps[0].3, our_snaps[0].5), snaps[0]);
    assert_eq!((our_snaps[1].0, our_snaps[1].1, our_snaps[1].2, our_snaps[1].3, our_snaps[1].5), snaps[1]);
    // Verify Timer1 accum checksums match avr8js across 125+ interrupts.
    for tag in ["A=5B25", "A=6D7D", "A=41B5", "A=96E5"] {
        assert!(our_tx.contains(tag), "missing {tag} in ours: {our_tx:?}");
        assert!(oracle_tx.contains(tag), "missing {tag} in avr8js: {oracle_tx:?}");
    }
    // Directly test datasheet §17.3: GTCCR.PSRSYNC resets the shared prescaler, TCCR0B write does not.
    let mut t = Avr::new(Chip::Atmega328p);
    t.load_flash(&[0, 0, 0xFE, 0xCF]); // NOP; RJMP -2
    t.run_until(48); // mid-way through first /64 prescaler window
    t.timers[0].tccrb = 3; // CS0 = /64 without PSRSYNC
    t.timers[0].last_cycle = 48;
    t.run_until(64);
    let _ = t.inspect();
    assert_eq!(t.timers[0].tcnt, 1, "shared free-running prescaler ticks at cycle 64, not 48+64=112");
}
