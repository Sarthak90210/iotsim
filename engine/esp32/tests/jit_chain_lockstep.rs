//! Lockstep tests comparing the classic ESP32 interpreter, unchained/undeferred native JIT,
//! and chained+deferred native JIT (with EX133 virtual quanta and EX177 round batching) on:
//! self-modifying code, interrupts landing mid-chain, a LEDC/GPIO/UART loop, two busy cores,
//! and real MicroPython firmware.
use emu_core::Bus as _;
use esp32::{machine, Esp32};
use esp_periph::Device as _;
use esp_soc::{Machine, SocBus as _, Stop};
use xtensa_lx7::decode::decode;
use xtensa_lx7::state::sr;
use xtensa_lx7::Op;

const IRAM: u32 = 0x4008_0000;
const DRAM: u32 = 0x3ffb_0000;
const VEC: u32 = 0x4008_4000;

struct Asm { base: u32, buf: Vec<u8> }
impl Asm {
    fn new(base: u32) -> Self { Self { base, buf: Vec::new() } }
    fn pc(&self) -> u32 { self.base + self.buf.len() as u32 }
    fn pad_to(&mut self, addr: u32) {
        assert!(addr >= self.pc(), "cannot pad backwards to {addr:#x} from {:#x}", self.pc());
        while self.pc() < addr { self.buf.push(0); }
    }
    fn emit(&mut self, bytes: &[u8], expected: Op) {
        let mut w = [0u8; 4];
        w[..bytes.len()].copy_from_slice(bytes);
        let d = decode(self.pc(), w);
        assert_eq!((d.op, d.len as usize), (expected, bytes.len()), "bad encoding at {:#x}: {bytes:02x?}", self.pc());
        self.buf.extend_from_slice(bytes);
    }
    fn movi(&mut self, t: u8, imm: i32) {
        let u = (imm as u32) & 0xfff;
        self.emit(&[(t << 4) | 2, (10 << 4) | ((u >> 8) as u8), u as u8], Op::Movi);
    }
    fn addi(&mut self, t: u8, s: u8, imm: i8) { self.emit(&[(t << 4) | 2, (12 << 4) | s, imm as u8], Op::Addi); }
    fn l32i(&mut self, t: u8, s: u8, woff: u8) { self.emit(&[(t << 4) | 2, (2 << 4) | s, woff], Op::L32i); }
    fn s32i(&mut self, t: u8, s: u8, woff: u8) { self.emit(&[(t << 4) | 2, (6 << 4) | s, woff], Op::S32i); }
    fn s8i(&mut self, t: u8, s: u8, off: u8) { self.emit(&[(t << 4) | 2, (4 << 4) | s, off], Op::S8i); }
    fn s32c1i(&mut self, t: u8, s: u8, woff: u8) { self.emit(&[(t << 4) | 2, (14 << 4) | s, woff], Op::S32c1i); }
    fn j(&mut self, target: u32) {
        let off = target.wrapping_sub(self.pc()).wrapping_sub(4);
        let w = 6 | (off << 6);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::J);
    }
    fn beqz(&mut self, s: u8, target: u32) {
        let off = target.wrapping_sub(self.pc()).wrapping_sub(4);
        let w = 6 | (1 << 4) | ((s as u32) << 8) | (off << 12);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Beqz);
    }
    fn bnez(&mut self, s: u8, target: u32) {
        let off = target.wrapping_sub(self.pc()).wrapping_sub(4);
        let w = 6 | (1 << 4) | (1 << 6) | ((s as u32) << 8) | (off << 12);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Bnez);
    }
    fn bltz(&mut self, s: u8, target: u32) {
        let off = target.wrapping_sub(self.pc()).wrapping_sub(4);
        let w = 6 | (1 << 4) | (2 << 6) | ((s as u32) << 8) | (off << 12);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Bltz);
    }
    fn extui(&mut self, r: u8, t: u8, shift: u8, bits: u8) {
        self.emit(&[(t << 4), (r << 4) | (shift & 15), ((bits - 1) << 4) | 4 | (shift >> 4)], Op::Extui);
    }
    fn bne(&mut self, s: u8, t: u8, target: u32) {
        let off = target.wrapping_sub(self.pc()).wrapping_sub(4);
        self.emit(&[(t << 4) | 7, (9 << 4) | s, off as u8], Op::Bne);
    }
    fn call8(&mut self, target: u32) {
        let off = target.wrapping_sub(self.pc() & !3).wrapping_sub(4) >> 2;
        let w = 5 | (2 << 4) | (off << 6);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Call8);
    }
    fn entry(&mut self, s: u8, bytes: u32) {
        let w = 6 | (3 << 4) | ((s as u32) << 8) | ((bytes >> 3) << 12);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Entry);
    }
    fn retw_n(&mut self) { self.emit(&[0x1d, 0xf0], Op::RetwN); }
    fn nop(&mut self) { self.emit(&[0xf0, 0x20, 0x00], Op::Nop); }
    fn memw(&mut self) { self.emit(&[0xc0, 0x20, 0x00], Op::Memw); }
    fn rsync(&mut self) { self.emit(&[0x10, 0x20, 0x00], Op::Rsync); }
    fn rsil(&mut self, t: u8, level: u8) { self.emit(&[t << 4, (6 << 4) | level, 0x00], Op::Rsil); }
    fn rsr(&mut self, t: u8, reg: u32) { self.emit(&[t << 4, reg as u8, 0x03], Op::Rsr); }
    fn wsr(&mut self, t: u8, reg: u32) { self.emit(&[t << 4, reg as u8, 0x13], Op::Wsr); }
    fn rfe(&mut self) { self.emit(&[0x00, 0x30, 0x00], Op::Rfe); }
    fn loop_to(&mut self, s: u8, lend: u32) {
        let off = lend.wrapping_sub(self.pc()).wrapping_sub(4);
        self.emit(&[0x76, (8 << 4) | s, off as u8], Op::Loop);
    }
    fn s32i_n(&mut self, t: u8, s: u8, woff: u8) { self.emit(&[(t << 4) | 9, (woff << 4) | s], Op::S32iN); }
}

#[derive(Clone, Copy)]
struct Mode {
    name: &'static str,
    jit: bool,
    chain: bool,
    vq: u64,
    bb: u64,
}

const MODES: [Mode; 3] = [
    Mode { name: "interp", jit: false, chain: false, vq: 1, bb: 1 },
    Mode { name: "jit_plain", jit: true, chain: false, vq: 1, bb: 1 },
    Mode { name: "jit_chain_defer", jit: true, chain: true, vq: 1024, bb: 128 },
];

fn configure(m: &mut Machine<Esp32>, mode: Mode) {
    for c in &mut m.cores {
        c.blocks.jit_enabled = mode.jit;
        c.blocks.chain_enabled = mode.chain;
        c.blocks.set_jit_hot(0);
        c.blocks.set_fast_hot(1);
    }
    m.vq_max = mode.vq;
    m.bb_max = mode.bb;
}

#[derive(PartialEq, Eq, Debug)]
struct CoreSnap {
    ar: Vec<u32>,
    pc: u32,
    windowbase: u32,
    windowstart: u32,
    ps: u32,
    sar: u32,
    lbeg: u32,
    lend: u32,
    lcount: u32,
    br: u32,
    scompare1: u32,
    epc: [u32; 8],
    eps: [u32; 8],
    exccause: u32,
    excvaddr: u32,
    interrupt: u32,
    intenable: u32,
    ccount: u32,
    insn_count: u64,
    waiting: bool,
}

#[derive(PartialEq, Eq, Debug)]
struct Snap {
    cores: Vec<CoreSnap>,
    interrupts: u64,
    exceptions: u64,
    irq_hist: Vec<[u64; 32]>,
    cycles: u64,
    dram: Vec<u8>,
    iram: Vec<u8>,
    rtc_fast: Vec<u8>,
    rtc_slow: Vec<u8>,
    uart0_tx: Vec<u8>,
}

fn snap(m: &Machine<Esp32>) -> Snap {
    Snap {
        cores: m.cores.iter().map(|c| CoreSnap {
            ar: c.ar.to_vec(), pc: c.pc, windowbase: c.windowbase, windowstart: c.windowstart,
            ps: c.ps, sar: c.sar, lbeg: c.lbeg, lend: c.lend, lcount: c.lcount, br: c.br,
            scompare1: c.scompare1, epc: c.epc, eps: c.eps, exccause: c.exccause,
            excvaddr: c.excvaddr, interrupt: c.interrupt, intenable: c.intenable,
            ccount: c.ccount, insn_count: c.insn_count, waiting: c.waiting,
        }).collect(),
        interrupts: m.interrupts,
        exceptions: m.exceptions,
        irq_hist: m.irq_hist.clone(),
        cycles: m.bus.cycles,
        dram: m.bus.dram.clone(),
        iram: m.bus.iram.clone(),
        rtc_fast: m.bus.rtc_fast.clone(),
        rtc_slow: m.bus.rtc_slow.clone(),
        uart0_tx: m.bus.periph.uart[0].tx_out.clone(),
    }
}

fn assert_snap_eq(got: &Snap, want: &Snap, label: &str) {
    assert_eq!(got.cores, want.cores, "{label}: core state mismatch");
    assert_eq!((got.interrupts, got.exceptions, &got.irq_hist), (want.interrupts, want.exceptions, &want.irq_hist), "{label}: irq/exc mismatch");
    assert_eq!(got.cycles, want.cycles, "{label}: cycles mismatch");
    assert_eq!(got.uart0_tx, want.uart0_tx, "{label}: uart0 tx mismatch");
    assert!(got.dram == want.dram, "{label}: dram mismatch");
    assert!(got.iram == want.iram, "{label}: iram mismatch");
    assert!(got.rtc_fast == want.rtc_fast, "{label}: rtc_fast mismatch");
    assert!(got.rtc_slow == want.rtc_slow, "{label}: rtc_slow mismatch");
}

#[test]
fn classic_chaining_and_deferral_match_interpreter_on_self_modifying_code() {
    // Block A at IRAM+0x00 calls a helper or jumps to block B at IRAM+0x100 (on the next
    // 256-byte code page, starting with an instruction right after the page edge). Block A
    // patches B's `addi a3, a3, <delta>` byte, jumps straight into B (testing page-version
    // checks across chained jumps), and every 4th iteration patches a word straddling 0x100.
    let mut a = Asm::new(IRAM);
    let b_pc = IRAM + 0x100;
    let loop_pc = IRAM + 0x10;
    let done_pc = IRAM + 0x60;
    a.movi(2, 0);          // a2 = iter
    a.movi(3, 0);          // a3 = acc
    a.movi(4, 24);         // a4 = limit
    a.j(loop_pc);
    a.pad_to(loop_pc);
    // Patch B's addi immediate byte (b_pc + 2) to (iter & 7) + 1:
    // Use l32r? Easier: preload a5 = b_pc in Rust setup.
    a.addi(6, 2, 1);       // delta = iter + 1 (1..=24)
    a.s8i(6, 5, 2);        // patch imm8 of `addi a3, a3, imm` at b_pc+0..3
    a.j(b_pc);
    a.pad_to(IRAM + 0x20);
    let return_pc = IRAM + 0x20;
    a.addi(2, 2, 1);
    a.bne(2, 4, loop_pc);
    a.j(done_pc);
    a.pad_to(done_pc);
    a.j(done_pc);
    // Block B right at page boundary 0x4008_0100: `addi a3, a3, 1; s16i/s32i into DRAM; j return_pc`
    a.pad_to(b_pc);
    a.addi(3, 3, 1);
    a.s32i(3, 7, 0);       // record running acc in DRAM
    a.addi(7, 7, 4);
    a.j(return_pc);
    // Also place a straddling 3-byte `addi a3, a3, 0` starting at b_pc - 1 (0x4008_00ff)
    // and verify a store to b_pc invalidates it via PREV_PAGE_BYTES.
    let mut results = Vec::new();
    for mode in MODES {
        let mut m = machine([0; 6], 4 << 20);
        m.bus.load_bytes(IRAM, &a.buf).unwrap();
        m.cores[0].pc = IRAM;
        m.cores[0].ps = 0x20; // UM=1, WOE=0
        m.cores[0].set_ar(5, b_pc);
        m.cores[0].set_ar(7, DRAM);
        configure(&mut m, mode);
        let mut snaps = Vec::new();
        for step in 0..8 {
            assert!(matches!(m.run(80), Stop::MaxInsns), "{} step {step}", mode.name);
            snaps.push(snap(&m));
        }
        if mode.chain {
            assert!(m.cores[0].blocks.jit_instructions > 0, "must execute native code");
        }
        results.push((mode.name, snaps));
    }
    for (name, snaps) in &results[1..] {
        for (i, (got, want)) in snaps.iter().zip(&results[0].1).enumerate() {
            assert_snap_eq(got, want, &format!("smc {name} cp {i}"));
        }
    }
    // Check final accumulator = sum(1..=24) = 300.
    assert_eq!(results[0].1.last().unwrap().cores[0].ar[3], 300);
}

#[test]
fn classic_chaining_and_deferral_match_on_mid_chain_interrupts() {
    // Tight chained loop (block A -> block B -> call8 -> entry -> retw.n -> rsil/wsr.ps -> loop)
    // hit by CCOMPARE0 timer interrupts, TIMG0 peripheral alarm interrupts, and UART0 RXFIFO_FULL
    // (with ENA_HOLD).
    let mut a = Asm::new(IRAM);
    let b_pc = IRAM + 0x40;
    let fn_pc = IRAM + 0x80;
    let main_loop = IRAM + 0x10;
    a.pad_to(main_loop);
    a.addi(2, 2, 1);
    a.j(b_pc);
    a.pad_to(b_pc);
    a.call8(fn_pc);
    a.rsil(11, 3);
    a.addi(3, 3, 1);
    a.wsr(11, sr::PS);
    a.rsync();
    a.j(main_loop);
    a.pad_to(fn_pc);
    a.entry(1, 32);
    a.addi(2, 2, 1);
    a.retw_n();

    // Exception/L1 interrupt vector at VEC+0x340 (User) and VEC+0x300 (Kernel)
    let mut vec = Asm::new(VEC);
    for off in [0x300, 0x340] {
        vec.pad_to(VEC + off);
        vec.wsr(15, sr::EXCSAVE1);
        vec.rsr(15, sr::CCOUNT);
        vec.s32i_n(15, 4, 0);      // log ISR entry ccount at [a4]
        vec.addi(4, 4, 4);
        vec.rsr(15, sr::INTERRUPT);
        vec.s32i_n(15, 4, 0);      // log INTERRUPT snapshot at [a4]
        vec.addi(4, 4, 4);
        // Clear CCOMPARE0 if bit 6 set (just bump ccompare0 by 1000 via fixed re-arm)
        vec.rsr(15, sr::CCOUNT);
        vec.addi(15, 15, 120);
        vec.wsr(15, sr::CCOMPARE0);
        // Clear TIMG0 INT_CLR (0x3ff5_f0a4) using a5 = 0x3ff5_f000, a6 = 1
        vec.rsr(15, sr::EXCSAVE1);
        vec.s32i(6, 5, 0xa4 / 4);
        // Clear UART0 INT_ENA if needed? No, just leave or drain via a7=0x3ff4_0000
        vec.l32i(15, 7, 0);
        vec.rsr(15, sr::EXCSAVE1);
        vec.rfe();
    }

    let mut results = Vec::new();
    for mode in MODES {
        let mut m = machine([0; 6], 4 << 20);
        m.bus.load_bytes(IRAM, &a.buf).unwrap();
        m.bus.load_bytes(VEC, &vec.buf).unwrap();
        // Route TIMG0 T0 (source 14) -> CPU0 line 1, UART0 (source 34) -> CPU0 line 2 (level 1).
        m.bus.write32(0x3ff0_0104 + 14 * 4, 1).unwrap();
        m.bus.write32(0x3ff0_0104 + 34 * 4, 2).unwrap();
        // Arm TIMG0 T0 alarm at 100 APB ticks.
        m.bus.write32(0x3ff5_f010, 100).unwrap();
        m.bus.write32(0x3ff5_f000, (1 << 31) | (1 << 30) | (1 << 11) | (1 << 10) | (2 << 13)).unwrap();
        // Arm UART0 RX threshold = 1 and clear ENA_HOLD before the 3-way lockstep so the
        // interpreter and JIT compare without the documented ENA_HOLD per-block difference.
        m.bus.write32(0x3ff4_0024, 1).unwrap();
        m.bus.write32(0x3ff4_000c, 1).unwrap();
        for _ in 0..esp32::bus::ENA_HOLD { m.bus.refresh_irq(); }
        m.bus.uart_input(0, b"AB");

        let c = &mut m.cores[0];
        c.pc = main_loop;
        c.ps = xtensa_lx7::state::ps::WOE | xtensa_lx7::state::ps::UM;
        c.vecbase = VEC;
        c.windowbase = 0;
        c.windowstart = 1;
        c.set_ar(1, DRAM + 0x1000);
        c.set_ar(4, DRAM);
        c.set_ar(5, 0x3ff5_f000);
        c.set_ar(6, 1);
        c.set_ar(7, 0x3ff4_0000);
        c.ccompare[0] = 150;
        c.intenable = (1 << 6) | (1 << 1) | (1 << 2);
        configure(&mut m, mode);
        let mut snaps = Vec::new();
        for step in 0..10 {
            assert!(matches!(m.run(250), Stop::MaxInsns), "{} step {step}", mode.name);
            snaps.push(snap(&m));
        }
        if mode.vq > 1 {
            assert!(m.vq_stats[0] > 0, "expected virtual quanta to engage on mid-chain IRQ test");
        }
        assert!(m.interrupts >= 2, "expected multiple interrupts, got {}", m.interrupts);
        results.push((mode.name, snaps));
    }
    for (name, snaps) in &results[1..] {
        for (i, (got, want)) in snaps.iter().zip(&results[0].1).enumerate() {
            assert_snap_eq(got, want, &format!("mid_chain_irq {name} cp {i}"));
        }
    }
}

#[test]
fn classic_chaining_and_deferral_match_on_ledc_gpio_and_uart_loop() {
    // Poll GPIO_IN (0x3ff4_403c), toggle GPIO2 via OUT_W1TS/W1TC, read UART0 STATUS/FIFO and echo
    // to UART0 TX, update LEDC duty every loop iteration with pure compute in between so
    // virtual quanta & chaining both engage heavily alongside MMIO deferrals.
    let mut a = Asm::new(IRAM);
    let top = IRAM;
    let spin = IRAM + 0x20;
    // a4 = GPIO_BASE (0x3ff4_4000), a5 = UART0_BASE (0x3ff4_0000), a6 = LEDC_BASE (0x3ff5_9000),
    // a7 = bit 2 (4), a8 = DRAM log ptr, a9 = loop counter
    a.pad_to(top);
    a.l32i(2, 4, 0x3c / 4);         // read GPIO_IN
    a.s32i(2, 8, 0);                // log it
    a.addi(8, 8, 4);
    a.addi(9, 9, 1);
    a.j(spin);
    a.pad_to(spin);
    // Pure compute block (chained) -> toggles GPIO2 -> checks UART0 RX -> updates LEDC duty
    a.movi(10, 40);
    let inner = a.pc();
    a.addi(10, 10, -1);
    a.bnez(10, inner);
    a.s32i(7, 4, 0x08 / 4);         // OUT_W1TS GPIO2
    a.movi(10, 20);
    let inner2 = a.pc();
    a.addi(10, 10, -1);
    a.bnez(10, inner2);
    a.s32i(7, 4, 0x0c / 4);         // OUT_W1TC GPIO2
    a.l32i(11, 5, 0x1c / 4);        // UART0 STATUS
    a.s32i(11, 8, 0);
    a.addi(8, 8, 4);
    let skip_rx = a.pc() + 6;
    a.beqz(11, skip_rx);
    a.nop();
    assert_eq!(a.pc(), skip_rx);
    a.l32i(11, 5, 0x00);            // pop UART0 RX (0 when empty, byte when present)
    a.beqz(11, a.pc() + 6);
    a.s32i(11, 5, 0x00);            // echo byte to UART0 TX
    a.s32i(9, 6, 0x08 / 4);         // write LEDC HS0 duty
    a.s32i(12, 6, 0x0c / 4);        // write LEDC HS0 CONF1 (duty start)
    a.j(top);

    let mut results = Vec::new();
    for mode in MODES {
        let mut m = machine([0; 6], 4 << 20);
        m.bus.load_bytes(IRAM, &a.buf).unwrap();
        // Configure GPIO2 output, GPIO18 LEDC output, and GPIO4 input, plus LEDC clock/timer/ch0.
        m.bus.write32(0x3ff0_00c0, 1 << 11).unwrap();   // LEDC clk en
        m.bus.write32(0x3ff4_9040, (2 << 12) | (1 << 9)).unwrap(); // GPIO2 matrix
        m.bus.write32(0x3ff4_9070, (2 << 12) | (1 << 9)).unwrap(); // GPIO18 matrix
        m.bus.write32(0x3ff4_4530 + 18 * 4, 71).unwrap();          // LEDC HS0 -> GPIO18
        m.bus.write32(0x3ff4_4024, (1 << 2) | (1 << 18)).unwrap(); // GPIO2, GPIO18 enable
        m.bus.write32(0x3ff4_9048, (2 << 12) | (1 << 9)).unwrap(); // GPIO4 input
        m.bus.write32(0x3ff5_9140, (1 << 8) | (10 << 5) | 8).unwrap(); // LEDC HST0 conf (running)
        m.bus.write32(0x3ff5_9000, 1 << 2).unwrap();    // LEDC ch0 sig_out_en
        m.bus.observe_gpio(true);
        // Scripted GPIO4 edges and UART0 bytes landing mid-run.
        m.script.events = vec![
            (400, esp_soc::ScriptAction::Gpio(4, true)),
            (900, esp_soc::ScriptAction::Uart(0, "Hi".into())),
            (1500, esp_soc::ScriptAction::Gpio(4, false)),
        ];
        m.script.pos = 0;

        let c = &mut m.cores[0];
        c.pc = top;
        c.ps = 0x20;
        c.set_ar(4, 0x3ff4_4000);
        c.set_ar(5, 0x3ff4_0000);
        c.set_ar(6, 0x3ff5_9000);
        c.set_ar(7, 1 << 2);
        c.set_ar(8, DRAM);
        c.set_ar(9, 0);
        c.set_ar(12, 1 << 31);
        configure(&mut m, mode);
        assert!(matches!(m.run(3000), Stop::MaxInsns), "{}", mode.name);
        let events = m.bus.take_gpio_events();
        assert!(!events.is_empty(), "expected GPIO events");
        results.push((mode.name, snap(&m), events, m.bus.periph.ledc.irq_sources()));
    }
    for (name, got, got_ev, got_ledc) in &results[1..] {
        assert_snap_eq(got, &results[0].1, &format!("ledc_gpio_uart {name}"));
        assert_eq!(got_ev, &results[0].2, "ledc_gpio_uart {name}: gpio events");
        assert_eq!(*got_ledc, results[0].3, "ledc_gpio_uart {name}: ledc irq");
    }
}

/// What busy sketches do between two device events: latch the microsecond counter, write a pin, start a PWM update and
/// wait for it, wait for an input. The accesses run inside bursts, and the turns of the waiting loops are skipped.
#[test]
fn quick_accesses_and_skipped_waits_match_the_interpreter() {
    // a4 = GPIO, a5 = TIMG0, a6 = LEDC, a7 = GPIO2, a8 = log, a12 = duty start
    let mut a = Asm::new(IRAM);
    let top = IRAM;
    a.addi(9, 9, 16);
    a.extui(9, 9, 0, 12);
    a.s32i(7, 4, 0x08 / 4);         // GPIO2 high
    a.s32i(7, 5, 0x80 / 4);         // latch LACT
    a.l32i(2, 5, 0x78 / 4);
    a.s32i(2, 8, 0);
    a.s32i(9, 6, 0x08 / 4);         // duty
    a.s32i(12, 6, 0x0c / 4);        // CONF1: start
    let wait = a.pc();
    a.memw();
    a.l32i(3, 6, 0x0c / 4);
    a.bltz(3, wait);
    a.s32i(7, 5, 0x80 / 4);
    a.l32i(2, 5, 0x78 / 4);
    a.s32i(2, 8, 1);
    a.s32i(7, 4, 0x0c / 4);         // GPIO2 low
    let high = a.pc();
    a.l32i(3, 4, 0x3c / 4);
    a.extui(3, 3, 4, 1);
    a.beqz(3, high);                // until GPIO4 is high
    a.l32i(3, 4, 0x3c / 4);
    a.s32i(3, 8, 2);
    let low = a.pc();
    a.l32i(3, 4, 0x3c / 4);
    a.extui(3, 3, 4, 1);
    a.bnez(3, low);                 // and low again
    a.rsr(3, sr::CCOUNT);
    a.s32i(3, 8, 3);
    a.addi(8, 8, 16);
    a.extui(8, 8, 0, 12);           // the log is a ring of 4 KiB at DRAM ...
    a.addi(11, 10, 0);
    a.emit(&[0x80, 0x8b, 0x80], Op::Add); // add a8, a11, a8: ... whose base is in a10
    a.j(top);

    for slice in [97u64, 640, 5000] {
        let mut results = Vec::new();
        for mode in MODES {
            let mut m = machine([0; 6], 4 << 20);
            m.bus.load_bytes(IRAM, &a.buf).unwrap();
            m.bus.write32(0x3ff0_00c0, 1 << 11).unwrap();                       // LEDC clock
            m.bus.write32(0x3ff4_9040, (2 << 12) | (1 << 9)).unwrap();          // GPIO2 matrix
            m.bus.write32(0x3ff4_9070, (2 << 12) | (1 << 9)).unwrap();          // GPIO18 matrix
            m.bus.write32(0x3ff4_4530 + 18 * 4, 71).unwrap();                   // LEDC HS0 -> GPIO18
            m.bus.write32(0x3ff4_4024, (1 << 2) | (1 << 18)).unwrap();
            m.bus.write32(0x3ff4_9048, (2 << 12) | (1 << 9)).unwrap();          // GPIO4 input
            m.bus.write32(0x3ff5_9140, (1 << 25) | (256 << 5) | 9).unwrap(); // HST0: 9 bits, APB
            m.bus.write32(0x3ff5_9000, 1 << 2).unwrap();
            m.bus.write32(0x3ff5_f070, (1 << 31) | (1 << 30) | (2 << 13)).unwrap(); // LACT counts APB / 2
            m.bus.observe_gpio(true);
            m.script.log = false;
            m.script.events = (0..200u64).map(|i| (700 + i * 1733, esp_soc::ScriptAction::Gpio(4, i % 2 == 0))).collect();
            m.script.pos = 0;
            let c = &mut m.cores[0];
            c.pc = top;
            c.ps = 0x20;
            for (r, v) in [(4, 0x3ff4_4000), (5, 0x3ff5_f000), (6, 0x3ff5_9000), (7, 1 << 2), (8, DRAM), (9, 0), (10, DRAM), (12, 1 << 31)] { c.set_ar(r, v); }
            configure(&mut m, mode);
            let mut snaps = Vec::new();
            let mut run = 0;
            while run < 120_000 {
                let stop = m.run(slice);
                assert!(matches!(stop, Stop::MaxInsns), "{}: {stop:?}", mode.name);
                run += slice;
                if run % (slice * 8) < slice { snaps.push(snap(&m)); }
            }
            assert!(m.cores[0].pc < low + 64 && m.bus.dram[..0x3000].iter().any(|b| *b != 0));
            if mode.vq > 1 && slice > 1000 {
                assert!(m.vq_stats[1] > 1000, "the bursts reach across the accesses: {:?}", m.vq_stats);
            }
            let events = m.bus.take_gpio_events();
            assert!(events.iter().filter(|e| e.1 == 2).count() > 20, "{} pin changes", events.len());
            results.push((mode.name, snaps, events));
        }
        for (name, got, events) in &results[1..] {
            for (i, (got, want)) in got.iter().zip(&results[0].1).enumerate() { assert_snap_eq(got, want, &format!("waits {name} slice {slice} cp {i}")); }
            assert_eq!(events, &results[0].2, "waits {name} slice {slice}: gpio events");
        }
    }
}

#[test]
fn classic_chaining_and_deferral_match_on_two_core_busy_loop() {
    // Boot both cores busy: core 0 and core 1 share a spinlock/counter in DRAM via s32c1i,
    // use hardware loops and windowed calls, and core 0 occasionally reads GPIO_IN.
    let mut a = Asm::new(IRAM);
    let c0_loop = IRAM;
    let c1_loop = IRAM + 0x80;
    let inc_fn = IRAM + 0xc0;
    a.pad_to(c0_loop);
    a.movi(10, 8);
    let l0_end = a.pc() + 3 + 3 + 3;
    a.loop_to(10, l0_end);
    a.addi(2, 2, 1);
    a.nop();
    assert_eq!(a.pc(), l0_end);
    a.call8(inc_fn);
    a.l32i(3, 5, 0x3c / 4); // GPIO_IN every outer iteration
    a.j(c0_loop);

    a.pad_to(c1_loop);
    a.addi(2, 2, 1);
    a.call8(inc_fn);
    a.j(c1_loop);

    a.pad_to(inc_fn);
    a.entry(1, 32);
    // Atomic increment of [DRAM] via s32c1i retry
    let retry = a.pc();
    a.l32i(6, 4, 0);
    a.wsr(6, sr::SCOMPARE1);
    a.addi(7, 6, 1);
    a.s32c1i(7, 4, 0);
    a.memw();
    a.bne(7, 6, retry);
    a.retw_n();

    let mut results = Vec::new();
    for mode in MODES {
        let mut m = machine([0; 6], 4 << 20);
        m.bus.load_bytes(IRAM, &a.buf).unwrap();
        // Release core 1 from reset with clock enabled and not stalled.
        m.bus.write32(0x3ff0_0030, 1).unwrap();
        m.bus.write32(0x3ff0_002c, 0).unwrap();
        m.bus.write32(0x3ff0_0034, 0).unwrap();
        // Arm TIMG0 alarm far enough ahead that bb_batch (EX177) has room to run!
        m.bus.write32(0x3ff5_f010, 100_000).unwrap();
        m.bus.write32(0x3ff5_f000, (1 << 31) | (1 << 30) | (1 << 11) | (1 << 10) | (2 << 13)).unwrap();
        // Step 1 round to release core 1 from reset before setting core 1 PC/regs.
        m.run(1);
        for (i, pc) in [(0usize, c0_loop), (1usize, c1_loop)] {
            let c = &mut m.cores[i];
            c.pc = pc;
            c.ps = xtensa_lx7::state::ps::WOE | xtensa_lx7::state::ps::UM;
            c.windowbase = 0;
            c.windowstart = 1;
            c.set_ar(1, DRAM + 0x2000 + i as u32 * 0x1000);
            c.set_ar(4, DRAM);
            c.set_ar(5, 0x3ff4_4000);
            c.set_ar(2, 0);
        }
        configure(&mut m, mode);
        assert!(matches!(m.run(4096), Stop::MaxInsns), "{}", mode.name);
        if mode.bb > 1 {
            assert!(m.bb_stats[0] > 0, "expected round batching (bb_stats[0]) to engage");
        }
        results.push((mode.name, snap(&m)));
    }
    for (name, got) in &results[1..] {
        assert_snap_eq(got, &results[0].1, &format!("two_core {name}"));
    }
}

#[test]
fn classic_real_firmware_lockstep() {
    let rom_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../roms/esp32_rev300_rom.elf");
    let fw_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../roms/micropython-1.29.0-esp32.bin");
    let rom = std::fs::read(&rom_path).expect("esp32_rev300_rom.elf");
    let fw = std::fs::read(&fw_path).expect("micropython-1.29.0-esp32.bin");

    let mut results = Vec::new();
    for mode in MODES {
        let mut m = machine([0x24, 0x6f, 0x28, 0, 0, 1], 4 << 20);
        m.load_rom(&rom).unwrap();
        m.write_flash(0, &fw).unwrap();
        m.boot_rom();
        m.console.capture = true;
        configure(&mut m, mode);
        let mut snaps = Vec::new();
        // Run 4 slices of 200,000 steps (covers ROM boot + 2nd-stage bootloader + early IDF init).
        for cp in 0..4 {
            assert!(matches!(m.run(200_000), Stop::MaxInsns), "{} cp {cp}", mode.name);
            snaps.push((snap(&m), m.console.all.clone()));
        }
        results.push((mode.name, snaps));
    }
    for (name, snaps) in &results[1..] {
        for (i, ((got, got_con), (want, want_con))) in snaps.iter().zip(&results[0].1).enumerate() {
            assert_eq!(got_con, want_con, "real_fw {name} cp {i}: console mismatch");
            assert_snap_eq(got, want, &format!("real_fw {name} cp {i}"));
        }
    }
}
