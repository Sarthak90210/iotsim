//! Name lookups on the bench's network: the few parts of DNS and mDNS that hosts there use.

/// What a DNS or mDNS packet says about IPv4 addresses.
#[derive(Debug, Default, PartialEq)]
pub struct Packet {
    pub id: u16,
    pub reply: bool,
    /// the response code: 0 fine, 2 the server failed, 3 there is no such name
    pub code: u8,
    pub asks: Vec<String>,
    pub answers: Vec<(String, [u8; 4])>,
}

fn name(p: &[u8], at: &mut usize) -> Option<String> {
    let (mut out, mut i, mut jumped) = (String::new(), *at, false);
    for _ in 0..64 {
        let n = usize::from(*p.get(i)?);
        if n & 0xc0 == 0xc0 {
            let to = (n & 0x3f) << 8 | usize::from(*p.get(i + 1)?);
            if !jumped { *at = i + 2; }
            (i, jumped) = (to, true);
            continue;
        }
        if n == 0 {
            if !jumped { *at = i + 1; }
            return Some(out.to_ascii_lowercase());
        }
        let label = p.get(i + 1..i + 1 + n)?;
        if !out.is_empty() { out.push('.'); }
        out.push_str(&String::from_utf8_lossy(label));
        i += 1 + n;
    }
    None
}

pub fn parse(p: &[u8]) -> Option<Packet> {
    let n16 = |i: usize| Some(u16::from_be_bytes(p.get(i..i + 2)?.try_into().ok()?));
    let mut out = Packet { id: n16(0)?, reply: p.get(2)? & 0x80 != 0, code: p.get(3)? & 15, ..Default::default() };
    let mut at = 12;
    for _ in 0..n16(4)?.min(32) {
        let who = name(p, &mut at)?;
        if matches!(n16(at)?, 1 | 255) { out.asks.push(who); }
        at += 4;
    }
    for _ in 0..(n16(6)?.min(64) + n16(8)?.min(64) + n16(10)?.min(64)) {
        // a packet that ends early still says what came before
        let Some(who) = name(p, &mut at) else { break };
        let (Some(kind), Some(len)) = (n16(at), n16(at + 8)) else { break };
        if let (1, 4, Some(ip)) = (kind, len, p.get(at + 10..at + 14)) { out.answers.push((who, ip.try_into().ok()?)); }
        at += 10 + usize::from(len);
    }
    Some(out)
}

fn put(out: &mut Vec<u8>, name: &str) -> Option<()> {
    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 { return None; }
        out.push(label.len() as u8);
        out.extend(label.bytes());
    }
    out.push(0);
    Some(())
}

pub fn ask(id: u16, who: &str) -> Option<Vec<u8>> {
    // mDNS questions have no id and do not ask for recursion
    let mut p = vec![(id >> 8) as u8, id as u8, u8::from(id != 0), 0, 0, 1, 0, 0, 0, 0, 0, 0];
    put(&mut p, who)?;
    p.extend([0, 1, 0, 1]);
    Some(p)
}

/// The mDNS announcement "`who` is me, at `ip`".
pub fn announce(who: &str, ip: [u8; 4]) -> Option<Vec<u8>> {
    let mut p = vec![0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0];
    put(&mut p, who)?;
    p.extend([0, 1, 0x80, 1, 0, 0, 0, 120, 0, 4]);
    p.extend(ip);
    Some(p)
}

#[test]
fn names_survive_the_trip_and_bad_packets_do_no_harm() {
    let q = parse(&ask(7, "sensor.lan").unwrap()).unwrap();
    assert_eq!((q.id, q.reply, q.asks), (7, false, vec!["sensor.lan".to_string()]));
    let a = announce("Sensor.local", [10, 0, 2, 100]).unwrap();
    assert_eq!(parse(&a).unwrap().answers, [("sensor.local".to_string(), [10, 0, 2, 100])]);
    // a compressed name, and one that points at itself
    let mut p = ask(9, "a.b").unwrap();
    p[2] = 0x80; p[7] = 1;
    p.extend([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 9, 0, 4, 1, 2, 3, 4]);
    assert_eq!(parse(&p).unwrap().answers, [("a.b".to_string(), [1, 2, 3, 4])]);
    p[12] = 0xc0; p[13] = 12;
    assert_eq!(parse(&p), None);
    for n in 0..a.len() { parse(&a[..n]); }
    assert!(ask(1, "a..b").is_none() && ask(1, &"x".repeat(64)).is_none());
}
