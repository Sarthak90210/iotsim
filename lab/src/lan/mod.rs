//! The home network on the bench. Every ESP32, ESP8266 and laptop joins the same router. It gives
//! out addresses, knows its devices by name, has a settings page, and leads to the internet
//! unless that is switched off.
pub mod dns;
pub mod laptop;
pub mod mqtt;
use esp_soc::nat::{Connect, FlowId, NatTransport, Resolve, StdTransport};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::rc::Rc;

/// Where the router itself answers, and its settings page is.
pub const ROUTER: [u8; 4] = [10, 0, 2, 2];

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Device { pub id: String, pub what: &'static str, pub name: String, pub ip: [u8; 4], pub mac: [u8; 6], pub signal: i8 }
impl Device {
    pub fn json(&self) -> Value { json!({ "id": self.id, "what": self.what, "name": self.name, "ip": dotted(self.ip), "mac": mac(self.mac), "rssi": self.signal }) }
}
pub fn dotted(ip: [u8; 4]) -> String { Ipv4Addr::from(ip).to_string() }
fn mac(m: [u8; 6]) -> String { m.map(|b| format!("{b:02X}")).join(":") }

/// The router part's settings, and who is on its network.
#[derive(Debug, Default)]
pub struct Router {
    pub ssid: String,
    pub password: String,
    pub channel: u8,
    pub internet: bool,
    pub devices: Vec<Device>,
    pub now_ms: u64,
    /// the port of the lab's own server, which nothing on the bench may reach
    pub app_port: u16,
    /// what somebody set on the settings page, and when it takes effect
    changes: Option<(u64, Value)>,
}

impl Router {
    /// Settings from the settings page, once the answer to it had time to leave.
    pub fn take_changes(&mut self) -> Option<Value> {
        if self.changes.as_ref().is_none_or(|(at, _)| *at > self.now_ms) { return None; }
        self.changes.take().map(|(_, v)| v)
    }
    /// The address of a device by the name it gave when it joined, with or without ".lan".
    pub fn find(&self, name: &str) -> Option<[u8; 4]> {
        let name = name.trim_end_matches('.');
        let name = name.strip_suffix(".lan").unwrap_or(name);
        if name.eq_ignore_ascii_case("router") { return Some(ROUTER); }
        self.devices.iter().find(|d| !d.name.is_empty() && d.name.eq_ignore_ascii_case(name)).map(|d| d.ip)
    }

    /// Answers one request to the settings page.
    fn answer(&mut self, request: &str) -> Vec<u8> {
        let (head, body) = request.split_once("\r\n\r\n").unwrap_or((request, ""));
        let mut line = head.split_whitespace();
        let (method, path) = (line.next().unwrap_or(""), line.next().unwrap_or("/"));
        let header = |name: &str| head.lines().skip(1).find_map(|l| { let (k, v) = l.split_once(':')?; k.eq_ignore_ascii_case(name).then(|| v.trim()) });
        // a page from elsewhere may not send this form
        let foreign = header("origin").is_some_and(|o| Some(o) != header("host").map(|h| format!("http://{h}")).as_deref());
        let (code, kind, text) = match (method, path.split('?').next().unwrap_or("/")) {
            ("GET", "/") => ("200 OK", "text/html; charset=utf-8", self.page("")),
            ("GET", "/devices.json") => ("200 OK", "application/json", Value::from(self.devices.iter().map(Device::json).collect::<Vec<_>>()).to_string()),
            ("POST", "/") if foreign => ("403 Forbidden", "text/plain", "Open the settings page itself to change them.\n".into()),
            ("POST", "/") => match self.change(body) {
                Ok(note) => ("200 OK", "text/html; charset=utf-8", self.page(note)),
                Err(e) => ("400 Bad Request", "text/html; charset=utf-8", self.page(e)),
            },
            ("GET" | "HEAD", _) => ("404 Not Found", "text/plain", "The router has no such page.\n".into()),
            _ => ("405 Method Not Allowed", "text/plain", "\n".into()),
        };
        format!("HTTP/1.1 {code}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{text}", text.len()).into_bytes()
    }
    fn change(&mut self, body: &str) -> Result<&'static str, &'static str> {
        let form: HashMap<String, String> = body.split('&').filter_map(|f| { let (k, v) = f.split_once('=')?; Some((unescape(k)?, unescape(v)?)) }).collect();
        let field = |k: &str| form.get(k).map(String::as_str).unwrap_or("");
        let ssid = field("ssid");
        // like the page of a real router, this one does not show the password it has
        let password = if form.contains_key("open") { "" } else if field("password").is_empty() { &self.password } else { field("password") };
        let channel: u8 = field("channel").parse().ok().filter(|c| (1..=13).contains(c)).ok_or("The channel is a number from 1 to 13.")?;
        if !(1..=32).contains(&ssid.len()) { return Err("The network name has 1 to 32 characters."); }
        if !password.is_empty() && !(8..=63).contains(&password.len()) { return Err("The password has 8 to 63 characters."); }
        let rejoin = ssid != self.ssid || password != self.password || channel != self.channel;
        self.changes = Some((self.now_ms + 500, json!({ "ssid": ssid, "password": password, "channel": channel, "internet": form.contains_key("internet") })));
        Ok(if rejoin { "Saved. The router restarts its Wi-Fi, and devices have to join again." } else { "Saved." })
    }
    fn page(&self, note: &str) -> String {
        let rows: String = self.devices.iter().map(|d| {
            let ip = dotted(d.ip);
            format!("<tr><td>{}<td>{}<td><a href=\"http://{ip}/\">{ip}</a><td>{}<td>{} dBm", html(&d.name), d.what, mac(d.mac), d.signal)
        }).collect();
        let channels: String = (1..=13).map(|c| format!("<option{}>{c}", if c == self.channel { " selected" } else { "" })).collect();
        format!(r#"<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Router settings</title>
<style>:root{{color-scheme:light dark}}body{{font:15px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}}h1{{font-size:1.4rem}}h2{{font-size:1.05rem;margin-top:2rem}}
table{{width:100%;border-collapse:collapse}}td,th{{text-align:left;padding:.45rem .6rem .45rem 0;border-bottom:1px solid #8885}}label{{display:grid;grid-template-columns:9rem 1fr;align-items:center;margin:.6rem 0}}
input:not([type=checkbox]),select{{font:inherit;padding:.35rem .5rem;max-width:18rem}}input[type=checkbox]{{justify-self:start;width:1.1rem;height:1.1rem}}button{{font:inherit;padding:.4rem 1.2rem;margin-top:.5rem}}.note{{padding:.6rem .8rem;border:1px solid #8888;border-radius:.4rem}}</style>
<h1>{ssid}</h1>{note}<h2>Devices</h2><table><tr><th>Name<th>Device<th>Address<th>MAC address<th>Signal{rows}</table>{none}
<h2>Settings</h2><form method="post" action="/"><label>Network name <input name="ssid" value="{ssid}" maxlength="32" required></label><label>Password <input type="password" name="password" placeholder="Leave empty to keep it" maxlength="63" autocomplete="off"></label>
<label>No password <input type="checkbox" name="open"{open}></label><label>Channel <select name="channel">{channels}</select></label><label>Internet <input type="checkbox" name="internet"{internet}></label><button>Save</button></form>"#,
            ssid = html(&self.ssid), open = if self.password.is_empty() { " checked" } else { "" }, internet = if self.internet { " checked" } else { "" },
            note = if note.is_empty() { String::new() } else { format!("<p class=\"note\">{}</p>", html(note)) },
            none = if rows.is_empty() { "<p>Nothing has joined yet.</p>" } else { "" })
    }
}

fn html(s: &str) -> String { s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;") }
fn unescape(s: &str) -> Option<String> {
    let (mut out, mut b) = (Vec::new(), s.bytes());
    while let Some(c) = b.next() {
        out.push(match c {
            b'+' => b' ',
            b'%' => u8::from_str_radix(std::str::from_utf8(&[b.next()?, b.next()?]).ok()?, 16).ok()?,
            c => c,
        });
    }
    String::from_utf8(out).ok()
}

/// What is behind the router for one device: the router's own page, this computer at the
/// router's address, and the internet through this computer.
pub struct Uplink { out: StdTransport, router: Rc<RefCell<Router>>, own: HashMap<FlowId, Own>, names: Vec<(u32, Resolve)>, next: u32 }
/// A connection that the router answers itself.
enum Own { Page { request: Vec<u8>, reply: Option<Vec<u8>>, sent: usize }, Refused }
/// Flows of the router's own are numbered from here, away from those of this computer's sockets.
const OWN: FlowId = 1 << 31;
const LONGEST_REQUEST: usize = 16 * 1024;

impl Uplink {
    pub fn new(out: StdTransport, router: Rc<RefCell<Router>>) -> Uplink { Uplink { out, router, own: HashMap::new(), names: Vec::new(), next: OWN } }
    /// Whether something outside the network can be reached. Nothing here may look for devices on
    /// the real network around this computer.
    fn allowed(&self, to: SocketAddrV4) -> bool {
        let (ip, r) = (to.ip(), self.router.borrow());
        if ip.is_loopback() { return to.port() != r.app_port; }
        r.internet && !ip.is_multicast() && !ip.is_broadcast() && !ip.is_unspecified() && ip.octets()[..3] != ROUTER[..3]
    }
    fn number(&mut self) -> u32 { self.next = self.next.wrapping_add(1) | OWN; self.next }
}
impl NatTransport for Uplink {
    fn tcp_connect(&mut self, to: SocketAddrV4) -> Option<FlowId> {
        let own = if to.ip().is_loopback() && to.port() == 80 { Own::Page { request: Vec::new(), reply: None, sent: 0 } }
            else if !self.allowed(to) { Own::Refused }
            else { return self.out.tcp_connect(to) };
        let id = self.number();
        self.own.insert(id, own);
        Some(id)
    }
    fn tcp_state(&mut self, id: FlowId) -> Connect {
        match self.own.get(&id) {
            Some(Own::Page { .. }) => Connect::Open,
            Some(Own::Refused) => Connect::Failed(ErrorKind::ConnectionRefused),
            None => self.out.tcp_state(id),
        }
    }
    fn tcp_read(&mut self, id: FlowId, buf: &mut [u8]) -> io::Result<usize> {
        match self.own.get_mut(&id) {
            Some(Own::Page { reply: Some(r), sent, .. }) => {
                let n = buf.len().min(r.len() - *sent);
                buf[..n].copy_from_slice(&r[*sent..*sent + n]);
                *sent += n;
                Ok(n)
            }
            Some(_) => Err(ErrorKind::WouldBlock.into()),
            None => self.out.tcp_read(id, buf),
        }
    }
    fn tcp_write(&mut self, id: FlowId, data: &[u8]) -> io::Result<usize> {
        let Some(own) = self.own.get_mut(&id) else { return self.out.tcp_write(id, data) };
        let Own::Page { request, reply, .. } = own else { return Err(ErrorKind::ConnectionReset.into()) };
        if reply.is_none() {
            request.extend_from_slice(data);
            if request.len() > LONGEST_REQUEST { return Err(ErrorKind::ConnectionReset.into()); }
            let text = String::from_utf8_lossy(request);
            if let Some(end) = text.find("\r\n\r\n") {
                let size = text[..end].lines().filter_map(|l| l.split_once(':')).find(|(k, _)| k.eq_ignore_ascii_case("content-length")).and_then(|(_, v)| v.trim().parse::<usize>().ok()).unwrap_or(0);
                if text.len() >= end + 4 + size.min(LONGEST_REQUEST) { *reply = Some(self.router.borrow_mut().answer(&text)); }
            }
        }
        Ok(data.len())
    }
    fn tcp_shutdown(&mut self, id: FlowId) { if !self.own.contains_key(&id) { self.out.tcp_shutdown(id); } }
    fn tcp_close(&mut self, id: FlowId, abort: bool) { if self.own.remove(&id).is_none() { self.out.tcp_close(id, abort); } }
    fn udp_open(&mut self, to: SocketAddrV4) -> io::Result<FlowId> {
        // name servers on this computer's side are part of the internet
        let resolver = to.port() == 53 && to.ip().octets() == self.out.resolver();
        if if resolver { self.router.borrow().internet } else { self.allowed(to) } { self.out.udp_open(to) } else { Err(ErrorKind::NetworkUnreachable.into()) }
    }
    fn udp_send(&mut self, id: FlowId, data: &[u8]) -> io::Result<usize> { self.out.udp_send(id, data) }
    fn udp_recv(&mut self, id: FlowId, buf: &mut [u8]) -> io::Result<usize> { self.out.udp_recv(id, buf) }
    fn udp_close(&mut self, id: FlowId) { self.out.udp_close(id) }
    fn resolver(&self) -> [u8; 4] { self.out.resolver() }
    /// The router knows its own devices. Other names it asks for on the internet.
    fn resolve(&mut self, name: &str, qtype: u16) -> Option<u32> {
        let r = self.router.borrow();
        let bare = name.trim_end_matches('.').to_ascii_lowercase();
        let answer = match r.find(&bare) {
            Some(ip) => Resolve::Addrs(if qtype == 1 { vec![ip] } else { Vec::new() }, 30),
            // ".local" names are for the devices to answer among themselves
            None if !bare.contains('.') || bare.ends_with(".lan") || bare.ends_with(".local") => Resolve::Failed(3),
            None if r.internet => return None,
            None => Resolve::Failed(2),
        };
        drop(r);
        let id = self.number();
        self.names.push((id, answer));
        Some(id)
    }
    fn resolved(&mut self) -> Option<(u32, Resolve)> { self.names.pop() }
    fn tcp_accept(&mut self) -> Option<(FlowId, [u8; 4], u16)> { self.out.tcp_accept() }
    fn udp_accept(&mut self, max: usize) -> Vec<(FlowId, [u8; 4], u16)> { self.out.udp_accept(max) }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn router() -> Router {
        Router { ssid: "home <b>".into(), password: "password1".into(), channel: 6, internet: true, devices: vec![Device { id: "a".into(), what: "ESP32", name: "sensor".into(), ip: [10, 0, 2, 15], mac: [2; 6], signal: -40 }], ..Default::default() }
    }
    fn text(b: Vec<u8>) -> String { String::from_utf8(b).unwrap() }

    #[test]
    fn the_settings_page_lists_devices_and_takes_only_good_settings() {
        let mut r = router();
        let page = text(r.answer("GET / HTTP/1.1\r\nHost: 10.0.2.2\r\n\r\n"));
        assert!(page.starts_with("HTTP/1.1 200") && page.contains("10.0.2.15") && page.contains("home &lt;b&gt;") && !page.contains("home <b>"));
        let post = |r: &mut Router, origin: &str, body: &str| text(r.answer(&format!("POST / HTTP/1.1\r\nHost: 10.0.2.2\r\n{origin}\r\n{body}")));
        assert!(post(&mut r, "", "ssid=x&password=short&channel=1").contains("8 to 63"));
        assert!(post(&mut r, "", "ssid=x&password=&channel=14").starts_with("HTTP/1.1 400"));
        assert!(post(&mut r, "Origin: http://evil.example\r\n", "ssid=x&password=&channel=1").starts_with("HTTP/1.1 403"));
        assert!(r.changes.is_none());
        assert!(!page.contains("password1"));
        assert!(post(&mut r, "", "ssid=x&password=&channel=1&open=on").contains("Saved"));
        assert_eq!(r.changes.take().unwrap().1["password"], "");
        post(&mut r, "", "ssid=x&password=&channel=1");
        assert_eq!(r.changes.take().unwrap().1["password"], "password1");
        assert!(post(&mut r, "Origin: http://10.0.2.2\r\n", "ssid=My+caf%C3%A9&password=longenough&channel=11").contains("Saved"));
        assert!(r.take_changes().is_none());
        r.now_ms = 500;
        assert_eq!(r.take_changes().unwrap(), json!({ "ssid": "My café", "password": "longenough", "channel": 11, "internet": false }));
    }

    #[test]
    fn a_private_network_stays_private() {
        let r = Rc::new(RefCell::new(router()));
        r.borrow_mut().app_port = 8032;
        let mut up = Uplink::new(StdTransport::new(), r.clone());
        let to = |s: &str| s.parse::<SocketAddrV4>().unwrap();
        assert!(up.allowed(to("93.184.215.14:80")) && up.allowed(to("127.0.0.1:1883")));
        for no in ["127.0.0.1:8032", "224.0.0.251:5353", "255.255.255.255:9", "10.0.2.77:80", "10.0.2.255:9"] { assert!(!up.allowed(to(no)), "{no}"); }
        assert!(up.resolve("example.com", 1).is_none());
        up.resolve("Sensor.lan", 1).unwrap();
        assert_eq!(up.resolved().unwrap().1, Resolve::Addrs(vec![[10, 0, 2, 15]], 30));
        r.borrow_mut().internet = false;
        assert!(!up.allowed(to("93.184.215.14:80")) && up.allowed(to("127.0.0.1:1883")));
        up.resolve("example.com", 1).unwrap();
        assert_eq!(up.resolved().unwrap().1, Resolve::Failed(2));
        assert!(up.udp_open(to("8.8.8.8:53")).is_err());
    }
}
