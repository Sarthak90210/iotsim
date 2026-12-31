//! Single-pass decoder for AVRe (ATmega328P) and AVRe+ (ATmega2560) flash words.
use crate::op::{Insn, Op};
use crate::spec::ChipSpec;

#[inline]
fn rd5(w: u16) -> u8 { ((w >> 4) & 0x1F) as u8 }

#[inline]
fn rr5(w: u16) -> u8 { (((w >> 5) & 0x10) | (w & 0x0F)) as u8 }

#[inline]
fn rd4(w: u16) -> u8 { (16 + ((w >> 4) & 0x0F)) as u8 }

#[inline]
fn k8(w: u16) -> u32 { (((w >> 4) & 0xF0) | (w & 0x0F)) as u32 }

#[inline]
fn k6(w: u16) -> u32 { (((w >> 2) & 0x30) | (w & 0x0F)) as u32 }

#[inline]
fn io6(w: u16) -> u32 { (((w >> 5) & 0x30) | (w & 0x0F)) as u32 }

#[inline]
fn disp6(w: u16) -> u32 {
    (((w & 0x2000) >> 8) | ((w & 0x0C00) >> 7) | (w & 0x0007)) as u32
}

/// Sign-extend `bits`-wide value and compute wrapped absolute word destination.
#[inline]
fn rel_target(pc: usize, val: u32, bits: u32, flash_mask: u32) -> u32 {
    let shift = 32 - bits;
    let off = ((val << shift) as i32) >> shift;
    ((pc as i32).wrapping_add(1).wrapping_add(off) as u32) & flash_mask
}

pub fn decode_word(w1: u16, w2: u16, pc: usize, spec: &ChipSpec) -> Insn {
    let flash_mask = spec.flash_words() as u32 - 1;
    if w1 == 0x0000 {
        return Insn::new(Op::Nop, 0, 0, 0);
    }
    match w1 >> 12 {
        0x0 => match w1 >> 8 {
            0x01 => Insn::new(Op::Movw, ((w1 >> 4) & 0x0F) as u8 * 2, (w1 & 0x0F) as u8 * 2, 0),
            0x02 => Insn::new(Op::Muls, rd4(w1), 16 + (w1 & 0x0F) as u8, 0),
            0x03 => {
                let rd = 16 + ((w1 >> 4) & 0x07) as u8;
                let rr = 16 + (w1 & 0x07) as u8;
                let op = match ((w1 >> 7) & 1, (w1 >> 3) & 1) {
                    (0, 0) => Op::Mulsu,
                    (0, 1) => Op::Fmul,
                    (1, 0) => Op::Fmuls,
                    _ => Op::Fmulsu,
                };
                Insn::new(op, rd, rr, 0)
            }
            0x04..=0x07 => Insn::new(Op::Cpc, rd5(w1), rr5(w1), 0),
            0x08..=0x0B => Insn::new(Op::Sbc, rd5(w1), rr5(w1), 0),
            0x0C..=0x0F => Insn::new(Op::Add, rd5(w1), rr5(w1), 0),
            _ => Insn::ILLEGAL,
        },
        0x1 => match (w1 >> 10) & 3 {
            0 => Insn::new(Op::Cpse, rd5(w1), rr5(w1), 0),
            1 => Insn::new(Op::Cp, rd5(w1), rr5(w1), 0),
            2 => Insn::new(Op::Sub, rd5(w1), rr5(w1), 0),
            _ => Insn::new(Op::Adc, rd5(w1), rr5(w1), 0),
        },
        0x2 => match (w1 >> 10) & 3 {
            0 => Insn::new(Op::And, rd5(w1), rr5(w1), 0),
            1 => Insn::new(Op::Eor, rd5(w1), rr5(w1), 0),
            2 => Insn::new(Op::Or, rd5(w1), rr5(w1), 0),
            _ => Insn::new(Op::Mov, rd5(w1), rr5(w1), 0),
        },
        0x3 => Insn::new(Op::Cpi, rd4(w1), 0, k8(w1)),
        0x4 => Insn::new(Op::Sbci, rd4(w1), 0, k8(w1)),
        0x5 => Insn::new(Op::Subi, rd4(w1), 0, k8(w1)),
        0x6 => Insn::new(Op::Ori, rd4(w1), 0, k8(w1)),
        0x7 => Insn::new(Op::Andi, rd4(w1), 0, k8(w1)),
        0x8 | 0xA => {
            let is_store = (w1 & 0x0200) != 0;
            let is_y = (w1 & 0x0008) != 0;
            let op = match (is_store, is_y) {
                (false, true) => Op::LdY,
                (false, false) => Op::LdZ,
                (true, true) => Op::StY,
                (true, false) => Op::StZ,
            };
            Insn::new(op, rd5(w1), 0, disp6(w1))
        }
        0x9 => match (w1 >> 9) & 0x07 {
            0 => {
                // LDS, LD, LPM, ELPM, POP
                let rd = rd5(w1);
                match w1 & 0x000F {
                    0x0 => Insn::wide(Op::Lds, rd, 0, w2 as u32),
                    0x1 => Insn::new(Op::LdZInc, rd, 0, 0),
                    0x2 => Insn::new(Op::LdZDec, rd, 0, 0),
                    0x4 => Insn::new(Op::LpmRd, rd, 0, 0),
                    0x5 => Insn::new(Op::LpmRdInc, rd, 0, 0),
                    0x6 if spec.has_rampz => Insn::new(Op::ElpmRd, rd, 0, 0),
                    0x7 if spec.has_rampz => Insn::new(Op::ElpmRdInc, rd, 0, 0),
                    0x9 => Insn::new(Op::LdYInc, rd, 0, 0),
                    0xA => Insn::new(Op::LdYDec, rd, 0, 0),
                    0xC => Insn::new(Op::LdX, rd, 0, 0),
                    0xD => Insn::new(Op::LdXInc, rd, 0, 0),
                    0xE => Insn::new(Op::LdXDec, rd, 0, 0),
                    0xF => Insn::new(Op::Pop, rd, 0, 0),
                    _ => Insn::ILLEGAL,
                }
            }
            1 => {
                // STS, ST, PUSH
                let rd = rd5(w1);
                match w1 & 0x000F {
                    0x0 => Insn::wide(Op::Sts, rd, 0, w2 as u32),
                    0x1 => Insn::new(Op::StZInc, rd, 0, 0),
                    0x2 => Insn::new(Op::StZDec, rd, 0, 0),
                    0x9 => Insn::new(Op::StYInc, rd, 0, 0),
                    0xA => Insn::new(Op::StYDec, rd, 0, 0),
                    0xC => Insn::new(Op::StX, rd, 0, 0),
                    0xD => Insn::new(Op::StXInc, rd, 0, 0),
                    0xE => Insn::new(Op::StXDec, rd, 0, 0),
                    0xF => Insn::new(Op::Push, rd, 0, 0),
                    _ => Insn::ILLEGAL,
                }
            }
            2 => {
                let rd = rd5(w1);
                match w1 & 0x000F {
                    0x0 => Insn::new(Op::Com, rd, 0, 0),
                    0x1 => Insn::new(Op::Neg, rd, 0, 0),
                    0x2 => Insn::new(Op::Swap, rd, 0, 0),
                    0x3 => Insn::new(Op::Inc, rd, 0, 0),
                    0x5 => Insn::new(Op::Asr, rd, 0, 0),
                    0x6 => Insn::new(Op::Lsr, rd, 0, 0),
                    0x7 => Insn::new(Op::Ror, rd, 0, 0),
                    0x8 => match w1 {
                        w if w & 0xFF8F == 0x9408 => Insn::new(Op::Bset, ((w >> 4) & 7) as u8, 0, 0),
                        w if w & 0xFF8F == 0x9488 => Insn::new(Op::Bclr, ((w >> 4) & 7) as u8, 0, 0),
                        0x9508 => Insn::new(Op::Ret, 0, 0, 0),
                        0x9518 => Insn::new(Op::Reti, 0, 0, 0),
                        0x9588 => Insn::new(Op::Sleep, 0, 0, 0),
                        0x9598 => Insn::new(Op::Break, 0, 0, 0),
                        0x95A8 => Insn::new(Op::Wdr, 0, 0, 0),
                        0x95C8 => Insn::new(Op::Lpm0, 0, 0, 0),
                        0x95D8 if spec.has_rampz => Insn::new(Op::Elpm0, 0, 0, 0),
                        0x95E8 => Insn::new(Op::Spm, 0, 0, 0),
                        0x95F8 => Insn::new(Op::SpmInc, 0, 0, 0),
                        _ => Insn::ILLEGAL,
                    },
                    0x9 => match w1 {
                        0x9409 => Insn::new(Op::Ijmp, 0, 0, 0),
                        0x9419 if spec.has_eind => Insn::new(Op::Eijmp, 0, 0, 0),
                        0x9509 => Insn::new(Op::Icall, 0, 0, 0),
                        0x9519 if spec.has_eind => Insn::new(Op::Eicall, 0, 0, 0),
                        _ => Insn::ILLEGAL,
                    },
                    0xA => Insn::new(Op::Dec, rd, 0, 0),
                    0xC | 0xD => {
                        let target = (((w1 as u32) & 0x01F0) << 13)
                            | (((w1 as u32) & 0x0001) << 16)
                            | (w2 as u32);
                        Insn::wide(Op::Jmp, 0, 0, target)
                    }
                    0xE | 0xF => {
                        let target = (((w1 as u32) & 0x01F0) << 13)
                            | (((w1 as u32) & 0x0001) << 16)
                            | (w2 as u32);
                        Insn::wide(Op::Call, 0, 0, target)
                    }
                    _ => Insn::ILLEGAL,
                }
            }
            3 => {
                let rd = 24 + ((w1 >> 4) & 3) as u8 * 2;
                let op = if (w1 & 0x0100) != 0 { Op::Sbiw } else { Op::Adiw };
                Insn::new(op, rd, 0, k6(w1))
            }
            4 => {
                if (w1 & 0x0100) != 0 {
                    Insn::new(Op::Sbic, ((w1 >> 3) & 0x1F) as u8, (w1 & 7) as u8, 0)
                } else {
                    Insn::new(Op::Cbi, ((w1 >> 3) & 0x1F) as u8, (w1 & 7) as u8, 0)
                }
            }
            5 => {
                if (w1 & 0x0100) != 0 {
                    Insn::new(Op::Sbis, ((w1 >> 3) & 0x1F) as u8, (w1 & 7) as u8, 0)
                } else {
                    Insn::new(Op::Sbi, ((w1 >> 3) & 0x1F) as u8, (w1 & 7) as u8, 0)
                }
            }
            6 | 7 => Insn::new(Op::Mul, rd5(w1), rr5(w1), 0),
            _ => unreachable!(),
        },
        0xB => {
            if (w1 & 0x0800) != 0 {
                Insn::new(Op::Out, rd5(w1), 0, io6(w1))
            } else {
                Insn::new(Op::In, rd5(w1), 0, io6(w1))
            }
        }
        0xC => Insn::new(Op::Rjmp, 0, 0, rel_target(pc, (w1 & 0x0FFF) as u32, 12, flash_mask)),
        0xD => Insn::new(Op::Rcall, 0, 0, rel_target(pc, (w1 & 0x0FFF) as u32, 12, flash_mask)),
        0xE => Insn::new(Op::Ldi, rd4(w1), 0, k8(w1)),
        0xF => match (w1 >> 9) & 0x07 {
            0 | 1 => Insn::new(Op::Brbs, (w1 & 7) as u8, 0, rel_target(pc, ((w1 >> 3) & 0x7F) as u32, 7, flash_mask)),
            2 | 3 => Insn::new(Op::Brbc, (w1 & 7) as u8, 0, rel_target(pc, ((w1 >> 3) & 0x7F) as u32, 7, flash_mask)),
            4 => if (w1 & 8) == 0 { Insn::new(Op::Bld, rd5(w1), (w1 & 7) as u8, 0) } else { Insn::ILLEGAL },
            5 => if (w1 & 8) == 0 { Insn::new(Op::Bst, rd5(w1), (w1 & 7) as u8, 0) } else { Insn::ILLEGAL },
            6 => if (w1 & 8) == 0 { Insn::new(Op::Sbrc, rd5(w1), (w1 & 7) as u8, 0) } else { Insn::ILLEGAL },
            _ => if (w1 & 8) == 0 { Insn::new(Op::Sbrs, rd5(w1), (w1 & 7) as u8, 0) } else { Insn::ILLEGAL },
        },
        _ => Insn::ILLEGAL,
    }
}

pub fn decode_flash_range(flash: &[u8], out: &mut [Insn], spec: &ChipSpec, start_word: usize, end_word: usize) {
    let words = spec.flash_words();
    let end = end_word.min(words);
    for i in start_word.min(end)..end {
        let b = i * 2;
        let w1 = u16::from_le_bytes([flash[b], flash[b + 1]]);
        let w2 = if i + 1 < words {
            u16::from_le_bytes([flash[b + 2], flash[b + 3]])
        } else {
            0
        };
        out[i] = decode_word(w1, w2, i, spec);
    }
}
