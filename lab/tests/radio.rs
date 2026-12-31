//! Radio features: SoftAP mode (ESP32 and ESP8266), WIFI_AP_STA beside the router, laptop AP
//! scanning/joining, encrypted ESP-NOW, HTTPS, OTA, sleep, boot straps, and BLE.
use lab::{
    bench::{Bench, Roms, Scene},
    builder,
    catalog::Catalog,
    esp8266::Program,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

struct Rig {
    b: Bench,
    said: HashMap<String, String>,
    news: Vec<Value>,
}
impl Rig {
    fn new(scene: &Scene) -> Self {
        let rom = |f: &str| std::fs::read(Path::new(ROOT).join("roms").join(f)).unwrap();
        let roms = Roms { esp32: rom("esp32_rev300_rom.elf"), esp32s3: rom("esp32s3_rev0_rom.elf"), esp32c3: rom("esp32c3_rev3_rom.elf") };
        let mut b = Bench::with_roms(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), roms);
        b.set_scene(scene).unwrap();
        Rig { b, said: HashMap::new(), news: Vec::new() }
    }
    fn step(&mut self) {
        self.b.step_ms().unwrap();
        for b in &mut self.b.boards {
            let text = String::from_utf8_lossy(&std::mem::take(&mut b.serial)).into_owned();
            self.said.entry(b.id.clone()).or_default().push_str(&text);
        }
        for (id, bytes) in self.b.fabric.borrow_mut().take_esp8266_serial() {
            self.said.entry(id).or_default().push_str(&String::from_utf8_lossy(&bytes));
        }
        self.news.append(&mut self.b.news);
    }
    fn until(&mut self, id: &str, text: &str, ms: usize) -> String {
        for _ in 0..ms {
            self.step();
            if self.said.get(id).is_some_and(|s| s.contains(text)) {
                return self.said.remove(id).unwrap();
            }
        }
        let state = self.state(id);
        panic!("{id} never printed {text:?}: {:?}\n{state}\nnews={:?}", self.said.get(id), self.news);
    }
    fn heard(&mut self, what: &str, ms: usize, is: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..ms {
            if let Some(i) = self.news.iter().position(&is) {
                return self.news.remove(i);
            }
            self.step();
        }
        panic!("no {what} in {:?}\nstate={}", self.news, self.b.state()["parts"]);
    }
    fn state(&mut self, id: &str) -> Value {
        let s = self.b.state()["parts"][id].clone();
        assert!(s["fault"].is_null(), "{id} faulted: {s}");
        s
    }
    fn page(&mut self, pc: &str, url: &str) -> Value {
        self.b.laptop(pc, &json!({ "do": "page", "url": url, "request": url }));
        self.heard(url, 25_000, |e| e["k"] == "page" && e["request"] == url)
    }
    fn ping(&mut self, pc: &str, to: &str) -> Value {
        self.b.laptop(pc, &json!({ "do": "ping", "to": to }));
        self.heard(to, 15_000, |e| e["k"] == "ping" && e["to"] == to && e["end"] == true)
    }
}

const AP_ESP32_SKETCH: &str = r#"
#include <WiFi.h>
#include <WebServer.h>
WebServer server(80);
void setup() {
  Serial.begin(115200);
  WiFi.onEvent([](WiFiEvent_t e, WiFiEventInfo_t info) {
    if (e == ARDUINO_EVENT_WIFI_AP_STACONNECTED) Serial.printf("ap:join %u\n", WiFi.softAPgetStationNum());
    if (e == ARDUINO_EVENT_WIFI_AP_STADISCONNECTED) Serial.printf("ap:left %u\n", WiFi.softAPgetStationNum());
    if (e == ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED) Serial.println("ap:ip " + IPAddress(info.wifi_ap_staipassigned.ip.addr).toString());
  });
  WiFi.mode(WIFI_AP);
  bool ok = WiFi.softAP("esp32-ap", "secret123", 6);
  Serial.printf("ap:up %d %s\n", ok, WiFi.softAPIP().toString().c_str());
  server.on("/", [] { server.send(200, "text/plain", "hello from esp32-ap to " + server.client().remoteIP().toString()); });
  server.begin();
}
void loop() {
  server.handleClient();
  if (Serial.available()) {
    String c = Serial.readStringUntil('\n');
    if (c.startsWith("n")) Serial.printf("ap:num %u\n", WiFi.softAPgetStationNum());
  }
  delay(10);
}
"#;

const AP_ESP8266_SKETCH: &str = r#"
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
ESP8266WebServer server(80);
WiFiEventHandler hJoin, hLeft;
void setup() {
  Serial.begin(115200);
  hJoin = WiFi.onSoftAPModeStationConnected([](const WiFiEventSoftAPModeStationConnected&) {
    Serial.printf("ap:join %u\n", WiFi.softAPgetStationNum());
  });
  hLeft = WiFi.onSoftAPModeStationDisconnected([](const WiFiEventSoftAPModeStationDisconnected&) {
    Serial.printf("ap:left %u\n", WiFi.softAPgetStationNum());
  });
  WiFi.mode(WIFI_AP);
  bool ok = WiFi.softAP("esp8266-ap", "pass12345", 6);
  Serial.printf("ap:up %d %s\n", ok, WiFi.softAPIP().toString().c_str());
  server.on("/", [] { server.send(200, "text/plain", "hello from esp8266-ap to " + server.client().remoteIP().toString()); });
  server.begin();
}
void loop() {
  server.handleClient();
  if (Serial.available()) {
    String c = Serial.readStringUntil('\n');
    if (c.startsWith("n")) Serial.printf("ap:num %u\n", WiFi.softAPgetStationNum());
  }
  delay(10);
}
"#;

const STA_SKETCH: &str = r#"
#ifdef ESP8266
#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#else
#include <WiFi.h>
#include <HTTPClient.h>
#endif
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  Serial.println("sta:ready");
}
void loop() {
  if (!Serial.available()) { delay(10); return; }
  String line = Serial.readStringUntil('\n');
  line.trim();
  if (line == "scan") {
    int n = WiFi.scanNetworks();
    Serial.printf("scan:%d", n);
    for (int i = 0; i < n; i++) Serial.printf(" [%s ch%d]", WiFi.SSID(i).c_str(), WiFi.channel(i));
    Serial.println();
  } else if (line.startsWith("join ")) {
    int sp = line.indexOf(' ', 5);
    String ssid = sp < 0 ? line.substring(5) : line.substring(5, sp);
    String pw = sp < 0 ? "" : line.substring(sp + 1);
    WiFi.disconnect();
    delay(50);
    WiFi.begin(ssid.c_str(), pw.length() ? pw.c_str() : nullptr);
    unsigned long t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 8000) delay(50);
    Serial.printf("join:%d %s\n", WiFi.status(), WiFi.localIP().toString().c_str());
  } else if (line == "st") {
    Serial.printf("st:%d %s\n", WiFi.status(), WiFi.localIP().toString().c_str());
  } else if (line.startsWith("get ")) {
    WiFiClient client; HTTPClient http;
    http.begin(client, line.substring(4));
    int code = http.GET();
    Serial.printf("get:%d %s\n", code, code > 0 ? http.getString().c_str() : "err");
    http.end();
  }
}
"#;

const AP_STA_SKETCH: &str = r#"
#ifdef ESP8266
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
ESP8266WebServer server(80);
#define AP_NAME "bridge82"
#else
#include <WiFi.h>
#include <WebServer.h>
WebServer server(80);
#define AP_NAME "bridge32"
#endif
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_AP_STA);
  WiFi.begin("home", "opensesame");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  bool ok = WiFi.softAP(AP_NAME, "bridgepass", 6);
  Serial.printf("both:up %d sta=%s ap=%s\n", ok, WiFi.localIP().toString().c_str(), WiFi.softAPIP().toString().c_str());
  server.on("/", [] { server.send(200, "text/plain", "from " AP_NAME " sta=" + WiFi.localIP().toString() + " you=" + server.client().remoteIP().toString()); });
  server.begin();
}
void loop() { server.handleClient(); delay(10); }
"#;

#[test]
fn esp32_softap_serves_esp32_esp8266_and_laptop() {
    let mut s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "ap", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "c32", "kind": "esp32", "pose": { "x": 200 } },
        { "id": "c82", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 400 } },
        { "id": "pc", "kind": "laptop", "props": { "ssid": "esp32-ap", "password": "wrongpassword" }, "pose": { "x": 600 } },
    ] })).unwrap();
    let (ap_fw, sta32_fw, sta82_fw) = std::thread::scope(|t| {
        let a = t.spawn(|| builder::arduino(ROOT.as_ref(), AP_ESP32_SKETCH, &mut |_| {}).unwrap());
        let b = t.spawn(|| builder::arduino(ROOT.as_ref(), STA_SKETCH, &mut |_| {}).unwrap());
        let c = t.spawn(|| builder::esp8266(ROOT.as_ref(), "nodemcu", STA_SKETCH).unwrap());
        (a.join().unwrap(), b.join().unwrap(), c.join().unwrap())
    });
    let mut r = Rig::new(&s);
    r.b.load("ap", ap_fw).unwrap();
    r.b.load("c32", sta32_fw).unwrap();
    r.b.load_esp8266("c82", "nodemcu", Program::parse(&sta82_fw).unwrap()).unwrap();
    assert!(r.until("ap", "ap:up 1 192.168.4.1", 15_000).contains("ap:up 1"));
    r.until("c32", "sta:ready", 15_000);
    if !r.said.get("c82").is_some_and(|x| x.contains("sta:ready")) { r.until("c82", "sta:ready", 15_000); }

    // Laptop sees the AP in networks in range, rejects wrong password, then joins with the right one.
    let mut saw_net = false;
    for _ in 0..8000 {
        r.step();
        let pc = r.state("pc");
        if pc["networks"].as_array().is_some_and(|a| a.iter().any(|n| n["ssid"] == "esp32-ap" && n["secure"] == true && n["source"] == "board"))
            && pc["wifi"] == "Wrong password"
        {
            saw_net = true;
            break;
        }
    }
    let ap_dbg = r.b.boards.iter().find(|b| b.id == "ap").map(|b| (
        b.m.slot_mac(0),
        b.m.slot_mac(1),
        b.m.wifi_link().tx_frames(),
        b.m.wifi_link().rx_frames(),
        b.m.wifi_link().rx_dropped(),
        b.channel(),
        b.radio(),
    ));
    assert!(saw_net, "laptop did not list esp32-ap and refuse wrong password: {}\nap_dbg={ap_dbg:?}\nap_said={:?}", r.state("pc"), r.said.get("ap"));

    // Both boards scan and find esp32-ap.
    r.b.serial("c32", b"scan\n");
    assert!(r.until("c32", "scan:", 15_000).contains("[esp32-ap ch6]"));
    r.b.serial("c82", b"scan\n");
    assert!(r.until("c82", "scan:", 10_000).contains("[esp32-ap ch6]"));

    // Wrong password refused on ESP8266 and ESP32.
    r.b.serial("c82", b"join esp32-ap badpass12\n");
    let bad82 = r.until("c82", "join:", 12_000);
    assert!(!bad82.contains("join:3"), "c82 should not join with wrong password: {bad82}");

    // Join with right password: Laptop, ESP32, ESP8266.
    s.parts[3].props.insert("password".into(), json!("secret123"));
    r.b.set_scene(&s).unwrap();
    let mut pc_ip = String::new();
    for _ in 0..8000 {
        r.step();
        if let Some(ip) = r.state("pc")["ip"].as_str() { pc_ip = ip.to_string(); break; }
    }
    assert!(pc_ip.starts_with("192.168.4."), "laptop IP: {pc_ip}, state={}", r.state("pc"));
    let p = r.page("pc", "http://192.168.4.1/");
    assert_eq!(p["text"], format!("hello from esp32-ap to {pc_ip}"), "{p}");
    assert_eq!(r.ping("pc", "192.168.4.1")["got"], 4);
    assert!(r.page("pc", "http://93.184.215.14/")["error"].is_string(), "nothing leaves via board AP");

    r.b.serial("c32", b"join esp32-ap secret123\n");
    let j32 = r.until("c32", "join:3 192.168.4.", 15_000);
    r.b.serial("c32", b"get http://192.168.4.1/\n");
    let mut g32 = String::new();
    for _ in 0..16_000 {
        r.step();
        if r.said.get("c32").is_some_and(|s| s.contains("get:")) {
            g32 = r.said.remove("c32").unwrap();
            break;
        }
    }
    if !g32.contains("get:200 hello from esp32-ap") {
        let dbg = |id: &str| r.b.boards.iter().find(|b| b.id == id).map(|b| (
            b.radio(),
            b.channel(),
            b.m.wifi_link().tx_frames(),
            b.m.wifi_link().rx_frames(),
        ));
        panic!("c32 get failed: {g32:?} (j32={j32:?})\nap={:?}\nc32={:?}\nap_said={:?}", dbg("ap"), dbg("c32"), r.said.get("ap"));
    }
    assert!(g32.contains("192.168.4."), "{j32} {g32}");

    r.b.serial("c82", b"join esp32-ap secret123\n");
    let mut j82 = String::new();
    for _ in 0..15_000 {
        r.step();
        if r.said.get("c82").is_some_and(|s| s.contains("join:")) {
            j82 = r.said.remove("c82").unwrap();
            break;
        }
    }
    if !j82.contains("join:3 192.168.4.") {
        panic!("c82 join failed: {j82:?}\nc82_state={}\nap_said={:?}", r.state("c82"), r.said.get("ap"));
    }
    r.b.serial("c82", b"get http://192.168.4.1/\n");
    assert!(r.until("c82", "get:200 hello from esp32-ap", 8_000).contains("192.168.4."), "{j82}");

    r.b.serial("ap", b"n\n");
    assert!(r.until("ap", "ap:num 3", 3_000).contains("ap:num 3"));

    // Power off AP board: clients drop (ESP32 beacon-loss timeout is ~6 s, longer than VirtualSta's 3 s).
    s.parts[0].props.insert("usb".into(), json!(false));
    r.b.set_scene(&s).unwrap();
    let mut dropped = false;
    for _ in 0..6000 {
        r.step();
        if !r.state("pc")["joined"].as_bool().unwrap_or(false) { dropped = true; break; }
    }
    assert!(dropped, "laptop stayed joined after AP powered off: {}", r.state("pc"));
    r.b.serial("c82", b"st\n");
    assert!(!r.until("c82", "st:", 3_000).contains("st:3 "), "c82 stayed connected after AP powered off");
    let mut c32_dropped = false;
    for i in 0..20 {
        r.b.serial("c32", b"st\n");
        let st = r.until("c32", "st:", 3_000);
        if !st.contains("st:3 ") { c32_dropped = true; break; }
        for _ in 0..500 { r.step(); }
        if i == 19 { panic!("c32 stayed connected after AP powered off: {st:?}"); }
    }
    assert!(c32_dropped);
}

#[test]
fn esp8266_softap_serves_esp32_esp8266_and_laptop() {
    let mut s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "ap", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 0 } },
        { "id": "c32", "kind": "esp32", "pose": { "x": 200 } },
        { "id": "c82", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 400 } },
        { "id": "pc", "kind": "laptop", "props": { "ssid": "esp8266-ap", "password": "wrongpassword" }, "pose": { "x": 600 } },
    ] })).unwrap();
    let (ap_fw, sta32_fw, sta82_fw) = std::thread::scope(|t| {
        let a = t.spawn(|| builder::esp8266(ROOT.as_ref(), "nodemcu", AP_ESP8266_SKETCH).unwrap());
        let b = t.spawn(|| builder::arduino(ROOT.as_ref(), STA_SKETCH, &mut |_| {}).unwrap());
        let c = t.spawn(|| builder::esp8266(ROOT.as_ref(), "d1mini", STA_SKETCH).unwrap());
        (a.join().unwrap(), b.join().unwrap(), c.join().unwrap())
    });
    let mut r = Rig::new(&s);
    r.b.load_esp8266("ap", "nodemcu", Program::parse(&ap_fw).unwrap()).unwrap();
    r.b.load("c32", sta32_fw).unwrap();
    r.b.load_esp8266("c82", "d1mini", Program::parse(&sta82_fw).unwrap()).unwrap();
    assert!(r.until("ap", "ap:up 1 192.168.4.1", 10_000).contains("ap:up 1"));
    r.until("c32", "sta:ready", 15_000);
    if !r.said.get("c82").is_some_and(|x| x.contains("sta:ready")) { r.until("c82", "sta:ready", 10_000); }

    let mut saw_net = false;
    for _ in 0..8000 {
        r.step();
        let pc = r.state("pc");
        if pc["networks"].as_array().is_some_and(|a| a.iter().any(|n| n["ssid"] == "esp8266-ap" && n["secure"] == true && n["source"] == "board"))
            && pc["wifi"] == "Wrong password"
        {
            saw_net = true;
            break;
        }
    }
    assert!(saw_net, "laptop did not list esp8266-ap and refuse wrong password: {}", r.state("pc"));

    // Join laptop.
    s.parts[3].props.insert("password".into(), json!("pass12345"));
    r.b.set_scene(&s).unwrap();
    let mut pc_ip = String::new();
    for _ in 0..8000 {
        r.step();
        if let Some(ip) = r.state("pc")["ip"].as_str() { pc_ip = ip.to_string(); break; }
    }
    assert!(pc_ip.starts_with("192.168.4."), "laptop IP: {pc_ip}");
    assert_eq!(r.page("pc", "http://192.168.4.1/")["text"], format!("hello from esp8266-ap to {pc_ip}"));

    // Join ESP32 and ESP8266.
    r.b.serial("c32", b"join esp8266-ap pass12345\n");
    r.until("c32", "join:3 192.168.4.", 15_000);
    r.b.serial("c32", b"get http://192.168.4.1/\n");
    r.until("c32", "get:200 hello from esp8266-ap", 8_000);

    r.b.serial("c82", b"join esp8266-ap pass12345\n");
    r.until("c82", "join:3 192.168.4.", 15_000);
    r.b.serial("c82", b"get http://192.168.4.1/\n");
    r.until("c82", "get:200 hello from esp8266-ap", 8_000);

    assert_eq!(r.state("ap")["apClients"], 3);
    r.b.serial("ap", b"n\n");
    r.until("ap", "ap:num 3", 3_000);

    // Power off ESP8266 AP: clients drop.
    s.parts[0].props.insert("usb".into(), json!(false));
    r.b.set_scene(&s).unwrap();
    let mut dropped = false;
    for _ in 0..6000 {
        r.step();
        if !r.state("pc")["joined"].as_bool().unwrap_or(false) { dropped = true; break; }
    }
    assert!(dropped, "laptop stayed joined after ESP8266 AP powered off");
}

#[test]
fn ap_sta_works_beside_the_router() {
    let mut s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "a", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "b", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 200 } },
        { "id": "pc", "kind": "laptop", "props": { "ssid": "bridge32", "password": "bridgepass" }, "pose": { "x": 400 } },
        { "id": "r", "kind": "router", "props": { "ssid": "home", "password": "opensesame", "channel": 6 }, "pose": { "x": 1000 } },
    ] })).unwrap();
    let (fw32, fw82) = std::thread::scope(|t| {
        let a = t.spawn(|| builder::arduino(ROOT.as_ref(), AP_STA_SKETCH, &mut |_| {}).unwrap());
        let b = t.spawn(|| builder::esp8266(ROOT.as_ref(), "nodemcu", AP_STA_SKETCH).unwrap());
        (a.join().unwrap(), b.join().unwrap())
    });
    let mut r = Rig::new(&s);
    r.b.load("a", fw32).unwrap();
    r.b.load_esp8266("b", "nodemcu", Program::parse(&fw82).unwrap()).unwrap();
    assert!(r.until("a", "both:up 1 sta=10.0.2.15 ap=192.168.4.1", 15_000).contains("both:up 1"));
    if !r.said.get("b").is_some_and(|x| x.contains("both:up 1 sta=10.0.2.100 ap=192.168.4.1")) {
        r.until("b", "both:up 1 sta=10.0.2.100 ap=192.168.4.1", 15_000);
    }

    // Laptop joins bridge32 (not the router): sees router + both boards in networks list.
    let mut pc_ip = String::new();
    for _ in 0..8000 {
        r.step();
        if let Some(ip) = r.state("pc")["ip"].as_str() { pc_ip = ip.to_string(); break; }
    }
    assert!(pc_ip.starts_with("192.168.4."), "laptop IP on bridge32: {pc_ip}");
    assert_eq!(r.state("r")["clients"], 2, "router should only list the two boards, not laptop");
    assert_eq!(r.page("pc", "http://192.168.4.1/")["text"], format!("from bridge32 sta=10.0.2.15 you={pc_ip}"));

    // Switch laptop to bridge82.
    s.parts[2].props.insert("ssid".into(), json!("bridge82"));
    r.b.set_scene(&s).unwrap();
    let mut pc_ip2 = String::new();
    for _ in 0..8000 {
        r.step();
        if let Some(ip) = r.state("pc")["ip"].as_str() { pc_ip2 = ip.to_string(); break; }
    }
    assert!(pc_ip2.starts_with("192.168.4."), "laptop IP on bridge82: {pc_ip2}");
    assert_eq!(r.page("pc", "http://192.168.4.1/")["text"], format!("from bridge82 sta=10.0.2.100 you={pc_ip2}"));
    assert_eq!(r.state("r")["clients"], 2);
}

const ESPNOW82_ENC_SKETCH: &str = r#"
#include <ESP8266WiFi.h>
#include <espnow.h>
uint8_t kok[16] = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16};
uint8_t lmk[16] = {'L','M','K','-','s','e','c','r','e','t','-','1','2','3','4','5'};
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  wifi_set_channel(1);
  if (esp_now_init() != 0) { Serial.println("now:init-fail"); return; }
  esp_now_set_self_role(ESP_NOW_ROLE_COMBO);
  esp_now_set_kok(kok, 16);
  esp_now_register_recv_cb([](uint8_t *mac, uint8_t *data, uint8_t len) {
    Serial.printf("rx:%.*s\n", (int)len, (const char*)data);
  });
  esp_now_register_send_cb([](uint8_t *, uint8_t st) {
    Serial.printf("tx:%u\n", st);
  });
  uint8_t bc[6] = {0xff,0xff,0xff,0xff,0xff,0xff};
  Serial.printf("bc_enc:%d\n", esp_now_add_peer(bc, ESP_NOW_ROLE_SLAVE, 1, lmk, 16));
  Serial.printf("bad_len:%d\n", esp_now_set_kok(kok, 8));
  Serial.printf("mac:%s\n", WiFi.macAddress().c_str());
  Serial.println("now:ready");
}
bool parseMac(const String& s, uint8_t out[6]) {
  int v[6];
  if (sscanf(s.c_str(), "%x:%x:%x:%x:%x:%x", &v[0],&v[1],&v[2],&v[3],&v[4],&v[5]) != 6) return false;
  for (int i = 0; i < 6; i++) out[i] = (uint8_t)v[i];
  return true;
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String line = Serial.readStringUntil('\n');
  line.trim();
  uint8_t m[6];
  if (line.startsWith("peer ")) {
    if (parseMac(line.substring(5), m)) {
      int r = esp_now_add_peer(m, ESP_NOW_ROLE_COMBO, 1, lmk, 16);
      uint8_t all_c = 0, enc_c = 0, got[16] = {0}, gl = 0;
      esp_now_get_cnt_info(&all_c, &enc_c);
      int gk = esp_now_get_peer_key(m, got, &gl);
      Serial.printf("peer:%d cnt=%u/%u gk=%d/%u match=%d\n", r, all_c, enc_c, gk, gl, memcmp(got, lmk, 16) == 0);
    }
  } else if (line.startsWith("wrong ")) {
    uint8_t bad[16]; memcpy(bad, lmk, 16); bad[0] ^= 0xff;
    if (parseMac(line.substring(6), m)) {
      Serial.printf("wrong:%d\n", esp_now_add_peer(m, ESP_NOW_ROLE_COMBO, 1, bad, 16));
    }
  } else if (line.startsWith("plain ")) {
    if (parseMac(line.substring(6), m)) {
      Serial.printf("plain:%d\n", esp_now_add_peer(m, ESP_NOW_ROLE_COMBO, 1, nullptr, 0));
    }
  } else if (line.startsWith("send ")) {
    int sp = line.indexOf(' ', 5);
    if (sp > 0 && parseMac(line.substring(5, sp), m)) {
      String msg = line.substring(sp + 1);
      Serial.printf("send:%d\n", esp_now_send(m, (uint8_t*)msg.c_str(), msg.length()));
    }
  }
}
"#;

#[test]
fn esp8266_encrypted_espnow() {
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "a", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 0 } },
        { "id": "b", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 200 } },
        { "id": "c", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 400 } },
    ] })).unwrap();
    let (fw_a, fw_b) = std::thread::scope(|t| {
        let a = t.spawn(|| builder::esp8266(ROOT.as_ref(), "nodemcu", ESPNOW82_ENC_SKETCH).unwrap());
        let b = t.spawn(|| builder::esp8266(ROOT.as_ref(), "d1mini", ESPNOW82_ENC_SKETCH).unwrap());
        (a.join().unwrap(), b.join().unwrap())
    });
    let mut r = Rig::new(&s);
    r.b.load_esp8266("a", "nodemcu", Program::parse(&fw_a).unwrap()).unwrap();
    r.b.load_esp8266("b", "d1mini", Program::parse(&fw_b).unwrap()).unwrap();
    r.b.load_esp8266("c", "d1mini", Program::parse(&fw_b).unwrap()).unwrap();

    let extract_mac = |s: &str| s.lines().find_map(|l| l.trim().strip_prefix("mac:")).unwrap().to_string();
    let mac_a_out = r.until("a", "now:ready", 5_000);
    assert!(mac_a_out.contains("bc_enc:-1") && mac_a_out.contains("bad_len:-1"), "{mac_a_out}");
    let mac_a = extract_mac(&mac_a_out);
    let mac_b = extract_mac(&r.until("b", "now:ready", 5_000));
    let mac_c = extract_mac(&r.until("c", "now:ready", 5_000));

    // Add peers: a <-> b (same LMK), a -> c (c has wrong LMK).
    r.b.serial("a", format!("peer {mac_b}\n").as_bytes());
    assert!(r.until("a", "peer:0 cnt=1/1 gk=0/16 match=1", 2_000).contains("match=1"));
    r.b.serial("b", format!("peer {mac_a}\n").as_bytes());
    assert!(r.until("b", "peer:0 cnt=1/1", 2_000).contains("cnt=1/1"));
    r.b.serial("a", format!("peer {mac_c}\n").as_bytes());
    assert!(r.until("a", "peer:0 cnt=2/2", 2_000).contains("cnt=2/2"));
    r.b.serial("c", format!("wrong {mac_a}\n").as_bytes());
    assert!(r.until("c", "wrong:0", 2_000).contains("wrong:0"));

    // Encrypted ESP8266 <-> ESP8266 succeeds; wrong-key peer `c` acknowledges and reads nothing.
    r.b.serial("a", format!("send {mac_b} hi-82\n").as_bytes());
    assert!(r.until("b", "rx:hi-82", 2_000).contains("rx:hi-82"));
    assert!(r.until("a", "tx:0", 2_000).contains("tx:0"));
    r.b.serial("a", format!("send {mac_c} no-leak\n").as_bytes());
    assert!(r.until("a", "tx:0", 2_000).contains("tx:0"), "the radio acknowledges by address, whatever the key");
    for _ in 0..200 { r.step(); }
    assert!(!r.said.get("c").is_some_and(|x| x.contains("no-leak")), "wrong-key peer must not decode");

    // Plaintext from a peer configured with an LMK (`b` expects encrypted from `a`) is refused.
    // Re-adding `a` as plaintext on `c` and sending to `b` verifies `b` won't accept plain if `a` were unencrypted.
    r.b.serial("c", format!("plain {mac_b}\n").as_bytes());
    assert!(r.until("c", "plain:0", 2_000).contains("plain:0"));
    r.b.serial("b", format!("peer {mac_c}\n").as_bytes());
    assert!(r.until("b", "peer:0 cnt=2/2", 2_000).contains("cnt=2/2"));
    r.b.serial("c", format!("send {mac_b} spoof-plain\n").as_bytes());
    assert!(r.until("c", "tx:0", 2_000).contains("tx:0"));
    for _ in 0..200 { r.step(); }
    assert!(!r.said.get("b").is_some_and(|x| x.contains("spoof-plain")), "encrypted peer must reject plaintext");
}

const ESPNOW_MIXED_SKETCH: &str = r#"
#ifdef ESP8266
#include <ESP8266WiFi.h>
#include <espnow.h>
#else
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#endif
uint8_t lmk[17] = "LMK-secret-12345";
bool parseMac(const String& s, uint8_t out[6]) {
  int v[6];
  if (sscanf(s.c_str(), "%x:%x:%x:%x:%x:%x", &v[0],&v[1],&v[2],&v[3],&v[4],&v[5]) != 6) return false;
  for (int i = 0; i < 6; i++) out[i] = (uint8_t)v[i];
  return true;
}
int primary(const char* key) {
#ifdef ESP8266
  return esp_now_set_kok((uint8_t*)key, 16);
#else
  return esp_now_set_pmk((const uint8_t*)key);
#endif
}
int pair(uint8_t* m, uint8_t* key) {
  esp_now_del_peer(m);
#ifdef ESP8266
  return esp_now_add_peer(m, ESP_NOW_ROLE_COMBO, 1, key, 16);
#else
  esp_now_peer_info_t p = {}; memcpy(p.peer_addr, m, 6); memcpy(p.lmk, key, 16); p.channel = 1; p.encrypt = true;
  return esp_now_add_peer(&p);
#endif
}
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
#ifdef ESP8266
  WiFi.disconnect(); wifi_set_channel(1);
  esp_now_init(); esp_now_set_self_role(ESP_NOW_ROLE_COMBO);
  esp_now_register_recv_cb([](uint8_t*, uint8_t* data, uint8_t len) { Serial.printf("rx:%.*s\n", (int)len, (const char*)data); });
  esp_now_register_send_cb([](uint8_t*, uint8_t st) { Serial.printf("tx:%u\n", st); });
#else
  esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
  esp_now_init();
  esp_now_register_recv_cb([](const esp_now_recv_info_t*, const uint8_t* data, int len) { Serial.printf("rx:%.*s\n", len, (const char*)data); });
  esp_now_register_send_cb([](const wifi_tx_info_t*, esp_now_send_status_t st) { Serial.printf("tx:%d\n", st); });
#endif
  while (WiFi.macAddress() == "00:00:00:00:00:00") delay(5);
  Serial.printf("mac:%s\nnow:ready\n", WiFi.macAddress().c_str());
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String line = Serial.readStringUntil('\n'); line.trim();
  uint8_t m[6];
  if (line == "primary") Serial.printf("primary:%d\n", primary("PPPPQQQQRRRRSSSS"));
  else if (line.startsWith("pair ") && parseMac(line.substring(5), m)) Serial.printf("pair:%d\n", pair(m, lmk));
  else if (line.startsWith("wrong ") && parseMac(line.substring(6), m)) { uint8_t bad[16]; memcpy(bad, lmk, 16); bad[0] ^= 1; Serial.printf("pair:%d\n", pair(m, bad)); }
  else if (line.startsWith("send ") && parseMac(line.substring(5, 22), m)) { String t = line.substring(23); esp_now_send(m, (uint8_t*)t.c_str(), t.length()); }
}
"#;

/// The ESP8266 and both kinds of ESP32 read each other's encrypted packets, with the primary key of the SDKs and with one
/// of the sketch, and only with the right keys.
#[test]
fn encrypted_espnow_between_esp8266_and_esp32() {
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "old", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 0 } },
        { "id": "big", "kind": "esp32", "props": {}, "pose": { "x": 200 } },
        { "id": "risc", "kind": "esp32c3", "props": {}, "pose": { "x": 400 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load_esp8266("old", "nodemcu", Program::parse(&builder::esp8266(ROOT.as_ref(), "nodemcu", ESPNOW_MIXED_SKETCH).unwrap()).unwrap()).unwrap();
    for id in ["big", "risc"] {
        let kind = if id == "big" { "esp32" } else { "esp32c3" };
        r.b.load(id, builder::arduino_for(ROOT.as_ref(), kind, ESPNOW_MIXED_SKETCH, &mut |_| ()).unwrap()).unwrap();
    }
    let ids = ["old", "big", "risc"];
    let macs = ids.map(|id| r.until(id, "now:ready", 8_000).lines().find_map(|l| l.trim().strip_prefix("mac:").map(String::from)).unwrap());
    let ways = || (0..3).flat_map(|a| (0..3).filter(move |b| *b != a).map(move |b| (a, b)));
    let tell = |r: &mut Rig, id: &str, line: String, answer: &str| { r.b.serial(id, format!("{line}\n").as_bytes()); r.until(id, answer, 3_000) };
    for primary in [false, true] {
        if primary { for id in ids { tell(&mut r, id, "primary".into(), "primary:0"); } }
        for (a, b) in ways() { tell(&mut r, ids[a], format!("pair {}", macs[b]), "pair:0"); }
        for (a, b) in ways() {
            r.said.clear();
            let text = format!("{}-to-{}-{primary}", ids[a], ids[b]);
            r.b.serial(ids[a], format!("send {} {text}\n", macs[b]).as_bytes());
            r.until(ids[b], &format!("rx:{text}"), 3_000);
            r.until(ids[a], "tx:0", 3_000);
        }
    }
    // another key at one end: acknowledged by the radio, and never read
    for (a, b) in [(0, 1), (1, 0), (1, 2)] {
        tell(&mut r, ids[b], format!("wrong {}", macs[a]), "pair:0");
        r.said.clear();
        tell(&mut r, ids[a], format!("send {} no-leak", macs[b]), "tx:0");
        for _ in 0..200 { r.step(); }
        assert!(!r.said.get(ids[b]).is_some_and(|x| x.contains("rx:")), "{} read a packet with another key", ids[b]);
        tell(&mut r, ids[b], format!("pair {}", macs[a]), "pair:0");
    }
}

const HTTPS82_SKETCH: &str = r#"
#include <ESP8266WiFi.h>
#include <WiFiClientSecure.h>
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("home", "opensesame");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.println("tls:net");
}
String readBody(BearSSL::WiFiClientSecure& c, int port) {
  if (!c.connect("10.0.2.2", port)) {
    char err[96] = {0};
    c.getLastSSLError(err, sizeof(err));
    return String("connect-fail:") + err;
  }
  c.print("GET / HTTP/1.0\r\nHost: 10.0.2.2\r\nConnection: close\r\n\r\n");
  String out;
  unsigned long t0 = millis();
  while ((c.connected() || c.available()) && millis() - t0 < 20000) {
    while (c.available()) out += (char)c.read();
    delay(5);
  }
  c.stop();
  return out.indexOf("200") >= 0 ? "ok" : String("bad:") + out.substring(0, 60);
}
void loop() {
  if (!Serial.available()) { delay(10); return; }
  String line = Serial.readStringUntil('\n');
  line.trim();
  if (line.startsWith("insec ")) {
    int port = line.substring(6).toInt();
    BearSSL::WiFiClientSecure c;
    c.setBufferSizes(1024, 512);
    c.setInsecure();
    unsigned long t0 = millis();
    String res = readBody(c, port);
    Serial.printf("insec:%s dt=%lums\n", res.c_str(), millis() - t0);
  } else if (line.startsWith("fp ")) {
    int sp = line.indexOf(' ', 3);
    int port = line.substring(3, sp).toInt();
    String fp = line.substring(sp + 1);
    BearSSL::WiFiClientSecure c;
    c.setBufferSizes(1024, 512);
    c.setFingerprint(fp.c_str());
    unsigned long t0 = millis();
    String res = readBody(c, port);
    Serial.printf("fp:%s dt=%lums\n", res.c_str(), millis() - t0);
  } else if (line.startsWith("badfp ")) {
    int port = line.substring(6).toInt();
    BearSSL::WiFiClientSecure c;
    c.setBufferSizes(1024, 512);
    c.setFingerprint("00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00");
    String res = readBody(c, port);
    Serial.printf("badfp:%s\n", res.c_str());
  }
}
"#;

#[test]
fn esp8266_https_client_bearssl() {
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    struct KillChild(Child);
    impl Drop for KillChild {
        fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); }
    }
    let dir = std::env::temp_dir().join(format!("esp8266-tls-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let key = dir.join("key.pem");
    let cert = dir.join("cert.pem");
    let ok = Command::new("openssl")
        .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-nodes", "-keyout"]).arg(&key).arg("-out").arg(&cert)
        .args(["-days", "30", "-subj", "/CN=10.0.2.2"])
        .stdout(Stdio::null()).stderr(Stdio::null()).status().unwrap();
    assert!(ok.success(), "openssl req failed");
    let fp_out = Command::new("openssl")
        .args(["x509", "-noout", "-fingerprint", "-sha1", "-in"]).arg(&cert)
        .output().unwrap();
    let fp_str = String::from_utf8(fp_out.stdout).unwrap();
    let fp = fp_str.split('=').nth(1).unwrap().trim().to_string();

    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let _srv = KillChild(Command::new("openssl")
        .args(["s_server", "-accept", &format!("127.0.0.1:{port}"), "-cert"]).arg(&cert)
        .arg("-key").arg(&key).args(["-www", "-quiet"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().unwrap());
    let ready_at = Instant::now();
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(ready_at.elapsed() < Duration::from_secs(5), "openssl s_server did not listen");
        std::thread::sleep(Duration::from_millis(25));
    }

    let fw = builder::esp8266(ROOT.as_ref(), "nodemcu", HTTPS82_SKETCH).unwrap();
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "b", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 0 } },
        { "id": "r", "kind": "router", "props": { "ssid": "home", "password": "opensesame" }, "pose": { "x": 500 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load_esp8266("b", "nodemcu", Program::parse(&fw).unwrap()).unwrap();
    r.until("b", "tls:net", 15_000);

    let t0 = Instant::now();
    r.b.serial("b", format!("insec {port}\n").as_bytes());
    let insec = r.until("b", "insec:", 60_000);
    let insec_wall = t0.elapsed();
    assert!(insec.contains("insec:ok"), "{insec}");
    eprintln!("[tls] setInsecure: {insec:?} wall={insec_wall:?}");

    let t1 = Instant::now();
    r.b.serial("b", format!("fp {port} {fp}\n").as_bytes());
    let fpok = r.until("b", "fp:", 60_000);
    let fp_wall = t1.elapsed();
    assert!(fpok.contains("fp:ok"), "{fpok}");
    eprintln!("[tls] setFingerprint: {fpok:?} wall={fp_wall:?}");

    r.b.serial("b", format!("badfp {port}\n").as_bytes());
    let bad = r.until("b", "badfp:", 60_000);
    assert!(bad.contains("connect-fail:"), "wrong fingerprint must fail: {bad}");
    eprintln!("[tls] wrong fingerprint: {bad:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

fn esp8266_ota_sketch(tag: &str) -> String {
    format!(r#"
#include <Arduino.h>
void setup() {{
  Serial.begin(115200);
  Serial.println("ota:{tag}");
  Serial.printf("sz=%u free=%u cfg=%d\n", ESP.getSketchSize(), ESP.getFreeSketchSpace(), ESP.checkFlashConfig(false));
}}
void loop() {{
  if (!Serial.available()) {{ delay(5); return; }}
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd.startsWith("ota ")) {{
    size_t total = (size_t)cmd.substring(4).toInt();
    if (!Update.begin(total)) {{ Serial.printf("begin-fail:%u\n", Update.getError()); return; }}
    Serial.println("ota:send");
    size_t got = 0, next_ack = 512;
    uint8_t buf[256];
    unsigned long last = millis();
    while (got < total && millis() - last < 30000) {{
      int n = Serial.available();
      if (n > 0) {{
        int take = n > (int)sizeof(buf) ? (int)sizeof(buf) : n;
        if ((size_t)take > total - got) take = (int)(total - got);
        int r = Serial.readBytes(buf, take);
        if (r > 0) {{
          if (Update.write(buf, r) != (size_t)r) {{ Serial.printf("write-fail:%u\n", Update.getError()); Update.end(); return; }}
          got += r;
          last = millis();
          if (got >= next_ack || got == total) {{
            Serial.printf("ack:%u\n", (unsigned)got);
            next_ack = got + 512;
          }}
        }}
      }} else {{
        delay(1);
      }}
    }}
    bool ok = Update.end(false);
    Serial.printf("end:%d got=%u err=%u\n", ok ? 1 : 0, (unsigned)got, Update.getError());
    Serial.flush();
    if (ok) ESP.restart();
  }}
}}
"#)
}

#[test]
fn esp8266_ota_update_and_corrupt_rollback() {
    let (elf1, bin1) = builder::esp8266_image(ROOT.as_ref(), "d1mini", &esp8266_ota_sketch("v1")).unwrap();
    let (elf2, bin2) = builder::esp8266_image(ROOT.as_ref(), "d1mini", &esp8266_ota_sketch("v2")).unwrap();
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "b", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 0 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load_esp8266("b", "d1mini", Program::parse_with_bin(&elf1, Some(&bin1)).unwrap()).unwrap();
    r.b.register_esp8266_ota("b", &bin2, Program::parse_with_bin(&elf2, Some(&bin2)).unwrap()).unwrap();
    let boot = r.until("b", "cfg=", 5_000);
    assert!(boot.contains("ota:v1") && boot.contains("cfg=1"), "{boot}");

    let stream = |r: &mut Rig, image: &[u8]| {
        r.b.serial("b", format!("ota {}\n", image.len()).as_bytes());
        r.until("b", "ota:send", 3_000);
        let mut sent = 0usize;
        for chunk in image.chunks(512) {
            r.b.serial("b", chunk);
            sent += chunk.len();
            r.until("b", &format!("ack:{sent}"), 10_000);
        }
    };

    // Corrupt image (flipped payload byte): eboot rejects with @cp:9 and keeps v1.
    let mut bad = bin2.clone();
    bad[0x2000] ^= 0xff;
    stream(&mut r, &bad);
    let fail = r.until("b", "ota:v1", 25_000);
    assert!(fail.contains("@cp:9"), "corrupt image must trigger @cp:9: {fail}");

    // Valid registered image: eboot copies with @cp:0 and boots v2.
    stream(&mut r, &bin2);
    let ok = r.until("b", "ota:v2", 25_000);
    assert!(ok.contains("@cp:0"), "valid image must trigger @cp:0: {ok}");
}

const ESP32_OTA_SKETCH: &str = r#"
#include <Arduino.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <esp_image_format.h>
void setup() {
  Serial.begin(115200);
  const esp_partition_t *run = esp_ota_get_running_partition();
  Serial.printf("part:%s\n", run ? run->label : "none");
  if (run && strcmp(run->label, "app0") == 0) {
    esp_partition_pos_t pos = { run->address, run->size };
    esp_image_metadata_t meta = {};
    if (esp_image_verify(ESP_IMAGE_VERIFY_SILENT, &pos, &meta) != ESP_OK) {
      Serial.println("ota:verify-fail");
      return;
    }
    size_t len = meta.image_len;
    if (!Update.begin(len, U_FLASH)) { Serial.println("ota:begin-fail"); return; }
    uint8_t buf[1024];
    for (size_t off = 0; off < len; off += sizeof(buf)) {
      size_t n = (len - off < sizeof(buf)) ? (len - off) : sizeof(buf);
      esp_partition_read(run, off, buf, n);
      if (Update.write(buf, n) != n) { Serial.println("ota:write-fail"); return; }
    }
    if (!Update.end(true)) { Serial.println("ota:end-fail"); return; }
    Serial.println("ota:switched");
    Serial.flush();
    ESP.restart();
  }
}
void loop() { delay(50); }
"#;

#[test]
fn esp32_ota_switches_partitions() {
    let fw = builder::arduino(ROOT.as_ref(), ESP32_OTA_SKETCH, &mut |_| {}).unwrap();
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "e", "kind": "esp32", "pose": { "x": 0 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load("e", fw).unwrap();
    let out1 = r.until("e", "ota:switched", 60_000);
    assert!(out1.contains("part:app0"), "{out1}");
    let out2 = r.until("e", "part:app1", 30_000);
    assert!(out2.contains("part:app1"), "{out2}");
}

const SLEEP82_SKETCH: &str = r#"
#include <ESP8266WiFi.h>
extern "C" {
#include "user_interface.h"
}
volatile int woke = 0;
void onWake() { woke++; }
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  delay(20);
  Serial.println("sleep:radio");
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd == "modem") {
    WiFi.mode(WIFI_OFF);
    delay(20);
    Serial.println("sleep:modem");
  } else if (cmd == "light") {
    wifi_fpm_set_sleep_type(LIGHT_SLEEP_T);
    wifi_fpm_open();
    wifi_fpm_set_wakeup_cb(onWake);
    int rc = wifi_fpm_do_sleep(150000);
    Serial.printf("sleep:light:%d\n", rc);
    delay(200);
    wifi_fpm_close();
    Serial.printf("sleep:woke:%d\n", woke);
  } else if (cmd == "deep") {
    Serial.println("sleep:deep");
    Serial.flush();
    ESP.deepSleep(0);
  }
}
"#;

const SLEEP32_SKETCH: &str = r#"
#include <Arduino.h>
#include <esp_sleep.h>
void setup() {
  Serial.begin(115200);
  delay(20);
  Serial.println("s32:awake");
  Serial.flush();
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd == "deep") {
    Serial.println("s32:deep");
    Serial.flush();
    esp_sleep_enable_timer_wakeup(2000000);
    esp_deep_sleep_start();
  }
}
"#;

#[test]
fn sleep_current_on_bench_battery() {
    let fw82 = builder::esp8266(ROOT.as_ref(), "d1mini", SLEEP82_SKETCH).unwrap();
    let fw32 = builder::arduino(ROOT.as_ref(), SLEEP32_SKETCH, &mut |_| {}).unwrap();
    let s: Scene = serde_json::from_value(json!({
        "parts": [
            { "id": "b", "kind": "d1mini", "props": { "firmware": true, "usb": false }, "pose": { "x": 0 } },
            { "id": "psu", "kind": "supply", "props": { "volts": 3.3, "on": true }, "pose": { "x": 200 } },
            { "id": "e", "kind": "esp32", "props": { "usb": false }, "pose": { "x": 500 } },
            { "id": "psu32", "kind": "supply", "props": { "volts": 5.0, "on": true }, "pose": { "x": 700 } },
        ],
        "wires": [
            { "a": "psu.+", "b": "b.3V3" }, { "a": "psu.-", "b": "b.GND" },
            { "a": "psu32.+", "b": "e.VIN" }, { "a": "psu32.-", "b": "e.GND" },
        ]
    })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load_esp8266("b", "d1mini", Program::parse(&fw82).unwrap()).unwrap();
    r.b.load("e", fw32).unwrap();
    r.until("b", "sleep:radio", 5_000);
    for _ in 0..10 { r.step(); }
    let ma_radio = r.b.state()["parts"]["b"]["ma"].as_f64().unwrap();
    let psu_radio = r.b.state()["parts"]["psu"]["ma"].as_f64().unwrap_or(0.0);
    assert!((ma_radio - 70.0).abs() < 1.0 && psu_radio > 50.0, "radio ma={ma_radio} psu={psu_radio}");

    r.b.serial("b", b"modem\n");
    r.until("b", "sleep:modem", 2_000);
    for _ in 0..10 { r.step(); }
    let ma_modem = r.b.state()["parts"]["b"]["ma"].as_f64().unwrap();
    let psu_modem = r.b.state()["parts"]["psu"]["ma"].as_f64().unwrap_or(0.0);
    assert!((ma_modem - 15.0).abs() < 0.5 && psu_modem < 25.0 && psu_modem > 10.0, "modem ma={ma_modem} psu={psu_modem}");

    r.b.serial("b", b"light\n");
    assert!(r.until("b", "sleep:light:0", 2_000).contains("sleep:light:0"));
    for _ in 0..20 { r.step(); }
    let ma_light = r.b.state()["parts"]["b"]["ma"].as_f64().unwrap();
    let psu_light = r.b.state()["parts"]["psu"]["ma"].as_f64().unwrap_or(0.0);
    assert!((ma_light - 0.9).abs() < 0.1 && psu_light < 2.0, "light ma={ma_light} psu={psu_light}");
    assert!(r.until("b", "sleep:woke:1", 2_000).contains("sleep:woke:1"));

    r.b.serial("b", b"deep\n");
    r.until("b", "sleep:deep", 2_000);
    for _ in 0..150 { r.step(); }
    let ma_deep = r.b.state()["parts"]["b"]["ma"].as_f64().unwrap();
    assert!(ma_deep <= 0.05, "deep ma={ma_deep}");

    r.until("e", "s32:awake", 15_000);
    let e_awake = r.b.state()["parts"]["psu32"]["ma"].as_f64().unwrap_or(0.0);
    r.b.serial("e", b"deep\n");
    r.until("e", "s32:deep", 2_000);
    for _ in 0..50 { r.step(); }
    let e_deep = r.b.state()["parts"]["psu32"]["ma"].as_f64().unwrap_or(0.0);
    assert!(e_awake > 30.0 && e_deep < e_awake / 2.0, "esp32 awake={e_awake} deep={e_deep}");
    eprintln!("[sleep] esp8266 ma radio={ma_radio}/{psu_radio} modem={ma_modem}/{psu_modem} light={ma_light}/{psu_light} deep={ma_deep}; esp32 psu awake={e_awake} deep={e_deep}");
}

#[test]
fn esp8266_boot_straps_select_rom_mode() {
    let fw = builder::esp8266(ROOT.as_ref(), "d1mini", "void setup(){ Serial.begin(115200); Serial.println(\"sketch:booted\"); } void loop(){ delay(10); }").unwrap();
    for (strap_pin, rail, want) in [("D3", "GND", "boot mode:(1,6)"), ("D4", "GND", "boot mode:(2,6)"), ("D8", "3V3", "boot mode:(7,6)")] {
        let s: Scene = serde_json::from_value(json!({
            "parts": [{ "id": "b", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 0 } }],
            "wires": [{ "a": format!("b.{strap_pin}"), "b": format!("b.{rail}") }],
        })).unwrap();
        let mut r = Rig::new(&s);
        r.b.load_esp8266("b", "d1mini", Program::parse(&fw).unwrap()).unwrap();
        for _ in 0..100 { r.step(); }
        let out = r.said.get("b").cloned().unwrap_or_default();
        assert!(out.contains("ets Jan  8 2013") && out.contains(want), "{strap_pin}->{rail}: {out:?}");
        assert!(!out.contains("sketch:booted"), "{strap_pin}->{rail} must not boot sketch: {out:?}");
        let st = r.b.state()["parts"]["b"].clone();
        assert_eq!(st["baud"].as_u64(), Some(74880), "{st}");
    }
    // Remove strap and reset -> normal boot runs sketch.
    let s_ok: Scene = serde_json::from_value(json!({
        "parts": [{ "id": "b", "kind": "d1mini", "props": { "firmware": true }, "pose": { "x": 0 } }],
    })).unwrap();
    let mut r = Rig::new(&s_ok);
    r.b.load_esp8266("b", "d1mini", Program::parse(&fw).unwrap()).unwrap();
    assert!(r.until("b", "sketch:booted", 3_000).contains("sketch:booted"));
}

const BLE32_SKETCH: &str = r#"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#define SVC_UUID "12345678-1234-1234-1234-1234567890ab"
#define CHR_UUID "abcdefab-1234-1234-1234-abcdefabcdef"
BLECharacteristic *chr;
class WriteCb : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    String v = c->getValue();
    Serial.printf("ble:wr=%s\n", v.c_str());
    c->setValue("ack");
    c->notify();
  }
};
void setup() {
  Serial.begin(115200);
  BLEDevice::init("bench");
  BLEServer *srv = BLEDevice::createServer();
  BLEService *svc = srv->createService(SVC_UUID);
  chr = svc->createCharacteristic(CHR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_NOTIFY);
  chr->addDescriptor(new BLE2902());
  chr->setValue("hello");
  chr->setCallbacks(new WriteCb());
  svc->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SVC_UUID);
  adv->start();
  Serial.println("ble:advertising");
}
void loop() { delay(50); }
"#;

#[test]
fn esp32_ble_advertises_and_accepts_laptop_commands() {
    let fw = builder::arduino(ROOT.as_ref(), BLE32_SKETCH, &mut |_| {}).unwrap();
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "e", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "pc", "kind": "laptop", "pose": { "x": 300 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load("e", fw).unwrap();
    r.until("e", "ble:advertising", 30_000);
    for _ in 0..100 { r.step(); }
    let ble_list = r.b.state()["parts"]["pc"]["ble"].clone();
    assert_eq!(ble_list[0]["advertising"], json!(true), "{ble_list}");
    assert_eq!(ble_list[0]["name"], json!("bench"), "{ble_list}");

    r.b.laptop("pc", &json!({ "do": "ble", "board": "e", "cmd": "connect" }));
    for _ in 0..400 { r.step(); }
    assert_eq!(r.b.state()["parts"]["pc"]["ble"][0]["connected"], json!(true));
    r.b.laptop("pc", &json!({ "do": "ble", "board": "e", "cmd": "discover" }));
    for _ in 0..400 { r.step(); }
    let events: Vec<String> = r.news.iter().filter(|e| e["k"] == "ble").filter_map(|e| e["text"].as_str().map(String::from)).collect();
    let chr_line = events.iter().find(|l| l.contains("characteristic") && l.contains("abcdefab")).cloned().unwrap_or_else(|| panic!("no chr in {events:?}"));
    let handle = chr_line.split("handle=").nth(1).unwrap().split_whitespace().next().unwrap().to_string();
    r.b.laptop("pc", &json!({ "do": "ble", "board": "e", "cmd": format!("read {handle}") }));
    for _ in 0..200 { r.step(); }
    let events: Vec<String> = r.news.iter().filter(|e| e["k"] == "ble").filter_map(|e| e["text"].as_str().map(String::from)).collect();
    assert!(events.iter().any(|l| l.contains("read ") && l.contains("hello")), "{events:?}");
    // Pick the CCCD (0x2902) belonging to our characteristic (after `handle=0x002a`), not GATT 0x2a05's 0x0004.
    let chr_pos = events.iter().position(|l| l.contains("attribute handle=") && l.contains("abcdefab")).unwrap();
    let cccd_line = events[chr_pos + 1..].iter().find(|l| l.contains("uuid=2902")).cloned();
    if let Some(cccd) = cccd_line {
        let ch = cccd.split("handle=").nth(1).unwrap().split_whitespace().next().unwrap();
        r.b.laptop("pc", &json!({ "do": "ble", "board": "e", "cmd": format!("write {ch} 0100") }));
        for _ in 0..200 { r.step(); }
    }
    r.b.laptop("pc", &json!({ "do": "ble", "board": "e", "cmd": format!("write {handle} 6869") }));
    assert!(r.until("e", "ble:wr=hi", 5_000).contains("ble:wr=hi"));
    for _ in 0..200 { r.step(); }
    let events: Vec<String> = r.news.iter().filter(|e| e["k"] == "ble").filter_map(|e| e["text"].as_str().map(String::from)).collect();
    assert!(events.iter().any(|l| l.contains("notification") && l.contains("ack")), "{events:?}");
}
