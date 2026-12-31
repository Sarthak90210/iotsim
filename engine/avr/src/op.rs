//! Compact pre-decoded AVRe / AVRe+ instruction representation (8 bytes per flash word).

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Illegal = 0,
    Nop,
    // Register-register arithmetic & logic
    Add,
    Adc,
    Sub,
    Sbc,
    And,
    Or,
    Eor,
    Mov,
    Movw,
    Cp,
    Cpc,
    Cpse,
    // Immediate arithmetic & logic
    Subi,
    Sbci,
    Andi,
    Ori,
    Cpi,
    Ldi,
    Adiw,
    Sbiw,
    // Single-register ops
    Com,
    Neg,
    Swap,
    Inc,
    Dec,
    Asr,
    Lsr,
    Ror,
    // Multiply
    Mul,
    Muls,
    Mulsu,
    Fmul,
    Fmuls,
    Fmulsu,
    // Branch & jump & call
    Rjmp,
    Rcall,
    Jmp,    // 32-bit
    Call,   // 32-bit
    Ijmp,
    Icall,
    Eijmp,
    Eicall,
    Ret,
    Reti,
    Brbs,
    Brbc,
    // Skip
    Sbrc,
    Sbrs,
    Sbic,
    Sbis,
    // Bit ops
    Bset,
    Bclr,
    Bst,
    Bld,
    Sbi,
    Cbi,
    // IO & stack
    In,
    Out,
    Push,
    Pop,
    // Data memory load/store
    Lds,    // 32-bit
    Sts,    // 32-bit
    LdX,
    LdXInc,
    LdXDec,
    LdY,    // includes Y+q via imm
    LdYInc,
    LdYDec,
    LdZ,    // includes Z+q via imm
    LdZInc,
    LdZDec,
    StX,
    StXInc,
    StXDec,
    StY,    // includes Y+q via imm
    StYInc,
    StYDec,
    StZ,    // includes Z+q via imm
    StZInc,
    StZDec,
    // Program memory
    Lpm0,     // LPM (implies R0, Z)
    LpmRd,    // LPM Rd, Z
    LpmRdInc, // LPM Rd, Z+
    Elpm0,
    ElpmRd,
    ElpmRdInc,
    Spm,
    SpmInc,
    // System
    Sleep,
    Wdr,
    Break,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Insn {
    pub op: Op,
    pub rd: u8,
    pub rr: u8,
    pub is_32bit: u8,
    pub imm: u32,
}

impl Insn {
    pub const ILLEGAL: Self = Self { op: Op::Illegal, rd: 0, rr: 0, is_32bit: 0, imm: 0 };

    #[inline(always)]
    pub const fn new(op: Op, rd: u8, rr: u8, imm: u32) -> Self {
        Self { op, rd, rr, is_32bit: 0, imm }
    }

    #[inline(always)]
    pub const fn wide(op: Op, rd: u8, rr: u8, imm: u32) -> Self {
        Self { op, rd, rr, is_32bit: 1, imm }
    }
}
