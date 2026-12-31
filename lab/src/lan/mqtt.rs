//! The MQTT server that runs on the bench's laptop: MQTT 3.1 and 3.1.1, with retained messages,
//! last wills and wildcards. Messages are delivered at most with quality of service 1.
use std::collections::{BTreeMap, HashMap};

const MAX_PACKET: usize = 256 * 1024;
const MAX_RETAINED: usize = 1000;
/// What waits for a client that does not read. Beyond it the server gives up on the client.
const MAX_WAITING: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Joined(String),
    Left(String),
    Message { topic: String, payload: Vec<u8>, retain: bool, from: String },
}

#[derive(Clone)]
struct Message { topic: String, payload: Vec<u8>, qos: u8, retain: bool }

#[derive(Default)]
struct Session {
    id: String,
    greeted: bool,
    input: Vec<u8>,
    output: Vec<u8>,
    topics: Vec<(String, u8)>,
    will: Option<Message>,
    keepalive_ms: u64,
    heard_ms: u64,
    packet: u16,
    closed: bool,
}

#[derive(Default)]
pub struct Broker {
    sessions: HashMap<u32, Session>,
    retained: BTreeMap<String, Message>,
    pub events: Vec<Event>,
    next: u32,
}

/// Reads the fields of one packet.
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> { let (a, b) = self.0.split_at_checked(n)?; self.0 = b; Some(a) }
    fn byte(&mut self) -> Option<u8> { Some(self.take(1)?[0]) }
    fn number(&mut self) -> Option<u16> { Some(u16::from_be_bytes(self.take(2)?.try_into().ok()?)) }
    fn bytes(&mut self) -> Option<&'a [u8]> { let n = self.number()?; self.take(n.into()) }
    fn text(&mut self) -> Option<String> { String::from_utf8(self.bytes()?.to_vec()).ok() }
}

fn packet(head: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![head];
    let mut n = body.len();
    loop {
        let b = (n % 128) as u8;
        n /= 128;
        out.push(if n > 0 { b | 128 } else { b });
        if n == 0 { break; }
    }
    out.extend_from_slice(body);
    out
}

/// Whether the filter of a subscription covers a topic.
fn covers(filter: &str, topic: &str) -> bool {
    // "#" does not show what servers keep under "$SYS"
    if topic.starts_with('$') && filter.starts_with(['#', '+']) { return false; }
    let (mut f, mut t) = (filter.split('/'), topic.split('/'));
    loop {
        match (f.next(), t.next()) {
            (Some("#"), _) => return true,
            (Some("+"), Some(_)) => {}
            (Some(a), Some(b)) if a == b => {}
            (None, None) => return true,
            _ => return false,
        }
    }
}
fn valid_filter(f: &str) -> bool {
    let n = f.split('/').count();
    !f.is_empty() && f.split('/').enumerate().all(|(i, l)| match l { "#" => i + 1 == n, "+" => true, l => !l.contains(['#', '+']) })
}
fn valid_topic(t: &str) -> bool { !t.is_empty() && !t.contains(['#', '+', '\0']) }

impl Session {
    fn deliver(&mut self, m: &Message, retain: bool) {
        // a message that two of a client's subscriptions cover arrives once
        let Some(most) = self.topics.iter().filter(|(f, _)| covers(f, &m.topic)).map(|(_, q)| *q).max() else { return };
        self.send(m, retain, most);
    }
    fn send(&mut self, m: &Message, retain: bool, most: u8) {
        if self.output.len() > MAX_WAITING { self.closed = true; return; }
        let qos = m.qos.min(most).min(1);
        let mut body = (m.topic.len() as u16).to_be_bytes().to_vec();
        body.extend(m.topic.bytes());
        if qos > 0 {
            self.packet = self.packet.checked_add(1).unwrap_or(1);
            body.extend(self.packet.to_be_bytes());
        }
        body.extend(&m.payload);
        self.output.extend(packet(0x30 | qos << 1 | u8::from(retain), &body));
    }
}

impl Broker {
    pub fn connect(&mut self, now_ms: u64) -> u32 {
        self.next += 1;
        self.sessions.insert(self.next, Session { heard_ms: now_ms, ..Default::default() });
        self.next
    }
    pub fn clients(&self) -> Vec<&str> {
        let mut all: Vec<&str> = self.sessions.values().filter(|s| s.greeted && !s.closed).map(|s| s.id.as_str()).collect();
        all.sort_unstable();
        all
    }
    /// What waits to be sent to a client.
    pub fn output(&mut self, conn: u32) -> Option<&mut Vec<u8>> { Some(&mut self.sessions.get_mut(&conn)?.output) }
    /// Whether the server is done with a client.
    pub fn finished(&self, conn: u32) -> bool { self.sessions.get(&conn).is_none_or(|s| s.closed) }
    /// The connection of a client is gone. Without a goodbye its last will is published.
    pub fn gone(&mut self, conn: u32) {
        let Some(s) = self.sessions.remove(&conn) else { return };
        if !s.greeted { return; }
        self.events.push(Event::Left(s.id.clone()));
        if let Some(will) = s.will { self.publish(will, &s.id); }
    }
    pub fn tick(&mut self, now_ms: u64) {
        for s in self.sessions.values_mut() {
            // a client may be half as long again late, and has 10 seconds to say hello
            let limit = if s.greeted { s.keepalive_ms * 3 / 2 } else { 10_000 };
            if limit > 0 && now_ms.saturating_sub(s.heard_ms) > limit { s.closed = true; }
        }
    }
    /// Publishes from the laptop itself.
    pub fn say(&mut self, topic: &str, payload: &[u8], retain: bool) -> Result<(), String> {
        if !valid_topic(topic) || topic.len() > 1024 { return Err("A topic cannot be empty or hold # or +.".into()); }
        self.publish(Message { topic: topic.into(), payload: payload.into(), qos: 1, retain }, "laptop");
        Ok(())
    }
    fn publish(&mut self, m: Message, from: &str) {
        if m.retain {
            if m.payload.is_empty() { self.retained.remove(&m.topic); }
            else if self.retained.len() < MAX_RETAINED || self.retained.contains_key(&m.topic) { self.retained.insert(m.topic.clone(), m.clone()); }
        }
        for s in self.sessions.values_mut().filter(|s| s.greeted && !s.closed) { s.deliver(&m, false); }
        self.events.push(Event::Message { topic: m.topic, payload: m.payload, retain: m.retain, from: from.into() });
    }
    pub fn receive(&mut self, conn: u32, bytes: &[u8], now_ms: u64) {
        let Some(s) = self.sessions.get_mut(&conn) else { return };
        s.input.extend_from_slice(bytes);
        s.heard_ms = now_ms;
        while let Some((head, body)) = self.next_packet(conn) {
            if self.handle(conn, head, &body).is_none() { if let Some(s) = self.sessions.get_mut(&conn) { s.closed = true; } }
        }
    }
    fn next_packet(&mut self, conn: u32) -> Option<(u8, Vec<u8>)> {
        let s = self.sessions.get_mut(&conn).filter(|s| !s.closed)?;
        let (mut size, mut at) = (0usize, 1);
        loop {
            let b = *s.input.get(at)?;
            size |= usize::from(b & 127) << (7 * (at - 1));
            at += 1;
            if b < 128 { break; }
            if at > 4 { s.closed = true; return None; }
        }
        if size > MAX_PACKET { s.closed = true; return None; }
        if s.input.len() < at + size { return None; }
        let head = s.input[0];
        let body = s.input[at..at + size].to_vec();
        s.input.drain(..at + size);
        Some((head, body))
    }
    /// None ends the connection, as the standard asks for after an error.
    fn handle(&mut self, conn: u32, head: u8, body: &[u8]) -> Option<()> {
        let mut r = Reader(body);
        let s = self.sessions.get_mut(&conn)?;
        if (head >> 4 == 1) == s.greeted { return None; }
        match head >> 4 {
            1 => {
                let (protocol, level, flags) = (r.text()?, r.byte()?, r.byte()?);
                if !matches!((protocol.as_str(), level), ("MQTT", 4) | ("MQIsdp", 3)) {
                    s.output.extend(if level == 5 { vec![0x20, 3, 0, 0x84, 0] } else { vec![0x20, 2, 0, 1] });
                    return None;
                }
                s.keepalive_ms = u64::from(r.number()?) * 1000;
                let id = r.text()?;
                if id.is_empty() && flags & 2 == 0 { s.output.extend([0x20, 2, 0, 2]); return None; }
                if flags & 4 != 0 {
                    let topic = r.text()?;
                    if !valid_topic(&topic) { return None; }
                    s.will = Some(Message { topic, payload: r.bytes()?.into(), qos: flags >> 3 & 3, retain: flags & 32 != 0 });
                }
                // names and passwords are accepted as they come
                s.id = if id.is_empty() { format!("client-{conn}") } else { id };
                s.greeted = true;
                s.output.extend([0x20, 2, 0, 0]);
                let id = s.id.clone();
                self.events.push(Event::Joined(id.clone()));
                // a client that comes back under the same name takes the place of its old connection
                for (_, old) in self.sessions.iter_mut().filter(|(k, o)| **k != conn && o.greeted && o.id == id) { old.closed = true; }
            }
            3 => {
                let qos = head >> 1 & 3;
                let topic = r.text()?;
                if qos == 3 || !valid_topic(&topic) { return None; }
                let packet_id = if qos > 0 { Some(r.number()?) } else { None };
                if let Some(id) = packet_id { let [a, b] = id.to_be_bytes(); s.output.extend([if qos == 1 { 0x40 } else { 0x50 }, 2, a, b]); }
                let from = s.id.clone();
                self.publish(Message { topic, payload: r.0.into(), qos, retain: head & 1 != 0 }, &from);
            }
            // the rest of a delivery with quality of service 2
            6 => { let id = r.take(2)?; s.output.extend([0x70, 2, id[0], id[1]]); }
            4 | 5 | 7 => {}
            8 => {
                let id = r.take(2)?;
                let (mut granted, mut new) = (vec![id[0], id[1]], Vec::new());
                while !r.0.is_empty() {
                    let (filter, qos) = (r.text()?, r.byte()?.min(1));
                    if !valid_filter(&filter) || s.topics.len() >= 200 { granted.push(0x80); continue; }
                    s.topics.retain(|(f, _)| *f != filter);
                    s.topics.push((filter.clone(), qos));
                    granted.push(qos);
                    new.push((filter, qos));
                }
                s.output.extend(packet(0x90, &granted));
                for m in self.retained.values() {
                    if let Some(q) = new.iter().filter(|(f, _)| covers(f, &m.topic)).map(|(_, q)| *q).max() { s.send(m, true, q); }
                }
            }
            10 => {
                let id = r.take(2)?;
                while !r.0.is_empty() { let f = r.text()?; s.topics.retain(|(t, _)| *t != f); }
                s.output.extend([0xb0, 2, id[0], id[1]]);
            }
            12 => s.output.extend([0xd0, 0]),
            14 => { s.will = None; return None; }
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn text(s: &str) -> Vec<u8> { let mut v = (s.len() as u16).to_be_bytes().to_vec(); v.extend(s.bytes()); v }
    fn hello(id: &str, will: Option<(&str, &str)>) -> Vec<u8> {
        let mut b = text("MQTT");
        b.extend([4, 2 | if will.is_some() { 4 } else { 0 }, 0, 10]);
        b.extend(text(id));
        if let Some((t, p)) = will { b.extend(text(t)); b.extend(text(p)); }
        packet(0x10, &b)
    }
    fn subscribe(f: &str, qos: u8) -> Vec<u8> { let mut b = vec![0, 9]; b.extend(text(f)); b.push(qos); packet(0x82, &b) }
    fn publish(t: &str, p: &str, head: u8) -> Vec<u8> { let mut b = text(t); if head & 6 != 0 { b.extend([0, 5]); } b.extend(p.bytes()); packet(0x30 | head, &b) }
    fn out(b: &mut Broker, c: u32) -> Vec<u8> { std::mem::take(b.output(c).unwrap()) }

    #[test]
    fn filters_follow_the_standard() {
        for (f, t, yes) in [("a/+/c", "a/b/c", true), ("a/#", "a", true), ("a/#", "a/b/c", true), ("a/+", "a", false), ("+", "/a", false), ("#", "$SYS/x", false), ("a", "a/b", false)] {
            assert_eq!(covers(f, t), yes, "{f} {t}");
        }
        assert!(valid_filter("a/+/#") && !valid_filter("a/#/b") && !valid_filter("a+") && !valid_filter(""));
    }

    #[test]
    fn messages_wills_and_retained_values_reach_subscribers() {
        let mut b = Broker::default();
        let (a, c) = (b.connect(0), b.connect(0));
        // arrives in two pieces
        let h = hello("door", Some(("door/state", "gone")));
        b.receive(a, &h[..5], 0);
        assert!(out(&mut b, a).is_empty());
        b.receive(a, &h[5..], 0);
        assert_eq!(out(&mut b, a), [0x20, 2, 0, 0]);
        b.receive(a, &publish("door/state", "open", 1 | 2), 0);
        assert_eq!(out(&mut b, a), [0x40, 2, 0, 5]);
        b.receive(c, &[hello("screen", None), subscribe("door/+", 0), subscribe("bad#", 0)].concat(), 0);
        let mut want = vec![0x20, 2, 0, 0, 0x90, 3, 0, 9, 0];
        want.extend(publish("door/state", "open", 1));
        want.extend([0x90, 3, 0, 9, 0x80]);
        assert_eq!(out(&mut b, c), want);
        assert_eq!(b.clients(), ["door", "screen"]);
        b.say("door/lock", b"1", false).unwrap();
        assert_eq!(out(&mut b, c), publish("door/lock", "1", 0));
        // silence for longer than one and a half times what it promised
        b.receive(c, &[0xc0, 0], 14_000);
        assert_eq!(out(&mut b, c), [0xd0, 0]);
        b.tick(15_001);
        assert!(b.finished(a) && !b.finished(c));
        b.gone(a);
        assert_eq!(out(&mut b, c), publish("door/state", "gone", 0));
        // a proper goodbye leaves no will
        b.receive(c, &[0xe0, 0], 15_001);
        assert!(b.finished(c));
    }

    #[test]
    fn nonsense_ends_only_the_connection_it_came_from() {
        let mut b = Broker::default();
        for bad in [&[0x30, 0][..], &[0x10, 0xff, 0xff, 0xff, 0xff, 1], &[0x10, 2, 0, 9], b"GET / HTTP/1.1\r\n\r\n"] {
            let c = b.connect(0);
            b.receive(c, bad, 0);
            b.tick(20_000);
            assert!(b.finished(c), "{bad:?}");
            b.gone(c);
        }
        assert!(b.events.is_empty() && b.clients().is_empty());
        assert!(b.say("a/#", b"", false).is_err());
    }
}
