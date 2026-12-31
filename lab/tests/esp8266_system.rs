//! EEPROM, deep sleep and the router, run by sketches that the official core
//! compiled. Network peers are this test's own sockets on 127.0.0.1.
use lab::{
    bench::{Bench, Scene, Wire},
    builder,
    catalog::Catalog,
    esp8266::Program,
};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

fn compile(source: &str) -> Vec<u8> {
    builder::esp8266(Path::new(ROOT), "nodemcu", source).unwrap()
}
fn scene(parts: Value, wires: &[(&str, &str)]) -> Scene {
    let mut s: Scene = serde_json::from_value(json!({ "parts": parts })).unwrap();
    s.wires = wires
        .iter()
        .map(|(a, b)| Wire { a: (*a).into(), b: (*b).into(), ..Default::default() })
        .collect();
    s
}
fn rig(s: &Scene) -> Bench {
    let mut b = Bench::new(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), vec![]);
    b.set_scene(s).unwrap();
    b
}
fn load(b: &mut Bench, id: &str, elf: &[u8]) {
    b.load_esp8266(id, "nodemcu", Program::parse(elf).unwrap()).unwrap();
}
fn state(b: &mut Bench, id: &str) -> Value {
    let s = b.state()["parts"][id].clone();
    assert!(s["fault"].is_null(), "{s}");
    s
}
/// Steps until the board's serial output has `text` in it. Returns all of it.
fn until(b: &mut Bench, id: &str, text: &str, ms: usize) -> String {
    let mut out = String::new();
    for _ in 0..ms {
        b.step_ms().unwrap();
        for (from, bytes) in b.fabric.borrow_mut().take_esp8266_serial() {
            if from == id {
                out += &String::from_utf8_lossy(&bytes);
            }
        }
        if out.contains(text) {
            return out;
        }
    }
    panic!("{id} never printed {text:?}: {out}\n{}", b.state()["parts"][id]);
}

const EEPROM: &str = r#"
#include <EEPROM.h>
#include <LittleFS.h>
void setup() {
  Serial.begin(115200);
  EEPROM.begin(64);
  uint8_t n = EEPROM.read(0); if (n == 0xff) n = 0;
  LittleFS.begin();
  File f = LittleFS.open("/log", "a"); f.print('x'); f.close();
  f = LittleFS.open("/log", "r"); size_t size = f.size(); f.close();
  EEPROM.write(0, n + 1);
  Serial.printf("boot %u, file %u, %s, commit %d.\n", n, size, ESP.getResetReason().c_str(), EEPROM.commit());
}
void loop() { if (Serial.read() == 'r') ESP.restart(); delay(5); }
"#;

#[test]
fn eeprom_and_files_outlive_resets_uploads_and_power() {
    let elf = compile(EEPROM);
    let mut s = scene(json!([{"id":"b","kind":"nodemcu","props":{"firmware":true}}]), &[]);
    let mut b = rig(&s);
    load(&mut b, "b", &elf);
    assert!(until(&mut b, "b", ".\n", 4000).contains("boot 0, file 1, Power On, commit 1"));
    b.serial("b", b"r");
    assert!(until(&mut b, "b", "commit 1.", 4000).contains("boot 1, file 2, Software/System restart"));
    b.reset("b").unwrap();
    assert!(until(&mut b, "b", "commit 1.", 4000).contains("boot 2, file 3, External System"));
    load(&mut b, "b", &elf);
    until(&mut b, "b", "boot 3, file 4", 4000);
    s.parts[0].props.insert("usb".into(), json!(false));
    b.set_scene(&s).unwrap();
    for _ in 0..30 { b.step_ms().unwrap(); }
    s.parts[0].props.insert("usb".into(), json!(true));
    b.set_scene(&s).unwrap();
    until(&mut b, "b", "boot 4, file 5, Power On", 4000);
    // the project stores it, and a new bench gets it back
    let saved = b.flash_changes(true);
    assert_eq!(saved[0]["id"], "b");
    let mut again = rig(&s);
    again.restore_flash("b", &saved[0]["data"]);
    load(&mut again, "b", &elf);
    until(&mut again, "b", "boot 5, file 6", 4000);
    again.restore_flash("b", &Value::Null);
    again.reset("b").unwrap();
    until(&mut again, "b", "boot 0, file 1", 4000);
}

const SLEEP: &str = r#"
struct { uint32_t magic, n; } keep;
void setup() {
  Serial.begin(115200);
  pinMode(D1, OUTPUT); digitalWrite(D1, HIGH);
  ESP.rtcUserMemoryRead(0, (uint32_t*)&keep, sizeof keep);
  if (keep.magic != 0x5afe5afe) { keep.magic = 0x5afe5afe; keep.n = 0; }
  Serial.printf("wake %u, %s.\n", keep.n++, ESP.getResetReason().c_str());
  ESP.rtcUserMemoryWrite(0, (uint32_t*)&keep, sizeof keep);
  delay(20);
  ESP.deepSleep(500000);
  Serial.println("never printed");
}
void loop() { Serial.println("never printed"); }
"#;

#[test]
fn deep_sleep_ends_only_through_the_wire_to_reset() {
    let elf = compile(SLEEP);
    let mut s = scene(
        json!([{"id":"b","kind":"nodemcu","props":{"firmware":true}}, {"id":"r","kind":"resistor"}]),
        &[("b.D1", "r.1"), ("r.2", "b.GND"), ("b.D0", "b.RST")],
    );
    let mut b = rig(&s);
    load(&mut b, "b", &elf);
    until(&mut b, "b", "wake 0, Power On.", 200);
    for _ in 0..200 { b.step_ms().unwrap(); }
    let parts = state(&mut b, "b");
    assert_eq!(parts["asleep"], "Wakes in 1 s", "{parts}");
    assert!(parts["pins"]["D1"].as_f64().unwrap() < 0.1 && parts["pins"]["D0"].as_f64().unwrap() > 3.0, "{parts}");
    let started = b.now_ms();
    let text = until(&mut b, "b", "wake 1, Deep-Sleep Wake.", 1000);
    assert!(!text.contains("never") && (380..460).contains(&(b.now_ms() - started)), "{} {text}", b.now_ms() - started);
    until(&mut b, "b", "wake 2, Deep-Sleep Wake.", 1000);
    // without the wire the timer ends and nothing happens, except advice
    s.wires.pop();
    b.set_scene(&s).unwrap();
    for _ in 0..1500 { b.step_ms().unwrap(); }
    assert!(b.fabric.borrow_mut().take_esp8266_serial().is_empty());
    assert_eq!(state(&mut b, "b")["asleep"], "Until RST goes low");
    let warnings = b.state()["warnings"].to_string();
    assert!(warnings.contains("Wire D0 to RST"), "{warnings}");
    // the RST button wakes it, and the RTC memory is still there
    b.touch("b", &json!({"RST":true}));
    for _ in 0..20 { b.step_ms().unwrap(); }
    b.touch("b", &json!({"RST":false}));
    until(&mut b, "b", "wake 3, Deep-Sleep Wake.", 200);
    // without power it is not
    s.parts[0].props.insert("usb".into(), json!(false));
    b.set_scene(&s).unwrap();
    for _ in 0..30 { b.step_ms().unwrap(); }
    s.parts[0].props.insert("usb".into(), json!(true));
    b.set_scene(&s).unwrap();
    until(&mut b, "b", "wake 0, Power On.", 200);
}

const NETWORK: &str = r#"
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPClient.h>
ESP8266WebServer server(80);
int hits = 0;
void join(const char* name, const char* password) {
  WiFi.begin(name, password);
  uint32_t t = millis();
  while (WiFi.status() != WL_CONNECTED && WiFi.status() != WL_WRONG_PASSWORD && WiFi.status() != WL_NO_SSID_AVAIL && millis() - t < 8000) delay(20);
  Serial.printf("%s: status %d\n", name, WiFi.status());
}
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.onStationModeGotIP([](const WiFiEventStationModeGotIP& e) { static int n; (void)n; Serial.println("event got ip " + e.ip.toString()); });
  static auto left = WiFi.onStationModeDisconnected([](const WiFiEventStationModeDisconnected& e) { Serial.printf("event left %d\n", e.reason); });
  int n = WiFi.scanNetworks();
  Serial.printf("found %d: %s, channel %d, secured %d\n", n, WiFi.SSID(0).c_str(), WiFi.channel(0), WiFi.encryptionType(0) != ENC_TYPE_NONE);
  join("elsewhere", "password1");
  join("home", "wrong password");
  join("home", "opensesame");
  Serial.println("address " + WiFi.localIP().toString() + " gateway " + WiFi.gatewayIP().toString());
  Serial.printf("signal ok %d\n", WiFi.RSSI() < -10 && WiFi.RSSI() > -80);
  server.on("/", [] { server.send(200, "text/plain", "hits " + String(++hits)); });
  server.on("/big", [] { String s; s.reserve(6000); while (s.length() < 6000) s += "0123456789"; server.send(200, "text/plain", s); });
  server.begin();
  Serial.println("serving");
}
void loop() {
  server.handleClient();
  if (Serial.available()) {
    String url = Serial.readStringUntil('\n');
    WiFiClient client; HTTPClient http;
    http.begin(client, url);
    int code = http.GET();
    Serial.printf("GET %d ", code); Serial.println(http.getString() + ".");
    http.end();
  }
}
"#;

/// Asks for a page through the port that the board's address links to, while the bench runs.
fn fetch(b: &mut Bench, port: u64, path: &str) -> String {
    let (port, path) = (port as u16, path.to_string());
    let get = std::thread::spawn(move || {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        write!(s, "GET {path} HTTP/1.1\r\nHost: board\r\nConnection: close\r\n\r\n").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    });
    let t = Instant::now();
    while !get.is_finished() && t.elapsed() < Duration::from_secs(30) {
        b.step_ms().unwrap();
        std::thread::sleep(Duration::from_micros(200));
    }
    get.join().unwrap()
}

#[test]
fn boards_join_the_router_serve_pages_and_reach_each_other() {
    let elf = compile(NETWORK);
    let mut s = scene(
        json!([
            {"id":"b","kind":"nodemcu","props":{"firmware":true},"pose":{"x":0,"y":0,"z":0}},
            {"id":"c","kind":"nodemcu","props":{"firmware":true},"pose":{"x":100,"y":0,"z":0}},
            {"id":"net","kind":"router","props":{"ssid":"home","password":"opensesame","channel":11},"pose":{"x":0,"y":400,"z":0}}
        ]),
        &[],
    );
    let mut b = rig(&s);
    load(&mut b, "b", &elf);
    let text = until(&mut b, "b", "serving", 20000);
    for line in [
        "found 1: home, channel 11, secured 1",
        "event left 201", "elsewhere: status 1",
        "event left 15", "home: status 6",
        "home: status 3", "address 10.0.2.100 gateway 10.0.2.2", "signal ok 1",
    ] {
        assert!(text.contains(line), "{line}: {text}");
    }
    load(&mut b, "c", &elf);
    assert!(until(&mut b, "c", "serving", 20000).contains("address 10.0.2.101"));
    let (one, two) = (state(&mut b, "b"), state(&mut b, "c"));
    assert_eq!((&one["ip"], &one["wifi"], &one["channel"]), (&json!("10.0.2.100"), &json!("Connected to home"), &json!(11)));
    assert_eq!(state(&mut b, "net")["clients"], 2);
    // from this computer to a board
    let web = one["web"].as_u64().unwrap();
    assert!(fetch(&mut b, web, "/").ends_with("hits 1"));
    let big = fetch(&mut b, two["web"].as_u64().unwrap(), "/big");
    assert!(big.starts_with("HTTP/1.1 200 OK") && big.ends_with(&"0123456789".repeat(600)), "{} bytes", big.len());
    // from one board to the other
    b.serial("c", b"http://10.0.2.100/\n");
    until(&mut b, "c", "GET 200 hits 2.", 20000);
    // out through the router, whose own address stands for this computer
    let host = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = host.local_addr().unwrap().port();
    let serve = std::thread::spawn(move || {
        let (mut c, _) = host.accept().unwrap();
        let mut head = [0; 2048];
        let n = c.read(&mut head).unwrap();
        c.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello").unwrap();
        String::from_utf8_lossy(&head[..n]).into_owned()
    });
    b.serial("b", format!("http://10.0.2.2:{port}/data\n").as_bytes());
    until(&mut b, "b", "GET 200 hello.", 30000);
    assert!(serve.join().unwrap().starts_with("GET /data HTTP/1.1"));
    // the router goes off and comes back
    s.parts[2].props.insert("on".into(), json!(false));
    b.set_scene(&s).unwrap();
    until(&mut b, "b", "event left 201", 10000);
    let off = state(&mut b, "b");
    assert!(off["ip"].is_null() && off["wifi"] == "No router is switched on", "{off}");
    s.parts[2].props.insert("on".into(), json!(true));
    b.set_scene(&s).unwrap();
    for _ in 0..8000 { b.step_ms().unwrap(); }
    let web = state(&mut b, "b")["web"].as_u64().unwrap();
    assert!(fetch(&mut b, web, "/").ends_with("hits 3"));
}
