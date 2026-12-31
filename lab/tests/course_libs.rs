//! Integration tests exercising the real bundled Arduino libraries against the simulated parts:
//! RTClib (RTC_DS3231), IRremote (NEC), MFRC522 (UID + MIFARE Classic read/write),
//! HX711_Arduino_Library (set_scale/tare/get_units), LedControl (setRow + chaining), and
//! Adafruit_PWM_Servo_Driver_Library (writeMicroseconds + setPin).
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::{json, Value};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

struct Rig { bench: Bench, avr_logs: std::collections::HashMap<String, String> }
impl Rig {
    fn new(parts: &[&str], wires: &[&str]) -> Rig {
        let parts: Vec<Value> = parts.iter().map(|p| {
            let mut w = p.splitn(3, ' ');
            let (id, kind) = (w.next().unwrap(), w.next().unwrap());
            json!({"id": id, "kind": kind, "props": serde_json::from_str::<Value>(w.next().unwrap_or("{}")).unwrap()})
        }).collect();
        let wires: Vec<Value> = wires.iter().flat_map(|w| {
            let e: Vec<&str> = w.split(' ').collect();
            e.windows(2).map(|p| json!({"a": p[0], "b": p[1]})).collect::<Vec<_>>()
        }).collect();
        let scene: Scene = serde_json::from_value(json!({"parts": parts, "wires": wires})).unwrap();
        let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
        bench.set_scene(&scene).unwrap();
        Rig { bench, avr_logs: Default::default() }
    }
    fn load_source(&mut self, id: &str, source: &str) {
        let mut log = String::new();
        let image = builder::arduino(ROOT.as_ref(), source, &mut |l| { log += l; log += "\n"; })
            .unwrap_or_else(|e| panic!("{e}\n{log}"));
        self.bench.load(id, image).unwrap();
    }
    fn load_avr(&mut self, id: &str, kind: &str, source: &str) {
        let hex = builder::avr(ROOT.as_ref(), kind, source).unwrap_or_else(|e| panic!("{kind}: {e}"));
        self.bench.load_avr_hex(id, Some(kind), &hex).unwrap();
    }
    fn pump_avr_serial(&mut self) {
        for (id, bytes) in self.bench.fabric.borrow_mut().take_avr_serial() {
            self.avr_logs.entry(id).or_default().push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    fn run(&mut self, ms: u64) { for _ in 0..ms { self.bench.step_ms().unwrap(); self.pump_avr_serial(); } }
    fn wait(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            self.pump_avr_serial();
            if let Some(l) = self.text(id).split('\n').rev().skip(1).find(|l| l.contains(want)) {
                return l.into();
            }
        }
        panic!("{id} never said {want:?} in {ms} ms. Output:\n{}\n{:#}", self.text(id), self.state());
    }
    fn text(&self, id: &str) -> String {
        if let Some(b) = self.bench.boards.iter().find(|b| b.id == id) {
            return String::from_utf8_lossy(&b.serial).into_owned();
        }
        self.avr_logs.get(id).cloned().unwrap_or_default()
    }
    fn clear(&mut self, id: &str) {
        if let Some(b) = self.bench.boards.iter_mut().find(|b| b.id == id) { b.serial.clear(); }
        if let Some(s) = self.avr_logs.get_mut(id) { s.clear(); }
    }
    fn state(&mut self) -> Value { self.bench.state() }
    fn part(&mut self, id: &str) -> Value { self.state()["parts"][id].clone() }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, tol: f64) {
    assert!((got - want).abs() <= tol, "{what}: got {got}, expected {want} ± {tol}");
}

// --------------------------------------------------------------------------- 1. RTClib

const RTC_LIB_SKETCH: &str = r#"
#include <Wire.h>
#include <RTClib.h>
RTC_DS3231 rtc;
static void print_dt(const char *tag, const DateTime &t) {
  Serial.print(tag); Serial.print('=');
  Serial.print(t.year()); Serial.print('-');
  if (t.month() < 10) Serial.print('0');
  Serial.print(t.month()); Serial.print('-');
  if (t.day() < 10) Serial.print('0');
  Serial.print(t.day()); Serial.print(' ');
  if (t.hour() < 10) Serial.print('0');
  Serial.print(t.hour()); Serial.print(':');
  if (t.minute() < 10) Serial.print('0');
  Serial.print(t.minute()); Serial.print(':');
  if (t.second() < 10) Serial.print('0');
  Serial.print(t.second());
}
void setup() {
  Serial.begin(115200);
#if defined(ESP32)
  Wire.begin(21, 22);
#else
  Wire.begin();
#endif
  if (!rtc.begin()) { Serial.println("rtc=FAIL"); return; }
  DateTime t = rtc.now();
  print_dt("init", t);
  Serial.print(" temp="); Serial.print(rtc.getTemperature(), 2);
  Serial.print(" lost="); Serial.println(rtc.lostPower());
  rtc.adjust(DateTime(2026, 2, 28, 23, 59, 59));
  rtc.disable32K();
  rtc.clearAlarm(1);
  rtc.writeSqwPinMode(DS3231_OFF);
  rtc.setAlarm1(DateTime(2026, 3, 1, 0, 0, 1), DS3231_A1_Second);
}
void loop() {
  DateTime t = rtc.now();
  print_dt("now", t);
  Serial.print(" alarm="); Serial.println(rtc.alarmFired(1));
  delay(500);
}
"#;

#[test]
fn esp32_rtc_with_rtclib() {
    let mut r = Rig::new(
        &["b esp32", "clk rtc {\"start_time\":\"2026-07-04 10:20:30\",\"battery\":true,\"celsius\":23.75}"],
        &["b.3V3 clk.V+", "b.GND clk.GND", "b.21 clk.SDA", "b.22 clk.SCL", "b.18 clk.SQW"],
    );
    r.load_source("b", RTC_LIB_SKETCH);
    let init = r.wait("b", "init=", 3000);
    assert!(init.contains("2026-07-04 10:20:") && init.contains("temp=23.75") && init.contains("lost=0"), "{init}");
    r.run(2600);
    r.clear("b");
    let now = r.wait("b", "alarm=1", 2000);
    assert!(now.contains("2026-03-01 00:00:"), "{now}");
}

#[test]
fn uno_rtc_with_rtclib() {
    let mut r = Rig::new(
        &["b uno {\"firmware\":true,\"usb\":true}", "clk rtc {\"start_time\":\"2026-07-04 10:20:30\",\"battery\":true,\"celsius\":23.75}"],
        &["b.5V clk.V+", "b.GND clk.GND", "b.A4 clk.SDA", "b.A5 clk.SCL", "b.D4 clk.SQW"],
    );
    r.run(5);
    r.load_avr("b", "uno", RTC_LIB_SKETCH);
    let init = r.wait("b", "init=", 3000);
    assert!(init.contains("2026-07-04 10:20:") && init.contains("temp=23.75") && init.contains("lost=0"), "{init}");
    r.run(2600);
    r.clear("b");
    let now = r.wait("b", "alarm=1", 2000);
    assert!(now.contains("2026-03-01 00:00:"), "{now}");
}

// --------------------------------------------------------------------------- 2. IRremote

const IR_LIB_SKETCH: &str = r#"
#define DECODE_NEC
#include <IRremote.hpp>
const uint8_t IR_PIN =
#if defined(ESP32)
  18;
#else
  2;
#endif
void setup() {
  Serial.begin(115200);
  IrReceiver.begin(IR_PIN, DISABLE_LED_FEEDBACK);
  Serial.println("ir=READY");
}
void loop() {
  if (IrReceiver.decode()) {
    auto &d = IrReceiver.decodedIRData;
    Serial.print("ir proto="); Serial.print((int)d.protocol);
    Serial.print(" addr=0x"); if (d.address < 0x1000) Serial.print('0'); if (d.address < 0x100) Serial.print('0'); if (d.address < 0x10) Serial.print('0');
    Serial.print(d.address, HEX);
    Serial.print(" cmd=0x"); if (d.command < 0x10) Serial.print('0');
    Serial.print(d.command, HEX);
    Serial.print(" raw=0x");
    unsigned long raw = (unsigned long)d.decodedRawData;
    for (int s = 28; s >= 0; s -= 4) Serial.print((raw >> s) & 0xF, HEX);
    Serial.print(" rep="); Serial.println((d.flags & IRDATA_FLAGS_IS_REPEAT) ? 1 : 0);
    IrReceiver.resume();
  }
}
"#;

#[test]
fn esp32_irrx_remote_with_irremote() {
    let mut r = Rig::new(
        &["b esp32", "rx irrx", "tx remote"],
        &["b.3V3 rx.V+", "b.GND rx.GND", "b.18 rx.OUT"],
    );
    r.load_source("b", IR_LIB_SKETCH);
    r.wait("b", "ir=READY", 3000);
    // Let IRremote's startup idle gap exceed NEC_MAXIMUM_REPEAT_DISTANCE (~70 ms) so the first
    // press decodes with rep=0 rather than being mistaken for a NEC2 repeat.
    r.run(100);
    r.bench.touch("tx", &json!("PLAY"));
    let line = r.wait("b", "cmd=0x43", 500);
    // Protocol enum in IRProtocol.h: NEC = 7 (NEC2 = 8).
    assert!(line.contains("proto=7") && line.contains("addr=0x0000") && line.contains("raw=0xBC43FF00") && line.contains("rep=0"), "{line}");
    let rep = r.wait("b", "rep=1", 400);
    assert!(rep.contains("rep=1"), "{rep}");
    r.bench.touch("tx", &Value::Null);
}

#[test]
fn uno_irrx_remote_with_irremote() {
    let mut r = Rig::new(
        &["b uno {\"firmware\":true,\"usb\":true}", "rx irrx", "tx remote"],
        &["b.5V rx.V+", "b.GND rx.GND", "b.D2 rx.OUT"],
    );
    r.run(5);
    r.load_avr("b", "uno", IR_LIB_SKETCH);
    r.wait("b", "ir=READY", 3000);
    r.run(100);
    r.bench.touch("tx", &json!("PLAY"));
    let line = r.wait("b", "cmd=0x43", 500);
    assert!(line.contains("proto=7") && line.contains("addr=0x0000") && line.contains("raw=0xBC43FF00") && line.contains("rep=0"), "{line}");
    let rep = r.wait("b", "rep=1", 400);
    assert!(rep.contains("rep=1"), "{rep}");
    r.bench.touch("tx", &Value::Null);
}

// --------------------------------------------------------------------------- 3. MFRC522

const RFID_LIB_SKETCH: &str = r#"
#include <SPI.h>
#include <MFRC522.h>
#if defined(ESP32)
MFRC522 rfid(5, 4);
#else
MFRC522 rfid(10, 9);
#endif
void setup() {
  Serial.begin(115200);
#if defined(ESP32)
  SPI.begin(18, 19, 23, 5);
#else
  SPI.begin();
#endif
  rfid.PCD_Init();
  byte v = rfid.PCD_ReadRegister(MFRC522::VersionReg);
  Serial.print("ver=0x"); if (v < 0x10) Serial.print('0'); Serial.println(v, HEX);
}
void loop() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) {
    delay(40);
    return;
  }
  Serial.print("uid=");
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) Serial.print('0');
    Serial.print(rfid.uid.uidByte[i], HEX);
  }
  Serial.println();
  MFRC522::MIFARE_Key key;
  for (byte i = 0; i < 6; i++) key.keyByte[i] = 0xFF;
  if (rfid.PCD_Authenticate(MFRC522::PICC_CMD_MF_AUTH_KEY_A, 4, &key, &rfid.uid) == MFRC522::STATUS_OK) {
    byte data[16] = {'L','I','B',' ','M','F','R','C','5','2','2',' ','T','E','S','T'};
    rfid.MIFARE_Write(4, data, 16);
    byte buf[18]; byte size = sizeof(buf);
    if (rfid.MIFARE_Read(4, buf, &size) == MFRC522::STATUS_OK) {
      buf[16] = 0;
      Serial.print("blk4="); Serial.println((char*)buf);
    }
    rfid.PCD_StopCrypto1();
  }
  rfid.PICC_HaltA();
  delay(200);
}
"#;

#[test]
fn esp32_rfid_with_mfrc522() {
    let mut r = Rig::new(
        &["b esp32", "rf rfid {\"uid\":\"CA FE BA BE\"}"],
        &[
            "b.3V3 rf.3V3", "b.GND rf.GND",
            "b.5 rf.SDA", "b.18 rf.SCK", "b.23 rf.MOSI", "b.19 rf.MISO", "b.4 rf.RST",
        ],
    );
    r.load_source("b", RFID_LIB_SKETCH);
    assert_eq!(r.wait("b", "ver=", 3000).trim(), "ver=0x92");
    r.bench.touch("rf", &json!(true));
    assert_eq!(r.wait("b", "uid=", 1500).trim(), "uid=CAFEBABE");
    assert_eq!(r.wait("b", "blk4=", 1500).trim(), "blk4=LIB MFRC522 TEST");
}

#[test]
fn uno_rfid_with_mfrc522() {
    let mut r = Rig::new(
        &["b uno {\"firmware\":true,\"usb\":true}", "rf rfid {\"uid\":\"CA FE BA BE\"}"],
        &[
            "b.3V3 rf.3V3", "b.GND rf.GND",
            "b.D10 rf.SDA", "b.D13 rf.SCK", "b.D11 rf.MOSI", "b.D12 rf.MISO", "b.D9 rf.RST",
        ],
    );
    r.run(5);
    r.load_avr("b", "uno", RFID_LIB_SKETCH);
    assert_eq!(r.wait("b", "ver=", 3000).trim(), "ver=0x92");
    r.bench.touch("rf", &json!(true));
    assert_eq!(r.wait("b", "uid=", 1500).trim(), "uid=CAFEBABE");
    assert_eq!(r.wait("b", "blk4=", 1500).trim(), "blk4=LIB MFRC522 TEST");
}

// --------------------------------------------------------------------------- 4. HX711

const HX711_LIB_SKETCH: &str = r#"
#include <HX711.h>
HX711 scale;
void setup() {
  Serial.begin(115200);
#if defined(ESP32)
  scale.begin(19, 18);
#else
  scale.begin(3, 2);
#endif
  scale.set_scale(420.0f);
  scale.tare(2);
  Serial.println("hx=READY");
}
void loop() {
  Serial.print("g="); Serial.println(scale.get_units(1), 1);
}
"#;

#[test]
fn esp32_loadcell_with_hx711_library() {
    let mut r = Rig::new(
        &["b esp32", "lc loadcell {\"noise_g\":0,\"zero_offset\":12000,\"counts_per_g\":420,\"gain_error\":0}"],
        &["b.3V3 lc.V+", "b.GND lc.GND", "b.18 lc.SCK", "b.19 lc.DT"],
    );
    r.load_source("b", HX711_LIB_SKETCH);
    r.wait("b", "hx=READY", 3000);
    let zero: f64 = r.wait("b", "g=", 500).trim().strip_prefix("g=").unwrap().parse().unwrap();
    near("HX711 tared 0 g", zero, 0.0, 1.0);
    r.bench.touch("lc", &json!(1250.0 / 5000.0));
    r.run(250);
    r.clear("b");
    let got: f64 = r.wait("b", "g=", 500).trim().strip_prefix("g=").unwrap().parse().unwrap();
    near("HX711 1250 g", got, 1250.0, 2.0);
}

#[test]
fn uno_loadcell_with_hx711_library() {
    let mut r = Rig::new(
        &["b uno {\"firmware\":true,\"usb\":true}", "lc loadcell {\"noise_g\":0,\"zero_offset\":12000,\"counts_per_g\":420,\"gain_error\":0}"],
        &["b.5V lc.V+", "b.GND lc.GND", "b.D2 lc.SCK", "b.D3 lc.DT"],
    );
    r.run(5);
    r.load_avr("b", "uno", HX711_LIB_SKETCH);
    r.wait("b", "hx=READY", 3000);
    let zero: f64 = r.wait("b", "g=", 500).trim().strip_prefix("g=").unwrap().parse().unwrap();
    near("HX711 tared 0 g", zero, 0.0, 1.0);
    r.bench.touch("lc", &json!(1250.0 / 5000.0));
    r.run(250);
    r.clear("b");
    let got: f64 = r.wait("b", "g=", 500).trim().strip_prefix("g=").unwrap().parse().unwrap();
    near("HX711 1250 g", got, 1250.0, 2.0);
}

// --------------------------------------------------------------------------- 5. LedControl

const LEDCONTROL_LIB_SKETCH: &str = r#"
#include <LedControl.h>
#if defined(ESP32)
LedControl lc(23, 18, 5, 2);
#else
LedControl lc(11, 13, 10, 2);
#endif
void setup() {
  Serial.begin(115200);
  for (int i = 0; i < 2; i++) {
    lc.shutdown(i, false);
    lc.setIntensity(i, i == 0 ? 4 : 15);
    lc.clearDisplay(i);
  }
  lc.setRow(0, 0, 0x3C);
  lc.setRow(0, 1, 0x42);
  lc.setRow(1, 0, 0xAA);
  lc.setRow(1, 7, 0x55);
  Serial.println("lc=DONE");
}
void loop() { delay(50); }
"#;

#[test]
fn esp32_matrix_with_ledcontrol() {
    let mut r = Rig::new(
        &["b esp32", "m1 matrix", "m2 matrix", "p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}"],
        &[
            "p.+ m1.V+", "m1.V+2 m2.V+",
            "p.- m1.GND b.GND", "m1.GND2 m2.GND",
            "b.18 m1.CLK", "m1.CLK2 m2.CLK",
            "b.5 m1.CS", "m1.CS2 m2.CS",
            "b.23 m1.DIN", "m1.DOUT m2.DIN",
        ],
    );
    r.load_source("b", LEDCONTROL_LIB_SKETCH);
    r.wait("b", "lc=DONE", 3000);
    r.run(20);
    assert_eq!(r.part("m1")["rows"][0], json!(0x3C));
    assert_eq!(r.part("m1")["rows"][1], json!(0x42));
    assert_eq!(r.part("m2")["rows"][0], json!(0xAA));
    assert_eq!(r.part("m2")["rows"][7], json!(0x55));
    near("m1 bright", r.part("m1")["bright"].as_f64().unwrap(), 9.0 / 31.0, 0.01);
    near("m2 bright", r.part("m2")["bright"].as_f64().unwrap(), 1.0, 0.01);
}

#[test]
fn uno_matrix_with_ledcontrol() {
    let mut r = Rig::new(
        &["b uno {\"firmware\":true,\"usb\":true}", "m1 matrix", "m2 matrix", "p supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}"],
        &[
            "p.+ m1.V+", "m1.V+2 m2.V+",
            "p.- m1.GND b.GND", "m1.GND2 m2.GND",
            "b.D13 m1.CLK", "m1.CLK2 m2.CLK",
            "b.D10 m1.CS", "m1.CS2 m2.CS",
            "b.D11 m1.DIN", "m1.DOUT m2.DIN",
        ],
    );
    r.run(5);
    r.load_avr("b", "uno", LEDCONTROL_LIB_SKETCH);
    r.wait("b", "lc=DONE", 3000);
    r.run(20);
    assert_eq!(r.part("m1")["rows"][0], json!(0x3C));
    assert_eq!(r.part("m1")["rows"][1], json!(0x42));
    assert_eq!(r.part("m2")["rows"][0], json!(0xAA));
    assert_eq!(r.part("m2")["rows"][7], json!(0x55));
    near("m1 bright", r.part("m1")["bright"].as_f64().unwrap(), 9.0 / 31.0, 0.01);
    near("m2 bright", r.part("m2")["bright"].as_f64().unwrap(), 1.0, 0.01);
}

#[test]
fn uno_ledcontrol_compiles() {
    let hex = builder::avr(ROOT.as_ref(), "uno", LEDCONTROL_LIB_SKETCH).expect("uno LedControl compile");
    assert!(hex.contains(":00000001FF"));
}

// --------------------------------------------------------------------------- 6. Adafruit_PWMServoDriver

const PCA_LIB_SKETCH: &str = r#"
#include <Wire.h>
#include <Adafruit_PWMServoDriver.h>
Adafruit_PWMServoDriver pwm = Adafruit_PWMServoDriver(0x40);
void setup() {
  Serial.begin(115200);
#if defined(ESP32)
  Wire.begin(21, 22);
#else
  Wire.begin();
#endif
  if (!pwm.begin()) { Serial.println("pca=FAIL"); return; }
  pwm.setOscillatorFrequency(25000000);
  pwm.setPWMFreq(50);
  pwm.writeMicroseconds(0, 1500);
  pwm.setPin(1, 2048);
  Serial.println("pca=OK");
}
void loop() {
  if (Serial.available() && Serial.read() == '2') {
    pwm.writeMicroseconds(0, 2000);
    Serial.println("pca=MOVE2");
  }
  delay(20);
}
"#;

#[test]
fn esp32_pca9685_with_adafruit_library() {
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
    r.load_source("b", PCA_LIB_SKETCH);
    r.wait("b", "pca=OK", 3000);
    r.run(800);
    near("servo 90 deg via writeMicroseconds(1500)", r.part("s")["angle"].as_f64().unwrap(), 90.0, 5.0);
    let avg_ma: f64 = (0..20).map(|_| { r.run(1); r.part("ld")["ma"].as_f64().unwrap() }).sum::<f64>() / 20.0;
    near("LED 50% duty via setPin(1,2048)", avg_ma, 2.94, 0.5);
    r.bench.serial("b", b"2");
    r.wait("b", "pca=MOVE2", 500);
    r.run(800);
    near("servo 135 deg via writeMicroseconds(2000)", r.part("s")["angle"].as_f64().unwrap(), 135.0, 5.0);
}

#[test]
fn uno_pca9685_with_adafruit_library() {
    let mut r = Rig::new(
        &[
            "b uno {\"firmware\":true,\"usb\":true}",
            "pca pca9685",
            "p5 supply {\"on\":true,\"volts\":5.0,\"amps\":2.0}",
            "s servo",
            "rl resistor {\"ohms\":220}",
            "ld led",
        ],
        &[
            "b.5V pca.VCC",
            "b.GND pca.GND ld.K",
            "p5.+ pca.VT",
            "p5.- pca.GT",
            "b.A4 pca.SDA", "b.A5 pca.SCL",
            "pca.PWM0 s.SIG", "pca.P0 s.V+", "pca.G0 s.GND",
            "pca.PWM1 rl.1", "rl.2 ld.A",
        ],
    );
    r.run(5);
    r.load_avr("b", "uno", PCA_LIB_SKETCH);
    r.wait("b", "pca=OK", 3000);
    r.run(800);
    near("servo 90 deg via writeMicroseconds(1500)", r.part("s")["angle"].as_f64().unwrap(), 90.0, 5.0);
    let avg_ma: f64 = (0..20).map(|_| { r.run(1); r.part("ld")["ma"].as_f64().unwrap() }).sum::<f64>() / 20.0;
    near("LED 50% duty via setPin(1,2048) from 5 V", avg_ma, 6.27, 0.5);
    r.bench.serial("b", b"2");
    r.wait("b", "pca=MOVE2", 500);
    r.run(800);
    near("servo 135 deg via writeMicroseconds(2000)", r.part("s")["angle"].as_f64().unwrap(), 135.0, 5.0);
}
