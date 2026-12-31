//! Lockstep differential tests for Step 4 natively lowered x86-64 instructions:
//! CALL*/CALLX*, ENTRY, RET/RET.N, JX, LOOP*, RSIL, RSR/WSR, RUR/WUR 231, and S32C1I.
use xtensa_lx7::block::run_block;
use xtensa_lx7::bus::{FastMem, TlbEntry, TLB_ENTRIES, tlb_index};
use xtensa_lx7::decode::decode;
use xtensa_lx7::state::{ps, sr};
use xtensa_lx7::{Bus, Cpu, Fault, Op, Trap};

const CODE: u32 = 0x4008_0000;
const DATA: u32 = 0x3ffb_0000;
const RO_DATA: u32 = 0x3ffc_0000;
const MMIO: u32 = 0x3ff4_0000;

struct TestBus {
    code: Vec<u8>,
    data: Vec<u8>,
    ro_data: Vec<u8>,
    ver: Vec<u32>,
    tlb: Box<[TlbEntry; TLB_ENTRIES]>,
    defer_armed: bool,
    deferred: bool,
    mmio_hits: u32,
}

impl TestBus {
    fn new(code: &[u8]) -> Self {
        let mut c = vec![0u8; 0x1_0000];
        c[..code.len()].copy_from_slice(code);
        let mut b = Self {
            code: c,
            data: vec![0u8; 0x1_0000],
            ro_data: vec![0x5au8; 0x1_0000],
            ver: vec![0u32; 8],
            tlb: Box::new([TlbEntry::EMPTY; TLB_ENTRIES]),
            defer_armed: false,
            deferred: false,
            mmio_hits: 0,
        };
        b.tlb[tlb_index(DATA)] = TlbEntry {
            lo: DATA, hi: DATA + 0x1_0000, base: b.data.as_mut_ptr(),
            vbase: 1, writable: 1, code: 1, ..TlbEntry::EMPTY
        }.with_span();
        b.tlb[tlb_index(RO_DATA)] = TlbEntry {
            lo: RO_DATA, hi: RO_DATA + 0x1_0000, base: b.ro_data.as_mut_ptr(),
            vbase: 2, writable: 0, code: 0, ..TlbEntry::EMPTY
        }.with_span();
        b
    }
    fn set_data_word(&mut self, off: usize, v: u32) { self.data[off..off + 4].copy_from_slice(&v.to_le_bytes()); }
    fn bump_ver(&mut self, off: usize, len: usize) {
        let first = 1 + (off >> 8).min(6);
        let last = 1 + ((off + len - 1) >> 8).min(6);
        let first = if off & 255 < 3 && first > 1 { first - 1 } else { first };
        for p in first..=last { self.ver[p] = self.ver[p].wrapping_add(1); }
    }
}

impl Bus for TestBus {
    fn note_code_page(&mut self, _: u32) {}
    fn read8(&mut self, a: u32) -> Result<u8, Fault> {
        if (DATA..DATA + 0x1_0000).contains(&a) { Ok(self.data[(a - DATA) as usize]) }
        else if (RO_DATA..RO_DATA + 0x1_0000).contains(&a) { Ok(self.ro_data[(a - RO_DATA) as usize]) }
        else { Err(Fault::Unmapped) }
    }
    fn read16(&mut self, a: u32) -> Result<u16, Fault> {
        Ok(u16::from_le_bytes([self.read8(a)?, self.read8(a.wrapping_add(1))?]))
    }
    fn read32(&mut self, a: u32) -> Result<u32, Fault> {
        if a == MMIO { self.mmio_hits += 1; return Ok(0x1234_5678); }
        let mut out = [0u8; 4];
        for (i, b) in out.iter_mut().enumerate() { *b = self.read8(a.wrapping_add(i as u32))?; }
        Ok(u32::from_le_bytes(out))
    }
    fn write8(&mut self, a: u32, v: u8) -> Result<(), Fault> {
        if (DATA..DATA + 0x1_0000).contains(&a) {
            let off = (a - DATA) as usize;
            self.data[off] = v;
            self.bump_ver(off, 1);
            Ok(())
        } else { Err(Fault::Prohibited) }
    }
    fn write16(&mut self, a: u32, v: u16) -> Result<(), Fault> {
        if !(DATA..DATA + 0x1_0000).contains(&a) || !(DATA..DATA + 0x1_0000).contains(&a.wrapping_add(1)) { return Err(Fault::Prohibited); }
        let off = (a - DATA) as usize;
        self.data[off..off + 2].copy_from_slice(&v.to_le_bytes());
        self.bump_ver(off, 2);
        Ok(())
    }
    fn write32(&mut self, a: u32, v: u32) -> Result<(), Fault> {
        if a == MMIO { self.mmio_hits += 1; return Ok(()); }
        if !(DATA..DATA + 0x1_0000).contains(&a) || !(DATA..DATA + 0x1_0000).contains(&a.wrapping_add(3)) { return Err(Fault::Prohibited); }
        let off = (a - DATA) as usize;
        self.data[off..off + 4].copy_from_slice(&v.to_le_bytes());
        self.bump_ver(off, 4);
        Ok(())
    }
    fn fetch(&mut self, pc: u32) -> Result<[u8; 4], Fault> {
        if !(CODE..CODE + 0x1_0000).contains(&pc) { return Err(Fault::Unmapped); }
        let o = (pc - CODE) as usize;
        let mut out = [0u8; 4];
        for (i, b) in out.iter_mut().enumerate() { if let Some(&x) = self.code.get(o + i) { *b = x; } }
        Ok(out)
    }
    fn page_versions(&self) -> &[u32] { &self.ver }
    fn code_page(&mut self, _: u32) -> u32 { 0 }
    fn fast_mem(&mut self) -> Option<FastMem> { Some(FastMem { tlb: self.tlb.as_ptr(), page_ver: self.ver.as_mut_ptr(), direct: emu_core::bus::Direct::NONE }) }
    fn defer_armed(&self) -> bool { self.defer_armed }
    fn defer_access(&mut self, a: u32) -> bool {
        if self.defer_armed && a == MMIO { self.deferred = true; true } else { false }
    }
    fn deferred(&self) -> bool { self.deferred }
}

struct Asm { base: u32, buf: Vec<u8> }
impl Asm {
    fn new() -> Self { Self { base: CODE, buf: Vec::new() } }
    fn pc(&self) -> u32 { self.base + self.buf.len() as u32 }
    fn emit(&mut self, bytes: &[u8], expected: Op) {
        let mut w = [0u8; 4];
        w[..bytes.len()].copy_from_slice(bytes);
        let d = decode(self.pc(), w);
        assert_eq!((d.op, d.len as usize), (expected, bytes.len()), "bad encoding at {:#x}: {bytes:02x?}", self.pc());
        self.buf.extend_from_slice(bytes);
    }
    fn pad_to(&mut self, addr: u32) { while self.pc() < addr { self.nop(); } }
    fn nop(&mut self) { self.emit(&[0xf0, 0x20, 0x00], Op::Nop); }
    fn addi(&mut self, t: u8, s: u8, imm: i8) { self.emit(&[(t << 4) | 2, (12 << 4) | s, imm as u8], Op::Addi); }
    fn movi(&mut self, t: u8, imm: i32) { let u = (imm as u32) & 0xfff; self.emit(&[(t << 4) | 2, (10 << 4) | ((u >> 8) as u8), u as u8], Op::Movi); }
    fn j(&mut self, target: u32) { let w = 6 | (target.wrapping_sub(self.pc()).wrapping_sub(4) << 6); self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::J); }
    fn jx(&mut self, s: u8) { self.emit(&[0xa0, s, 0x00], Op::Jx); }
    fn calln(&mut self, n: u8, target: u32, op: Op) {
        let off = target.wrapping_sub(self.pc() & !3).wrapping_sub(4) >> 2;
        let w = 5 | ((n as u32) << 4) | (off << 6);
        self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], op);
    }
    fn callxn(&mut self, n: u8, s: u8, op: Op) { self.emit(&[((0xc | n) << 4), s, 0x00], op); }
    fn entry(&mut self, s: u8, bytes: u32) { let w = 6 | (3 << 4) | ((s as u32) << 8) | ((bytes >> 3) << 12); self.emit(&[w as u8, (w >> 8) as u8, (w >> 16) as u8], Op::Entry); }
    fn ret(&mut self) { self.emit(&[0x80, 0x00, 0x00], Op::Ret); }
    fn ret_n(&mut self) { self.emit(&[0x0d, 0xf0], Op::RetN); }
    fn retw_n(&mut self) { self.emit(&[0x1d, 0xf0], Op::RetwN); }
    fn loop_op(&mut self, kind: u8, s: u8, lend: u32, op: Op) {
        let off = lend.wrapping_sub(self.pc()).wrapping_sub(4);
        self.emit(&[0x76, (kind << 4) | s, off as u8], op);
    }
    fn rsil(&mut self, t: u8, lvl: u8) { self.emit(&[t << 4, (6 << 4) | lvl, 0x00], Op::Rsil); }
    fn rsr(&mut self, t: u8, reg: u32) { self.emit(&[t << 4, reg as u8, 0x03], Op::Rsr); }
    fn wsr(&mut self, t: u8, reg: u32) { self.emit(&[t << 4, reg as u8, 0x13], Op::Wsr); }
    fn rur(&mut self, r: u8, reg: u32) { self.emit(&[((reg as u8) & 0xf) << 4, (r << 4) | ((reg as u8) >> 4), 0xe3], Op::Rur); }
    fn wur(&mut self, t: u8, reg: u32) { self.emit(&[t << 4, reg as u8, 0xf3], Op::Wur); }
    fn s32c1i(&mut self, t: u8, s: u8, woff: u8) { self.emit(&[(t << 4) | 2, (14 << 4) | s, woff], Op::S32c1i); }
}

#[derive(PartialEq, Eq, Debug)]
struct Snap {
    ar: [u32; 64],
    pc: u32,
    wb: u32,
    ws: u32,
    ps: u32,
    sar: u32,
    lbeg: u32,
    lend: u32,
    lcount: u32,
    br: u32,
    scompare1: u32,
    threadptr: u32,
    cpenable: u32,
    vecbase: u32,
    excsave: [u32; 8],
    epc: [u32; 8],
    eps: [u32; 8],
    misc: [u32; 4],
    interrupt: u32,
    intenable: u32,
    ccount: u32,
    insn_count: u64,
    data: Vec<u8>,
    ver: Vec<u32>,
    traps: Vec<(u64, Trap)>,
    deferred: bool,
    mmio_hits: u32,
}

fn run_compare(name: &str, code: &[u8], init_cpu: impl Fn(&mut Cpu), init_bus: impl Fn(&mut TestBus), budget: u32) -> Snap {
    let mut results = Vec::new();
    for (label, jit, chain) in [("interp", false, false), ("jit_plain", true, false), ("jit_chain", true, true)] {
        let mut c = Cpu::new(0xcdcd);
        c.pc = CODE;
        c.ps = ps::WOE | ps::UM;
        c.windowbase = 0;
        c.windowstart = 1;
        c.vecbase = CODE + 0x8000;
        c.blocks.jit_enabled = jit;
        c.blocks.chain_enabled = chain;
        c.blocks.set_jit_hot(0);
        c.blocks.set_fast_hot(1);
        init_cpu(&mut c);
        let mut b = TestBus::new(code);
        init_bus(&mut b);
        let mut traps = Vec::new();
        let mut left = budget;
        while left > 0 {
            let (used, t) = run_block(&mut c, &mut b, left);
            left -= used.clamp(1, left);
            if let Some(t) = t { traps.push((c.insn_count, t)); break; }
            if b.deferred() { break; }
        }
        results.push((label, Snap {
            ar: c.ar, pc: c.pc, wb: c.windowbase, ws: c.windowstart, ps: c.ps, sar: c.sar,
            lbeg: c.lbeg, lend: c.lend, lcount: c.lcount, br: c.br, scompare1: c.scompare1,
            threadptr: c.threadptr, cpenable: c.cpenable, vecbase: c.vecbase,
            excsave: c.excsave, epc: c.epc, eps: c.eps, misc: c.misc,
            interrupt: c.interrupt, intenable: c.intenable, ccount: c.ccount, insn_count: c.insn_count,
            data: b.data, ver: b.ver, traps, deferred: b.deferred, mmio_hits: b.mmio_hits,
        }));
    }
    let want = &results[0].1;
    for (label, got) in &results[1..] {
        assert_eq!(got, want, "{name}: {label} differed from interp");
    }
    results.remove(0).1
}

#[test]
fn calls_entry_ret_jx_match_interpreter_and_chain() {
    let mut a = Asm::new();
    let f0 = CODE + 0x100;
    let f4 = CODE + 0x120;
    let f8 = CODE + 0x140;
    let f12 = CODE + 0x160;
    let done = CODE + 0x1a0;
    a.calln(0, f0, Op::Call0);
    a.calln(1, f4, Op::Call4);
    a.calln(2, f8, Op::Call8);
    a.calln(3, f12, Op::Call12);
    a.callxn(0, 2, Op::Callx0);
    a.callxn(1, 4, Op::Callx4);   // aliases destination a4
    a.callxn(2, 8, Op::Callx8);   // aliases destination a8
    a.callxn(3, 12, Op::Callx12); // aliases destination a12
    a.jx(3);
    a.pad_to(f0); a.addi(5, 5, 1); a.ret();
    a.pad_to(f4); a.entry(1, 16); a.addi(1, 1, -4); a.retw_n();
    a.pad_to(f8); a.entry(1, 32); a.addi(2, 2, 7); a.retw_n();
    a.pad_to(f12); a.entry(1, 48); a.addi(3, 3, 9); a.retw_n();
    a.pad_to(done); a.addi(6, 6, 42); a.ret_n();

    run_compare("calls_entry_ret_jx", &a.buf, |c| {
        c.set_ar(1, DATA + 0x2000);
        c.set_ar(2, f0);
        c.set_ar(3, done);
        c.set_ar(4, f4);
        c.set_ar(8, f8);
        c.set_ar(12, f12);
    }, |_| {}, 200);

    // Illegal WOE=0 and Entry s > 3 paths.
    let mut ill = Asm::new();
    ill.calln(2, CODE + 0x20, Op::Call8);
    run_compare("call8_woe0", &ill.buf, |c| c.ps = 0, |_| {}, 10);
    let mut bad_entry = Asm::new();
    bad_entry.entry(4, 16);
    run_compare("entry_s4", &bad_entry.buf, |_| {}, |_| {}, 10);
}

#[test]
fn loops_and_rsil_sr_ur_match_interpreter() {
    let mut a = Asm::new();
    let end1 = CODE + 0x10;
    a.loop_op(8, 2, end1, Op::Loop);
    a.addi(3, 3, 1);
    a.nop();
    a.pad_to(end1);
    let end2 = CODE + 0x20;
    a.loop_op(9, 4, end2, Op::Loopnez); // skip when a4 == 0
    a.addi(3, 3, 100);
    a.pad_to(end2);
    let end3 = CODE + 0x30;
    a.loop_op(10, 5, end3, Op::Loopgtz); // skip when a5 <= 0
    a.addi(3, 3, 50);
    a.pad_to(end3);
    // immu == next edge case (empty loop body):
    let next_pc = a.pc() + 3;
    a.loop_op(8, 6, next_pc, Op::Loop);
    // RSR/WSR/RUR/WUR/RSIL sequence:
    a.rsr(7, sr::PRID);
    a.rsr(8, sr::PS);
    a.movi(9, 0x523);
    a.wsr(9, sr::SCOMPARE1);
    a.rsr(10, sr::SCOMPARE1);
    a.wsr(9, sr::VECBASE);
    a.wsr(9, sr::CPENABLE);
    a.wsr(9, sr::EXCSAVE1);
    a.wsr(9, sr::MISC0);
    a.wsr(9, sr::SAR);
    a.wsr(9, sr::BR);
    a.wsr(9, sr::PRID); // read-only
    a.wur(9, 231);
    a.rur(11, 231);
    a.movi(12, 2);
    a.wsr(12, sr::WINDOWBASE);
    a.addi(2, 2, 5); // must write window 2's a2!
    a.movi(12, 0);
    a.wsr(12, sr::WINDOWBASE);
    a.rsil(13, 3);
    a.rsil(14, 0);
    a.j(a.pc());

    run_compare("loops_sr_ur", &a.buf, |c| {
        c.set_ar(2, 4);
        c.set_ar(4, 0);
        c.set_ar(5, (-3i32) as u32);
        c.set_ar(6, 2);
        c.windowstart = 0xffff;
    }, |_| {}, 80);

    // RSIL lowering mask while an interrupt is pending must deliver immediately.
    let mut irq_prog = Asm::new();
    irq_prog.rsil(2, 0);
    irq_prog.addi(3, 3, 1);
    irq_prog.j(irq_prog.pc());
    let snap = run_compare("rsil_unmasks_irq", &irq_prog.buf, |c| {
        c.ps = ps::WOE | 3;
        c.interrupt = 1 << 1;
        c.intenable = 1 << 1;
    }, |_| {}, 10);
    assert!(matches!(snap.traps.as_slice(), [(_, Trap::Interrupt(1))]));
}

#[test]
fn s32c1i_fast_and_slow_paths_match_interpreter() {
    let mut a = Asm::new();
    // 1) matching CAS on DATA -> writes, bumps version, returns old
    a.s32c1i(2, 3, 0);
    // 2) mismatching CAS on DATA -> does not write, returns old
    a.s32c1i(4, 3, 0);
    // 3) t == s aliasing on DATA (falls back? No, address is in a5 = DATA+4, returns old into a5)
    a.s32c1i(5, 5, 0);
    // 4) read-only page -> slow path, succeeds read and skips write on mismatch
    a.s32c1i(6, 7, 0);
    // 5) page-edge straddling byte offset (DATA + 0x100)
    a.s32c1i(8, 9, 0);
    // 6) deferred MMIO -> stops in front of instruction without touching MMIO
    a.s32c1i(10, 11, 0);
    a.j(a.pc());

    let snap = run_compare("s32c1i_all", &a.buf, |c| {
        c.scompare1 = 0x1111_2222;
        c.set_ar(2, 0xaaaa_bbbb);
        c.set_ar(3, DATA + 0x10);
        c.set_ar(4, 0xdead_beef);
        c.set_ar(5, DATA + 0x14);
        c.set_ar(6, 0x9999_8888);
        c.set_ar(7, RO_DATA + 0x10);
        c.set_ar(8, 0x2222_3333);
        c.set_ar(9, DATA + 0x100);
        c.set_ar(10, 0);
        c.set_ar(11, MMIO);
    }, |b| {
        b.set_data_word(0x10, 0x1111_2222);
        b.set_data_word(0x14, 0x1111_2222);
        b.set_data_word(0x100, 0x1111_2222);
        b.defer_armed = true;
    }, 20);
    assert!(snap.deferred);
    assert_eq!(snap.mmio_hits, 0);
}
