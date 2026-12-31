//! What both native backends (AArch64 and x86-64) share: the executable code cache, the helpers
//! generated code calls back into, the exit codes and `run`. Only the instruction encoding differs.
use crate::block::BlockInsn;
use crate::bus::{Bus, FastMem};
use crate::exec::exec_insn;
use crate::state::Cpu;
use std::ffi::{c_int, c_void};

pub const AVAILABLE: bool = true;
pub const NONE: u32 = u32::MAX;
pub(super) const EXIT_END: u32 = 0; pub(super) const EXIT_LEFT: u32 = 1; pub(super) const EXIT_TRAP: u32 = 2; pub(super) const EXIT_CUT: u32 = 3; pub(super) const EXIT_TRAP_PRE: u32 = 4;

// ------------------------------------------------------------------ executable memory
#[cfg(unix)]
extern "C" {
    fn mmap(addr: *mut c_void, len: usize, prot: c_int, flags: c_int, fd: c_int, off: i64) -> *mut c_void;
    #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))] fn munmap(addr: *mut c_void, len: usize) -> c_int;
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))] fn pthread_jit_write_protect_np(enabled: c_int);
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))] fn sys_icache_invalidate(start: *mut c_void, len: usize);
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))] fn __clear_cache(start: *mut c_void, end: *mut c_void);
}

#[cfg(windows)]
extern "system" {
    fn VirtualAlloc(addr: *mut c_void, size: usize, alloc_type: u32, protect: u32) -> *mut c_void;
    fn VirtualProtect(addr: *mut c_void, size: usize, new_protect: u32, old_protect: *mut u32) -> c_int;
    fn VirtualFree(addr: *mut c_void, size: usize, free_type: u32) -> c_int;
}
#[cfg(windows)]
const MEM_COMMIT: u32 = 0x1000;
#[cfg(windows)]
const MEM_RESERVE: u32 = 0x2000;
#[cfg(windows)]
const MEM_RELEASE: u32 = 0x8000;
#[cfg(windows)]
const PAGE_NOACCESS: u32 = 0x01;
#[cfg(windows)]
const PAGE_READWRITE: u32 = 0x04;
#[cfg(windows)]
const PAGE_EXECUTE_READ: u32 = 0x20;
#[cfg(windows)]
const COMMIT_CHUNK: usize = 1 << 20;
#[cfg(windows)]
const PAGE_SIZE: usize = 4096;

pub struct CodeCache {
    base: *mut u8,
    size: usize,
    used: usize,
    /// Bytes before the code that generated code reads and Rust writes (`with_data`).
    data: usize,
    #[cfg(windows)]
    committed: usize,
}
// SAFETY: Moving the cache transfers ownership of its process-local mapping. Access to the
// mapping remains synchronized through the cache.
unsafe impl Send for CodeCache {}
// SAFETY: Shared access cannot mutate the mapping, and generated code is published only while
// the cache is exclusively borrowed.
unsafe impl Sync for CodeCache {}

// Every `Cpu` owns one cache (`BlockCache::new`, its `Clone` too): unmap the reservation and the
// pages it wrote, or a host that builds many machines (a test runner) keeps them all.
// Not on x86-64 macOS: under Rosetta 2 an x86-64 test binary failed (wrong results, a SIGBUS)
// when its tests unmapped caches in parallel, and passed without the unmap. A likely cause is
// Rosetta's translation cache for code at an address another thread maps again; not proven.
// Intel Macs are the only other hosts this leaves leaking.
#[cfg(all(unix, not(all(target_os = "macos", target_arch = "x86_64"))))]
impl Drop for CodeCache {
    fn drop(&mut self) {
        // SAFETY: `base` and `size` are the mapping `new` made, owned only by this cache; no
        // generated code runs while it is dropped (`run` borrows the cache's owner).
        unsafe { munmap(self.base as *mut c_void, self.size); }
    }
}

#[cfg(windows)]
impl Drop for CodeCache {
    fn drop(&mut self) {
        // SAFETY: `base` is the reservation returned by `VirtualAlloc(..., MEM_RESERVE, ...)`,
        // owned only by this cache; no generated code runs while it is dropped.
        unsafe { VirtualFree(self.base as *mut c_void, 0, MEM_RELEASE); }
    }
}

impl CodeCache {
    pub fn new(size: usize) -> Option<CodeCache> {
        #[cfg(unix)]
        {
            // x86-64 needs MAP_JIT only under the hardened runtime, but accepts it without one
            #[cfg(target_os = "macos")] let flags = 0x0002 | 0x1000 | 0x0800;   // PRIVATE | ANON | JIT
            #[cfg(target_os = "linux")] let flags = 0x0002 | 0x0020;            // PRIVATE | ANONYMOUS
            // SAFETY: A null address lets the operating system select the mapping. The length and
            // integer flags borrow no memory, and failure is checked before the pointer is stored.
            let p = unsafe { mmap(std::ptr::null_mut(), size, 7, flags, -1, 0) };
            if p as isize == -1 || p.is_null() { return None; }
            Some(CodeCache { base: p as *mut u8, size, used: 0, data: 0 })
        }
        #[cfg(windows)]
        {
            // Reserve address space only; commit pages in 1 MiB chunks as code is emitted.
            // SAFETY: Null base asks the OS to choose an address; failure returns null.
            let p = unsafe { VirtualAlloc(std::ptr::null_mut(), size, MEM_RESERVE, PAGE_NOACCESS) };
            if p.is_null() { return None; }
            Some(CodeCache { base: p as *mut u8, size, used: 0, data: 0, committed: 0 })
        }
    }
    pub fn remaining(&self) -> usize { self.size - self.used }
    pub fn used(&self) -> usize { self.used }
    pub fn reset(&mut self) { self.used = self.data; }
    /// A cache that begins with `data` zeroed bytes, always writable, in reach of the code behind them.
    #[cfg(target_arch = "x86_64")]
    pub(super) fn with_data(size: usize, data: usize) -> Option<CodeCache> {
        let mut c = CodeCache::new(size)?;
        #[cfg(windows)]
        {
            assert!(data.is_multiple_of(COMMIT_CHUNK));
            // SAFETY: `0..data` lies inside the reservation this cache owns.
            if unsafe { VirtualAlloc(c.base as *mut c_void, data, MEM_COMMIT, PAGE_READWRITE) }.is_null() { return None; }
            c.committed = data;
        }
        (c.used, c.data) = (data, data);
        Some(c)
    }
    #[cfg(target_arch = "x86_64")]
    pub(super) fn data(&self) -> *mut u8 { self.base }
    /// Append machine code; returns its byte offset in the cache.
    pub(super) fn write(&mut self, code: &[u8]) -> Option<u32> {
        let bytes = code.len();
        if self.used + bytes > self.size { return None; }
        let off = self.used;
        #[cfg(unix)]
        // SAFETY: The bounds check keeps the destination range inside the owned mapping. The
        // source slice is distinct, and the exclusive cache borrow prevents concurrent writes.
        // The cache-maintenance calls receive exactly the initialized code range.
        unsafe {
            // x86-64 keeps instruction fetch coherent with stores: no write protection or flush
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))] pthread_jit_write_protect_np(0);
            std::ptr::copy_nonoverlapping(code.as_ptr(), self.base.add(off), bytes);
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))] pthread_jit_write_protect_np(1);
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))] sys_icache_invalidate(self.base.add(off) as *mut c_void, bytes);
            #[cfg(all(target_os = "linux", target_arch = "aarch64"))] __clear_cache(self.base.add(off) as *mut c_void, self.base.add(off + bytes) as *mut c_void);
        }
        #[cfg(windows)]
        {
            let end = off + bytes;
            if end > self.committed {
                let target = end.next_multiple_of(COMMIT_CHUNK).min(self.size);
                // SAFETY: `self.committed..target` lies inside the reserved mapping owned here.
                let p = unsafe { VirtualAlloc(self.base.add(self.committed) as *mut c_void, target - self.committed, MEM_COMMIT, PAGE_READWRITE) };
                if p.is_null() { return None; }
                self.committed = target;
            }
            let page_start = off & !(PAGE_SIZE - 1);
            let page_end = end.next_multiple_of(PAGE_SIZE).min(self.committed);
            let page_len = page_end - page_start;
            let mut old: u32 = 0;
            // SAFETY: Exclusive borrow ensures no generated code in this cache executes during
            // the RW -> copy -> RX transition; the page range stays within committed memory.
            unsafe {
                if VirtualProtect(self.base.add(page_start) as *mut c_void, page_len, PAGE_READWRITE, &mut old) == 0 {
                    return None;
                }
                std::ptr::copy_nonoverlapping(code.as_ptr(), self.base.add(off), bytes);
                if VirtualProtect(self.base.add(page_start) as *mut c_void, page_len, PAGE_EXECUTE_READ, &mut old) == 0 {
                    return None;
                }
            }
        }
        self.used += bytes;
        Some(off as u32)
    }
    /// Copy the executable address without retaining a reference to this cache.
    /// Calling it requires the published-code and lifetime guarantees of `run`.
    pub fn entry_point(&self, off: u32) -> *const u8 {
        self.base.wrapping_add(off as usize)
    }
}

// ------------------------------------------------------------------ helpers called from generated code
/// Function pointers the generated code calls; field order is the offset table below.
#[repr(C)]
pub struct Helpers { read8: *const (), read16: *const (), read32: *const (), write8: *const (), write16: *const (), write32: *const (), exec: *const (), raise_mem: *const (), overflow: *const (), pie: *const (),
    read8_at: *const (), read16_at: *const (), read32_at: *const (), write8_at: *const (), write16_at: *const (), write32_at: *const (),
    spin: *const () }
pub(super) const H_READ8: u32 = 0; pub(super) const H_READ16: u32 = 8; pub(super) const H_READ32: u32 = 16;
pub(super) const H_WRITE8: u32 = 24; pub(super) const H_WRITE16: u32 = 32; pub(super) const H_WRITE32: u32 = 40;
pub(super) const H_EXEC: u32 = 48; pub(super) const H_RAISE_MEM: u32 = 56; pub(super) const H_OVERFLOW: u32 = 64; pub(super) const H_PIE: u32 = 72;
/// From one of the six accessors above to the one that is also told the budget left in front of the access.
pub(super) const H_AT: u32 = 80;
pub(super) const H_SPIN: u32 = 128;

/// Loads return the value in the low word, bit 32 = fault or deferred, bit 33 = the bus wants the
/// block to end, bit 34 = deferred (refused device access; caller leaves without raising a fault).
/// x86-64 uses `sysv64` everywhere (including 64-bit Windows) so the emitted code and register
/// plan stay identical across OSes; AArch64 uses `C`.
macro_rules! define_helpers {
    ($abi:literal) => {
        macro_rules! read_helper {
            ($name:ident, $f:ident) => {
                extern $abi fn $name<B: Bus>(bus: *mut B, addr: u32, pc: u32) -> u64 {
                    // SAFETY: Compiled blocks pass the exclusive bus pointer supplied to `run`, and
                    // the helper returns before generated code resumes.
                    let bus = unsafe { &mut *bus };
                    if bus.defer_armed() && bus.defer_access(addr) { return (1 << 32) | (1 << 34); }
                    bus.note_pc(pc);
                    match bus.$f(addr) { Ok(v) => v as u64 | (bus.block_break() as u64) << 33, Err(_) => 1 << 32 }
                }
            };
        }
        read_helper!(h_read8, read8);
        read_helper!(h_read16, read16);
        read_helper!(h_read32, read32);
        macro_rules! read_at_helper {
            ($name:ident, $f:ident) => {
                extern $abi fn $name<B: Bus>(bus: *mut B, addr: u32, pc: u32, left: u32) -> u64 {
                    // SAFETY: as for the helpers above.
                    let bus = unsafe { &mut *bus };
                    if bus.defer_armed() && bus.defer_access_at(addr, left) { return (1 << 32) | (1 << 34); }
                    bus.note_pc(pc);
                    match bus.$f(addr) { Ok(v) => v as u64 | (bus.block_break() as u64) << 33, Err(_) => 1 << 32 }
                }
            };
        }
        read_at_helper!(h_read8_at, read8);
        read_at_helper!(h_read16_at, read16);
        read_at_helper!(h_read32_at, read32);
        /// Stores return bit 0 = fault or deferred, bit 1 = block must end, bit 2 = deferred.
        macro_rules! write_helper {
            ($name:ident, $f:ident, $t:ty) => {
                extern $abi fn $name<B: Bus>(bus: *mut B, addr: u32, v: u32, pc: u32) -> u32 {
                    // SAFETY: Compiled blocks pass the exclusive bus pointer supplied to `run`, and
                    // the helper returns before generated code resumes.
                    let bus = unsafe { &mut *bus };
                    if bus.defer_armed() && bus.defer_access(addr) { return 1 | 4; }
                    bus.note_pc(pc);
                    match bus.$f(addr, v as $t) { Ok(()) => (bus.block_break() as u32) << 1, Err(_) => 1 }
                }
            };
        }
        write_helper!(h_write8, write8, u8);
        write_helper!(h_write16, write16, u16);
        write_helper!(h_write32, write32, u32);
        macro_rules! write_at_helper {
            ($name:ident, $f:ident, $t:ty) => {
                extern $abi fn $name<B: Bus>(bus: *mut B, addr: u32, v: u32, pc: u32, left: u32) -> u32 {
                    // SAFETY: as for the helpers above.
                    let bus = unsafe { &mut *bus };
                    if bus.defer_armed() && bus.defer_access_at(addr, left) { return 1 | 4; }
                    bus.note_pc(pc);
                    match bus.$f(addr, v as $t) { Ok(()) => (bus.block_break() as u32) << 1, Err(_) => 1 }
                }
            };
        }
        write_at_helper!(h_write8_at, write8, u8);
        write_at_helper!(h_write16_at, write16, u16);
        write_at_helper!(h_write32_at, write32, u32);
        /// A waiting loop of `n` instructions has come round with `left` of the budget: what is left after all the
        /// turns that must be like the last one.
        extern $abi fn h_spin<B: Bus>(bus: *mut B, left: u32, n: u32) -> u32 {
            // SAFETY: as for the helpers above.
            let bus = unsafe { &mut *bus };
            if bus.spinning() { left % n } else { left }
        }
        /// Run one instruction through the interpreter. Bit 0 = trap (stored in `cpu.jit_trap`) or deferred
        /// (`bus.deferred()` true, `cpu.jit_trap` untouched, `cpu.pc` kept at `pc`), bit 1 = block must end.
        extern $abi fn h_exec<B: Bus>(cpu: *mut Cpu, bus: *mut B, insn: *const BlockInsn, pc: u32) -> u32 {
            // SAFETY: The CPU and bus pointers are the exclusive pointers supplied to `run`, and the
            // instruction points into the stable block arena for the duration of that call.
            // Copy before borrowing Cpu: its owned arena must not remain shared through i.
            let i = unsafe { *insn };
            let (cpu, bus) = unsafe { (&mut *cpu, &mut *bus) };
            cpu.pc = pc;
            if crate::exec::defer_instruction(cpu, bus, &i.insn) { return 1; }
            if census_enabled() { record_census(&i.insn); }
            bus.note_pc(pc);
            match exec_insn(cpu, bus, &i.insn) { Ok(()) => (bus.block_break() as u32) << 1, Err(t) => { cpu.jit_trap = Some(t); 1 } }
        }
        /// A PIE instruction straight into `pie::exec`, skipping `exec_insn`'s dispatch. PIE never
        /// transfers control, so its tail is `exec_insn`'s fall-through tail: the zero-overhead loop
        /// back-edge, then the PC. Same calling convention and result bits as `h_exec`.
        extern $abi fn h_pie<B: Bus>(cpu: *mut Cpu, bus: *mut B, insn: *const BlockInsn, pc: u32) -> u32 {
            // SAFETY: as for h_exec: exclusive CPU and bus pointers from `run`, and an instruction in
            // the stable block arena, copied before the CPU is borrowed.
            let i = unsafe { *insn };
            let (cpu, bus) = unsafe { (&mut *cpu, &mut *bus) };
            cpu.pc = pc;
            if crate::exec::defer_instruction(cpu, bus, &i.insn) { return 1; }
            bus.note_pc(pc);
            match crate::pie::exec(cpu, bus, &i.insn) {
                Ok(()) => {
                    let mut next = pc.wrapping_add(i.insn.len as u32);
                    if next == cpu.lend && cpu.lcount != 0 {
                        cpu.lcount = cpu.lcount.wrapping_sub(1);
                        next = cpu.lbeg;
                    }
                    cpu.pc = next;
                    (bus.block_break() as u32) << 1
                }
                Err(t) => { cpu.jit_trap = Some(t); 1 }
            }
        }
        extern $abi fn h_raise_mem(cpu: *mut Cpu, cause: u32, addr: u32, pc: u32) {
            // SAFETY: Compiled blocks pass the exclusive CPU pointer supplied to `run`, and the helper
            // returns before generated code resumes.
            let cpu = unsafe { &mut *cpu };
            cpu.pc = pc;
            let t = cpu.raise_mem(cause, addr);
            cpu.jit_trap = Some(t);
        }
        extern $abi fn h_overflow(cpu: *mut Cpu, max_ar: u32, pc: u32) -> u32 {
            // SAFETY: Compiled blocks pass the exclusive CPU pointer supplied to `run`, and the helper
            // returns before generated code resumes.
            let cpu = unsafe { &mut *cpu };
            cpu.pc = pc;
            match cpu.check_overflow(max_ar as u8) { Some(t) => { cpu.jit_trap = Some(t); 1 } None => 0 }
        }
    };
}
#[cfg(target_arch = "x86_64")]
define_helpers!("sysv64");
#[cfg(not(target_arch = "x86_64"))]
define_helpers!("C");

impl Helpers {
    pub const fn new<B: Bus>() -> Helpers {
        Helpers {
            read8: h_read8::<B> as *const (), read16: h_read16::<B> as *const (), read32: h_read32::<B> as *const (),
            write8: h_write8::<B> as *const (), write16: h_write16::<B> as *const (), write32: h_write32::<B> as *const (),
            exec: h_exec::<B> as *const (), raise_mem: h_raise_mem as *const (), overflow: h_overflow as *const (),
            pie: h_pie::<B> as *const (),
            read8_at: h_read8_at::<B> as *const (), read16_at: h_read16_at::<B> as *const (), read32_at: h_read32_at::<B> as *const (),
            write8_at: h_write8_at::<B> as *const (), write16_at: h_write16_at::<B> as *const (), write32_at: h_write32_at::<B> as *const (),
            spin: h_spin::<B> as *const (),
        }
    }

    /// Promote the immutable table for this concrete Bus type outside any Cpu.
    /// Pointer-valued fields allow constant evaluation without exposing addresses.
    pub fn shared<B: Bus>() -> &'static Helpers {
        &const { Helpers::new::<B>() }
    }
}

// The generated code loads use these byte offsets and pointer width directly.
const _: () = {
    assert!(std::mem::size_of::<Helpers>() == 136);
    assert!(std::mem::offset_of!(Helpers, spin) == H_SPIN as usize);
    assert!(std::mem::offset_of!(Helpers, read8_at) == (H_AT + H_READ8) as usize);
    assert!(std::mem::offset_of!(Helpers, write32_at) == (H_AT + H_WRITE32) as usize);
    assert!(std::mem::align_of::<Helpers>() == 8);
    assert!(std::mem::offset_of!(Helpers, read8) == H_READ8 as usize);
    assert!(std::mem::offset_of!(Helpers, read16) == H_READ16 as usize);
    assert!(std::mem::offset_of!(Helpers, read32) == H_READ32 as usize);
    assert!(std::mem::offset_of!(Helpers, write8) == H_WRITE8 as usize);
    assert!(std::mem::offset_of!(Helpers, write16) == H_WRITE16 as usize);
    assert!(std::mem::offset_of!(Helpers, write32) == H_WRITE32 as usize);
    assert!(std::mem::offset_of!(Helpers, exec) == H_EXEC as usize);
    assert!(std::mem::offset_of!(Helpers, raise_mem) == H_RAISE_MEM as usize);
    assert!(std::mem::offset_of!(Helpers, overflow) == H_OVERFLOW as usize);
    assert!(std::mem::offset_of!(Helpers, pie) == H_PIE as usize);
};

/// Run compiled code. Returns `done | code << 16`; see the EXIT_* codes.
///
/// # Safety
/// `code` must be an address returned by `CodeCache::entry_point` for live code produced
/// by `compile`, and `entry` must be an instruction offset recorded by that compilation.
/// The owning cache must remain alive and cannot reset or overwrite the code until return. `h` must have been created by
/// `Helpers::new::<B>()`. The backing `BlockInsn` slice passed to `compile` must remain alive
/// and unmoved until `code` can no longer run because fallback paths embed pointers into it.
/// Code compiled with `fast = true` requires `Some(fm)`; it must describe `bus`, including
/// valid unmoved backing buffers for its TLB entries, and remain valid for this call.
pub unsafe fn run<B: Bus>(code: *const u8, cpu: &mut Cpu, bus: &mut B, h: &Helpers, budget: u32, entry: u32, fm: Option<FastMem>) -> u32 {
    // SAFETY: The caller guarantees that `code` names a live compiled entry point in this
    // cache with the declared ABI and concrete bus type.
    #[cfg(target_arch = "x86_64")]
    let f: extern "sysv64" fn(*mut Cpu, *mut B, *const Helpers, u32, u32, *const crate::bus::TlbEntry, *mut u32) -> u32 = unsafe { std::mem::transmute(code) };
    #[cfg(not(target_arch = "x86_64"))]
    let f: extern "C" fn(*mut Cpu, *mut B, *const Helpers, u32, u32, *const crate::bus::TlbEntry, *mut u32) -> u32 = unsafe { std::mem::transmute(code) };
    let (tlb, pv) = match fm { Some(m) => (m.tlb, m.page_ver), None => (std::ptr::null(), std::ptr::null_mut()) };
    f(cpu, bus, h, budget, entry, tlb, pv)
}
pub const CODE_END: u32 = EXIT_END; pub const CODE_LEFT: u32 = EXIT_LEFT; pub const CODE_TRAP: u32 = EXIT_TRAP;
pub const CODE_CUT: u32 = EXIT_CUT; pub const CODE_TRAP_PRE: u32 = EXIT_TRAP_PRE;

#[inline(always)]
fn census_enabled() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("EXEC_CENSUS").is_some())
}
fn record_census(i: &crate::decode::Insn) {
    struct Dump(std::collections::HashMap<(crate::decode::Op, i32), u64>);
    impl Drop for Dump {
        fn drop(&mut self) {
            let mut v: Vec<_> = self.0.drain().collect();
            v.sort_by_key(|&(_, n)| std::cmp::Reverse(n));
            let total: u64 = v.iter().map(|&(_, n)| n).sum();
            eprintln!("=== h_exec census (total {total}) ===");
            for ((op, imm), n) in v.into_iter().take(40) {
                if imm >= 0 { eprintln!("  {n:10} ({:5.2}%)  {op:?} {imm}", n as f64 * 100.0 / total.max(1) as f64); }
                else { eprintln!("  {n:10} ({:5.2}%)  {op:?}", n as f64 * 100.0 / total.max(1) as f64); }
            }
        }
    }
    thread_local! { static MAP: std::cell::RefCell<Dump> = std::cell::RefCell::new(Dump(Default::default())); }
    let imm = if matches!(i.op, crate::decode::Op::Rsr | crate::decode::Op::Wsr | crate::decode::Op::Xsr | crate::decode::Op::Rur | crate::decode::Op::Wur) { i.imm } else { -1 };
    MAP.with(|m| *m.borrow_mut().0.entry((i.op, imm)).or_default() += 1);
}
