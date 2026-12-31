//! Serial data between boards of different kinds: hardware UARTs and pins that a sketch drives itself.
use lab::bench::{Bench, Scene};
use lab::builder;
use lab::catalog::Catalog;
use serde_json::{json, Value};
use std::collections::HashMap;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

struct Rig { bench: Bench, logs: HashMap<String, String> }
impl Rig {
    fn new(boards: &[(&str, &str)], wires: &[&str]) -> Rig {
        let parts: Vec<Value> = boards.iter().map(|(id, kind)| json!({ "id": id, "kind": kind, "props": { "firmware": true, "usb": true } })).collect();
        let wires: Vec<Value> = wires.iter().map(|w| { let (a, b) = w.split_once(' ').unwrap(); json!({ "a": a, "b": b }) }).collect();
        let scene: Scene = serde_json::from_value(json!({ "parts": parts, "wires": wires })).unwrap();
        let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
        bench.set_scene(&scene).unwrap();
        let mut r = Rig { bench, logs: HashMap::new() };
        r.run(5);
        r
    }
    fn avr(&mut self, id: &str, kind: &str, source: &str) {
        let hex = builder::avr(ROOT.as_ref(), kind, source).unwrap_or_else(|e| panic!("{kind}: {e}"));
        self.bench.load_avr_hex(id, Some(kind), &hex).unwrap();
    }
    fn esp32(&mut self, id: &str, source: &str) {
        let f = builder::arduino(ROOT.as_ref(), source, &mut |_| {}).unwrap_or_else(|e| panic!("{id}: {e}"));
        self.bench.load(id, f).unwrap();
    }
    fn esp8266(&mut self, id: &str, kind: &str, source: &str) {
        let elf = builder::esp8266(ROOT.as_ref(), kind, source).unwrap_or_else(|e| panic!("{id}: {e}"));
        self.bench.load_esp8266(id, kind, lab::esp8266::Program::parse(&elf).unwrap()).unwrap();
    }
    fn run(&mut self, ms: u64) {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            let avr = self.bench.fabric.borrow_mut().take_avr_serial();
            let esp: Vec<(String, Vec<u8>)> = self.bench.boards.iter_mut().map(|b| (b.id.clone(), std::mem::take(&mut b.serial))).collect();
            let lx = self.bench.fabric.borrow_mut().take_esp8266_serial();
            for (id, bytes) in avr.into_iter().chain(esp).chain(lx) { self.logs.entry(id).or_default().push_str(&String::from_utf8_lossy(&bytes)); }
        }
    }
    fn wait(&mut self, id: &str, want: &str, ms: u64) {
        for _ in 0..ms { self.run(1); if self.logs.get(id).is_some_and(|l| l.contains(want)) { return; } }
        let faults: Vec<_> = ["n"].iter().filter_map(|n| self.bench.inspect_esp8266(n)).map(|l| l["fault"].clone()).collect();
        panic!("{id} never said {want:?}: {:#?} {faults:?}", self.logs);
    }
}

const SOFT: &str = r#"
#include <SoftwareSerial.h>
SoftwareSerial link(10, 11);
String line;
void setup() { Serial.begin(115200); link.begin(9600); }
void loop() {
  static unsigned long last = 0;
  if (millis() - last > 150) { last = millis(); link.println("soft says 7"); }
  while (link.available()) { char c = link.read(); if (c == '\n') { Serial.println("GOT " + line); line = ""; } else if (c >= ' ') line += c; }
}
"#;

#[test]
fn an_uno_with_software_serial_talks_with_an_esp32() {
    let mut r = Rig::new(&[("u", "uno"), ("e", "esp32")], &["u.GND e.GND", "u.D11 e.16", "e.17 u.D10"]);
    r.avr("u", "uno", SOFT);
    r.esp32("e", r#"
void setup() { Serial.begin(115200); Serial2.begin(9600, SERIAL_8N1, 16, 17); }
void loop() {
  static uint32_t last = 0;
  if (millis() - last > 150) { last = millis(); Serial2.println("esp says 42"); }
  if (Serial2.available()) { String s = Serial2.readStringUntil('\n'); s.trim(); Serial.println("GOT " + s); }
}
"#);
    r.wait("e", "GOT soft says 7", 3000);
    r.wait("u", "GOT esp says 42", 1000);
}

#[test]
fn an_uno_with_software_serial_talks_with_the_port_of_a_mega() {
    let mut r = Rig::new(&[("u", "uno"), ("m", "mega")], &["u.GND m.GND", "u.D11 m.D19", "m.D18 u.D10"]);
    r.avr("u", "uno", SOFT);
    r.avr("m", "mega", r#"
String line;
void setup() { Serial.begin(115200); Serial1.begin(9600); }
void loop() {
  // SoftwareSerial is deaf while it sends, so the Mega answers instead of talking at the same time.
  while (Serial1.available()) { char c = Serial1.read(); if (c == '\n') { Serial.println("GOT " + line); line = ""; Serial1.println("mega says 42"); } else if (c >= ' ') line += c; }
}
"#);
    r.wait("m", "GOT soft says 7", 1000);
    r.wait("u", "GOT mega says 42", 1000);
}

/// `Serial` on D7 and D8 after `swap()`, `Serial1` on D4 for the log.
#[test]
fn an_esp8266_talks_with_an_esp32_through_its_swapped_port() {
    let mut r = Rig::new(&[("n", "nodemcu"), ("e", "esp32"), ("u", "uno")], &["n.GND e.GND", "n.D8 e.16", "e.17 n.D7", "u.GND n.GND", "n.D4 u.D10"]);
    r.esp8266("n", "nodemcu", r#"
void setup() { Serial.begin(115200); while (!Serial) delay(1); Serial.println("before the swap"); Serial.flush(); Serial.swap(); Serial1.begin(9600); }
void loop() {
  static uint32_t last = 0;
  if (millis() - last > 150) { last = millis(); Serial.println("node says 5"); }
  if (Serial.available()) { String s = Serial.readStringUntil('\n'); s.trim(); Serial1.println("GOT " + s); }
}
"#);
    r.esp32("e", r#"
void setup() { Serial.begin(115200); Serial2.begin(115200, SERIAL_8N1, 16, 17); }
void loop() {
  if (Serial2.available()) { String s = Serial2.readStringUntil('\n'); s.trim(); Serial.println("GOT " + s); Serial2.println("esp says 42"); }
}
"#);
    r.avr("u", "uno", &SOFT.replace("link.println(\"soft says 7\");", ""));
    r.wait("e", "GOT node says 5", 3000);
    r.wait("u", "GOT GOT esp says 42", 1000);
    // the USB chip sits on the other pins
    assert!(r.logs["n"].contains("before the swap") && !r.logs["n"].contains("node says"), "{:#?}", r.logs);
}

#[test]
fn software_serial_of_an_esp8266_hears_ports_and_pins() {
    let mut r = Rig::new(&[("n", "d1mini"), ("u", "uno"), ("m", "mega")], &["n.GND u.GND", "n.GND m.GND", "n.D1 u.D10", "u.D11 n.D2", "m.D18 n.D5", "n.D6 m.D19"]);
    r.esp8266("n", "d1mini", r#"
#include <SoftwareSerial.h>
SoftwareSerial uno(D2, D1), mega(D5, D6);
void hear(SoftwareSerial &s, const char *name) { if (s.available()) { String t = s.readStringUntil('\n'); t.trim(); Serial.println(String(name) + t); } }
void setup() { Serial.begin(115200); uno.begin(9600); mega.begin(9600); }
void loop() {
  static uint32_t last = 0;
  if (millis() - last > 200) { last = millis(); uno.println("to the Uno"); mega.println("to the Mega"); }
  hear(uno, "UNO "); hear(mega, "MEGA "); delay(1);
}
"#);
    r.avr("u", "uno", r#"
#include <SoftwareSerial.h>
SoftwareSerial link(10, 11);
String line;
void setup() { Serial.begin(115200); link.begin(9600); }
void loop() { while (link.available()) { char c = link.read(); if (c == '\n') { Serial.println("GOT " + line); line = ""; delay(20); link.println("uno heard you"); } else if (c >= ' ') line += c; } }
"#);
    r.avr("m", "mega", r#"
String line;
void setup() { Serial.begin(115200); Serial1.begin(9600); }
void loop() { while (Serial1.available()) { char c = Serial1.read(); if (c == '\n') { Serial.println("GOT " + line); line = ""; delay(60); Serial1.println("mega heard you"); } else if (c >= ' ') line += c; } }
"#);
    r.wait("u", "GOT to the Uno", 2000);
    r.wait("m", "GOT to the Mega", 2000);
    r.wait("n", "UNO uno heard you", 2000);
    r.wait("n", "MEGA mega heard you", 2000);
}

#[test]
fn an_esp8266_sends_and_receives_long_blocks_whole() {
    let mut r = Rig::new(&[("n", "nodemcu"), ("e", "esp32")], &["n.GND e.GND", "n.D8 e.16", "e.17 n.D7"]);
    // The receive buffer grows after other memory was taken, which must stay as it was.
    r.esp8266("n", "nodemcu", r#"
uint8_t block[6000]; uint8_t* guard; bool sent = false; uint32_t got = 0, sum = 0;
void setup() {
  Serial.begin(460800); guard = (uint8_t*)malloc(3000); memset(guard, 0xA5, 3000);
  size_t room = Serial.setRxBufferSize(2000); Serial.println(); Serial.printf("room %u\n", room); Serial.flush(); Serial.swap();
  Serial1.begin(115200);
  for (int i = 0; i < 6000; i++) block[i] = i * 7;
  delay(300); Serial.write(block, 6000); delay(400);
  while (Serial.available()) { sum += Serial.read(); got++; }
  bool whole = true; for (int i = 0; i < 3000; i++) whole &= guard[i] == 0xA5;
  Serial.flush(); Serial.swap(); Serial.printf("got %u sum %u guard %d\n", got, sum, whole);
}
void loop() {}
"#);
    r.esp32("e", r#"
uint32_t got = 0, sum = 0;
void setup() { Serial.begin(115200); Serial2.setRxBufferSize(8192); Serial2.begin(460800, SERIAL_8N1, 16, 17); }
void loop() {
  while (Serial2.available()) { sum += Serial2.read(); if (++got == 6000) { Serial.printf("got %u sum %u\n", got, sum); for (int i = 0; i < 1500; i++) Serial2.write((uint8_t)(i * 3)); } }
}
"#);
    let sum = |n: u32, k: u32| (0..n).map(|i| i * k & 0xff).sum::<u32>();
    r.wait("e", &format!("got 6000 sum {}", sum(6000, 7)), 4000);
    r.wait("n", &format!("got 1500 sum {} guard 1", sum(1500, 3)), 2000);
    assert!(r.logs["n"].contains("room 2000"), "{:#?}", r.logs);
}

/// What is still in the port when a sketch restarts the chip goes out whole, and the text of the
/// next start follows it.
#[test]
fn an_esp8266_that_restarts_finishes_what_it_was_sending() {
    let mut r = Rig::new(&[("n", "nodemcu"), ("e", "esp32")], &["n.GND e.GND", "n.D8 e.16", "e.17 n.D7"]);
    r.esp32("e", r#"
void setup() { Serial.begin(115200); Serial2.begin(9600, SERIAL_8N1, 16, 17); }
void loop() { if (Serial2.available()) { String s = Serial2.readStringUntil('\n'); s.trim(); Serial.println("GOT " + s); } }
"#);
    r.run(400);
    r.esp8266("n", "nodemcu", r#"
#include <user_interface.h>
void setup() {
  bool again = ESP.getResetInfoPtr()->reason == REASON_SOFT_RESTART;
  Serial.begin(9600); Serial.swap();
  if (again) { Serial.println("second start"); return; }
  delay(20); Serial.println("0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 last words"); ESP.restart();
}
void loop() { delay(10); }
"#);
    r.wait("e", "second start", 3000);
    assert!(r.logs["e"].contains("GOT 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 last words"), "{:#?}", r.logs);
    assert!(r.logs["e"].contains("GOT second start"), "{:#?}", r.logs);
}
