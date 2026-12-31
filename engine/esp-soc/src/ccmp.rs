//! CCMP, the AES-128-CCM encryption of encrypted ESP-NOW, for the MACs that do it in hardware: the driver leaves a frame in
//! the clear between an 8-byte CCMP header and 8 bytes of room for the MIC, and finds a received one the same way.
//! The keys are in the MAC's key table: 25 slots of 40 bytes at offset 0x1400 on the classic ESP32, S3 and C3, each with
//! the peer's address, flags in the upper half of the second word (0xc06c for an ESP-NOW peer) and the 16 key bytes. Seen in
//! what Arduino-ESP32 3.3.5 writes there for an encrypted peer; `esp_now_del_peer` clears the slot. No silicon comparison.
use esp_periph::crypto::aes128_encrypt_block;

const KEY_TABLE: u32 = 0x1400;
const KEY_SLOTS: u32 = 25;
const KEY_SLOT_BYTES: u32 = 0x28;

/// The key for the peer `mac` in the table that `reg` reads.
fn slot_key(reg: impl Fn(u32) -> u32, mac: &[u8]) -> Option<[u8; 16]> {
    let (lo, hi) = (u32::from_le_bytes(mac[..4].try_into().unwrap()), u32::from(u16::from_le_bytes([mac[4], mac[5]])));
    let at = (0..KEY_SLOTS).map(|n| KEY_TABLE + n * KEY_SLOT_BYTES).find(|&at| reg(at) == lo && reg(at + 4) & 0xffff == hi && reg(at + 4) >> 16 != 0)?;
    let mut key = [0; 16];
    for (i, word) in key.chunks_mut(4).enumerate() { word.copy_from_slice(&reg(at + 8 + 4 * i as u32).to_le_bytes()); }
    Some(key)
}
/// A protected action frame, which carries encrypted ESP-NOW, with its header, MIC and at least one byte.
fn is_protected(frame: &[u8]) -> bool { frame.len() > 40 && frame[0] == 0xd0 && frame[1] & 0x40 != 0 }

/// Encrypts a frame (without FCS) that the driver left in the clear. Without a key it leaves as it is, and nobody can read it.
pub fn seal_from(reg: impl Fn(u32) -> u32, frame: &mut [u8]) {
    if !is_protected(frame) { return; }
    let (Some(key), Some(pn)) = (slot_key(reg, &frame[4..10]), ccmp_parse_pn(&frame[24..32])) else { return };
    let (aad, nonce, end) = (frame_aad(frame), ccmp_nonce(&frame[10..16], pn), frame.len() - 8);
    let (cipher, mic) = ccm_encrypt(&key, &nonce, &aad, &frame[32..end]);
    frame[32..end].copy_from_slice(&cipher);
    frame[end..].copy_from_slice(&mic);
}
/// Decrypts a received frame in place. False when it is protected and no key opens it.
pub fn open_into(reg: impl Fn(u32) -> u32, frame: &mut [u8]) -> bool {
    if !is_protected(frame) { return true; }
    let Some(key) = slot_key(reg, &frame[10..16]) else { return false };
    let Some((_, plain)) = open(&key, frame) else { return false };
    let end = frame.len() - 8;
    frame[32..end].copy_from_slice(&plain);
    true
}
/// The packet number and the clear body of a protected frame.
pub fn open(key: &[u8; 16], frame: &[u8]) -> Option<(u64, Vec<u8>)> {
    if !is_protected(frame) { return None; }
    let (pn, end) = (ccmp_parse_pn(&frame[24..32])?, frame.len() - 8);
    Some((pn, ccm_decrypt(key, &ccmp_nonce(&frame[10..16], pn), &frame_aad(frame), &frame[32..end], &frame[end..])?))
}
/// `body` as a protected frame behind the 24 bytes of `header`.
pub fn seal(key: &[u8; 16], header: &[u8], pn: u64, body: &[u8]) -> Vec<u8> {
    let (cipher, mic) = ccm_encrypt(key, &ccmp_nonce(&header[10..16], pn), &frame_aad(header), body);
    [header, &ccmp_header(pn), &cipher, &mic].concat()
}
/// The key of a peer: its local key, encrypted with the primary key that all boards share.
pub fn peer_key(primary: &[u8; 16], local: &[u8; 16]) -> [u8; 16] { aes128_encrypt_block(primary, local) }

fn frame_aad(f: &[u8]) -> [u8; 22] { ccmp_aad(u16::from_le_bytes([f[0], f[1]]), &f[4..10], &f[10..16], &f[16..22], u16::from_le_bytes([f[22], f[23]])) }

fn ccmp_header(pn: u64) -> [u8; 8] {
    [
        pn as u8,
        (pn >> 8) as u8,
        0,
        0x20,
        (pn >> 16) as u8,
        (pn >> 24) as u8,
        (pn >> 32) as u8,
        (pn >> 40) as u8,
    ]
}
fn ccmp_parse_pn(h: &[u8]) -> Option<u64> {
    if h.len() != 8 || h[2] != 0 || h[3] & 0x20 == 0 {
        return None;
    }
    Some(
        u64::from(h[0])
            | (u64::from(h[1]) << 8)
            | (u64::from(h[4]) << 16)
            | (u64::from(h[5]) << 24)
            | (u64::from(h[6]) << 32)
            | (u64::from(h[7]) << 40),
    )
}
/// IEEE 802.11-2020 12.5.3.3.3 AAD for non-QoS management frames (verified against ESP32
/// `libwpa_supplicant.a::ccmp_aad_nonce`).
fn ccmp_aad(fc: u16, a1: &[u8], a2: &[u8], a3: &[u8], sc: u16) -> [u8; 22] {
    let mut aad = [0u8; 22];
    let masked = (fc & 0xc7ff) | 0x4000;
    aad[0..2].copy_from_slice(&masked.to_le_bytes());
    aad[2..8].copy_from_slice(a1);
    aad[8..14].copy_from_slice(a2);
    aad[14..20].copy_from_slice(a3);
    aad[20] = (sc as u8) & 0x0f;
    aad
}
/// Nonce for ESP-NOW CCMP: `libwpa_supplicant.a::ccmp_decrypt` (with `espnow = 1` from
/// `ieee80211_decrypt_espnow_pkt`) overrides `nonce[0]` to `0x00` instead of 802.11 management `0x10`.
fn ccmp_nonce(a2: &[u8], pn: u64) -> [u8; 13] {
    [
        0x00,
        a2[0],
        a2[1],
        a2[2],
        a2[3],
        a2[4],
        a2[5],
        (pn >> 40) as u8,
        (pn >> 32) as u8,
        (pn >> 24) as u8,
        (pn >> 16) as u8,
        (pn >> 8) as u8,
        pn as u8,
    ]
}
fn ccm_mic(key: &[u8; 16], nonce: &[u8; 13], aad: &[u8; 22], plain: &[u8]) -> [u8; 8] {
    // M = 8, L = 2, Adata = 1 => flags = 0x40 | ((8-2)/2 << 3) | (2-1) = 0x59.
    let len = plain.len() as u16;
    let mut b = [0u8; 16];
    b[0] = 0x59;
    b[1..14].copy_from_slice(nonce);
    b[14..16].copy_from_slice(&len.to_be_bytes());
    let mut x = aes128_encrypt_block(key, &b);
    b[0..2].copy_from_slice(&(aad.len() as u16).to_be_bytes());
    b[2..16].copy_from_slice(&aad[..14]);
    for i in 0..16 { x[i] ^= b[i]; }
    x = aes128_encrypt_block(key, &x);
    b.fill(0);
    b[0..8].copy_from_slice(&aad[14..22]);
    for i in 0..16 { x[i] ^= b[i]; }
    x = aes128_encrypt_block(key, &x);
    for chunk in plain.chunks(16) {
        for (i, &byte) in chunk.iter().enumerate() { x[i] ^= byte; }
        x = aes128_encrypt_block(key, &x);
    }
    x[..8].try_into().unwrap()
}
fn ccm_ctr(key: &[u8; 16], nonce: &[u8; 13], data: &[u8], tag: &[u8; 8]) -> (Vec<u8>, [u8; 8]) {
    let mut a = [0u8; 16];
    a[0] = 0x01; // L - 1
    a[1..14].copy_from_slice(nonce);
    let s0 = aes128_encrypt_block(key, &a);
    let mut out_tag = [0u8; 8];
    for i in 0..8 { out_tag[i] = tag[i] ^ s0[i]; }
    let mut out = Vec::with_capacity(data.len());
    for (idx, chunk) in data.chunks(16).enumerate() {
        let ctr = (idx + 1) as u16;
        a[14..16].copy_from_slice(&ctr.to_be_bytes());
        let s = aes128_encrypt_block(key, &a);
        for (i, &byte) in chunk.iter().enumerate() { out.push(byte ^ s[i]); }
    }
    (out, out_tag)
}
fn ccm_encrypt(key: &[u8; 16], nonce: &[u8; 13], aad: &[u8; 22], plain: &[u8]) -> (Vec<u8>, [u8; 8]) {
    let t = ccm_mic(key, nonce, aad, plain);
    ccm_ctr(key, nonce, plain, &t)
}
fn ccm_decrypt(key: &[u8; 16], nonce: &[u8; 13], aad: &[u8; 22], cipher: &[u8], mic: &[u8]) -> Option<Vec<u8>> {
    if mic.len() != 8 { return None; }
    let mic: [u8; 8] = mic.try_into().unwrap();
    let (plain, _) = ccm_ctr(key, nonce, cipher, &mic);
    let (_, expected_mic) = ccm_ctr(key, nonce, &[], &ccm_mic(key, nonce, aad, &plain));
    (expected_mic == mic).then_some(plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_opens_only_with_its_own_key_and_unchanged() {
        let (key, wrong) = (*b"0123456789abcdef", *b"fedcba9876543210");
        let (src, dst) = ([0x18, 0xfe, 0x34, 0, 0, 1], [0x18, 0xfe, 0x34, 0, 0, 2]);
        let header = [&[0xd0, 0x40, 0, 0][..], &dst, &src, &[0xff; 6], &[0x10, 0]].concat();
        let frame = seal(&key, &header, 7, b"secret-hello");
        assert_eq!(open(&key, &frame), Some((7, b"secret-hello".to_vec())));
        assert!(open(&wrong, &frame).is_none());
        for at in [4, 24, 33, frame.len() - 1] { let mut bad = frame.clone(); bad[at] ^= 1; assert!(open(&key, &bad).is_none(), "byte {at}"); }

        // the way of a MAC with a key table: the same bytes on the air
        let table = |mac: [u8; 6], key: [u8; 16]| move |off: u32| match off.wrapping_sub(KEY_TABLE + 24 * KEY_SLOT_BYTES) {
            0 => u32::from_le_bytes(mac[..4].try_into().unwrap()),
            4 => 0xc06c_0000 | u32::from(u16::from_le_bytes([mac[4], mac[5]])),
            n @ 8..=20 => u32::from_le_bytes(key[n as usize - 8..][..4].try_into().unwrap()),
            _ => 0,
        };
        let mut sent = [&header[..], &ccmp_header(7), b"secret-hello", &[0; 8]].concat();
        seal_from(table(dst, key), &mut sent);
        assert_eq!(sent, frame);
        assert!(!open_into(table(src, wrong), &mut sent.clone()) && !open_into(table(dst, key), &mut sent.clone()));
        assert!(open_into(table(src, key), &mut sent));
        assert_eq!(&sent[32..44], b"secret-hello");
    }
}
