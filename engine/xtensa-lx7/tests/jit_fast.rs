//! The second native tier (`jit::fast`) against the interpreter on random programs that loop, so blocks become hot,
//! are compiled and linked: nested windowed calls deep enough to overflow and underflow the register file, hardware
//! loops, folded literals, forward branches, memory on every path (direct, TLB, device that ends the block, device
//! access refused while virtual quanta run), code pages written while they are linked, timer interrupts. Both sides
//! are stopped after the same random budgets and must be in the same state every time.
#![cfg(all(target_arch = "x86_64", any(target_os = "macos", target_os = "linux", target_os = "windows")))]

use emu_core::bus::{tlb_index, Direct, FastMem, TlbEntry, PREV_PAGE_BYTES, TLB_ENTRIES};
use xtensa_lx7::block::run_block;
use xtensa_lx7::state::ps;
use xtensa_lx7::{decode, Bus, Cpu, Fault, Op, Trap};

const CODE: u32 = 0x4008_0000;
const CODE_LEN: usize = 0x4000;
const DATA: u32 = 0x3ffb_0000;
const DATA_LEN: usize = 0x8000;
/// Mapped by the TLB only.
const FAR: u32 = 0x3f80_0000;
const FAR_LEN: usize = 0x1000;
const DEVICE: u32 = 0x3ff4_0000;
const VEC: u32 = CODE + 0x3000;
/// In a code page behind the last instruction: writing it makes compiled code of that page stale.
const SCRATCH: u32 = CODE + 0x2ff0;

struct TestBus {
    code: Vec<u8>, data: Vec<u8>, far: Vec<u8>, ver: Vec<u32>, tlb: Box<[TlbEntry; TLB_ENTRIES]>,
    direct: bool, brk: bool, defer: bool, refused: bool, device: u32, log: Vec<(u32, u32)>, breaks: bool,
}
impl TestBus {
    fn new(code: &[u8], data: &[u8], direct: bool, breaks: bool) -> Self {
        let mut b = TestBus { code: code.to_vec(), data: data.to_vec(), far: data[..FAR_LEN].to_vec(), ver: vec![0; 1 + (CODE_LEN + DATA_LEN + FAR_LEN) / 256],
            tlb: Box::new([TlbEntry::EMPTY; TLB_ENTRIES]), direct, brk: false, defer: false, refused: false, device: 1, log: Vec::new(), breaks };
        for (lo, len, base, page) in [(DATA, DATA_LEN, b.data.as_mut_ptr(), 1 + CODE_LEN / 256), (FAR, FAR_LEN, b.far.as_mut_ptr(), 1 + (CODE_LEN + DATA_LEN) / 256)] {
            b.tlb[tlb_index(lo)] = TlbEntry { lo, hi: lo + len as u32, base, vbase: page as u32, writable: 1, code: 1, ..TlbEntry::EMPTY }.with_span();
        }
        b
    }
    fn memory(&mut self, a: u32) -> Option<(&mut Vec<u8>, usize, usize)> {
        if a.wrapping_sub(CODE) < CODE_LEN as u32 { Some((&mut self.code, (a - CODE) as usize, 1)) }
        else if a.wrapping_sub(DATA) < DATA_LEN as u32 { Some((&mut self.data, (a - DATA) as usize, 1 + CODE_LEN / 256)) }
        else if a.wrapping_sub(FAR) < FAR_LEN as u32 { Some((&mut self.far, (a - FAR) as usize, 1 + (CODE_LEN + DATA_LEN) / 256)) }
        else { None }
    }
    fn get<const N: usize>(&mut self, a: u32) -> Result<[u8; N], Fault> {
        let (m, o, _) = self.memory(a).ok_or(Fault::Unmapped)?;
        Ok(m.get(o..o + N).ok_or(Fault::Unmapped)?.try_into().unwrap())
    }
    fn put(&mut self, a: u32, v: &[u8]) -> Result<(), Fault> {
        let (m, o, page) = self.memory(a).ok_or(Fault::Unmapped)?;
        m.get_mut(o..o + v.len()).ok_or(Fault::Unmapped)?.copy_from_slice(v);
        let first = page + o.saturating_sub(PREV_PAGE_BYTES as usize) / 256;
        for p in first..=page + (o + v.len() - 1) / 256 { self.ver[p] += 1; }
        Ok(())
    }
}
impl Bus for TestBus {
    fn note_code_page(&mut self, vidx: u32) { assert!(vidx as usize <= CODE_LEN / 256, "code only in the code memory"); }
    fn read8(&mut self, a: u32) -> Result<u8, Fault> { Ok(self.get::<1>(a)?[0]) }
    fn read16(&mut self, a: u32) -> Result<u16, Fault> { Ok(u16::from_le_bytes(self.get(a)?)) }
    fn read32(&mut self, a: u32) -> Result<u32, Fault> {
        if a & !0xff == DEVICE {
            if a & 4 != 0 { self.brk = self.breaks; }
            self.device = self.device.wrapping_mul(1_103_515_245).wrapping_add(12345);
            self.log.push((a, self.device));
            return Ok(self.device);
        }
        Ok(u32::from_le_bytes(self.get(a)?))
    }
    fn write8(&mut self, a: u32, v: u8) -> Result<(), Fault> { self.put(a, &[v]) }
    fn write16(&mut self, a: u32, v: u16) -> Result<(), Fault> { self.put(a, &v.to_le_bytes()) }
    fn write32(&mut self, a: u32, v: u32) -> Result<(), Fault> {
        if a & !0xff == DEVICE { if a & 4 != 0 { self.brk = self.breaks; } self.log.push((a, v)); return Ok(()); }
        self.put(a, &v.to_le_bytes())
    }
    fn fetch(&mut self, pc: u32) -> Result<[u8; 4], Fault> {
        let o = pc.wrapping_sub(CODE) as usize;
        if o >= CODE_LEN { return Err(Fault::Unmapped); }
        Ok(std::array::from_fn(|i| self.code.get(o + i).copied().unwrap_or(0)))
    }
    fn page_versions(&self) -> &[u32] { &self.ver }
    fn code_page(&mut self, pc: u32) -> u32 { let o = pc.wrapping_sub(CODE); if o < CODE_LEN as u32 { 1 + (o >> 8) } else { 0 } }
    fn block_break(&self) -> bool { self.brk }
    fn fast_mem(&mut self) -> Option<FastMem> {
        let end = DATA_LEN as u32 - 3;
        let direct = if self.direct { Direct { lo: DATA, read_end: end, write_end: end, base: self.data.as_mut_ptr() } } else { Direct::NONE };
        Some(FastMem { tlb: self.tlb.as_ptr(), page_ver: self.ver.as_mut_ptr(), direct })
    }
    fn defer_armed(&self) -> bool { self.defer }
    fn defer_access(&mut self, a: u32) -> bool { let r = self.defer && a & !0xff == DEVICE; self.refused |= r; r }
    fn deferred(&self) -> bool { self.refused }
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u32 { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; (self.0 >> 16) as u32 }
    fn below(&mut self, n: u32) -> u32 { self.next() % n }
    fn of<T: Copy>(&mut self, v: &[T]) -> T { v[self.below(v.len() as u32) as usize] }
}

struct Asm { buf: Vec<u8>, base: u32 }
impl Asm {
    fn pc(&self) -> u32 { self.base + self.buf.len() as u32 }
    fn emit(&mut self, w: u32, op: Op) {
        let d = decode(self.pc(), w.to_le_bytes());
        assert_eq!(d.op, op, "bad encoding {w:06x} at {:#x}", self.pc());
        self.buf.extend_from_slice(&w.to_le_bytes()[..d.len as usize]);
    }
    fn pad_to(&mut self, addr: u32) { assert!(addr >= self.pc(), "{addr:#x} is behind {:#x}", self.pc()); while self.pc() < addr { self.buf.push(0); } }
    fn align(&mut self) { while !self.pc().is_multiple_of(4) { self.buf.push(0); } }
    fn rri8(&mut self, kind: u32, s: u8, t: u8, imm: u32, op: Op) { self.emit(2 | (t as u32) << 4 | (s as u32) << 8 | kind << 12 | (imm & 0xff) << 16, op); }
    fn addi(&mut self, t: u8, s: u8, imm: i32) { self.rri8(12, s, t, imm as u32, Op::Addi); }
    fn movi(&mut self, t: u8, imm: i32) { let u = imm as u32 & 0xfff; self.emit(2 | (t as u32) << 4 | (u >> 8) << 8 | 10 << 12 | (u & 0xff) << 16, Op::Movi); }
    fn l32r(&mut self, t: u8, literal: u32) { let off = literal.wrapping_sub((self.pc() + 3) & !3) >> 2; self.emit(1 | (t as u32) << 4 | (off & 0xffff) << 8, Op::L32r); }
    fn j(&mut self, target: u32) { let off = target.wrapping_sub(self.pc()).wrapping_sub(4); self.emit((6 | off << 6) & 0xff_ffff, Op::J); }
    fn calln(&mut self, n: u32, target: u32) { let off = target.wrapping_sub(self.pc() & !3).wrapping_sub(4) >> 2; self.emit((5 | n << 4 | off << 6) & 0xff_ffff, [Op::Call0, Op::Call4, Op::Call8, Op::Call12][n as usize]); }
    fn callxn(&mut self, n: u32, s: u8) { self.emit((0xc | n) << 4 | (s as u32) << 8, [Op::Callx0, Op::Callx4, Op::Callx8, Op::Callx12][n as usize]); }
    fn entry(&mut self, bytes: u32) { self.emit(6 | 3 << 4 | 1 << 8 | (bytes >> 3) << 12, Op::Entry); }
    fn rsr(&mut self, t: u8, n: u32) { self.emit((t as u32) << 4 | n << 8 | 0x03_0000, Op::Rsr); }
    fn wsr(&mut self, t: u8, n: u32) { self.emit((t as u32) << 4 | n << 8 | 0x13_0000, Op::Wsr); }
    fn window(&mut self, store: bool, t: u8, s: u8, off: i32) { self.emit((t as u32) << 4 | (s as u32) << 8 | ((off >> 2) as u32 & 15) << 12 | 9 << 16 | if store { 4 << 20 } else { 0 }, if store { Op::S32e } else { Op::L32e }); }
}

/// Words of instructions that compute, tested against the decoder: (word, op).
fn computing(rng: &mut Rng) -> Vec<Vec<u32>> {
    use Op::*;
    let ops = [Add, AddN, Sub, Addi, Addmi, AddiN, Addx2, Addx4, Addx8, Subx2, Subx4, Subx8, And, Or, Xor, Neg, Abs, Extui, Sext, Slli, Srai, Srli, Ssr, Ssl, Ssa8l, Ssa8b, Ssai,
        Sll, Srl, Sra, Src, Nsau, Nsa, Min, Max, Minu, Maxu, Moveqz, Movnez, Movltz, Movgez, Movf, Movt, Mull, Muluh, Mulsh, Mul16u, Mul16s, Quou, Quos, Remu, Rems, Salt, Saltu, Movi, MoviN, MovN, Nop, Memw];
    let mut found: Vec<Vec<u32>> = vec![Vec::new(); ops.len()];
    for _ in 0..3_000_000 {
        let w = rng.next() & 0xff_ffff;
        let i = decode(CODE, w.to_le_bytes());
        let Some(k) = ops.iter().position(|&o| o == i.op) else { continue };
        if found[k].len() < 200 { found[k].push(w); }
    }
    for (k, f) in found.iter().enumerate() { assert!(!f.is_empty(), "no encoding of {:?}", ops[k]); }
    found
}

const DATA_REG: u8 = 2; const FAR_REG: u8 = 3; const DEVICE_REG: u8 = 4;

/// Registers a computation may write: not the return address, the stack or the three pointers.
fn may_write(i: &xtensa_lx7::decode::Insn) -> bool {
    use Op::*;
    let d = match i.op { Movi | Addi | Addmi | Mov | MovN | Nsau | Nsa => Some(i.t), MoviN => Some(i.s), Nop | Memw | Ssr | Ssl | Ssa8l | Ssa8b | Ssai => None, _ => Some(i.r) };
    d.is_none_or(|d| d > DEVICE_REG)
}

/// One function: window and frame, pointers from literals, a random body, return.
fn function(rng: &mut Rng, a: &mut Asm, pool: &[Vec<u32>], callees: &[u32], size: u32) -> u32 {
    a.align();
    let literals = a.pc();
    let far_callee = if callees.is_empty() { 0 } else { rng.of(callees) };
    for v in [DATA + 0x4000 + rng.below(64) * 4, FAR + 0x100 + rng.below(0x100) * 4, DEVICE + 0x40, far_callee, rng.next(), SCRATCH] { a.buf.extend_from_slice(&v.to_le_bytes()); }
    let start = a.pc();
    a.entry(32 + 16 * rng.below(4));
    for (k, r) in [DATA_REG, FAR_REG, DEVICE_REG].into_iter().enumerate() { a.l32r(r, literals + k as u32 * 4); }
    let compute = |rng: &mut Rng, a: &mut Asm, high: u8| loop {
        let group = &pool[rng.below(pool.len() as u32) as usize];
        let w = rng.of(group);
        let i = decode(a.pc(), w.to_le_bytes());
        if !may_write(&i) || i.r.max(i.s).max(i.t) > high && !matches!(i.op, Op::Nop | Op::Memw) { continue; }
        // a division by a register that may be zero raises an exception
        if matches!(i.op, Op::Quou | Op::Quos | Op::Remu | Op::Rems) { if i.t != 1 { continue; } }
        a.emit(w & 0xff_ffff, i.op);
        break;
    };
    let mut calls = 0;
    for _ in 0..size {
        // calling with callN hides a(4N) and up from the callee, so any value may stay there
        let high = 15;
        match rng.below(20) {
            0..=6 => compute(rng, a, high),
            7..=10 => {
                let (s, off) = if rng.below(3) == 0 { (FAR_REG, rng.below(200)) } else { (DATA_REG, rng.below(250)) };
                let t = 5 + rng.below(11) as u8;
                match rng.below(7) {
                    0 => a.rri8(0, s, t, off, Op::L8ui), 1 => a.rri8(1, s, t, off / 2 * 2 / 2, Op::L16ui), 2 => a.rri8(9, s, t, off / 2, Op::L16si), 3 => a.rri8(2, s, t, off, Op::L32i),
                    4 => a.rri8(4, s, t, off, Op::S8i), 5 => a.rri8(5, s, t, off, Op::S16i), _ => a.rri8(6, s, t, off, Op::S32i),
                }
            }
            11 => {
                // compare and swap: SCOMPARE1 from a register that sometimes equals the word
                let t = 5 + rng.below(11) as u8;
                if rng.below(2) == 0 { a.rri8(2, DATA_REG, t, 7, Op::L32i); }
                a.wsr(t, 12);
                a.rri8(14, DATA_REG, 5 + rng.below(11) as u8, 7, Op::S32c1i);
            }
            12 => { let t = 5 + rng.below(11) as u8; if rng.below(2) == 0 { a.rri8(2, DEVICE_REG, t, rng.below(4), Op::L32i) } else { a.rri8(6, DEVICE_REG, t, rng.below(4), Op::S32i) } }
            13 | 14 => {
                // a forward branch over a few instructions
                let at = a.pc();
                let (s, t) = (2 + rng.below(14), rng.below(16));
                a.buf.extend_from_slice(&[0; 3]);
                for _ in 0..1 + rng.below(4) { compute(rng, a, high); }
                let off = a.pc() - at - 4;
                let w = match rng.below(3) {
                    0 => 7 | t << 4 | s << 8 | rng.of(&[0u32, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) << 12 | off << 16,      // two registers or a bit
                    1 => 0x16 | rng.below(4) << 6 | s << 8 | off << 12,                                                               // against zero
                    _ => 0x26 | rng.below(4) << 6 | s << 8 | t << 12 | off << 16,                                                     // against a constant
                };
                let o = (at - a.base) as usize;
                a.buf[o..o + 3].copy_from_slice(&w.to_le_bytes()[..3]);
            }
            15 => {
                // a hardware loop, sometimes with a branch or a device access inside
                let n = 5 + rng.below(11) as u8;
                a.movi(n, rng.below(9) as i32);
                let at = a.pc();
                a.buf.extend_from_slice(&[0; 3]);
                for _ in 0..1 + rng.below(5) { compute(rng, a, high); }
                if rng.below(3) == 0 { a.rri8(2, DEVICE_REG, n, rng.below(4), Op::L32i); }
                if rng.below(3) == 0 { a.rri8(6, DATA_REG, n, rng.below(64), Op::S32i); }
                if rng.below(4) == 0 { let to = a.pc() + 3 + 3; let s = 5 + rng.below(8); a.emit(0x16 | 1 << 6 | s << 8 | (to - a.pc() - 4) << 12, Op::Bnez); a.emit(0x0020_f0, Op::Nop); }
                let w = 0x76 | (n as u32) << 8 | rng.of(&[8u32, 9, 10]) << 12 | (a.pc() - at - 4) << 16;
                let o = (at - a.base) as usize;
                a.buf[o..o + 3].copy_from_slice(&w.to_le_bytes()[..3]);
            }
            16 | 17 if !callees.is_empty() && calls < 3 => {
                calls += 1;
                let n = 1 + rng.below(3);
                let r = (n * 4) as u8 + 1;       // the callee's stack pointer comes from its caller's frame
                a.addi(r, 1, 0);
                if rng.below(3) == 0 { a.l32r(15, literals + 12); a.callxn(n, 15); } else { a.calln(n, rng.of(callees)); }
                // whatever the call left in the registers it may destroy
                for (k, r) in [DATA_REG, FAR_REG, DEVICE_REG].into_iter().enumerate() { a.l32r(r, literals + k as u32 * 4); }
            }
            18 => match rng.below(6) {
                0 => a.rsr(5 + rng.below(11) as u8, 234),
                1 => a.rsr(5 + rng.below(11) as u8, rng.of(&[3, 4, 12, 72, 73, 230, 235, 209, 0, 1])),
                2 => { let t = 5 + rng.below(11) as u32; a.emit(t << 4 | 3 << 8 | 6 << 12, Op::Rsil); a.wsr(t as u8, 230); a.emit(0x00_2010, Op::Rsync); }
                3 => a.wsr(5 + rng.below(11) as u8, rng.of(&[3, 4, 12, 210, 244])),
                4 => a.emit(0x00_2000, Op::Isync),
                _ => { let t = 5 + rng.below(11); a.emit(t << 4 | 231 << 8 | 0xf3_0000, Op::Wur); a.emit(231u32.wrapping_shr(4) << 8 | 7 << 4 | t << 12 | 0xe3_0000, Op::Rur); }
            },
            _ => {
                let t = 5 + rng.below(11) as u8;
                a.l32r(t, literals + if rng.below(8) == 0 { 20 } else { 16 });
                // sometimes a store into the page of this program's last function
                if rng.below(6) == 0 { a.l32r(t, literals + 20); a.rri8(6, t, t, 0, Op::S32i); }
            }
        }
    }
    a.emit(0x00_0090, Op::Retw);
    start
}

/// Window overflow and underflow handlers as the Xtensa manual gives them, and a timer interrupt.
fn vectors() -> Vec<u8> {
    let mut a = Asm { buf: Vec::new(), base: VEC };
    let rfw = |a: &mut Asm, over: bool| a.emit(if over { 0x00_3400 } else { 0x00_3500 }, if over { Op::Rfwo } else { Op::Rfwu });
    // 4
    for (r, off) in [(0, -16), (1, -12), (2, -8), (3, -4)] { a.window(true, r, 5, off); }
    rfw(&mut a, true);
    a.pad_to(VEC + 0x40);
    for (r, off) in [(0, -16), (1, -12), (2, -8), (3, -4)] { a.window(false, r, 5, off); }
    rfw(&mut a, false);
    // 8: a0..a3 below the callee's stack pointer, a4..a7 below the caller's
    a.pad_to(VEC + 0x80);
    a.window(true, 0, 9, -16); a.window(false, 0, 1, -12); a.window(true, 1, 9, -12); a.window(true, 2, 9, -8); a.window(true, 3, 9, -4);
    for (r, off) in [(4, -32), (5, -28), (6, -24), (7, -20)] { a.window(true, r, 0, off); }
    rfw(&mut a, true);
    a.pad_to(VEC + 0xc0);
    a.window(false, 0, 9, -16); a.window(false, 1, 9, -12); a.window(false, 2, 9, -8); a.window(false, 7, 1, -12); a.window(false, 3, 9, -4);
    for (r, off) in [(4, -32), (5, -28), (6, -24), (7, -20)] { a.window(false, r, 7, off); }
    rfw(&mut a, false);
    // 12
    a.pad_to(VEC + 0x100);
    a.window(true, 0, 13, -16); a.window(false, 0, 1, -12); a.window(true, 1, 13, -12); a.window(true, 2, 13, -8); a.window(true, 3, 13, -4);
    for (r, off) in [(4, -48), (5, -44), (6, -40), (7, -36), (8, -32), (9, -28), (10, -24), (11, -20)] { a.window(true, r, 0, off); }
    rfw(&mut a, true);
    a.pad_to(VEC + 0x140);
    a.window(false, 0, 13, -16); a.window(false, 1, 13, -12); a.window(false, 2, 13, -8); a.window(false, 11, 1, -12); a.window(false, 3, 13, -4);
    for (r, off) in [(4, -48), (5, -44), (6, -40), (7, -36), (8, -32), (9, -28), (10, -24)] { a.window(false, r, 11, off); }
    a.window(false, 11, 11, -20);
    rfw(&mut a, false);
    for off in [0x300, 0x340] {
        a.pad_to(VEC + off);
        a.wsr(3, 209);
        a.rsr(3, 234); a.addi(3, 3, 97); a.wsr(3, 240);
        a.rsr(3, 209);
        a.emit(0x00_3000, Op::Rfe);
    }
    a.buf
}

struct Program { code: Vec<u8>, start: u32 }
fn program(rng: &mut Rng, pool: &[Vec<u32>], vectors: &[u8]) -> Program {
    let mut a = Asm { buf: Vec::new(), base: CODE };
    let mut functions = Vec::new();
    for level in 0..9 {
        let size = 3 + rng.below(if level == 0 { 40 } else { 24 });
        let f = function(rng, &mut a, pool, &functions, size);
        functions.push(f);
        if functions.len() > 3 { functions.remove(0); }
    }
    a.align();
    let start = a.pc();
    let top = functions[functions.len() - 1];
    a.addi(9, 1, 0); a.calln(2, top); a.addi(13, 1, 0); a.calln(3, functions[0]); a.addi(5, 1, 0); a.calln(1, functions[1]);
    a.j(start);
    assert!(a.pc() < SCRATCH, "program of {} bytes", a.buf.len());
    a.pad_to(VEC);
    a.buf.extend_from_slice(vectors);
    a.buf.resize(CODE_LEN, 0);
    Program { code: a.buf, start }
}

fn cpu(start: u32) -> Cpu {
    let mut c = Cpu::new(0xcdcd);
    c.pc = start; c.ps = ps::WOE | ps::UM; c.windowbase = 0; c.windowstart = 1; c.vecbase = VEC;
    c.set_ar(1, DATA + 0x3f00); c.set_ar(0, 0);
    c.lbeg = 0; c.lend = 0;
    c
}

type State = (Vec<u32>, [u32; 18], u64, Vec<(u64, Trap)>);
fn state(c: &Cpu, traps: &[(u64, Trap)]) -> State {
    (c.ar.to_vec(), [c.pc, c.windowbase, c.windowstart, c.ps, c.sar, c.lbeg, c.lend, c.lcount, c.br, c.exccause, c.excvaddr, c.ccount, c.scompare1, c.threadptr, c.epc[1], c.excsave[1], c.excsave[2], c.interrupt], c.insn_count, traps.to_vec())
}

/// Run `n` instructions, with the caller's part of each stop: lines looked at, refused accesses done one instruction later.
fn slice(c: &mut Cpu, b: &mut TestBus, n: u32, traps: &mut Vec<(u64, Trap)>) {
    let mut left = n;
    while left > 0 {
        let (used, t) = run_block(c, b, left);
        left -= used.min(left);
        if let Some(t) = t { traps.push((c.insn_count, t)); }
        b.brk = false;
        if std::mem::take(&mut b.refused) {
            // `Machine` ends the virtual quanta here and runs the access in an ordinary round
            b.defer = false;
            let (used, t) = run_block(c, b, 1);
            assert_eq!(used, 1);
            left -= 1;
            if let Some(t) = t { traps.push((c.insn_count, t)); }
            b.brk = false;
            b.defer = true;
        } else { assert!(used > 0, "no progress at {:#x}", c.pc); }
    }
}

fn compare(seed: u64, cases: u32, direct: bool, breaks: bool, defer: bool, irq: bool) -> u64 {
    let mut rng = Rng(seed);
    let pool = computing(&mut rng);
    let vectors = vectors();
    // More programs for a longer search: JIT_FAST_CASES=1000
    let cases = std::env::var("JIT_FAST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(cases);
    let mut fast = 0;
    let (mut kinds, mut insns, mut native) = (std::collections::BTreeMap::new(), 0, 0);
    for case in 0..cases {
        let p = program(&mut rng, &pool, &vectors);
        let mut data: Vec<u8> = (0..DATA_LEN).map(|_| rng.next() as u8).collect();
        // The first frame's base save area: its caller's stack pointer, which an overflow handler reads
        data[0x3f00 - 12..0x3f00 - 8].copy_from_slice(&(DATA + 0x2000).to_le_bytes());
        let start = cpu(p.start);
        let mut arms: Vec<(Cpu, TestBus, Vec<(u64, Trap)>)> = [false, true].into_iter().map(|jit| {
            let (mut c, mut b) = (start.clone(), TestBus::new(&p.code, &data, direct, breaks));
            c.blocks.jit_enabled = jit;
            c.blocks.set_jit_hot(2);
            c.blocks.set_fast_hot(1 + case as u16 % 3);
            if irq { c.intenable = 1 << 6; c.ccompare[0] = 500; }
            b.defer = defer;
            (c, b, Vec::new())
        }).collect();
        for step in 0..160 {
            let n = match rng.below(4) { 0 => 1 + rng.below(8), 1 => 64, 2 => 1 + rng.below(300), _ => 1 + rng.below(3000) };
            for (c, b, traps) in &mut arms { slice(c, b, n, traps); }
            let what = format!("seed {seed:#x} case {case} step {step} direct {direct} breaks {breaks} defer {defer} irq {irq}");
            let (want, got) = (state(&arms[0].0, &arms[0].2), state(&arms[1].0, &arms[1].2));
            assert_eq!(got.1, want.1, "{what}: pc wb ws ps sar lbeg lend lcount br exccause excvaddr ccount scompare1 threadptr epc1 excsave1 excsave2 interrupt");
            assert_eq!(got, want, "{what}: registers");
            assert!(arms[0].1.data == arms[1].1.data && arms[0].1.far == arms[1].1.far && arms[0].1.code == arms[1].1.code, "{what}: memory");
            assert_eq!(arms[0].1.log, arms[1].1.log, "{what}: device accesses");
            for (_, t) in &arms[1].2 { *kinds.entry(format!("{t:?}")).or_insert(0u64) += 1; }
            for (_, _, traps) in &mut arms { traps.clear(); }
        }
        let c = &arms[1].0;
        assert_eq!(arms[0].0.blocks.fast_compiled(), 0);
        fast += c.blocks.fast_compiled(); insns += c.insn_count; native += c.blocks.jit_instructions;
        assert!(c.exccause != 0 || c.insn_count > 10_000, "case {case} stopped at {:#x}", c.pc);
    }
    println!("{fast} blocks, {native} of {insns} instructions native, traps {kinds:?}");
    // Almost all programs keep running, and spill and restore frames, instead of ending in a fault
    let faults: u64 = kinds.iter().filter(|(k, _)| matches!(k.as_str(), "Exception(28)" | "Exception(29)")).map(|(_, n)| n).sum();
    assert!(faults <= cases as u64 / 40, "{kinds:?}");
    assert!(["Exception(514)", "Exception(515)", "Exception(770)", "Exception(771)"].iter().all(|k| kinds.contains_key(*k)), "{kinds:?}");
    fast
}

#[test]
fn linked_blocks_match_the_interpreter_with_direct_memory() { assert!(compare(0x9e37_79b9_7f4a_7c15, 40, true, true, false, false) > 2000); }
#[test]
fn linked_blocks_match_the_interpreter_with_a_tlb() { assert!(compare(0x2545_f491_4f6c_dd1d, 40, false, true, false, false) > 2000); }
#[test]
fn linked_blocks_match_the_interpreter_under_timer_interrupts() { assert!(compare(0x6a09_e667_f3bc_c908, 40, true, false, false, true) > 2000); }
#[test]
fn linked_blocks_stop_before_a_refused_access() { assert!(compare(0xbb67_ae85_84ca_a73b, 40, true, true, true, true) > 2000); }
