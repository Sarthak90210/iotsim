//! The second native tier on x86-64: hot blocks compiled again for one register window and linked to
//! each other, so a loop runs without returning to `block.rs`.
//!
//! The first tier (`x64.rs`) tests the budget, LEND and the bus's stop request at every instruction and
//! addresses `ar[(windowbase*4 + n) & 63]` at run time. Here a block is compiled for the WINDOWBASE it is
//! entered with (and, when it begins with ENTRY, for PS.CALLINC), which makes every register a fixed
//! address, and everything the instructions depend on is tested once, before the first of them:
//!   - the whole block fits in the budget;
//!   - no zero-overhead loop can end inside it (LCOUNT = 0, or LEND outside the block). A block that holds the
//!     end of a loop ends there and tests for that LBEG and LEND instead;
//!   - the frames its registers reach are free, so no instruction can take a window overflow;
//!   - the pages it was decoded from, and those of the literals folded into it, are unchanged.
//!
//! A block that finds one of these untrue has changed nothing yet: it leaves with `EXIT_MISS`, and the first
//! tier or the interpreter takes over for one block. The tier therefore never needs an exact fallback of its own,
//! and results stay bit-identical to the interpreter's.
//!
//! Registers: rbx = &Cpu + `BIAS`, ebp = budget left, r12 = page versions, r13 = host base of the bus's direct
//! memory (of its TLB when it has none), r14 = &Bus, r15 = &Helpers. rax, rcx and rdx are scratch; `POOL` caches
//! guest registers within a block, always written through, so any exit finds the guest state in `Cpu`.
//!
//! Blocks are linked through pointers in the data part of the code cache (`links`), never by changing code. An
//! indirect jump looks its target up in `table`, one direct-mapped part per WINDOWBASE.
use super::host::{CodeCache, Helpers, EXIT_LEFT, EXIT_TRAP, H_AT, H_EXEC, H_PIE, H_RAISE_MEM, H_READ16, H_READ32, H_READ8, H_SPIN, H_WRITE16, H_WRITE32, H_WRITE8};
use super::x64::{mem, mem_idx, Alu, Asm, Cond, Label, Mem, Reg, Sh, R10, R11, R12, R13, R14, R15, R8, R9, RAX, RBP, RBX, RCX, RDI, RDX, RSI, RSP};
use crate::block::BlockInsn;
use crate::bus::{Bus, Direct, FastMem, TlbEntry, PREV_PAGE_BYTES, TLB_ENTRIES, TLB_INDEX_SHIFT, TLB_XOR_SHIFT, VPAGE_SHIFT};
use crate::decode::Op;
use crate::state::{exc, ps, sr, Cpu, INTTYPE_NMI, NUM_AREGS, NUM_WINDOWS};
use std::collections::HashMap;

/// Left through link `Cpu::fast_link`: the block at `pc` is wanted there.
pub(crate) const EXIT_LINK: u32 = 5;
/// Nothing executed at `pc`: this tier cannot run what comes next.
pub(crate) const EXIT_MISS: u32 = 6;
/// An indirect jump whose target is not in the table.
pub(crate) const EXIT_FIND: u32 = 7;

/// Runs of a block in the first tier before it is compiled here.
pub(crate) const HOT: u16 = 48;
const CODE_SIZE: usize = 64 << 20;
/// Most code one block can need, with slack.
const MAX_CODE: usize = 48 << 10;
const TABLE_BITS: u32 = 11;
const TABLE: usize = 1 << TABLE_BITS;
const TABLE_BYTES: usize = NUM_WINDOWS as usize * TABLE * std::mem::size_of::<Target>();
const LINKS: usize = 1 << 18;
/// Data before the code: the table, then the links. A multiple of the Windows commit chunk.
const DATA: usize = (TABLE_BYTES + LINKS * 8).next_multiple_of(1 << 20);

/// One entry of the indirect-jump table.
#[repr(C)]
#[derive(Clone, Copy)]
struct Target { pc: u32, _pad: u32, code: u64 }
const _: () = assert!(std::mem::size_of::<Target>() == 16);

const OFF_AR: i32 = std::mem::offset_of!(Cpu, ar) as i32;
/// rbx points into the middle of `ar`, so every guest register has a one-byte displacement.
const BIAS: i32 = OFF_AR + 128;
macro_rules! field { ($($name:ident = $field:ident;)*) => { $(const $name: i32 = std::mem::offset_of!(Cpu, $field) as i32;)* } }
field! {
    PC = pc; WB = windowbase; WS = windowstart; PS = ps; SAR = sar; LBEG = lbeg; LEND = lend; LCOUNT = lcount; BR = br;
    SCOMPARE1 = scompare1; CCOUNT = ccount; INTERRUPT = interrupt; INTENABLE = intenable; THREADPTR = threadptr;
    LINK = fast_link; READ_END = fast_read_end; WRITE_END = fast_write_end; TLB_PTR = fast_tlb;
}
fn at(off: i32) -> Mem { mem(CPU, off - BIAS) }

const TLB_INDEX_BITS_OK: () = assert!(TLB_ENTRIES.is_power_of_two());
const TLB_ENTRY_SHIFT: u32 = std::mem::size_of::<TlbEntry>().trailing_zeros();
const TLB_ENTRY_ODD: u32 = (std::mem::size_of::<TlbEntry>() >> TLB_ENTRY_SHIFT) as u32;
const _: () = assert!(matches!(TLB_ENTRY_ODD, 1 | 5));
const T_LO: i32 = std::mem::offset_of!(TlbEntry, lo) as i32;
const T_HI: i32 = std::mem::offset_of!(TlbEntry, hi) as i32;
const T_BASE: i32 = std::mem::offset_of!(TlbEntry, base) as i32;
const T_VBASE: i32 = std::mem::offset_of!(TlbEntry, vbase) as i32;
const T_WRITABLE: i32 = std::mem::offset_of!(TlbEntry, writable) as i32;

const CPU: Reg = RBX; const LEFT: Reg = RBP; const PV: Reg = R12; const DIRECT: Reg = R13; const BUS: Reg = R14; const HELP: Reg = R15;
const POOL: [Reg; 6] = [R8, R9, R10, R11, RSI, RDI];
const SAVED: [Reg; 6] = [RBX, RBP, R12, R13, R14, R15];
const FRAME: i32 = 40; const BUDGET: i32 = 0;
/// The seventh argument, above the frame, the pushes and the return address.
const PVER_ARG: i32 = FRAME + 6 * 8 + 8;

type Stub = Box<dyn FnOnce(&mut Asm)>;

/// A compiled block, and what has to hold for it to run.
struct Block {
    code: u64,
    /// The link its failed tests go through; a later compilation of the same block is put there.
    next: u32,
    n: u32,
    pages: Vec<(u32, u32)>,
    /// PS.CALLINC a leading ENTRY was compiled for.
    callinc: Option<u32>,
    windows: u32,
    span: (u32, u32),
    /// (LEND, LBEG) when the block holds the end of a loop.
    ends_loop: Option<(u32, u32)>,
}

impl Block {
    /// Whether this block's own tests pass now.
    fn runs(&self, cpu: &Cpu, pv: &[u32], budget: u32) -> bool {
        budget >= self.n && self.current(cpu, pv) && cpu.windowstart & self.windows == 0
            && (self.ends_loop.is_some() || cpu.lcount == 0 || !inside(cpu.lend, self.span))
            && self.callinc.is_none_or(|_| cpu.woe())
    }
    /// Whether compiling this block again now would give the same code.
    fn current(&self, cpu: &Cpu, pv: &[u32]) -> bool {
        self.pages.iter().all(|&(page, ver)| pv.get(page as usize) == Some(&ver)) && self.ends_loop == loop_end(cpu, self.span)
    }
}

/// `span` is (first pc, pc after the last instruction); a loop can end after any of them.
fn inside(lend: u32, span: (u32, u32)) -> bool { lend.wrapping_sub(span.0).wrapping_sub(1) < span.1.wrapping_sub(span.0) }
fn loop_end(cpu: &Cpu, span: (u32, u32)) -> Option<(u32, u32)> { inside(cpu.lend, span).then_some((cpu.lend, cpu.lbeg)) }

#[derive(Default)]
struct KeyHash(u64);
impl std::hash::Hasher for KeyHash {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, _: &[u8]) { unreachable!("keys are u64") }
    fn write_u64(&mut self, v: u64) { let h = v.wrapping_mul(0x9e37_79b9_7f4a_7c15); self.0 = h ^ h >> 32; }
}

pub(crate) struct Fast {
    cc: CodeCache,
    /// (pc, WINDOWBASE, CALLINC + 1 for a block that begins with ENTRY).
    blocks: HashMap<u64, Block, std::hash::BuildHasherDefault<KeyHash>>,
    links: u32,
    enter: u64,
    exit: usize,
    pub(crate) compiled: u64,
}

fn key(pc: u32, wb: u32, entry: Option<u32>) -> u64 { pc as u64 | (wb as u64) << 32 | (entry.map_or(0, |c| c + 1) as u64) << 40 }

impl Fast {
    pub(crate) fn new() -> Option<Fast> {
        let () = TLB_INDEX_BITS_OK;
        let mut f = Fast { cc: CodeCache::with_data(CODE_SIZE, DATA)?, blocks: HashMap::default(), links: 0, enter: 0, exit: 0, compiled: 0 };
        f.start()?;
        Some(f)
    }
    /// Forget every block, and so the instructions they point to.
    pub(crate) fn flush(&mut self) {
        self.blocks.clear(); self.links = 0; self.cc.reset();
        self.start().expect("the entry code fitted before");
    }
    fn start(&mut self) -> Option<()> {
        // SAFETY: the data part is owned by this cache, writable, zeroed or initialized before, and large enough
        // for the table that begins it; no generated code runs now.
        unsafe { std::slice::from_raw_parts_mut(self.cc.data() as *mut Target, NUM_WINDOWS as usize * TABLE).fill(Target { pc: 1, _pad: 0, code: 0 }); }
        let mut a = Asm::new();
        for r in SAVED { a.push(r); }
        a.alu_ri_q(Alu::Sub, RSP, FRAME);
        a.lea_q(CPU, mem(RDI, BIAS)); a.mov_q(BUS, RSI); a.mov_q(HELP, RDX); a.mov(LEFT, RCX); a.store(mem(RSP, BUDGET), RCX);
        a.mov_q(DIRECT, R9); a.load_q(PV, mem(RSP, PVER_ARG));
        a.jmp_r(R8);
        let exit = a.here();
        a.load(RCX, mem(RSP, BUDGET)); a.sub(RCX, LEFT); a.shift(Sh::Shl, RAX, 16); a.alu(Alu::Or, RAX, RCX);
        a.alu_ri_q(Alu::Add, RSP, FRAME);
        for r in SAVED.into_iter().rev() { a.pop(r); }
        a.ret();
        let off = self.cc.write(&a.finish())?;
        self.enter = self.cc.entry_point(off) as u64;
        self.exit = off as usize + exit;
        Some(())
    }
    fn slot(&self, pc: u32, wb: u32) -> *mut Target {
        // SAFETY: both indices are masked to the table that begins the data part.
        unsafe { (self.cc.data() as *mut Target).add((wb as usize & (NUM_WINDOWS as usize - 1)) * TABLE + (pc as usize & (TABLE - 1))) }
    }
    /// Code for the block at `pc` in this window, tested only for what the table's key says.
    #[inline(always)]
    pub(crate) fn lookup(&self, pc: u32, wb: u32) -> Option<u64> {
        // SAFETY: `slot` is inside the initialized table and nothing writes it during this call.
        let t = unsafe { *self.slot(pc, wb) };
        (t.pc == pc).then_some(t.code)
    }
    /// The block that can run now, put into the table for the next lookup.
    pub(crate) fn find(&mut self, cpu: &Cpu, pv: &[u32], budget: u32) -> Option<u64> {
        let (pc, wb) = (cpu.pc, cpu.windowbase);
        let b = self.blocks.get(&key(pc, wb, None)).or_else(|| self.blocks.get(&key(pc, wb, Some(cpu.callinc()))))?;
        if !b.runs(cpu, pv, budget) { return None; }
        let t = Target { pc, _pad: 0, code: b.code };
        // SAFETY: as in `lookup`; `&mut self` makes this the only access.
        unsafe { *self.slot(pc, wb) = t; }
        Some(t.code)
    }
    /// Make link `k` lead to `code`.
    pub(crate) fn set_link(&mut self, k: u32, code: u64) {
        assert!(k < self.links);
        // SAFETY: links follow the table in the data part and `k` was allocated by `compile`.
        unsafe { *(self.cc.data().add(TABLE_BYTES) as *mut u64).add(k as usize) = code; }
    }
    /// Whether an up-to-date compilation of the block at `cpu.pc` exists.
    pub(crate) fn has(&self, cpu: &Cpu, pv: &[u32], entry: bool) -> bool {
        self.blocks.get(&key(cpu.pc, cpu.windowbase, entry.then(|| cpu.callinc()))).is_some_and(|b| b.current(cpu, pv))
    }

    /// Compile the block at `cpu.pc`, whose instructions are `insns` in the block arena, for the present
    /// window. `pages` are the version pages it was decoded from. `None`: it stays in the first tier.
    pub(crate) fn compile<B: Bus>(&mut self, cpu: &Cpu, bus: &mut B, insns: &[BlockInsn], pages: [u32; 2]) -> Option<()> {
        let direct = bus.fast_mem()?.direct;
        if self.cc.remaining() < MAX_CODE || self.links as usize + 8 > LINKS { self.flush(); }
        let pc0 = cpu.pc;
        let first = insns[0].insn;
        let callinc = (first.op == Op::Entry).then(|| cpu.callinc());
        let base = self.cc.used();
        let mut g = Gen::new(cpu, direct, base, self.exit, self.links);
        g.pages.push((pages[0], 0));
        if pages[1] != pages[0] { g.pages.push((pages[1], 0)); }

        // How far the block goes: to the end of the loop it is in, or of the decoded run.
        let end = insns.iter().fold(pc0, |pc, b| pc.wrapping_add(b.insn.len as u32));
        g.ends_loop = loop_end(cpu, (pc0, end));
        let mut n = insns.len();
        if let Some((lend, _)) = g.ends_loop {
            let mut pc = pc0;
            let cut = insns.iter().position(|b| { pc = pc.wrapping_add(b.insn.len as u32); pc == lend });
            n = cut? + 1;      // a loop that ends inside an instruction: never by a compiler
        }
        let insns = &insns[..n];
        let end = insns.iter().fold(pc0, |pc, b| pc.wrapping_add(b.insn.len as u32));
        g.n = n as u32; g.span = (pc0, end); g.callinc = callinc;
        let mut pc = pc0;
        for (ix, b) in insns.iter().enumerate() {
            if !supported(b, ix) { return None; }
            if b.insn.op == Op::L32r { g.literal(bus, b.insn.imm as u32, pc); }
            pc = pc.wrapping_add(b.insn.len as u32);
        }
        for i in 0..g.pages.len() { let page = g.pages[i].0; bus.note_code_page(page); }
        let pv = bus.page_versions();
        for p in &mut g.pages { p.1 = *pv.get(p.0 as usize)?; }

        // The frames the block reaches, counted from the window its instructions run in.
        let wb = g.wb0.wrapping_add(callinc.unwrap_or(0));
        let reach = insns.iter().map(|b| b.max_ar as u32 / 4).max().unwrap_or(0);
        g.windows = (1..=reach).fold(0, |m, w| m | 1 << (wb.wrapping_add(w) & (NUM_WINDOWS - 1)));

        g.head();
        if g.ends_loop.is_none() && callinc.is_none() && waits(insns, pc0) { g.wait(); }
        let mut pc = pc0;
        let mut open = true;
        for (ix, b) in insns.iter().enumerate() {
            debug_assert!(open, "an instruction after the end of the block");
            let next = pc.wrapping_add(b.insn.len as u32);
            open = g.insn(b, ix as u32, pc, next);
            pc = next;
        }
        if open { g.fall(pc); }
        let next = g.next_link;
        for s in std::mem::take(&mut g.stubs) { s(&mut g.a); }
        let links: Vec<(u32, usize)> = g.links.iter().map(|&(k, l)| (k, g.a.offset(l))).collect();
        let (first_link, used_links) = (g.first_link, g.links_used);
        let block = Block { code: 0, next, n: n as u32, pages: g.pages, callinc, windows: g.windows, span: g.span, ends_loop: g.ends_loop };
        let code = g.a.finish();
        assert!(code.len() <= MAX_CODE, "one block took {} bytes of code", code.len());
        let off = self.cc.write(&code)?;
        assert_eq!(off as usize, base);
        self.links = first_link + used_links;
        for (k, l) in links { self.set_link(k, self.cc.entry_point(off + l as u32) as u64); }
        let addr = self.cc.entry_point(off) as u64;
        let k = key(pc0, cpu.windowbase, callinc);
        if let Some(old) = self.blocks.insert(k, Block { code: addr, ..block }) { self.set_link(old.next, addr); }
        // SAFETY: as in `find`.
        unsafe { *self.slot(pc0, cpu.windowbase) = Target { pc: pc0, _pad: 0, code: addr }; }
        self.compiled += 1;
        Some(())
    }

    /// Run from `code` for at most `budget` instructions; the result is as for `host::run`, with the exits above.
    ///
    /// # Safety
    /// `code` must come from this cache since its last flush, for a block compiled for `cpu.windowbase`, and `fm`
    /// must describe `bus` for the whole call. The block arena may not have been cleared since the last flush.
    pub(crate) unsafe fn run<B: Bus>(&self, code: u64, cpu: *mut Cpu, bus: &mut B, budget: u32, fm: FastMem) -> u32 {
        type Enter<B> = extern "sysv64" fn(*mut Cpu, *mut B, *const Helpers, u32, u64, *const u8, *mut u32) -> u32;
        // SAFETY: `enter` is the entry code `start` published, with exactly this signature.
        let f: Enter<B> = unsafe { std::mem::transmute::<u64, Enter<B>>(self.enter) };
        let base = if fm.direct.exists() { fm.direct.base as *const u8 } else { fm.tlb as *const u8 };
        f(cpu, bus, Helpers::shared::<B>(), budget, code, base, fm.page_ver)
    }
}

/// Instructions that only the first tier can run: they need the exact clock or interrupt state of a block boundary,
/// which this tier brings up to date when it returns.
fn supported(b: &BlockInsn, ix: usize) -> bool {
    let i = &b.insn;
    match i.op {
        Op::Entry => ix == 0,
        Op::Rsr => !matches!(i.imm as u32, sr::INTERRUPT | sr::INTCLEAR | sr::ICOUNT | 240..=242),
        Op::Wsr | Op::Xsr => !matches!(i.imm as u32, sr::CCOUNT | sr::INTERRUPT | sr::INTCLEAR | sr::ICOUNT | 240..=242),
        _ => true,
    }
}

/// Whether a block that branches back to its own start only waits: it stores nothing, and every register it reads is
/// either left alone by it or written earlier in the same turn. With equal loads one turn is like the next.
fn waits(insns: &[BlockInsn], pc0: u32) -> bool {
    let Some((last, body)) = insns.split_last() else { return false };
    let written = body.iter().fold(0u32, |m, b| match b.insn.op {
        Op::L8ui | Op::L16ui | Op::L16si | Op::L32i | Op::L32iN | Op::L32r => m | 1 << b.insn.t,
        Op::And | Op::Or | Op::Extui => m | 1 << b.insn.r,
        _ => m,
    });
    let mut fresh = 0u32;
    let known = |fresh: u32, r: u8| written >> r & 1 == 0 || fresh >> r & 1 != 0;
    for b in body {
        let i = b.insn;
        match i.op {
            Op::Nop | Op::NopN | Op::Memw | Op::Extw | Op::Isync | Op::Rsync | Op::Esync | Op::Dsync => {}
            Op::L32r => fresh |= 1 << i.t,
            Op::L8ui | Op::L16ui | Op::L16si | Op::L32i | Op::L32iN if known(fresh, i.s) => fresh |= 1 << i.t,
            Op::Extui if known(fresh, i.t) => fresh |= 1 << i.r,
            Op::And | Op::Or if known(fresh, i.s) && known(fresh, i.t) => fresh |= 1 << i.r,
            _ => return false,
        }
    }
    let i = last.insn;
    i.imm as u32 == pc0 && match i.op {
        Op::J => true,
        Op::Beqz | Op::Bnez | Op::Bltz | Op::Bgez | Op::BeqzN | Op::BnezN | Op::Beqi | Op::Bnei | Op::Blti | Op::Bgei
            | Op::Bltui | Op::Bgeui | Op::Bbci | Op::Bbsi => known(fresh, i.s),
        Op::Bnone | Op::Beq | Op::Blt | Op::Bltu | Op::Ball | Op::Bbc | Op::Bany | Op::Bne | Op::Bge | Op::Bgeu
            | Op::Bnall | Op::Bbs => known(fresh, i.s) && known(fresh, i.t),
        _ => false,
    }
}

/// The `Cpu` field RSR of register `n` reads, when that is all it does.
fn plain_sr(n: u32) -> Option<i32> {
    use std::mem::offset_of;
    let word = |field: usize, i: u32| Some((field + i as usize * 4) as i32);
    match n {
        sr::LBEG => Some(LBEG), sr::LEND => Some(LEND), sr::LCOUNT => Some(LCOUNT), sr::SAR => Some(SAR), sr::BR => Some(BR),
        sr::SCOMPARE1 => Some(SCOMPARE1), sr::WINDOWBASE => Some(WB), sr::WINDOWSTART => Some(WS), sr::PS => Some(PS),
        sr::INTENABLE => Some(INTENABLE), sr::PRID => word(offset_of!(Cpu, prid), 0), sr::VECBASE => word(offset_of!(Cpu, vecbase), 0),
        sr::EXCCAUSE => word(offset_of!(Cpu, exccause), 0), sr::EXCVADDR => word(offset_of!(Cpu, excvaddr), 0),
        177..=183 => word(offset_of!(Cpu, epc), n - 176), 194..=199 => word(offset_of!(Cpu, eps), n - 192),
        209..=215 => word(offset_of!(Cpu, excsave), n - 208), 244..=247 => word(offset_of!(Cpu, misc), n - 244),
        _ => None,
    }
}

struct Gen {
    a: Asm,
    /// Cache offset this code will have, and those of the common exit.
    base: i32, exit: i32,
    direct: Option<u32>,
    pc0: u32, wb0: u32, wb: u32, n: u32, span: (u32, u32),
    /// Caller window size of the running frame, as far as it can be told now.
    frame: u32,
    callinc: Option<u32>, windows: u32, ends_loop: Option<(u32, u32)>,
    pages: Vec<(u32, u32)>, literals: Vec<(u32, u32)>,
    /// Entry for a jump back to this block's own start.
    again: Label, miss: Label,
    stubs: Vec<Stub>,
    links: Vec<(u32, Label)>, first_link: u32, links_used: u32, next_link: u32,
    held: [Option<u8>; POOL.len()], used: [u32; POOL.len()], clock: u32,
}

impl Gen {
    fn new(cpu: &Cpu, direct: Direct, base: usize, exit: usize, first_link: u32) -> Gen {
        let mut a = Asm::new();
        let (again, miss) = (a.label(), a.label());
        let wb = cpu.windowbase;
        Gen { a, base: base as i32, exit: exit as i32 - base as i32, direct: direct.exists().then_some(direct.lo), pc0: cpu.pc, wb0: wb, wb, n: 0, span: (0, 0),
              frame: cpu.get_ar(0) >> 30, callinc: None, windows: 0, ends_loop: None, pages: Vec::new(), literals: Vec::new(), again, miss,
              stubs: Vec::new(), links: Vec::new(), first_link, links_used: 0, next_link: 0, held: [None; POOL.len()], used: [0; POOL.len()], clock: 0 }
    }

    // ---- guest registers
    fn phys(&self, n: u8) -> u8 { ((self.wb * 4 + n as u32) & (NUM_AREGS as u32 - 1)) as u8 }
    fn ar_at(phys: u8) -> Mem { at(OFF_AR + phys as i32 * 4) }
    fn ar(&self, n: u8) -> Mem { Self::ar_at(self.phys(n)) }
    fn touch(&mut self, i: usize) { self.clock += 1; self.used[i] = self.clock; }
    /// A pool register for a new value; it holds no guest register until `set`.
    fn alloc(&mut self) -> Reg {
        let i = (0..POOL.len()).min_by_key(|&i| if self.held[i].is_none() { 0 } else { self.used[i] }).unwrap();
        self.held[i] = None; self.touch(i);
        POOL[i]
    }
    /// The value of guest register `n`, in a pool register.
    fn get(&mut self, n: u8) -> Reg {
        let p = self.phys(n);
        if let Some(i) = self.held.iter().position(|&h| h == Some(p)) { self.touch(i); return POOL[i]; }
        let r = self.alloc();
        self.a.load(r, Self::ar_at(p));
        self.held[POOL.iter().position(|&x| x == r).unwrap()] = Some(p);
        r
    }
    /// Guest register `n` becomes the value in pool register `r`.
    fn set(&mut self, n: u8, r: Reg) {
        let p = self.phys(n);
        self.a.store(Self::ar_at(p), r);
        for h in &mut self.held { if *h == Some(p) { *h = None; } }
        let i = POOL.iter().position(|&x| x == r).expect("not a pool register");
        self.held[i] = Some(p);
        self.touch(i);
    }
    fn forget(&mut self) { self.held = [None; POOL.len()]; }
    /// Load the pool registers a helper call destroyed.
    fn reload(&self) -> impl Fn(&mut Asm) + use<> {
        let held = self.held;
        move |a: &mut Asm| for (i, h) in held.iter().enumerate() { if let Some(p) = h { a.load(POOL[i], Self::ar_at(*p)); } }
    }
    /// `r = f(s, t)` for an operation of two-operand form.
    fn binary(&mut self, r: u8, s: u8, t: u8, f: impl FnOnce(&mut Asm, Reg, Reg)) {
        let (s, t) = (self.get(s), self.get(t));
        let d = self.alloc();
        self.a.mov(d, s); f(&mut self.a, d, t);
        self.set(r, d);
    }
    fn unary(&mut self, r: u8, s: u8, f: impl FnOnce(&mut Asm, Reg)) {
        let s = self.get(s);
        let d = self.alloc();
        self.a.mov(d, s); f(&mut self.a, d);
        self.set(r, d);
    }

    // ---- leaving
    fn leave(&self, code: u32) -> impl Fn(&mut Asm) + use<> { let exit = self.exit; move |a: &mut Asm| { a.mov_ri(RAX, code); a.jmp_to(exit); } }
    /// Give back the budget of the instructions after number `ix`.
    fn unspent(&self, ix: u32) -> impl Fn(&mut Asm) + use<> { let rest = self.n - (ix + 1); move |a: &mut Asm| if rest != 0 { a.alu_ri(Alu::Add, LEFT, rest); } }
    /// Leave in front of instruction `ix`, which the first tier will run.
    fn bail(&mut self, ix: u32, pc: u32) -> Label {
        let l = self.a.label();
        let (rest, leave) = (self.n - ix, self.leave(EXIT_MISS));
        self.stubs.push(Box::new(move |a: &mut Asm| { a.bind(l); a.alu_ri(Alu::Add, LEFT, rest); a.store_imm(at(PC), pc); leave(a); }));
        l
    }
    /// Set PC as execution leaves an instruction that ends at `next` without a transfer of its own.
    fn store_next(&self, next: u32) -> impl Fn(&mut Asm) + use<> {
        let back = self.ends_loop.filter(|l| l.0 == next).map(|l| l.1);
        move |a: &mut Asm| {
            a.store_imm(at(PC), next);
            if let Some(lbeg) = back {
                let done = a.label();
                a.alu_mi(Alu::Cmp, at(LCOUNT), 0); a.jcc(Cond::E, done);
                a.alu_mi(Alu::Sub, at(LCOUNT), 1); a.store_imm(at(PC), lbeg);
                a.bind(done);
            }
        }
    }
    fn link(&mut self) -> (u32, i32) {
        let k = self.first_link + self.links_used;
        self.links_used += 1;
        (k, (TABLE_BYTES + k as usize * 8) as i32 - self.base)
    }
    /// The way back to the start of a loop that only waits passes the turns that cannot differ.
    fn wait(&mut self) {
        let (turn, again, n) = (self.a.label(), self.again, self.n);
        self.again = turn;
        self.stubs.push(Box::new(move |a: &mut Asm| {
            a.bind(turn);
            a.mov_q(RDI, BUS); a.mov(RSI, LEFT); a.mov_ri(RDX, n); a.call_m(mem(HELP, H_SPIN as i32)); a.mov(LEFT, RAX);
            a.jmp(again);
        }));
    }
    /// Go to the block at `pc`, in the present window.
    fn go(&mut self, pc: u32) {
        if pc == self.pc0 && self.callinc.is_none() && self.wb == self.wb0 { let l = self.again; self.a.jmp(l); return; }
        let (k, slot) = self.link();
        self.a.jmp_rip(slot);
        let l = self.a.label();
        self.links.push((k, l));
        let leave = self.leave(EXIT_LINK);
        self.stubs.push(Box::new(move |a: &mut Asm| { a.bind(l); a.store_imm(at(PC), pc); a.store_imm(at(LINK), k); leave(a); }));
    }
    /// Go on behind an instruction that ended at `next` without a transfer: back to LBEG at the end of a loop.
    fn fall(&mut self, next: u32) {
        if let Some((_, lbeg)) = self.ends_loop.filter(|l| l.0 == next) {
            let out = self.a.label();
            self.a.alu_mi(Alu::Cmp, at(LCOUNT), 0); self.a.jcc(Cond::E, out);
            self.a.alu_mi(Alu::Sub, at(LCOUNT), 1);
            self.go(lbeg);
            self.a.bind(out);
        }
        self.go(next);
    }
    /// Go to the block at the guest address in ecx, in window `self.wb`.
    fn go_ecx(&mut self) {
        let part = (self.wb as usize & (NUM_WINDOWS as usize - 1)) * TABLE * 16;
        let miss = self.a.label();
        let a = &mut self.a;
        a.mov(RAX, RCX); a.alu_ri(Alu::And, RAX, TABLE as u32 - 1); a.shift(Sh::Shl, RAX, 4);
        a.lea_rip_to(RDX, part as i32 - self.base); a.alu_q(Alu::Add, RDX, RAX);
        a.alu_mr(Alu::Cmp, mem(RDX, 0), RCX); a.jcc(Cond::Ne, miss);
        a.jmp_m(mem(RDX, 8));
        let leave = self.leave(EXIT_FIND);
        self.stubs.push(Box::new(move |a: &mut Asm| { a.bind(miss); a.store(at(PC), RCX); leave(a); }));
    }
    /// Take the branch to `target` when `c` holds, else go on.
    fn branch(&mut self, c: Cond, target: u32, next: u32) {
        if target == self.pc0 && self.callinc.is_none() && self.wb == self.wb0 { let l = self.again; self.a.jcc(c, l); }
        else { let not = self.a.label(); self.a.jcc(c.invert(), not); self.go(target); self.a.bind(not); }
        self.fall(next);
    }

    // ---- the tests before the first instruction
    fn head(&mut self) {
        let (miss, again) = (self.miss, self.again);
        match self.ends_loop {
            Some((lend, lbeg)) => {
                self.a.alu_mi(Alu::Cmp, at(LEND), lend); self.a.jcc(Cond::Ne, miss);
                self.a.alu_mi(Alu::Cmp, at(LBEG), lbeg); self.a.jcc(Cond::Ne, miss);
            }
            None => {
                let (busy, clear) = (self.a.label(), self.a.label());
                self.a.alu_mi(Alu::Cmp, at(LCOUNT), 0); self.a.jcc(Cond::Ne, busy);
                self.a.bind(clear);
                let (first, len) = (self.span.0, self.span.1.wrapping_sub(self.span.0));
                self.stubs.push(Box::new(move |a: &mut Asm| {
                    a.bind(busy);
                    a.load(RAX, at(LEND)); a.alu_ri(Alu::Sub, RAX, first.wrapping_add(1)); a.alu_ri(Alu::Cmp, RAX, len);
                    a.jcc(Cond::B, miss); a.jmp(clear);
                }));
            }
        }
        if self.windows != 0 { self.a.test_mi(at(WS), self.windows); self.a.jcc(Cond::Ne, miss); }
        if let Some(c) = self.callinc {
            self.a.load(RAX, at(PS)); self.a.alu_ri(Alu::And, RAX, ps::WOE | ps::CALLINC_MASK);
            self.a.alu_ri(Alu::Cmp, RAX, ps::WOE | c << ps::CALLINC_SHIFT); self.a.jcc(Cond::Ne, miss);
        }
        self.a.bind(again);
        for &(page, ver) in &self.pages { self.a.alu_mi(Alu::Cmp, mem(PV, page as i32 * 4), ver); self.a.jcc(Cond::Ne, miss); }
        let (over, n, pc0) = (self.a.label(), self.n, self.pc0);
        self.a.alu_ri(Alu::Sub, LEFT, n); self.a.jcc(Cond::B, over);
        let (k, slot) = self.link();
        self.next_link = k;
        let l = self.a.label();
        self.links.push((k, l));
        let leave = self.leave(EXIT_MISS);
        self.stubs.push(Box::new(move |a: &mut Asm| {
            a.bind(over); a.alu_ri(Alu::Add, LEFT, n);
            a.bind(l); a.store_imm(at(PC), pc0); leave(a);
            a.bind(miss); a.jmp_rip(slot);
        }));
    }
    /// Read a literal now when its page is one that changes its version on every write.
    fn literal<B: Bus>(&mut self, bus: &mut B, addr: u32, pc: u32) {
        // The same 4 MiB of instruction space as the code itself, whose pages are versioned
        if (addr ^ pc) >> 22 != 0 || addr & 3 != 0 { return; }
        let page = bus.code_page(addr);
        if page == bus.code_page(0) || self.literals.iter().any(|l| l.0 == addr) { return; }
        if !self.pages.iter().any(|p| p.0 == page) { if self.pages.len() >= 4 { return; } self.pages.push((page, 0)); }
        if let Ok(b) = bus.fetch(addr) { self.literals.push((addr, u32::from_le_bytes(b))); }
    }

    // ---- memory
    /// eax = address (less the start of the direct memory, if there is one).
    fn address(&mut self, s: u8, imm: u32) { let s = self.get(s); self.a.lea(RAX, mem(s, imm.wrapping_sub(self.direct.unwrap_or(0)) as i32)); }
    /// Find eax in the bus's TLB: rcx = the entry, else go to `slow`. Uses edx and leaves eax.
    fn probe(a: &mut Asm, direct: bool, size: u32, slow: Label) {
        a.mov(RCX, RAX); a.shift(Sh::Shr, RCX, TLB_INDEX_SHIFT); a.mov(RDX, RAX); a.shift(Sh::Shr, RDX, TLB_XOR_SHIFT);
        a.alu(Alu::Xor, RCX, RDX); a.alu_ri(Alu::And, RCX, TLB_ENTRIES as u32 - 1);
        if TLB_ENTRY_ODD == 5 { a.lea(RCX, mem_idx(RCX, RCX, 2, 0)); }
        a.shift(Sh::Shl, RCX, TLB_ENTRY_SHIFT);
        if direct { a.load_q(RDX, at(TLB_PTR)); a.alu_q(Alu::Add, RCX, RDX); } else { a.alu_q(Alu::Add, RCX, DIRECT); }
        a.alu_rm(Alu::Cmp, RAX, mem(RCX, T_LO)); a.jcc(Cond::B, slow);
        // Ordered before subtracting: address + size could wrap at 4 GiB
        a.load(RDX, mem(RCX, T_HI)); a.sub(RDX, RAX); a.jcc(Cond::Be, slow);
        a.alu_ri(Alu::Cmp, RDX, size); a.jcc(Cond::B, slow);
    }
    fn load(&mut self, b: &BlockInsn, ix: u32, pc: u32, next: u32) {
        let i = b.insn;
        let (op, s, t, imm) = (i.op, i.s, i.t, i.imm as u32);
        let (h, size) = match op { Op::L8ui => (H_READ8, 1), Op::L16ui | Op::L16si => (H_READ16, 2), _ => (H_READ32, 4) };
        let fixed = op == Op::L32r;
        let direct = self.direct;
        if fixed { self.a.mov_ri(RAX, imm.wrapping_sub(direct.unwrap_or(0))); } else { self.address(s, imm); }
        let sp = self.phys(s);
        let d = self.alloc();
        let (slow, done) = (self.a.label(), self.a.label());
        let read = move |a: &mut Asm, m: Mem| match op { Op::L8ui => a.load_u8(d, m), Op::L16ui => a.load_u16(d, m), Op::L16si => a.load_s16(d, m), _ => a.load(d, m) };
        let hit = move |a: &mut Asm| { a.mov(RDX, RAX); a.alu_rm(Alu::Sub, RDX, mem(RCX, T_LO)); a.load_q(RCX, mem(RCX, T_BASE)); read(a, mem_idx(RCX, RDX, 0, 0)); };
        if direct.is_some() {
            self.a.alu_rm(Alu::Cmp, RAX, at(READ_END)); self.a.jcc(Cond::Ae, slow);
            read(&mut self.a, mem_idx(DIRECT, RAX, 0, 0));
        } else { Self::probe(&mut self.a, false, size, slow); hit(&mut self.a); }
        self.a.bind(done);
        let (reload, unspent, store_next) = (self.reload(), self.unspent(ix), self.store_next(next));
        let (left, trap) = (self.leave(EXIT_LEFT), self.leave(EXIT_TRAP));
        let ahead = (self.n - ix) as i32;
        let tm = self.ar(t);
        self.stubs.push(Box::new(move |a: &mut Asm| {
            a.bind(slow);
            if let Some(lo) = direct {
                let help = a.label();
                a.alu_ri(Alu::Add, RAX, lo);
                Self::probe(a, true, size, help); hit(a); a.jmp(done);
                a.bind(help);
            }
            a.mov(RSI, RAX); a.mov_q(RDI, BUS); a.mov_ri(RDX, pc); a.lea(RCX, mem(LEFT, ahead)); a.call_m(mem(HELP, (H_AT + h) as i32));
            // rax: value in the low word, bit 32 = fault, bit 33 = the bus wants the block to end, bit 34 = deferred
            let (fault, stop, raise) = (a.label(), a.label(), a.label());
            a.mov_q(RCX, RAX); a.shift_q(Sh::Shr, RCX, 32); a.test_ri(RCX, 1); a.jcc(Cond::Ne, fault);
            if op == Op::L16si { a.movsx16(RAX, RAX); }
            a.test_ri(RCX, 2); a.jcc(Cond::Ne, stop);
            reload(a); a.mov(d, RAX); a.jmp(done);
            a.bind(stop); a.store(tm, RAX); unspent(a); store_next(a); left(a);
            a.bind(fault); unspent(a);
            a.test_ri(RCX, 4); a.jcc(Cond::E, raise);
            a.store_imm(at(PC), pc); trap(a);
            a.bind(raise);
            if fixed { a.mov_ri(RDX, imm); } else { a.load(RDX, Self::ar_at(sp)); a.alu_ri(Alu::Add, RDX, imm); }
            a.lea_q(RDI, mem(CPU, -BIAS)); a.mov_ri(RSI, exc::LOAD_PROHIBITED); a.mov_ri(RCX, pc);
            a.call_m(mem(HELP, H_RAISE_MEM as i32)); trap(a);
        }));
        self.set(t, d);
    }
    fn store(&mut self, b: &BlockInsn, ix: u32, pc: u32, next: u32) {
        let i = b.insn;
        let (op, s, t, imm) = (i.op, i.s, i.t, i.imm as u32);
        let (h, size) = match op { Op::S8i => (H_WRITE8, 1), Op::S16i => (H_WRITE16, 2), _ => (H_WRITE32, 4) };
        let direct = self.direct;
        let v = self.get(t);
        self.address(s, imm);
        let sp = self.phys(s);
        let (slow, done) = (self.a.label(), self.a.label());
        let write = move |a: &mut Asm, m: Mem| match op { Op::S8i => a.store8(m, v), Op::S16i => a.store16(m, v), _ => a.store(m, v) };
        // eax = address, rcx = entry: write and move the version of the one page touched, unless the first bytes of
        // the page are touched, which may end an instruction that begins on the page before
        let hit = move |a: &mut Asm, slow: Label| {
            a.load_u16(RDX, mem(RCX, T_WRITABLE)); a.test(RDX, RDX); a.jcc(Cond::E, slow);
            let inner = a.label();
            a.mov(RDX, RAX); a.alu_rm(Alu::Sub, RDX, mem(RCX, T_LO));
            a.mov(RAX, RDX); a.alu_ri(Alu::And, RAX, (1 << VPAGE_SHIFT) - 1); a.alu_ri(Alu::Sub, RAX, PREV_PAGE_BYTES);
            a.alu_ri(Alu::Cmp, RAX, (1 << VPAGE_SHIFT) - PREV_PAGE_BYTES - size); a.jcc(Cond::Be, inner);
            a.mov(RAX, RDX); a.alu_rm(Alu::Add, RAX, mem(RCX, T_LO)); a.jmp(slow);
            a.bind(inner);
            a.load_q(RAX, mem(RCX, T_BASE)); write(a, mem_idx(RAX, RDX, 0, 0));
            a.shift(Sh::Shr, RDX, VPAGE_SHIFT); a.alu_rm(Alu::Add, RDX, mem(RCX, T_VBASE)); a.inc_m(mem_idx(PV, RDX, 2, 0));
        };
        if direct.is_some() {
            self.a.alu_rm(Alu::Cmp, RAX, at(WRITE_END)); self.a.jcc(Cond::Ae, slow);
            write(&mut self.a, mem_idx(DIRECT, RAX, 0, 0));
        } else { Self::probe(&mut self.a, false, size, slow); hit(&mut self.a, slow); }
        self.a.bind(done);
        let (reload, unspent, store_next) = (self.reload(), self.unspent(ix), self.store_next(next));
        let (left, trap) = (self.leave(EXIT_LEFT), self.leave(EXIT_TRAP));
        let ahead = (self.n - ix) as i32;
        self.stubs.push(Box::new(move |a: &mut Asm| {
            a.bind(slow);
            if let Some(lo) = direct {
                let help = a.label();
                a.alu_ri(Alu::Add, RAX, lo);
                Self::probe(a, true, size, help); hit(a, help); a.jmp(done);
                a.bind(help);
            }
            a.mov(RDX, v); a.mov(RSI, RAX); a.mov_q(RDI, BUS); a.mov_ri(RCX, pc); a.lea(R8, mem(LEFT, ahead)); a.call_m(mem(HELP, (H_AT + h) as i32));
            // eax: bit 0 = fault, bit 1 = the bus wants the block to end, bit 2 = deferred
            let (fault, stop, raise) = (a.label(), a.label(), a.label());
            a.test_ri(RAX, 1); a.jcc(Cond::Ne, fault);
            a.test_ri(RAX, 2); a.jcc(Cond::Ne, stop);
            reload(a); a.jmp(done);
            a.bind(stop); unspent(a); store_next(a); left(a);
            a.bind(fault); unspent(a);
            a.test_ri(RAX, 4); a.jcc(Cond::E, raise);
            a.store_imm(at(PC), pc); trap(a);
            a.bind(raise);
            a.load(RDX, Self::ar_at(sp)); a.alu_ri(Alu::Add, RDX, imm);
            a.lea_q(RDI, mem(CPU, -BIAS)); a.mov_ri(RSI, exc::STORE_PROHIBITED); a.mov_ri(RCX, pc);
            a.call_m(mem(HELP, H_RAISE_MEM as i32)); trap(a);
        }));
    }
    /// Compare-and-swap in the direct memory; elsewhere the interpreter does it.
    fn swap(&mut self, b: &BlockInsn, ix: u32, pc: u32) {
        let i = b.insn;
        let v = self.get(i.t);
        self.address(i.s, i.imm as u32);
        let d = self.alloc();
        let (slow, done) = (self.a.label(), self.a.label());
        self.a.alu_rm(Alu::Cmp, RAX, at(WRITE_END)); self.a.jcc(Cond::Ae, slow);
        self.a.load(d, mem_idx(DIRECT, RAX, 0, 0));
        self.a.alu_rm(Alu::Cmp, d, at(SCOMPARE1)); self.a.jcc(Cond::Ne, done);
        self.a.store(mem_idx(DIRECT, RAX, 0, 0), v);
        self.a.bind(done);
        self.set(i.t, d);
        let (call, reload) = (self.call(b, ix, pc, H_EXEC), self.reload());
        let after = self.a.label();
        self.a.bind(after);
        // The interpreter also stored the register `set` stores: come back behind it
        self.stubs.push(Box::new(move |a: &mut Asm| { a.bind(slow); call(a); reload(a); a.jmp(after); }));
    }
    /// One instruction through the interpreter; it leaves on a trap or when the bus wants the block to end, with PC
    /// set by the interpreter.
    fn call(&self, b: &BlockInsn, ix: u32, pc: u32, h: u32) -> impl Fn(&mut Asm) + use<> {
        let insn = std::ptr::from_ref(b) as u64;
        let (unspent, left, trap) = (self.unspent(ix), self.leave(EXIT_LEFT), self.leave(EXIT_TRAP));
        move |a: &mut Asm| {
            a.lea_q(RDI, mem(CPU, -BIAS)); a.mov_q(RSI, BUS); a.mov_ri_q(RDX, insn); a.mov_ri(RCX, pc); a.call_m(mem(HELP, h as i32));
            let (go, stop) = (a.label(), a.label());
            a.test_ri(RAX, 3); a.jcc(Cond::E, go);
            unspent(a); a.test_ri(RAX, 1); a.jcc(Cond::E, stop);
            trap(a);
            a.bind(stop); left(a);
            a.bind(go);
        }
    }
    /// Leave when an interrupt may be due, with PC behind the instruction ending at `next`; else go on there.
    fn fall_unless_interrupted(&mut self, next: u32) {
        let due = self.a.label();
        self.a.load(RAX, at(INTENABLE)); self.a.alu_ri(Alu::Or, RAX, INTTYPE_NMI); self.a.alu_rm(Alu::And, RAX, at(INTERRUPT)); self.a.jcc(Cond::Ne, due);
        let (store_next, left) = (self.store_next(next), self.leave(EXIT_LEFT));
        self.stubs.push(Box::new(move |a: &mut Asm| { a.bind(due); store_next(a); left(a); }));
        self.fall(next);
    }
    /// PS.CALLINC = n, after a test of PS.WOE that goes to `bail`.
    fn set_callinc(&mut self, n: u32, bail: Label) {
        let a = &mut self.a;
        a.load(RAX, at(PS)); a.test_ri(RAX, ps::WOE); a.jcc(Cond::E, bail);
        a.alu_ri(Alu::And, RAX, !ps::CALLINC_MASK); a.alu_ri(Alu::Or, RAX, n << ps::CALLINC_SHIFT); a.store(at(PS), RAX);
    }

    /// One instruction. False when it ended the block and went on by itself.
    fn insn(&mut self, b: &BlockInsn, ix: u32, pc: u32, next: u32) -> bool {
        use Op::*;
        let i = b.insn;
        let (r, s, t, imm2) = (i.r, i.s, i.t, i.imm2);
        let immu = i.imm as u32;
        match i.op {
            Nop | NopN | Isync | Rsync | Esync | Dsync | Excw | Memw | Extw
            | Dpfr | Dpfw | Dpfro | Dpfwo | Dhwb | Dhwbi | Dhi | Dii | Ipf | Ihi | Iii | Ipfl | Ihu | Iiu | Dpfl | Dhu | Diu => {}
            Movi | MoviN => { let d = self.alloc(); self.a.mov_ri(d, immu); self.set(if i.op == Movi { t } else { s }, d); }
            Mov | MovN => self.unary(t, s, |_, _| {}),
            Add | AddN => self.binary(r, s, t, |a, d, t| a.add(d, t)),
            Sub => self.binary(r, s, t, |a, d, t| a.sub(d, t)),
            Addi | Addmi | AddiN => {
                let v = self.get(s); let d = self.alloc();
                self.a.lea(d, mem(v, immu as i32));
                self.set(if i.op == AddiN { r } else { t }, d);
            }
            Addx2 | Addx4 | Addx8 => {
                let k = match i.op { Addx2 => 1, Addx4 => 2, _ => 3 };
                let (x, y) = (self.get(s), self.get(t)); let d = self.alloc();
                self.a.lea(d, mem_idx(y, x, k, 0));
                self.set(r, d);
            }
            Subx2 | Subx4 | Subx8 => { let k = match i.op { Subx2 => 1, Subx4 => 2, _ => 3 }; self.binary(r, s, t, move |a, d, t| { a.shift(Sh::Shl, d, k); a.sub(d, t); }); }
            And => self.binary(r, s, t, |a, d, t| a.alu(Alu::And, d, t)),
            Or => self.binary(r, s, t, |a, d, t| a.alu(Alu::Or, d, t)),
            Xor => self.binary(r, s, t, |a, d, t| a.alu(Alu::Xor, d, t)),
            Neg => self.unary(r, t, |a, d| a.neg(d)),
            // i32::MIN stays i32::MIN
            Abs => self.unary(r, t, |a, d| { a.mov(RCX, d); a.neg(RCX); a.cmov(Cond::Ns, d, RCX); }),
            Extui => {
                let (sh, w) = (immu & 31, imm2 as u32);
                self.unary(r, t, move |a, d| { if sh != 0 { a.shift(Sh::Shr, d, sh); } if w < 32 && sh + w < 32 { a.alu_ri(Alu::And, d, (1 << w) - 1); } });
            }
            Sext => { let w = immu + 1; self.unary(r, s, move |a, d| if w < 32 { a.shift(Sh::Shl, d, 32 - w); a.shift(Sh::Sar, d, 32 - w); }); }
            Slli => self.unary(r, s, move |a, d| if immu & 31 != 0 { a.shift(Sh::Shl, d, immu & 31); }),
            Srai => self.unary(r, t, move |a, d| if immu & 31 != 0 { a.shift(Sh::Sar, d, immu & 31); }),
            Srli => self.unary(r, t, move |a, d| if immu & 31 != 0 { a.shift(Sh::Shr, d, immu & 31); }),
            Ssr => { let v = self.get(s); let a = &mut self.a; a.mov(RAX, v); a.alu_ri(Alu::And, RAX, 31); a.store(at(SAR), RAX); }
            Ssl => { let v = self.get(s); let a = &mut self.a; a.mov(RAX, v); a.alu_ri(Alu::And, RAX, 31); a.mov_ri(RCX, 32); a.sub(RCX, RAX); a.store(at(SAR), RCX); }
            Ssa8l => { let v = self.get(s); let a = &mut self.a; a.mov(RAX, v); a.alu_ri(Alu::And, RAX, 3); a.shift(Sh::Shl, RAX, 3); a.store(at(SAR), RAX); }
            Ssa8b => { let v = self.get(s); let a = &mut self.a; a.mov(RAX, v); a.alu_ri(Alu::And, RAX, 3); a.shift(Sh::Shl, RAX, 3); a.mov_ri(RCX, 32); a.sub(RCX, RAX); a.store(at(SAR), RCX); }
            Ssai => self.a.store_imm(at(SAR), immu & 31),
            Sll | Srl | Sra => {
                // The shift masks its amount to 5 bits; SAR goes to 63
                let op = i.op;
                self.unary(r, if op == Sll { s } else { t }, move |a, d| {
                    a.load(RCX, at(SAR));
                    if op == Sll { a.neg(RCX); a.alu_ri(Alu::Add, RCX, 32); a.alu_ri(Alu::And, RCX, 63); }
                    a.mov(RDX, d); if op == Sra { a.shift(Sh::Sar, RDX, 31); } else { a.mov_ri(RDX, 0); }
                    a.shift_cl(match op { Sll => Sh::Shl, Srl => Sh::Shr, _ => Sh::Sar }, d);
                    a.alu_ri(Alu::Cmp, RCX, 32); a.cmov(Cond::Ae, d, RDX);
                });
            }
            Src => {
                let (x, y) = (self.get(s), self.get(t)); let d = self.alloc();
                let a = &mut self.a;
                a.load(RCX, at(SAR)); a.alu_ri(Alu::And, RCX, 63);
                a.mov(RAX, x); a.shift_q(Sh::Shl, RAX, 32); a.alu_q(Alu::Or, RAX, y); a.shift_cl_q(Sh::Shr, RAX); a.mov(d, RAX);
                self.set(r, d);
            }
            Nsau => {
                let v = self.get(s); let d = self.alloc();
                let a = &mut self.a;
                a.mov_ri(RDX, u32::MAX); a.bsr(RAX, v); a.cmov(Cond::E, RAX, RDX); a.mov_ri(d, 31); a.sub(d, RAX);
                self.set(t, d);
            }
            Min | Max | Minu | Maxu => {
                let c = match i.op { Min => Cond::L, Max => Cond::G, Minu => Cond::B, _ => Cond::A };
                self.binary(r, s, t, move |a, d, t| { a.cmp(d, t); a.cmov(c.invert(), d, t); });
            }
            Moveqz | Movnez | Movltz | Movgez => {
                let (x, y, old) = (self.get(s), self.get(t), self.get(r)); let d = self.alloc();
                let a = &mut self.a;
                a.mov(d, old); a.test(y, y);
                a.cmov(match i.op { Moveqz => Cond::E, Movnez => Cond::Ne, Movltz => Cond::S, _ => Cond::Ns }, d, x);
                self.set(r, d);
            }
            Movf | Movt => {
                let (x, old) = (self.get(s), self.get(r)); let d = self.alloc();
                let a = &mut self.a;
                a.mov(d, old); a.test_mi(at(BR), 1 << t); a.cmov(if i.op == Movf { Cond::E } else { Cond::Ne }, d, x);
                self.set(r, d);
            }
            Mull => self.binary(r, s, t, |a, d, t| a.imul(d, t)),
            // A 32-bit move zero-extends, so the 64-bit product is that of the unsigned operands
            Muluh => self.binary(r, s, t, |a, d, t| { a.mov(RAX, t); a.imul_q(d, RAX); a.shift_q(Sh::Shr, d, 32); }),
            Mulsh => self.binary(r, s, t, |a, d, t| { a.movsxd(RAX, t); a.movsxd(d, d); a.imul_q(d, RAX); a.shift_q(Sh::Shr, d, 32); }),
            Mul16u => self.binary(r, s, t, |a, d, t| { a.movzx16(RAX, t); a.movzx16(d, d); a.imul(d, RAX); }),
            Mul16s => self.binary(r, s, t, |a, d, t| { a.movsx16(RAX, t); a.movsx16(d, d); a.imul(d, RAX); }),
            Quou | Quos | Remu | Rems => {
                let (x, y) = (self.get(s), self.get(t)); let d = self.alloc();
                let zero = self.bail(ix, pc);
                let a = &mut self.a;
                a.test(y, y); a.jcc(Cond::E, zero);
                a.mov(RAX, x); a.mov(RCX, y);
                if matches!(i.op, Quou | Remu) { a.mov_ri(RDX, 0); a.div(RCX); }
                else {
                    // idiv faults on i32::MIN / -1: the quotient is the wrapping negation, the remainder 0
                    let (divide, done) = (a.label(), a.label());
                    a.alu_ri(Alu::Cmp, RCX, u32::MAX); a.jcc(Cond::Ne, divide);
                    a.neg(RAX); a.mov_ri(RDX, 0); a.jmp(done);
                    a.bind(divide); a.cdq(); a.idiv(RCX);
                    a.bind(done);
                }
                a.mov(d, if matches!(i.op, Quou | Quos) { RAX } else { RDX });
                self.set(r, d);
            }
            Salt | Saltu => {
                let (x, y) = (self.get(s), self.get(t)); let d = self.alloc();
                let a = &mut self.a;
                a.cmp(x, y); a.setcc(if i.op == Salt { Cond::L } else { Cond::B }, RAX); a.movzx8(d, RAX);
                self.set(r, d);
            }

            // ---- memory
            L32r => {
                if let Some(&(_, v)) = self.literals.iter().find(|l| l.0 == immu) { let d = self.alloc(); self.a.mov_ri(d, v); self.set(t, d); }
                else { self.load(b, ix, pc, next); }
            }
            L8ui | L16ui | L16si | L32i | L32iN | L32ai | L32e => self.load(b, ix, pc, next),
            S8i | S16i | S32i | S32iN | S32ri | S32nb | S32e => self.store(b, ix, pc, next),
            S32c1i if self.direct.is_some() => self.swap(b, ix, pc),

            // ---- special registers
            Rsr if i.imm as u32 == sr::CCOUNT => {
                // As if every instruction before this one had been counted already
                let d = self.alloc();
                self.a.load(d, mem(RSP, BUDGET)); self.a.sub(d, LEFT); self.a.alu_ri(Alu::Add, d, ix.wrapping_sub(self.n)); self.a.alu_rm(Alu::Add, d, at(CCOUNT));
                self.set(t, d);
            }
            Rsr if plain_sr(immu).is_some() => { let d = self.alloc(); self.a.load(d, at(plain_sr(immu).unwrap())); self.set(t, d); }
            Rur if immu == 231 => { let d = self.alloc(); self.a.load(d, at(THREADPTR)); self.set(r, d); }
            Rsil => {
                let d = self.alloc();
                self.a.load(d, at(PS)); self.a.mov(RAX, d); self.a.alu_ri(Alu::And, RAX, !ps::INTLEVEL_MASK); self.a.alu_ri(Alu::Or, RAX, immu & 15); self.a.store(at(PS), RAX);
                self.set(t, d);
                self.fall_unless_interrupted(next);
                return false;
            }
            // PS.WOE and CALLINC are tested by the blocks that depend on them
            Wsr if immu == sr::PS => {
                let v = self.get(t);
                self.a.mov(RAX, v); self.a.alu_ri(Alu::And, RAX, 0x0007_ff3f); self.a.store(at(PS), RAX);
                self.fall_unless_interrupted(next);
                return false;
            }

            // ---- control transfers
            J => { self.go(immu); return false; }
            Jx => { let v = self.get(s); self.a.mov(RCX, v); self.go_ecx(); return false; }
            Ret | RetN => { let v = self.get(0); self.a.mov(RCX, v); self.go_ecx(); return false; }
            Call0 => { self.a.store_imm(self.ar(0), next); self.go(immu); return false; }
            Callx0 => { let v = self.get(s); self.a.mov(RCX, v); self.a.store_imm(self.ar(0), next); self.go_ecx(); return false; }
            Call4 | Call8 | Call12 | Callx4 | Callx8 | Callx12 => {
                let n = match i.op { Call4 | Callx4 => 1, Call8 | Callx8 => 2, _ => 3 };
                let direct = matches!(i.op, Call4 | Call8 | Call12);
                let bail = self.bail(ix, pc);
                if !direct { let v = self.get(s); self.a.mov(RCX, v); }
                self.set_callinc(n, bail);
                self.a.store_imm(self.ar((n * 4) as u8), n << 30 | next & 0x3fff_ffff);
                if direct { self.go(immu) } else { self.go_ecx() }
                return false;
            }
            Entry => {
                let v = self.get(s); let d = self.alloc();
                self.a.lea(d, mem(v, 0i32.wrapping_sub(i.imm)));
                let c = self.callinc.expect("tested when the block was accepted");
                self.wb = self.wb.wrapping_add(c) & (NUM_WINDOWS - 1);
                if c != 0 { self.a.store_imm(at(WB), self.wb); self.frame = c; }
                self.a.alu_mi(Alu::Or, at(WS), 1 << self.wb);
                self.set(s, d);
            }
            Retw | RetwN if self.frame != 0 => {
                let n = self.frame;
                let back = self.wb.wrapping_sub(n) & (NUM_WINDOWS - 1);
                let bail = self.bail(ix, pc);
                let v = self.get(0);
                let a = &mut self.a;
                a.mov(RCX, v); a.mov(RDX, v); a.shift(Sh::Shr, RDX, 30); a.alu_ri(Alu::Cmp, RDX, n); a.jcc(Cond::Ne, bail);
                a.test_mi(at(WS), 1 << back); a.jcc(Cond::E, bail);          // the frame was spilled: an underflow
                self.set_callinc(n, bail);
                let a = &mut self.a;
                a.alu_mi(Alu::And, at(WS), !(1 << self.wb)); a.store_imm(at(WB), back);
                a.alu_ri(Alu::And, RCX, 0x3fff_ffff); if pc & 0xc000_0000 != 0 { a.alu_ri(Alu::Or, RCX, pc & 0xc000_0000); }
                self.wb = back;
                self.go_ecx();
                return false;
            }
            Movsp => {
                let live = (1..=3).fold(0, |m, k| m | 1 << (self.wb.wrapping_sub(k) & (NUM_WINDOWS - 1)));
                let bail = self.bail(ix, pc);
                self.a.test_mi(at(WS), live); self.a.jcc(Cond::E, bail);
                self.unary(t, s, |_, _| {});
            }
            Loop | Loopnez | Loopgtz => {
                let v = self.get(s);
                self.a.lea(RAX, mem(v, -1)); self.a.store(at(LCOUNT), RAX); self.a.store_imm(at(LBEG), next); self.a.store_imm(at(LEND), immu);
                if i.op != Loop {
                    let run = self.a.label();
                    self.a.test(v, v); self.a.jcc(if i.op == Loopnez { Cond::Ne } else { Cond::G }, run);
                    self.go(immu);
                    self.a.bind(run);
                }
                // LEND is behind this instruction now, whatever loop held it before
                self.ends_loop = None;
                self.go(next);
                return false;
            }
            Beqz | BeqzN | Bnez | BnezN | Bltz | Bgez => {
                let v = self.get(s);
                self.a.test(v, v);
                self.branch(match i.op { Beqz | BeqzN => Cond::E, Bnez | BnezN => Cond::Ne, Bltz => Cond::S, _ => Cond::Ns }, immu, next);
                return false;
            }
            Beqi | Bnei | Blti | Bgei | Bltui | Bgeui => {
                let v = self.get(s);
                self.a.alu_ri(Alu::Cmp, v, imm2 as u32);
                self.branch(match i.op { Beqi => Cond::E, Bnei => Cond::Ne, Blti => Cond::L, Bgei => Cond::Ge, Bltui => Cond::B, _ => Cond::Ae }, immu, next);
                return false;
            }
            Bnone | Bany | Ball | Bnall | Beq | Bne | Blt | Bge | Bltu | Bgeu | Bbc | Bbs => {
                let (x, y) = (self.get(s), self.get(t));
                let a = &mut self.a;
                let c = match i.op {
                    Bnone | Bany => { a.test(x, y); if i.op == Bnone { Cond::E } else { Cond::Ne } }
                    Ball | Bnall => { a.mov(RAX, x); a.not(RAX); a.alu(Alu::And, RAX, y); if i.op == Ball { Cond::E } else { Cond::Ne } }
                    Bbc | Bbs => { a.bt(x, y); if i.op == Bbc { Cond::Ae } else { Cond::B } }
                    _ => { a.cmp(x, y); match i.op { Beq => Cond::E, Bne => Cond::Ne, Blt => Cond::L, Bge => Cond::Ge, Bltu => Cond::B, _ => Cond::Ae } }
                };
                self.branch(c, immu, next);
                return false;
            }
            Bbci | Bbsi => {
                let v = self.get(s);
                self.a.test_ri(v, 1 << (imm2 as u32 & 31));
                self.branch(if i.op == Bbci { Cond::E } else { Cond::Ne }, immu, next);
                return false;
            }
            Bf | Bt => {
                self.a.test_mi(at(BR), 1 << (s as u32 & 31));
                self.branch(if i.op == Bf { Cond::E } else { Cond::Ne }, immu, next);
                return false;
            }

            // ---- everything else: the interpreter
            _ => {
                let call = self.call(b, ix, pc, if i.op == Pie { H_PIE } else { H_EXEC });
                call(&mut self.a);
                self.forget();
                if crate::block::ends_block(&i) || self.ends_loop.is_some_and(|l| l.0 == next) {
                    // It set PC, and perhaps the window, the interrupt level or a timer
                    let leave = self.leave(EXIT_LEFT);
                    leave(&mut self.a);
                    return false;
                }
            }
        }
        true
    }
}
