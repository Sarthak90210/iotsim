//! ESP8266 `eboot` OTA staging verification and command decoding.
//! Matches Arduino ESP8266 3.1.2 `bootloaders/eboot/eboot_command.c` and `tools/elf2bin.py`.
use super::{keep, Program};
use std::collections::HashMap;
use std::sync::Arc;

pub const EBOOT_MAGIC: u32 = 0xeb00_1000;
pub const EBOOT_MAGIC_MASK: u32 = 0xffff_f000;
pub const ACTION_COPY_RAW: u32 = 1;
/// `RTC_MEM` (`0x6000_1200`) starts at offset `0x200` within `keep.rtc`.
pub const CMD_OFFSET: usize = 0x200;
pub const CMD_LEN: usize = 128;
const CRC_SIZE_OFF: usize = 4096 + 16;
const CRC_VAL_OFF: usize = 4096 + 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EbootCommand {
    pub action: u32,
    pub args: [u32; 3],
}

/// MSB-first CRC32 (poly `0x04c11db7`, init `0xffffffff`, no final xor) used by `eboot` and `elf2bin.py`.
pub fn crc8266(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        for bit_mask in [0x80u8, 0x40, 0x20, 0x10, 0x08, 0x04, 0x02, 0x01] {
            let bit = ((crc & 0x8000_0000) != 0) ^ ((byte & bit_mask) != 0);
            crc <<= 1;
            if bit {
                crc ^= 0x04c1_1db7;
            }
        }
    }
    crc
}

/// Reads and clears `struct eboot_command` at `0x6000_1200` if magic and CRC32 match.
pub fn take_command(rtc: &mut [u8]) -> Option<EbootCommand> {
    if rtc.len() < CMD_OFFSET + CMD_LEN {
        return None;
    }
    let raw = &rtc[CMD_OFFSET..CMD_OFFSET + CMD_LEN];
    let word = |i: usize| u32::from_le_bytes(raw[i..i + 4].try_into().unwrap());
    let magic = word(0);
    let stored_crc = word(124);
    let calc_crc = crc8266(&raw[..124]);
    let ok = (magic & EBOOT_MAGIC_MASK) == EBOOT_MAGIC && stored_crc == calc_crc;
    if ok {
        let cmd = EbootCommand {
            action: word(4),
            args: [word(8), word(12), word(16)],
        };
        rtc[CMD_OFFSET..CMD_OFFSET + CMD_LEN].fill(0);
        Some(cmd)
    } else {
        None
    }
}

/// Checks an ESP8266 `.bin` image: eboot header + XOR checksum, app header + segment bounds,
/// and the `elf2bin.py` full-image CRC32 stored at offsets `4112`/`4116`.
pub fn verify_image(bin: &[u8]) -> bool {
    if bin.len() < CRC_VAL_OFF + 4 || bin[0] != 0xe9 || bin[0x1000] != 0xe9 {
        return false;
    }
    if !check_eboot_segments(bin, 0) || !check_app_segments(bin, 0x1000) {
        return false;
    }
    let hdr_size = u32::from_le_bytes(bin[CRC_SIZE_OFF..CRC_SIZE_OFF + 4].try_into().unwrap()) as usize;
    let hdr_crc = u32::from_le_bytes(bin[CRC_VAL_OFF..CRC_VAL_OFF + 4].try_into().unwrap());
    if hdr_size != bin.len() {
        return false;
    }
    let mut copy = bin.to_vec();
    copy[CRC_SIZE_OFF..CRC_VAL_OFF + 4].fill(0);
    crc8266(&copy) == hdr_crc
}

fn check_eboot_segments(bin: &[u8], off: usize) -> bool {
    let Some(nseg) = bin.get(off + 1).copied() else { return false; };
    if nseg == 0 || nseg > 16 {
        return false;
    }
    let mut p = off + 8;
    let mut ck = 0xefu8;
    for _ in 0..nseg {
        let Some(hdr) = bin.get(p..p + 8) else { return false; };
        let sz = u32::from_le_bytes(hdr[4..8].try_into().unwrap()) as usize;
        p += 8;
        let Some(end) = p.checked_add(sz) else { return false; };
        let Some(data) = bin.get(p..end) else { return false; };
        for &b in data {
            ck ^= b;
        }
        p += sz;
        if p > 0x1000 {
            return false;
        }
    }
    let mut rel = p - off + 1;
    while rel & 15 != 0 {
        rel += 1;
        p += 1;
    }
    bin.get(p).copied() == Some(ck)
}

fn check_app_segments(bin: &[u8], off: usize) -> bool {
    let Some(nseg) = bin.get(off + 1).copied() else { return false; };
    if nseg == 0 || nseg > 16 {
        return false;
    }
    let mut p = off + 8;
    for _ in 0..nseg {
        let Some(hdr) = bin.get(p..p + 8) else { return false; };
        let sz = u32::from_le_bytes(hdr[4..8].try_into().unwrap()) as usize;
        p += 8;
        let Some(end) = p.checked_add(sz) else { return false; };
        if end > bin.len() {
            return false;
        }
        p = end;
    }
    true
}

/// Deterministic 256-bit key for matching staged `.bin` images to compiled `Program`s (which carry ELF symbols).
pub fn image_key(bin: &[u8]) -> [u8; 32] {
    let mut h = [
        0x6a09_e667u64, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a,
    ];
    for (i, chunk) in bin.chunks(8).enumerate() {
        let mut w = [0u8; 8];
        w[..chunk.len()].copy_from_slice(chunk);
        let x = u64::from_le_bytes(w);
        for (j, slot) in h.iter_mut().enumerate() {
            *slot = (*slot ^ x.rotate_left(((i + j) * 13) as u32)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            *slot ^= *slot >> 29;
        }
    }
    let mut out = [0u8; 32];
    for (i, w) in h.iter().enumerate() {
        out[i * 8..i * 8 + 8].copy_from_slice(&w.to_le_bytes());
    }
    out
}

pub enum ApplyResult {
    None,
    Updated(Arc<Program>, Vec<u8>),
    Failed(&'static str),
}

pub fn apply_eboot(
    rtc: &mut [u8],
    flash: &keep::Flash,
    current_image: &[u8],
    registry: &HashMap<[u8; 32], Arc<Program>>,
) -> ApplyResult {
    let Some(cmd) = take_command(rtc) else { return ApplyResult::None; };
    if cmd.action != ACTION_COPY_RAW {
        return ApplyResult::None;
    }
    let [src, dst, size] = cmd.args;
    let total = keep::SECTORS * keep::SECTOR;
    if src & 0xfff != 0 || dst != 0 || size < 0x1020 || (src as usize).saturating_add(size as usize) > total {
        return ApplyResult::Failed("@cp:9\n");
    }
    let mut staged = vec![0u8; size as usize];
    if !flash.read(current_image, src as usize, &mut staged) {
        return ApplyResult::Failed("@cp:9\n");
    }
    if !verify_image(&staged) {
        return ApplyResult::Failed("@cp:9\n");
    }
    let key = image_key(&staged);
    let Some(prog) = registry.get(&key).cloned() else {
        return ApplyResult::Failed("@cp:9\n");
    };
    ApplyResult::Updated(prog, staged)
}

/// RFC 1321 MD5 for the ESP8266 boot ROM calls `MD5Init` / `MD5Update` / `MD5Final` used by
/// `Updater.cpp` (`md5_context_t`: `state[4]`, `count[2]` in bits, `buffer[64]`, 88 bytes total).
pub const MD5_CTX_LEN: usize = 88;
const MD5_S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

fn md5_compress(state: &mut [u32; 4], block: &[u8]) {
    let mut m = [0u32; 16];
    for (i, c) in block[..64].chunks_exact(4).enumerate() {
        m[i] = u32::from_le_bytes(c.try_into().unwrap());
    }
    let [mut a, mut b, mut c, mut d] = *state;
    for i in 0..64 {
        let (f, g) = match i {
            0..=15 => ((b & c) | (!b & d), i),
            16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
            32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
            _ => (c ^ (b | !d), (7 * i) % 16),
        };
        let tmp = d;
        d = c;
        c = b;
        b = b.wrapping_add(
            a.wrapping_add(f).wrapping_add(MD5_K[i]).wrapping_add(m[g]).rotate_left(MD5_S[i]),
        );
        a = tmp;
    }
    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
}

pub fn md5_init(ctx: &mut [u8]) {
    ctx[..MD5_CTX_LEN].fill(0);
    for (i, w) in [0x6745_2301u32, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476].iter().enumerate() {
        ctx[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
}

pub fn md5_update(ctx: &mut [u8], data: &[u8]) {
    let mut state = [0u32; 4];
    for i in 0..4 {
        state[i] = u32::from_le_bytes(ctx[i * 4..i * 4 + 4].try_into().unwrap());
    }
    let lo = u32::from_le_bytes(ctx[16..20].try_into().unwrap());
    let hi = u32::from_le_bytes(ctx[20..24].try_into().unwrap());
    let mut bits = u64::from(lo) | (u64::from(hi) << 32);
    let mut idx = ((bits >> 3) & 63) as usize;
    bits = bits.wrapping_add((data.len() as u64) << 3);
    for &byte in data {
        ctx[24 + idx] = byte;
        idx += 1;
        if idx == 64 {
            md5_compress(&mut state, &ctx[24..88]);
            idx = 0;
        }
    }
    for i in 0..4 {
        ctx[i * 4..i * 4 + 4].copy_from_slice(&state[i].to_le_bytes());
    }
    ctx[16..20].copy_from_slice(&(bits as u32).to_le_bytes());
    ctx[20..24].copy_from_slice(&((bits >> 32) as u32).to_le_bytes());
}

pub fn md5_final(ctx: &mut [u8]) -> [u8; 16] {
    let bits_lo = u32::from_le_bytes(ctx[16..20].try_into().unwrap());
    let bits_hi = u32::from_le_bytes(ctx[20..24].try_into().unwrap());
    let idx = ((bits_lo >> 3) & 63) as usize;
    let pad_len = if idx < 56 { 56 - idx } else { 120 - idx };
    let mut pad = vec![0u8; pad_len + 8];
    pad[0] = 0x80;
    pad[pad_len..pad_len + 4].copy_from_slice(&bits_lo.to_le_bytes());
    pad[pad_len + 4..pad_len + 8].copy_from_slice(&bits_hi.to_le_bytes());
    md5_update(ctx, &pad);
    let mut out = [0u8; 16];
    out.copy_from_slice(&ctx[..16]);
    ctx[..MD5_CTX_LEN].fill(0);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn md5_matches_rfc1321_vectors() {
        let digest = |msg: &[u8]| {
            let mut ctx = [0u8; MD5_CTX_LEN];
            md5_init(&mut ctx);
            md5_update(&mut ctx, msg);
            let d = md5_final(&mut ctx);
            d.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        assert_eq!(digest(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(digest(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(digest(b"message digest"), "f96b697d7cb7938d525a2f31aaf161d0");
    }
    #[test]
    fn eboot_command_crc_round_trip_and_rejection() {
        let mut rtc = vec![0u8; keep::RTC];
        assert!(take_command(&mut rtc).is_none());
        let mut cmd = [0u8; CMD_LEN];
        cmd[0..4].copy_from_slice(&EBOOT_MAGIC.to_le_bytes());
        cmd[4..8].copy_from_slice(&ACTION_COPY_RAW.to_le_bytes());
        cmd[8..12].copy_from_slice(&0x100000u32.to_le_bytes());
        cmd[12..16].copy_from_slice(&0u32.to_le_bytes());
        cmd[16..20].copy_from_slice(&0x2000u32.to_le_bytes());
        let crc = crc8266(&cmd[..124]);
        cmd[124..128].copy_from_slice(&crc.to_le_bytes());
        rtc[CMD_OFFSET..CMD_OFFSET + CMD_LEN].copy_from_slice(&cmd);
        let got = take_command(&mut rtc).unwrap();
        assert_eq!(got, EbootCommand { action: ACTION_COPY_RAW, args: [0x100000, 0, 0x2000] });
        assert!(take_command(&mut rtc).is_none(), "cleared after read");
        cmd[8] ^= 1;
        rtc[CMD_OFFSET..CMD_OFFSET + CMD_LEN].copy_from_slice(&cmd);
        assert!(take_command(&mut rtc).is_none(), "bad CRC refused");
    }
}
