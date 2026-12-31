use avr::{Avr, Chip, RunStop};
use std::time::Instant;

#[test]
fn benchmark_avrspeed_sketch() {
    let hex = include_str!("hex/avrspeed.hex");
    let mut avr = Avr::new(Chip::Atmega328p);
    avr.load_hex(hex).expect("load avrspeed.hex");

    // Warm up 100 ms, then measure 5 s of simulated 16 MHz time (80,000,000 cycles).
    let warmup = 1_600_000u64;
    assert_eq!(avr.run_until(warmup), RunStop::Target);
    let _ = avr.drain_pin_events();
    let _ = avr.drain_usart_tx();

    let sim_cycles = 80_000_000u64;
    let start = Instant::now();
    let mut cur = warmup;
    let end = warmup + sim_cycles;
    let mut tx_bytes = Vec::new();
    let mut pin_edges = 0usize;
    while cur < end {
        cur = (cur + 256_000).min(end); // 16 ms slices matching bench frame cadence
        assert_eq!(avr.run_until(cur), RunStop::Target);
        pin_edges += avr.drain_pin_events().len();
        for ev in avr.drain_usart_tx() {
            tx_bytes.push(ev.byte);
        }
    }
    let elapsed = start.elapsed().as_secs_f64();
    let cps = sim_cycles as f64 / elapsed;
    let realtime_x = cps / 16_000_000.0;
    let serial = String::from_utf8_lossy(&tx_bytes);
    eprintln!(
        "avrspeed: {:.1} M cycles/s ({:.2}x real time), elapsed={:.3}s, insns={}, pin_edges={}, serial={:?}",
        cps / 1e6,
        realtime_x,
        elapsed,
        avr.instructions,
        pin_edges,
        serial
    );
    assert!(serial.contains("500\r\n"), "expected serial count output, got {serial:?}");
    assert!(pin_edges > 1000, "expected D13/OC0A edges, got {pin_edges}");
}
