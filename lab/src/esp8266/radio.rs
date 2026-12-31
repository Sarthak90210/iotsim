//! ESP8266 NONOS ESP-NOW API. `station` handles joining a router. Plain frames have a single element;
//! encrypted ESP-NOW uses the CCMP of `esp_soc::ccmp`, which the ESP32 boards use too.
//! No OS network sockets or host Wi-Fi interface are involved.
use super::{peripherals::Event, Machine, US};
use crate::world::airtime_us;
use esp_soc::ccmp;
use std::collections::BTreeMap;

pub(super) const HOOKS: &[&str] = &[
    "wifi_get_macaddr",
    "wifi_set_macaddr",
    "wifi_set_channel",
    "wifi_get_channel",
    "esp_now_init",
    "esp_now_deinit",
    "esp_now_set_self_role",
    "esp_now_get_self_role",
    "esp_now_register_send_cb",
    "esp_now_register_recv_cb",
    "esp_now_unregister_send_cb",
    "esp_now_unregister_recv_cb",
    "esp_now_add_peer",
    "esp_now_del_peer",
    "esp_now_is_peer_exist",
    "esp_now_send",
    "esp_now_get_cnt_info",
    "esp_now_set_peer_channel",
    "esp_now_get_peer_channel",
    "esp_now_set_peer_role",
    "esp_now_get_peer_role",
    "esp_now_set_kok",
    "esp_now_set_peer_key",
    "esp_now_get_peer_key",
];

type Mac = [u8; 6];
const BCAST: Mac = [0xff; 6];
const FAIL: u32 = u32::MAX;
const MAX_PEERS: usize = 20;
const MAX_ENCRYPT_PEERS: usize = 6;
/// The primary key of a sketch that sets none: the squares, in the libespnow of both chip families.
const DEFAULT_KOK: [u8; 16] = [0, 1, 4, 9, 16, 25, 36, 49, 64, 81, 100, 121, 144, 169, 196, 225];
pub(crate) struct Packet {
    pub at: u64,
    pub bytes: Vec<u8>,
    pub channel: u8,
}
#[derive(Clone, Copy)]
struct Peer {
    role: u8,
    channel: u8,
    key: Option<[u8; 16]>,
    rx_pn: Option<u64>,
    tx_pn: u64,
}
#[derive(Default)]
pub(super) struct Radio {
    pub mac: Mac,
    pub recv_cb: u32,
    pub sent_cb: u32,
    pub channel: u8,
    pub out: Vec<Packet>,
    /// Non-ESP-NOW 802.11 frames (SoftAP and peer-AP station traffic), without FCS.
    pub air_out: Vec<Packet>,
    pub received: u64,
    pub rssi: Option<i8>,
    pub mode: u8,
    pub sleep: u8,
    enabled: bool,
    role: u8,
    seq: u16,
    free_at: u64,
    kok: Option<[u8; 16]>,
    peers: BTreeMap<Mac, Peer>,
}

impl Radio {
    pub fn new(mac: Mac) -> Self {
        Self {
            mac,
            channel: 1,
            ..Default::default()
        }
    }
    pub fn on(&self) -> bool {
        self.enabled && self.mode != 0
    }
    pub fn softap_mac(&self) -> Mac {
        let mut addr = self.mac;
        addr[0] |= 2;
        addr
    }
    pub fn air_enqueue(&mut self, t: u64, channel: u8, bytes: Vec<u8>) {
        if self.air_out.len() >= 256 {
            self.air_out.remove(0);
        }
        let i = self.air_out.partition_point(|p| p.at <= t);
        self.air_out.insert(i, Packet { at: t, bytes, channel });
    }
    fn clear(&mut self) {
        self.out.clear();
        self.peers.clear();
        self.kok = None;
        self.enabled = false;
        self.recv_cb = 0;
        self.sent_cb = 0;
        self.free_at = 0;
    }
    fn encrypted_count(&self) -> usize {
        self.peers.values().filter(|p| p.key.is_some()).count()
    }
    fn enqueue(&mut self, t: u64, dest: Mac, data: &[u8]) {
        self.seq = self.seq.wrapping_add(1);
        let sc = (self.seq << 4).to_le_bytes();
        let mut body = Vec::with_capacity(15 + data.len());
        body.extend([127, 0x18, 0xfe, 0x34]);
        let nonce = (t as u32).rotate_left(7)
            ^ u32::from(self.seq)
            ^ u32::from_be_bytes([0, self.mac[3], self.mac[4], self.mac[5]]);
        body.extend(nonce.to_le_bytes());
        body.extend([221, (5 + data.len()) as u8, 0x18, 0xfe, 0x34, 4, 1]);
        body.extend(data);
        let kok = self.kok.unwrap_or(DEFAULT_KOK);
        let peer_key = self.peers.get_mut(&dest).and_then(|p| {
            let k = p.key?;
            p.tx_pn = p.tx_pn.wrapping_add(1);
            Some((ccmp::peer_key(&kok, &k), p.tx_pn))
        });
        let mut frame = Vec::with_capacity(40 + body.len());
        if let Some((key, pn)) = peer_key {
            frame.extend([0xd0, 0x40, 0, 0]);
            frame.extend(dest);
            frame.extend(self.mac);
            frame.extend(BCAST);
            frame.extend(sc);
            frame = ccmp::seal(&key, &frame, pn, &body);
        } else {
            frame.extend([0xd0, 0, 0, 0]);
            frame.extend(dest);
            frame.extend(self.mac);
            frame.extend(BCAST);
            frame.extend(sc);
            frame.extend(body);
        }
        let at = self.free_at.max(t);
        self.free_at = at + (airtime_us(frame.len()) + 10 + airtime_us(10)) * US;
        self.out.push(Packet {
            at,
            bytes: frame,
            channel: self.channel,
        });
    }
}

fn body_payload(body: &[u8]) -> Option<&[u8]> {
    if body.len() < 15
        || body[..4] != [127, 0x18, 0xfe, 0x34]
        || body[8] != 221
        || body[10..14] != [0x18, 0xfe, 0x34, 4]
        || !matches!(body[14], 1 | 2)
    {
        return None;
    }
    let len = body[9].checked_sub(5)? as usize;
    if !(1..=250).contains(&len) || body.len() != 15 + len {
        return None;
    }
    Some(&body[15..])
}

/// The ESP32 Wi-Fi engine exchanges peer frames without their trailing FCS.
/// Accept both v1 and a single compatible v2 element. Never accept protected
/// frames, fragments or truncated content as plain ESP-NOW data.
fn payload(frame: &[u8]) -> Option<&[u8]> {
    if frame.len() < 39 || frame[0] != 0xd0 || frame[1] & 0x47 != 0 || frame[22] & 0x0f != 0 {
        return None;
    }
    body_payload(&frame[24..])
}

impl Machine {
    pub(super) fn receive(&mut self, at: u64, frame: &[u8], rssi: i8) -> bool {
        if frame.len() < 24 || frame[0] != 0xd0 || frame[1] & 0x07 != 0 || frame[22] & 0x0f != 0 {
            return false;
        }
        let addressed = frame[4..10] == self.radio.mac;
        if !addressed && frame[4..10] != BCAST {
            return false;
        }
        let src: Mac = frame[10..16].try_into().unwrap();
        let data = if frame[1] & 0x40 != 0 {
            // Encrypted ESP-NOW is unicast-only and must decrypt cleanly with a strictly newer PN.
            // The receiver acknowledges by the address alone, so the sender of an unreadable frame still counts it as sent.
            if !addressed { return false; }
            let Some(peer) = self.radio.peers.get(&src) else { return true; };
            let Some(key) = peer.key else { return true; };
            let key = ccmp::peer_key(&self.radio.kok.unwrap_or(DEFAULT_KOK), &key);
            let Some((pn, plain)) = ccmp::open(&key, frame) else { return true; };
            if peer.rx_pn.is_some_and(|prev| pn <= prev) { return true; }
            let Some(body) = body_payload(&plain) else { return true; };
            if let Some(peer) = self.radio.peers.get_mut(&src) {
                peer.rx_pn = Some(pn);
            }
            body.to_vec()
        } else {
            // Refuse plaintext frames claiming to come from a peer configured with an LMK.
            if addressed && self.radio.peers.get(&src).is_some_and(|p| p.key.is_some()) {
                return true;
            }
            let Some(body) = payload(frame) else { return addressed; };
            body.to_vec()
        };
        self.radio.rssi = Some(rssi);
        self.radio.received += 1;
        if self.radio.recv_cb != 0 {
            self.callbacks.push(at, Event::Received(src, data));
        }
        addressed
    }
    pub(super) fn radio_call(&mut self, name: &str, t: u64) -> Result<u32, String> {
        let [a, b, c, d, e] = [2, 3, 4, 5, 6].map(|r| self.cpu.get_ar(r));
        let r = &mut self.radio;
        let m = &mut self.mem;
        let mac = |ptr| -> Result<Mac, String> {
            Ok(m.data(ptr, 6)
                .map_err(|_| "Invalid ESP-NOW MAC address buffer.")?
                .try_into()
                .unwrap())
        };
        let key16 = |ptr| -> Result<[u8; 16], String> {
            Ok(m.data(ptr, 16)
                .map_err(|_| "Invalid ESP-NOW key buffer.")?
                .try_into()
                .unwrap())
        };
        Ok(match name {
            "wifi_get_macaddr" => {
                if a > 1 { return Ok(0); }
                let addr = if a == 1 { r.softap_mac() } else { r.mac };
                m.data_mut(b, 6).map_err(|_| "Invalid MAC address output.")?.copy_from_slice(&addr);
                1
            }
            "wifi_set_macaddr" => {
                let address = mac(b)?;
                if a != 0 || address[0] & 1 != 0 || address == [0; 6] { return Ok(0); }
                r.mac = address;
                1
            }
            "wifi_set_channel" => {
                if !(1..=14).contains(&a) || self.station.associated() { return Ok(0); }
                self.radio.channel = a as u8;
                self.station.set_softap_channel(a as u8);
                1
            }
            "wifi_get_channel" => r.channel as u32,
            "esp_now_init" => {
                if r.mode == 0 { return Ok(FAIL); }
                r.enabled = true;
                0
            }
            "esp_now_deinit" => {
                r.clear();
                self.callbacks.queue_radio_clear();
                0
            }
            _ if !r.on() => FAIL,
            "esp_now_set_self_role" if a <= 3 => { r.role = a as u8; 0 }
            "esp_now_get_self_role" => r.role as u32,
            "esp_now_register_send_cb" => { r.sent_cb = a; 0 }
            "esp_now_register_recv_cb" => { r.recv_cb = a; 0 }
            "esp_now_unregister_send_cb" => { r.sent_cb = 0; 0 }
            "esp_now_unregister_recv_cb" => { r.recv_cb = 0; 0 }
            "esp_now_set_kok" => {
                if a == 0 || b != 16 { return Ok(FAIL); }
                r.kok = Some(key16(a)?);
                0
            }
            "esp_now_add_peer" => {
                if a == 0 || b > 3 || c > 14 || r.peers.len() >= MAX_PEERS { return Ok(FAIL); }
                let addr = mac(a)?;
                if addr == [0; 6] || r.peers.contains_key(&addr) { return Ok(FAIL); }
                let key = if d == 0 {
                    if e != 0 { return Ok(FAIL); }
                    None
                } else {
                    if e != 16 || addr[0] & 1 != 0 || r.encrypted_count() >= MAX_ENCRYPT_PEERS {
                        return Ok(FAIL);
                    }
                    Some(key16(d)?)
                };
                r.peers.insert(addr, Peer { role: b as u8, channel: c as u8, key, rx_pn: None, tx_pn: 0 });
                0
            }
            "esp_now_del_peer" => if r.peers.remove(&mac(a)?).is_some() { 0 } else { FAIL },
            "esp_now_is_peer_exist" => u32::from(r.peers.contains_key(&mac(a)?)),
            "esp_now_set_peer_channel" | "esp_now_set_peer_role" => {
                let Some(peer) = r.peers.get_mut(&mac(a)?) else { return Ok(FAIL); };
                if name.ends_with("channel") && b <= 14 { peer.channel = b as u8; }
                else if name.ends_with("role") && b <= 3 { peer.role = b as u8; }
                else { return Ok(FAIL); }
                0
            }
            "esp_now_get_peer_channel" => r.peers.get(&mac(a)?).map_or(FAIL, |p| p.channel as u32),
            "esp_now_get_peer_role" => r.peers.get(&mac(a)?).map_or(FAIL, |p| p.role as u32),
            "esp_now_set_peer_key" => {
                if a == 0 { return Ok(FAIL); }
                let addr = mac(a)?;
                if !r.peers.contains_key(&addr) { return Ok(FAIL); }
                if b == 0 {
                    if c != 0 { return Ok(FAIL); }
                    let p = r.peers.get_mut(&addr).unwrap();
                    p.key = None;
                    p.rx_pn = None;
                    return Ok(0);
                }
                if c != 16 || addr[0] & 1 != 0 { return Ok(FAIL); }
                let already = r.peers[&addr].key.is_some();
                if !already && r.encrypted_count() >= MAX_ENCRYPT_PEERS { return Ok(FAIL); }
                let k = key16(b)?;
                let p = r.peers.get_mut(&addr).unwrap();
                p.key = Some(k);
                p.rx_pn = None;
                0
            }
            "esp_now_get_peer_key" => {
                if a == 0 || b == 0 || c == 0 { return Ok(FAIL); }
                let Some(peer) = r.peers.get(&mac(a)?) else { return Ok(FAIL); };
                if let Some(k) = peer.key {
                    m.data_mut(b, 16).map_err(|_| "Invalid ESP-NOW key buffer.")?.copy_from_slice(&k);
                    m.data_mut(c, 1).map_err(|_| "Invalid ESP-NOW key length pointer.")?[0] = 16;
                    0
                } else {
                    m.data_mut(c, 1).map_err(|_| "Invalid ESP-NOW key length pointer.")?[0] = 0;
                    FAIL
                }
            }
            "esp_now_get_cnt_info" => {
                m.data_mut(a, 1).map_err(|_| "Invalid peer count pointer.")?[0] = r.peers.len() as u8;
                m.data_mut(b, 1).map_err(|_| "Invalid encrypted count pointer.")?[0] = r.encrypted_count() as u8;
                0
            }
            "esp_now_send" => {
                if !(1..=250).contains(&c) || b == 0 || r.free_at > t + 50_000 * US { return Ok(FAIL); }
                let targets = if a == 0 { r.peers.keys().copied().collect::<Vec<_>>() } else { vec![mac(a)?] };
                if targets.is_empty() || r.out.len() + targets.len() > 32 { return Ok(FAIL); }
                if targets.iter().any(|addr| !r.peers.get(addr).is_some_and(|p| p.channel == 0 || p.channel == r.channel)) {
                    return Ok(FAIL);
                }
                let body = m.data(b, c as usize).map_err(|_| "Invalid ESP-NOW payload buffer.")?;
                for addr in targets { r.enqueue(t, addr, body); }
                0
            }
            _ => FAIL,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_one_complete_peer_element_and_rejects_incomplete_frames() {
        let mut radio = Radio::new([0x18, 0xfe, 0x34, 0, 0, 1]);
        let body = [0xab; 250];
        radio.enqueue(0, BCAST, &body);
        let frame = &radio.out[0].bytes;
        assert_eq!(payload(frame), Some(body.as_slice()));
        for len in 0..frame.len() {
            assert!(payload(&frame[..len]).is_none());
        }
        for (index, mask) in [
            (0, 1),
            (1, 4),
            (1, 64),
            (22, 1),
            (24, 1),
            (32, 1),
            (34, 1),
            (38, 16),
        ] {
            let mut altered = frame.clone();
            altered[index] ^= mask;
            assert!(payload(&altered).is_none());
        }
        let mut version2 = frame.clone();
        version2[38] = 2;
        assert_eq!(payload(&version2), Some(body.as_slice()));
    }

    #[test]
    fn an_encrypted_frame_opens_with_the_shared_keys() {
        let (src, dst) = ([0x18, 0xfe, 0x34, 0, 0, 1], [0x18, 0xfe, 0x34, 0, 0, 2]);
        let mut tx = Radio::new(src);
        tx.kok = Some(*b"PPPPQQQQRRRRSSSS");
        tx.peers.insert(dst, Peer { role: 3, channel: 1, key: Some(*b"LLLLMMMMKKKK1234"), rx_pn: None, tx_pn: 0 });
        tx.enqueue(100, dst, b"secret-hello");
        let frame = &tx.out[0].bytes;
        assert_eq!(frame[0..2], [0xd0, 0x40]);
        assert!(payload(frame).is_none(), "encrypted frame must not parse as plaintext");
        // the key that an ESP32 puts into its MAC for the same two keys
        let key = [0x2f, 0x01, 0xe0, 0x7a, 0x59, 0x45, 0x59, 0x58, 0xb8, 0xd9, 0xcd, 0x85, 0xc3, 0xa8, 0x59, 0x07];
        let (pn, plain) = ccmp::open(&key, frame).unwrap();
        assert_eq!((pn, body_payload(&plain)), (1, Some(b"secret-hello".as_slice())));
    }
}
