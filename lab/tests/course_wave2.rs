//! Integration tests for all second-wave parts using real compiled ESP32 firmware sketches:
//! rtc (DS3231), matrix (MAX7219 + chaining), meter, irrx + remote (NEC), flame, sound (+ buzzer),
//! hall, tilt, touchpad, loadcell (HX711), pca9685, funcgen, and rfid (MFRC522).
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::{json, Value};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

struct Rig { bench: Bench }
impl Rig {
    fn new(parts: &[&str], wires: &[&str]) -> Rig {
        let parts: Vec<Value> = parts.iter().map(|p| {
            let mut w = p.splitn(3, ' ');
            let (id, kind) = (w.next().unwrap(), w.next().unwrap());
            let mut v = json!({"id": id, "kind": kind, "props": serde_json::from_str::<Value>(w.next().unwrap_or("{}")).unwrap()});
            if let Some(obj) = v["props"].as_object_mut() {
                if let Some(pose) = obj.remove("_pose") { v["pose"] = pose; }
            }
            v
        }).collect();
        let wires: Vec<Value> = wires.iter().flat_map(|w| {
            let e: Vec<&str> = w.split(' ').collect();
            e.windows(2).map(|p| json!({"a": p[0], "b": p[1]})).collect::<Vec<_>>()
        }).collect();
        let scene: Scene = serde_json::from_value(json!({"parts": parts, "wires": wires})).unwrap();
        let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
        bench.set_scene(&scene).unwrap();
        Rig { bench }
    }
    fn load_source(&mut self, id: &str, source: &str) {
        let mut log = String::new();
        let image = builder::arduino(ROOT.as_ref(), source, &mut |l| { log += l; log += "\n"; })
            .unwrap_or_else(|e| panic!("{e}\n{log}"));
        self.bench.load(id, image).unwrap();
    }
    fn run(&mut self, ms: u64) { for _ in 0..ms { self.bench.step_ms().unwrap(); } }
    fn wait(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            if let Some(l) = self.text(id).split('\n').rev().skip(1).find(|l| l.contains(want)) {
                return l.into();
            }
        }
        panic!("{id} never said {want:?} in {ms} ms. Output:\n{}\n{:#}", self.text(id), self.state());
    }
    fn text(&self, id: &str) -> String {
        self.bench.boards.iter().find(|b| b.id == id)
            .map(|b| String::from_utf8_lossy(&b.serial).into_owned()).unwrap_or_default()
    }
    fn clear(&mut self, id: &str) {
        if let Some(b) = self.bench.boards.iter_mut().find(|b| b.id == id) { b.serial.clear(); }
    }
    fn state(&mut self) -> Value { self.bench.state() }
    fn part(&mut self, id: &str) -> Value { self.state()["parts"][id].clone() }
    fn warned(&mut self, text: &str) -> bool {
        self.state()["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains(text))
    }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, tol: f64) {
    assert!((got - want).abs() <= tol, "{what}: got {got}, expected {want} ± {tol}");
}

// --------------------------------------------------------------------------- 1. RTC (DS3231)

#[test]
fn rtc_ds3231_time_alarm_sqw_and_battery() {
    let sketch = r#"
#include <Wire.h>
uint8_t rd(uint8_t r) {
  Wire.beginTransmission(0x68); Wire.write(r); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1); return Wire.available() ? Wire.read() : 0xFF;
}
void wr(uint8_t r, uint8_t v) {
  Wire.beginTransmission(0x68); Wire.write(r); Wire.write(v); Wire.endTransmission();
}
void setup() {
  Serial.begin(115200);
  pinMode(18, INPUT);
  Wire.begin(21, 22);
  Wire.beginTransmission(0x68);
  Serial.print("ping="); Serial.println(Wire.endTransmission());
  uint8_t s = rd(0), m = rd(1), h = rd(2), d = rd(4), mo = rd(5), y = rd(6);
  uint8_t tm = rd(0x11), tl = rd(0x12);
  Serial.printf("t=%02x-%02x-%02x %02x:%02x:%02x temp=%u.%u\n", y, mo, d, h, m, s, tm, (tl >> 6) * 25);
  // Set Alarm 1 to match seconds = 0x01 (A1M2..A1M4 = 1)
  wr(0x07, 0x01); wr(0x08, 0x80); wr(0x09, 0x80); wr(0x0A, 0x80);
  wr(0x0F, rd(0x0F) & ~0x03);
  wr(0x0E, 0x05); // INTCN=1, A1IE=1
}
void loop() {
  if (Serial.available()) {
    char c = Serial.read();
    if (c == 'c') { wr(0x0F, rd(0x0F) & ~0x01); Serial.println("cleared"); }
    if (c == 'q') { wr(0x0E, 0x00); Serial.println("sqw1hz"); }
  }
  static uint32_t last = 0;
  if (millis() - last > 300) {
    last = millis();
    Serial.printf("s=%02x stat=%02x sqw=%d\n", rd(0), rd(0x0F), digitalRead(18));
  }
  delay(20);
}
"#;
    let mut r = Rig::new(
        &["b esp32", "clk rtc {\"start_time\":\"2026-02-28 23:59:58\",\"battery\":true,\"celsius\":24.5}"],
        &["b.3V3 clk.V+", "b.GND clk.GND", "b.21 clk.SDA", "b.22 clk.SCL", "b.18 clk.SQW"],
    );
    r.load_source("b", sketch);
    assert_eq!(r.wait("b", "ping=", 3000).trim(), "ping=0");
    let tline = r.wait("b", "t=", 1000);
    assert!(tline.contains("t=26-02-28 23:59:58 temp=24.50"), "{tline}");
    assert_eq!(r.part("clk")["lit"], json!(true));
    // Wait past 00:00:01 -> non-leap year rolls Feb 28 -> Mar 01 and Alarm 1 pulls SQW low!
    r.run(3600);
    assert!(r.part("clk")["time"].as_str().unwrap().starts_with("2026-03-01 00:00:"), "{}", r.part("clk"));
    r.clear("b");
    let aline = r.wait("b", "sqw=0", 2000);
    assert!(aline.contains("stat=") && aline.contains("sqw=0"), "{aline}");
    r.bench.serial("b", b"c");
    r.wait("b", "cleared", 500);
    r.clear("b");
    r.wait("b", "sqw=1", 2000);

    // Unpowered RTC with battery=false loses time and sets OSF=1.
    let mut off_nobat = Rig::new(
        &[
            "b esp32",
            "p supply {\"on\":true,\"volts\":3.3,\"amps\":1.0}",
            "clk rtc {\"start_time\":\"2026-06-15 12:00:00\",\"battery\":false}",
        ],
        &["p.+ clk.V+", "p.- clk.GND b.GND", "b.21 clk.SDA", "b.22 clk.SCL"],
    );
    off_nobat.run(20);
    let mut s: Scene = serde_json::from_value(json!({
        "parts": [
            {"id": "b", "kind": "esp32"},
            {"id": "p", "kind": "supply", "props": {"on": false, "volts": 3.3, "amps": 1.0}},
            {"id": "clk", "kind": "rtc", "props": {"start_time": "2026-06-15 12:00:00", "battery": false}}
        ],
        "wires": [
            {"a": "p.+", "b": "clk.V+"}, {"a": "p.-", "b": "clk.GND"},
            {"a": "clk.GND", "b": "b.GND"}, {"a": "b.21", "b": "clk.SDA"}, {"a": "b.22", "b": "clk.SCL"}
        ]
    })).unwrap();
    off_nobat.bench.set_scene(&s).unwrap();
    off_nobat.run(50);
    assert_eq!(off_nobat.part("clk")["lit"], json!(false));
    assert_eq!(off_nobat.part("clk")["time"], json!("2000-01-01 00:00:00"));
    s.parts[1].props.insert("on".into(), json!(true));
    off_nobat.bench.set_scene(&s).unwrap();
    off_nobat.run(20);
    assert_eq!(off_nobat.part("clk")["lit"], json!(true));
}

// --------------------------------------------------------------------------- 2. MATRIX (MAX7219)

#[test]
fn matrix_max7219_spi_and_chained_shiftout() {
    let spi_sketch = r#"
#include <SPI.h>
void send(uint8_t reg, uint8_t val) {
  digitalWrite(5, LOW);
  SPI.transfer(reg);
  SPI.transfer(val);
  digitalWrite(5, HIGH);
}
void setup() {
  Serial.begin(115200);
  pinMode(5, OUTPUT); digitalWrite(5, HIGH);
  SPI.begin(18, 19, 23, 5);
  send(0x0F, 0x00); // test off
  send(0x09, 0x00); // raw matrix
  send(0x0B, 0x07); // scan all 8 rows
  send(0x0A, 0x08); // mid intensity
  send(0x0C, 0x01); // wake from shutdown
  for (uint8_t r = 1; r <= 8; r++) send(r, (uint8_t)(1 << (r - 1)));
  Serial.println("mx_done");
}
void loop() { delay(50); }
"#;
    let mut r = Rig::new(
        &["b esp32", "m matrix", "p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}"],
        &["p.+ m.V+", "p.- m.GND b.GND", "b.18 m.CLK", "b.23 m.DIN", "b.5 m.CS"],
    );
    r.load_source("b", spi_sketch);
    r.wait("b", "mx_done", 3000);
    r.run(20);
    let m = r.part("m");
    assert_eq!(m["rows"], json!([1, 2, 4, 8, 16, 32, 64, 128]));
    near("matrix bright", m["bright"].as_f64().unwrap(), 17.0 / 31.0, 0.01);
    assert!(r.part("p")["ma"].as_f64().unwrap() > 10.0, "lit matrix draws current");

    // Two chained matrices using shiftOut (bit-exact DOUT -> DIN propagation on CLK falling edge).
    let chain_sketch = r#"
void put16(uint8_t reg, uint8_t val) {
  shiftOut(23, 18, MSBFIRST, reg);
  shiftOut(23, 18, MSBFIRST, val);
}
void pair(uint8_t reg, uint8_t m2, uint8_t m1) {
  digitalWrite(5, LOW);
  put16(reg, m2);
  put16(reg, m1);
  digitalWrite(5, HIGH);
}
void setup() {
  Serial.begin(115200);
  pinMode(5, OUTPUT); pinMode(18, OUTPUT); pinMode(23, OUTPUT);
  digitalWrite(5, HIGH); digitalWrite(18, LOW);
  pair(0x0F, 0x00, 0x00);
  pair(0x09, 0x00, 0x00);
  pair(0x0B, 0x07, 0x07);
  pair(0x0A, 0x0F, 0x04);
  pair(0x0C, 0x01, 0x01);
  pair(0x01, 0xAA, 0x55);
  Serial.println("chain_done");
}
void loop() { delay(50); }
"#;
    let mut rc = Rig::new(
        &["b esp32", "m1 matrix", "m2 matrix", "p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}"],
        &[
            "p.+ m1.V+", "m1.V+2 m2.V+",
            "p.- m1.GND b.GND", "m1.GND2 m2.GND",
            "b.18 m1.CLK", "m1.CLK2 m2.CLK",
            "b.5 m1.CS", "m1.CS2 m2.CS",
            "b.23 m1.DIN", "m1.DOUT m2.DIN",
        ],
    );
    rc.load_source("b", chain_sketch);
    rc.wait("b", "chain_done", 3000);
    rc.run(20);
    assert_eq!(rc.part("m1")["rows"][0], json!(0x55));
    assert_eq!(rc.part("m2")["rows"][0], json!(0xAA));
    near("m1 bright", rc.part("m1")["bright"].as_f64().unwrap(), 9.0 / 31.0, 0.01);
    near("m2 bright", rc.part("m2")["bright"].as_f64().unwrap(), 1.0, 0.01);
}

// --------------------------------------------------------------------------- 3. METER & FUNCGEN

#[test]
fn meter_modes_fuse_and_funcgen_scope() {
    // Voltmeter (10 Mohm barely loads a 100 kohm divider)
    let mut vm = Rig::new(
        &[
            "p supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}",
            "r1 resistor {\"ohms\":100000}", "r2 resistor {\"ohms\":100000}",
            "mm meter {\"mode\":\"V\"}",
        ],
        &["p.+ r1.1", "r1.2 r2.1 mm.V", "r2.2 p.- mm.COM"],
    );
    vm.run(20);
    let m = vm.part("mm");
    assert_eq!(m["unit"], json!("V"));
    near("voltmeter reading", m["text"].as_str().unwrap().parse().unwrap(), 2.49, 0.04);

    // Ammeter (0.1 ohm shunt) measures 50 mA, then blows fuse on 1 A.
    let mut am = Rig::new(
        &["p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}", "r resistor {\"ohms\":100}", "mm meter {\"mode\":\"mA\"}"],
        &["p.+ mm.A", "mm.COM r.1", "r.2 p.-"],
    );
    am.run(20);
    near("ammeter reading mA", am.part("mm")["text"].as_str().unwrap().parse().unwrap(), 50.0, 0.5);

    let mut blow = Rig::new(
        &["p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}", "r resistor {\"ohms\":5}", "mm meter {\"mode\":\"mA\"}"],
        &["p.+ mm.A", "mm.COM r.1", "r.2 p.-"],
    );
    blow.run(20);
    assert_eq!(blow.part("mm")["text"], json!("FUSE"));
    assert!(blow.warned("fuse"));

    // Ohmmeter and Continuity Beep
    let mut om = Rig::new(
        &["r resistor {\"ohms\":1000}", "mm meter {\"mode\":\"Ohm\"}"],
        &["mm.V r.1", "r.2 mm.COM"],
    );
    om.run(20);
    assert_eq!(om.part("mm")["unit"], json!("kΩ"));
    near("ohmmeter 1k", om.part("mm")["text"].as_str().unwrap().parse().unwrap(), 1.0, 0.02);

    let mut bp = Rig::new(
        &["r resistor {\"ohms\":10}", "mm meter {\"mode\":\"Beep\"}"],
        &["mm.V r.1", "r.2 mm.COM"],
    );
    bp.run(20);
    assert_eq!(bp.part("mm")["beep"], json!(true));

    let mut bp_open = Rig::new(
        &["r resistor {\"ohms\":200}", "mm meter {\"mode\":\"Beep\"}"],
        &["mm.V r.1", "r.2 mm.COM"],
    );
    bp_open.run(20);
    assert_eq!(bp_open.part("mm")["beep"], json!(false));

    // Function generator 50 ohm source loaded by 50 ohm resistor divides amplitude in half!
    let mut fg = Rig::new(
        &["g funcgen {\"on\":true,\"shape\":\"Square\",\"hertz\":500,\"volts\":4.0,\"offset\":2.0}", "r resistor {\"ohms\":50}"],
        &["g.OUT r.1", "r.2 g.GND"],
    );
    fg.bench.fabric.borrow_mut().probe(vec!["g.OUT".into()]);
    fg.run(20);
    let seen = fg.bench.seen();
    let arr = seen.as_array().unwrap();
    let max_v = arr.iter().filter_map(|e| e[2].as_f64()).fold(f64::NEG_INFINITY, f64::max);
    let min_v = arr.iter().filter_map(|e| e[2].as_f64()).fold(f64::INFINITY, f64::min);
    near("50-ohm loaded peak V", max_v, 2.0, 0.05);
    near("50-ohm loaded trough V", min_v, 0.0, 0.05);
}

// --------------------------------------------------------------------------- 4. IRRX + REMOTE

#[test]
fn irrx_receives_nec_frame_and_repeat_within_range() {
    let sketch = r#"
void setup() {
  Serial.begin(115200);
  pinMode(18, INPUT);
}
uint32_t waitEdge(int level, uint32_t timeoutUs) {
  uint32_t t0 = micros();
  while (digitalRead(18) != level) {
    if ((uint32_t)(micros() - t0) > timeoutUs) return 0;
  }
  return micros();
}
void loop() {
  // Wait for falling edge (start of 9 ms mark)
  if (digitalRead(18) == LOW) {
    uint32_t t0 = micros();
    while (digitalRead(18) == LOW) { if (micros() - t0 > 20000) return; }
    uint32_t mark = micros() - t0;
    uint32_t t1 = micros();
    while (digitalRead(18) == HIGH) { if (micros() - t1 > 10000) return; }
    uint32_t space = micros() - t1;
    if (mark > 7000 && mark < 11000 && space > 1500 && space < 3000) {
      Serial.println("nec=REPEAT");
      return;
    }
    if (mark > 7000 && mark < 11000 && space > 3500 && space < 5500) {
      uint32_t data = 0;
      for (int i = 0; i < 32; i++) {
        uint32_t m0 = micros();
        while (digitalRead(18) == LOW) { if (micros() - m0 > 3000) return; }
        uint32_t s0 = micros();
        while (digitalRead(18) == HIGH) { if (micros() - s0 > 4000) return; }
        uint32_t sl = micros() - s0;
        if (sl > 1100) data |= (1UL << i);
      }
      Serial.printf("nec=%08lX\n", (unsigned long)data);
    }
  }
}
"#;
    let mut r = Rig::new(
        &["b esp32", "rx irrx", "tx remote"],
        &["b.3V3 rx.V+", "b.GND rx.GND", "b.18 rx.OUT"],
    );
    r.load_source("b", sketch);
    r.run(500);
    assert_eq!(r.part("rx")["lit"], json!(true));
    // Press PLAY (code 0x43, addr 0x00FF -> wire bytes LSB-first: 00 FF 43 BC -> LE u32 0xBC43FF00).
    r.bench.touch("tx", &json!("PLAY"));
    assert!(r.wait("b", "nec=", 250).trim() == "nec=BC43FF00", "real NEC frame decoded by ESP32");
    let rep = r.wait("b", "REPEAT", 250);
    assert!(rep.contains("REPEAT"), "expected repeat while held");
    r.bench.touch("tx", &Value::Null);
    r.run(20);
    assert_eq!(r.part("tx")["keys"], json!([]));
}

// --------------------------------------------------------------------------- 5. FLAME, SOUND, HALL, TILT, TOUCHPAD

#[test]
fn digital_and_analog_wave2_sensors_with_esp32_and_buzzer() {
    let sketch = r#"
void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  pinMode(18, INPUT); // flame DO
  pinMode(19, INPUT); // sound DO
  pinMode(21, INPUT); // hall SIG
  pinMode(22, INPUT); // tilt DO
  pinMode(23, INPUT); // touchpad SIG
  ledcAttach(25, 440, 8);
}
void loop() {
  if (Serial.available()) {
    char c = Serial.read();
    ledcWrite(25, c == 'b' ? 128 : 0);
  }
  Serial.printf("f=%d:%d s=%d:%d h=%d t=%d tp=%d\n",
    analogReadMilliVolts(34), digitalRead(18),
    analogReadMilliVolts(35), digitalRead(19),
    digitalRead(21), digitalRead(22), digitalRead(23));
  delay(40);
}
"#;
    // Wire Hall to a 5 V supply (A3144 requires >= 4.2 V).
    let mut r = Rig::new(
        &[
            "b esp32",
            "p5 supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}",
            "fl flame",
            "sn sound",
            "hl hall",
            "tl tilt {\"bounce_ms\":0}",
            "tp touchpad {\"toggle\":true,\"response_ms\":60}",
            "bz buzzer",
        ],
        &[
            "b.3V3 fl.V+ sn.V+ tl.V+ tp.V+",
            "p5.+ hl.V+",
            "b.GND p5.- fl.GND sn.GND hl.GND tl.GND tp.GND bz.-",
            "b.34 fl.AO", "b.18 fl.DO",
            "b.35 sn.AO", "b.19 sn.DO",
            "b.21 hl.SIG", "b.22 tl.DO", "b.23 tp.SIG",
            "b.25 bz.+",
        ],
    );
    r.load_source("b", sketch);
    r.run(300);
    let idle = r.wait("b", "f=", 300);
    assert!(idle.contains(":1 ") && idle.contains("h=1 t=0 tp=0"), "idle states: {idle}");

    // Trigger flame, magnet at 5 mm, tilt to 60 deg, tap touchpad, and sound buzzer!
    r.bench.touch("fl", &json!(0.9));
    r.bench.touch("hl", &json!(0.875)); // 5 mm -> > 10 mT operate
    r.bench.touch("tl", &json!(60.0 / 90.0));
    r.bench.touch("tp", &json!(true));
    r.bench.serial("b", b"b");
    r.run(120);
    r.clear("b");
    let active = r.wait("b", "f=", 300);
    assert!(active.contains("s=") && active.contains(":0 ") && active.contains("h=0 t=1 tp=1"), "active states: {active}");
    assert!(r.part("sn")["db"].as_f64().unwrap() > 75.0, "sound sensor hears nearby buzzer: {}", r.part("sn"));
    assert_eq!(r.part("sn")["on"], json!(true));

    // Check Hall hysteresis (11 mm stays latched low) and Tilt hysteresis (42 deg stays open high).
    r.bench.touch("hl", &json!(29.0 / 40.0)); // 11 mm -> between Bop and Brp
    r.bench.touch("tl", &json!(42.0 / 90.0));
    r.bench.touch("tp", &json!(false)); // release touch in toggle mode keeps tp=1
    r.run(100);
    assert_eq!(r.part("hl")["on"], json!(true), "hall hysteresis holds");
    assert_eq!(r.part("tl")["on"], json!(true), "tilt hysteresis holds");
    assert_eq!(r.part("tp")["on"], json!(true), "touchpad toggle latches");

    // Back off magnet (20 mm) and upright tilt (30 deg) -> both release.
    r.bench.touch("hl", &json!(0.5)); // 20 mm
    r.bench.touch("tl", &json!(30.0 / 90.0));
    r.run(50);
    assert_eq!(r.part("hl")["on"], json!(false));
    assert_eq!(r.part("tl")["on"], json!(false));
}

// --------------------------------------------------------------------------- 6. LOADCELL (HX711)

#[test]
fn loadcell_hx711_serial_gain_and_powerdown() {
    let sketch = r#"
long readHx(uint8_t extra) {
  uint32_t t0 = millis();
  while (digitalRead(19) == HIGH) { if (millis() - t0 > 500) return -9999999; }
  uint32_t val = 0;
  for (int i = 0; i < 24; i++) {
    digitalWrite(18, HIGH); delayMicroseconds(2);
    val = (val << 1) | (digitalRead(19) ? 1 : 0);
    digitalWrite(18, LOW); delayMicroseconds(2);
  }
  for (uint8_t i = 0; i < extra; i++) {
    digitalWrite(18, HIGH); delayMicroseconds(2);
    digitalWrite(18, LOW); delayMicroseconds(2);
  }
  if (val & 0x800000UL) val |= 0xFF000000UL;
  return (long)val;
}
void setup() {
  Serial.begin(115200);
  pinMode(18, OUTPUT); pinMode(19, INPUT);
  digitalWrite(18, LOW);
}
void loop() {
  static uint8_t extra = 1;
  if (Serial.available()) {
    char c = Serial.read();
    if (c == '1') extra = 1;
    if (c == '2') extra = 2; // gain 32
    if (c == '3') extra = 3; // gain 64
    if (c == 's') { digitalWrite(18, HIGH); delayMicroseconds(100); Serial.println("sleeping"); delay(200); digitalWrite(18, LOW); }
  }
  long v = readHx(extra);
  Serial.printf("hx=%ld g=%u\n", v, extra);
}
"#;
    let mut r = Rig::new(
        &["b esp32", "lc loadcell {\"noise_g\":0,\"zero_offset\":12000,\"counts_per_g\":420,\"gain_error\":2}"],
        &["b.3V3 lc.V+", "b.GND lc.GND", "b.18 lc.SCK", "b.19 lc.DT"],
    );
    r.load_source("b", sketch);
    let line0 = r.wait("b", "hx=", 600);
    let hx = |l: &str| -> i64 {
        l.split_whitespace().find_map(|w| w.strip_prefix("hx=")).unwrap().parse().unwrap()
    };
    near("0 g raw", hx(&line0) as f64, 12000.0, 2.0);

    // 1000 g at gain 128 (+2% gain error) -> 12000 + 1000 * 420 * 1.02 = 440400
    r.bench.touch("lc", &json!(1000.0 / 5000.0));
    r.run(150);
    r.clear("b");
    let line1 = r.wait("b", "hx=", 300);
    near("1000 g gain 128", hx(&line1) as f64, 440400.0, 10.0);

    // Switch to gain 32 (2 extra pulses -> 26 total). Next sample scales by 32/128 = 0.25!
    r.bench.serial("b", b"2");
    r.run(250);
    r.clear("b");
    let line2 = r.wait("b", "hx=", 300);
    near("1000 g gain 32", hx(&line2) as f64, 12000.0 + 428400.0 * 0.25, 10.0);

    // Power-down: hold SCK HIGH >= 60 us.
    r.bench.serial("b", b"s");
    r.wait("b", "sleeping", 300);
}

// --------------------------------------------------------------------------- 7. PCA9685

#[test]
fn pca9685_i2c_drives_servo_and_led_with_separate_rails() {
    let sketch = r#"
#include <Wire.h>
void wr(uint8_t r, uint8_t v) { Wire.beginTransmission(0x40); Wire.write(r); Wire.write(v); Wire.endTransmission(); }
void pwm(uint8_t ch, uint16_t on, uint16_t off) {
  Wire.beginTransmission(0x40);
  Wire.write(0x06 + 4 * ch);
  Wire.write(on & 0xFF); Wire.write(on >> 8);
  Wire.write(off & 0xFF); Wire.write(off >> 8);
  Wire.endTransmission();
}
void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);
  wr(0x00, 0x10); // SLEEP
  wr(0xFE, 121);  // ~50 Hz prescaler
  wr(0x00, 0x20); // wake + auto-increment
  pwm(0, 0, 307); // ~1.5 ms -> 90 deg
  pwm(1, 0, 2048); // 50% LED
  Serial.println("pca_ok");
}
void loop() {
  if (Serial.available() && Serial.read() == '2') { pwm(0, 0, 410); Serial.println("move2"); }
  delay(20);
}
"#;
    let mut r = Rig::new(
        &[
            "b esp32",
            "pca pca9685",
            "p5 supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}",
            "s servo",
            "rl resistor {\"ohms\":220}",
            "ld led",
        ],
        &[
            "b.3V3 pca.VCC",
            "b.GND pca.GND ld.K",
            "p5.+ pca.VT",
            "p5.- pca.GT",
            "b.21 pca.SDA", "b.22 pca.SCL",
            "pca.PWM0 s.SIG", "pca.P0 s.V+", "pca.G0 s.GND",
            "pca.PWM1 rl.1", "rl.2 ld.A",
        ],
    );
    r.load_source("b", sketch);
    r.wait("b", "pca_ok", 1000);
    r.run(800);
    assert_eq!(r.part("pca")["on"], json!(true));
    near("servo 90 deg from PCA9685", r.part("s")["angle"].as_f64().unwrap(), 90.0, 5.0);
    // 50 Hz has a 20 ms period; average LED current over one full period (20 x 1 ms ticks).
    let avg_ma: f64 = (0..20).map(|_| { r.run(1); r.part("ld")["ma"].as_f64().unwrap() }).sum::<f64>() / 20.0;
    near("LED 50% duty mA", avg_ma, 2.94, 0.5);

    r.bench.serial("b", b"2");
    r.wait("b", "move2", 500);
    r.run(800);
    near("servo 135 deg from PCA9685", r.part("s")["angle"].as_f64().unwrap(), 135.0, 5.0);
}

// --------------------------------------------------------------------------- 8. RFID (MFRC522)

#[test]
fn rfid_rc522_spi_uid_auth_read_write_and_rail_warning() {
    let sketch = r#"
#include <SPI.h>
const uint8_t SS_PIN = 5;
uint8_t rd(uint8_t r) {
  digitalWrite(SS_PIN, LOW);
  SPI.transfer((r << 1) | 0x80);
  uint8_t v = SPI.transfer(0);
  digitalWrite(SS_PIN, HIGH);
  return v;
}
void wr(uint8_t r, uint8_t v) {
  digitalWrite(SS_PIN, LOW);
  SPI.transfer((r << 1) & 0x7E);
  SPI.transfer(v);
  digitalWrite(SS_PIN, HIGH);
}
void wrBuf(uint8_t r, const uint8_t *buf, uint8_t n) {
  digitalWrite(SS_PIN, LOW);
  SPI.transfer((r << 1) & 0x7E);
  for (uint8_t i = 0; i < n; i++) SPI.transfer(buf[i]);
  digitalWrite(SS_PIN, HIGH);
}
void rdBuf(uint8_t r, uint8_t *buf, uint8_t n) {
  digitalWrite(SS_PIN, LOW);
  uint8_t a = (r << 1) | 0x80;
  SPI.transfer(a);
  for (uint8_t i = 0; i + 1 < n; i++) buf[i] = SPI.transfer(a);
  if (n > 0) buf[n - 1] = SPI.transfer(0);
  digitalWrite(SS_PIN, HIGH);
}
void crc(const uint8_t *in, uint8_t len, uint8_t out[2]) {
  wr(0x01, 0x00); wr(0x05, 0x04); wr(0x0A, 0x80);
  wrBuf(0x09, in, len); wr(0x01, 0x03);
  out[0] = rd(0x22); out[1] = rd(0x21);
}
uint8_t xcv(const uint8_t *in, uint8_t len, uint8_t *out, uint8_t maxOut, uint8_t bits = 0) {
  wr(0x01, 0x00); wr(0x04, 0x7F); wr(0x0A, 0x80);
  wrBuf(0x09, in, len);
  wr(0x0D, bits); wr(0x01, 0x0C); wr(0x0D, 0x80 | bits);
  uint8_t irq = rd(0x04);
  if (!(irq & 0x20)) return 0;
  uint8_t n = rd(0x0A); if (n > maxOut) n = maxOut;
  if (n) rdBuf(0x09, out, n);
  return n;
}
void setup() {
  Serial.begin(115200);
  pinMode(SS_PIN, OUTPUT); digitalWrite(SS_PIN, HIGH);
  pinMode(4, OUTPUT); digitalWrite(4, HIGH);
  SPI.begin(18, 19, 23, SS_PIN);
  wr(0x01, 0x0F); // soft reset
  wr(0x14, 0x83); // antenna on
  Serial.printf("ver=%02X\n", rd(0x37));
}
void loop() {
  uint8_t buf[24];
  uint8_t reqa = 0x26;
  if (xcv(&reqa, 1, buf, 4, 7) == 2 && buf[0] == 0x04 && buf[1] == 0x00) {
    uint8_t ac[2] = {0x93, 0x20};
    if (xcv(ac, 2, buf, 8) == 5) {
      Serial.printf("uid=%02X%02X%02X%02X\n", buf[0], buf[1], buf[2], buf[3]);
      uint8_t uid[4] = {buf[0], buf[1], buf[2], buf[3]};
      uint8_t sel[9] = {0x93, 0x70, buf[0], buf[1], buf[2], buf[3], buf[4], 0, 0};
      crc(sel, 7, sel + 7);
      if (xcv(sel, 9, buf, 4) == 3 && buf[0] == 0x08) {
        uint8_t auth[12] = {0x60, 4, 0xFF,0xFF,0xFF,0xFF,0xFF,0xFF, uid[0],uid[1],uid[2],uid[3]};
        wr(0x01, 0x00); wr(0x0A, 0x80); wrBuf(0x09, auth, 12); wr(0x01, 0x0E);
        if (rd(0x08) & 0x08) {
          uint8_t wrCmd[4] = {0xA0, 4, 0, 0}; crc(wrCmd, 2, wrCmd + 2);
          if (xcv(wrCmd, 4, buf, 2) == 1 && buf[0] == 0x0A) {
            uint8_t payload[18] = {'H','E','L','L','O',' ','R','F','I','D','!',' ','2','0','2','6', 0, 0};
            crc(payload, 16, payload + 16);
            xcv(payload, 18, buf, 2);
          }
          uint8_t rdCmd[4] = {0x30, 4, 0, 0}; crc(rdCmd, 2, rdCmd + 2);
          if (xcv(rdCmd, 4, buf, 20) == 18) {
            buf[16] = 0;
            Serial.printf("blk4=%s\n", (char*)buf);
          }
        }
      }
    }
  }
  delay(100);
}
"#;
    let mut r = Rig::new(
        &["b esp32", "rf rfid {\"uid\":\"12 34 56 78\"}"],
        &[
            "b.3V3 rf.3V3", "b.GND rf.GND",
            "b.5 rf.SDA", "b.18 rf.SCK", "b.23 rf.MOSI", "b.19 rf.MISO", "b.4 rf.RST",
        ],
    );
    r.load_source("b", sketch);
    assert_eq!(r.wait("b", "ver=", 2000).trim(), "ver=92");
    r.bench.touch("rf", &json!(true));
    assert_eq!(r.wait("b", "uid=", 1000).trim(), "uid=12345678");
    assert_eq!(r.wait("b", "blk4=", 1000).trim(), "blk4=HELLO RFID! 2026");

    // 5 V on RC522 3V3 pin triggers warning!
    let mut bad = Rig::new(
        &["p supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}", "rf rfid"],
        &["p.+ rf.3V3", "p.- rf.GND"],
    );
    bad.run(20);
    assert!(bad.warned("limit"), "expected 3.6 V limit warning: {:#}", bad.state()["warnings"]);
}
