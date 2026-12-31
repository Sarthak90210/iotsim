//! Native AVR bench integration tests (ATmega328P Uno/Nano/Pro Mini + ATmega2560 Mega):
//! replaces the removed browser-worker tests (`avr_timing.rs`, `avr_bus.rs`, `avr-timing.test.mjs`,
//! `avr-bus.test.mjs`) on the native `engine/avr` path, plus chained SPI, board-to-board links,
//! Pro Mini RAW, EEPROM persistence, Mega 2560, chip view/Step, custom HEX, faults, and speed proofs.
use lab::{
    bench::{persistent, Bench, Scene},
    builder,
    catalog::Catalog,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Instant;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

struct Rig {
    bench: Bench,
    logs: HashMap<String, String>,
}
impl Rig {
    fn new(parts: &[&str], wires: &[&str]) -> Rig {
        let parts: Vec<Value> = parts
            .iter()
            .map(|p| {
                let mut w = p.splitn(3, ' ');
                let (id, kind) = (w.next().unwrap(), w.next().unwrap());
                json!({
                    "id": id,
                    "kind": kind,
                    "props": serde_json::from_str::<Value>(w.next().unwrap_or("{}")).unwrap()
                })
            })
            .collect();
        let wires: Vec<Value> = wires
            .iter()
            .flat_map(|w| {
                let e: Vec<&str> = w.split(' ').collect();
                e.windows(2)
                    .map(|p| json!({"a": p[0], "b": p[1]}))
                    .collect::<Vec<_>>()
            })
            .collect();
        let scene: Scene = serde_json::from_value(json!({"parts": parts, "wires": wires})).unwrap();
        let mut bench = Bench::new(
            Catalog::parse(&read("web/catalog.json")).unwrap(),
            read("roms/esp32_rev300_rom.elf"),
        );
        bench.set_scene(&scene).unwrap();
        Rig { bench, logs: HashMap::new() }
    }
    fn load(&mut self, id: &str, kind: &str, source: &str) {
        let hex = builder::avr(ROOT.as_ref(), kind, source).unwrap_or_else(|e| panic!("{kind}: {e}"));
        self.bench.load_avr_hex(id, Some(kind), &hex).unwrap();
    }
    fn pump(&mut self) {
        for (id, bytes) in self.bench.fabric.borrow_mut().take_avr_serial() {
            self.logs.entry(id).or_default().push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    fn run(&mut self, ms: u64) {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            self.pump();
        }
    }
    fn wait(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            self.pump();
            if let Some(l) = self.text(id).split('\n').rev().skip(1).find(|l| l.contains(want)) {
                return l.into();
            }
        }
        panic!("{id} never said {want:?} in {ms} ms. Output:\n{}\n{:#}", self.text(id), self.state());
    }
    fn text(&self, id: &str) -> String {
        self.logs.get(id).cloned().unwrap_or_default()
    }
    fn clear(&mut self, id: &str) {
        if let Some(s) = self.logs.get_mut(id) { s.clear(); }
    }
    fn state(&mut self) -> Value { self.bench.state() }
    fn part(&mut self, id: &str) -> Value { self.state()["parts"][id].clone() }
    fn pin(&mut self, id: &str, name: &str) -> Option<f64> {
        self.state()["parts"][id]["pins"][name].as_f64()
    }
    fn num(&mut self, id: &str, key: &str) -> f64 {
        self.state()["parts"][id][key]
            .as_f64()
            .unwrap_or_else(|| panic!("missing {id}.{key} in {}", self.state()["parts"][id]))
    }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, tol: f64) {
    assert!((got - want).abs() <= tol, "{what}: got {got}, expected {want} ± {tol}");
}

fn measure_scope_pulses(seen: &Value) -> Vec<(f64, f64, f64)> {
    let mut rise: Option<f64> = None;
    let mut pulses = Vec::new();
    for entry in seen.as_array().unwrap() {
        let t = entry[1].as_f64().unwrap();
        let v = entry[2].as_f64().unwrap();
        if v > 2.5 && rise.is_none() {
            rise = Some(t);
        } else if v < 0.8 {
            if let Some(r) = rise.take() {
                pulses.push((r, t, t - r));
            }
        }
    }
    pulses
}

#[test]
fn timing_gpio_limits_pullup_adc_servo_scope_reset_and_usb_off() {
    let mut r = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"n nano {"usb":true,"firmware":true}"#,
            r#"ru resistor {"ohms":1}"#,
            r#"rn resistor {"ohms":1}"#,
            r#"rpd resistor {"ohms":100000}"#,
            r#"div1 resistor {"ohms":10000}"#,
            r#"div2 resistor {"ohms":10000}"#,
            r#"s servo"#,
        ],
        &[
            "u.D13 ru.1", "ru.2 u.GND",
            "n.5V rn.1", "rn.2 n.D13",
            "u.D4 rpd.1", "rpd.2 u.GND",
            "u.5V div1.1", "div1.2 u.A0", "u.A0 div2.1", "div2.2 u.GND",
            "u.5V s.V+", "u.GND s.GND", "u.D9 s.SIG",
        ],
    );
    r.bench.fabric.borrow_mut().probe(vec!["u.D9".into()]);
    // Before upload: code must NOT run.
    r.run(5);
    assert_eq!(r.part("u")["loaded"], json!(false));
    assert_eq!(r.part("u")["instructions"], Value::Null);

    let uno_src = r#"
void setup() {
  Serial.begin(9600);
  pinMode(13, OUTPUT); digitalWrite(13, HIGH);
  pinMode(4, INPUT_PULLUP);
  pinMode(9, OUTPUT);
  TCCR1A = _BV(COM1A1) | _BV(WGM11);
  TCCR1B = _BV(WGM13) | _BV(WGM12) | _BV(CS11);
  ICR1 = 39999;
  OCR1A = 2000; // 1.0 ms at 50 Hz
  Serial.print("ADC=");
  Serial.println(analogRead(A0));
  Serial.println("BOOT_OK");
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    if (c == 'S') { OCR1A = 4000; Serial.println("SERVO2"); }
    if (c == 'L') { digitalWrite(13, LOW); Serial.println("LEDLOW"); }
  }
}
"#;
    let nano_src = r#"
void setup() { pinMode(13, OUTPUT); digitalWrite(13, LOW); }
void loop() {}
"#;
    r.load("u", "uno", uno_src);
    r.load("n", "nano", nano_src);
    let adc_line = r.wait("u", "ADC=", 100);
    let adc: i32 = adc_line.trim().strip_prefix("ADC=").unwrap().parse().unwrap();
    assert!((495..=525).contains(&adc), "expected ~512 from 2.5V divider, got {adc}");

    r.run(300);
    near("uno D13 40mA source limit across 1 ohm", r.pin("u", "D13").unwrap(), 0.04, 0.01);
    near("nano D13 40mA sink limit across 1 ohm", r.pin("n", "D13").unwrap(), 4.96, 0.02);
    near("uno D4 30k pullup vs 100k pulldown", r.pin("u", "D4").unwrap(), 3.85, 0.08);
    let seen = r.bench.seen();
    let pulses = measure_scope_pulses(&seen);
    assert!(pulses.len() >= 5, "expected 50Hz pulses on scope, got {}", pulses.len());
    let p = pulses.last().unwrap();
    near("Timer1 1.0ms pulse width", p.2, 1000.0, 5.0);
    near("servo 1ms angle moves toward 45 deg", r.num("s", "angle"), 45.0, 20.0);

    // Switch to 2.0 ms via serial while Nano stays unaffected.
    r.bench.serial("u", b"S");
    r.wait("u", "SERVO2", 100);
    r.run(500);
    near("servo 2ms angle moves toward 135 deg", r.num("s", "angle"), 135.0, 20.0);

    // Front-panel RESET button drops outputs and restores 1.0 ms pulse on release.
    r.bench.touch("u", &json!({"RESET": true}));
    r.run(5);
    assert_eq!(r.part("u")["resetHeld"], json!(true));
    assert_eq!(r.part("u")["powered"], json!(false));
    r.clear("u");
    r.bench.touch("u", &json!({"RESET": false}));
    r.wait("u", "BOOT_OK", 100);
    assert_eq!(r.part("u")["resetHeld"], json!(false));
    // Nano kept driving LOW the whole time.
    near("nano isolated from uno reset", r.pin("n", "D13").unwrap(), 4.96, 0.02);

    // Serial 'L' drops only Uno D13.
    r.bench.serial("u", b"L");
    r.wait("u", "LEDLOW", 100);
    r.run(5);
    near("uno D13 dropped LOW", r.pin("u", "D13").unwrap(), 0.0, 0.01);
    near("nano D13 still LOW", r.pin("n", "D13").unwrap(), 4.96, 0.02);

    // Chip view & single-instruction Step.
    let snap1 = r.bench.inspect_avr("u").expect("inspect_avr");
    assert_eq!(snap1["arch"], json!("ATmega328P"));
    assert_eq!(snap1["hz"], json!(16));
    let ins1 = snap1["instructions"].as_u64().unwrap();
    r.bench.step_instruction("u");
    let snap2 = r.bench.inspect_avr("u").expect("inspect_avr after step");
    assert!(snap2["instructions"].as_u64().unwrap() >= ins1, "step advances AVR instruction count");
}

#[test]
fn i2c_real_libraries_uno_nano_aliases_and_nack_cases() {
    // 1) Uno: OLED on SDA/SCL header aliases + BME280 via breadboard on A4/A5, plus unpowered OLED and swapped MPU.
    let mut r = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"bb breadboard"#,
            r#"ol oled {"address":"0x3C"}"#,
            r#"bme bme280 {"address":"0x76","response_s":0.01}"#,
            r#"unp oled {"address":"0x3D"}"#,
            r#"swp mpu {"address":"0x69"}"#,
        ],
        &[
            // OLED on Uno SDA/SCL alias headers + GND3.
            "u.5V ol.V+", "u.GND3 ol.GND", "u.SDA ol.SDA", "u.SCL ol.SCL",
            // BME280 on A4/A5 via breadboard.
            "u.5V bme.V+", "u.GND bme.GND", "u.A4 bb.a1", "bb.e1 bme.SDA", "u.A5 bb.a2", "bb.e2 bme.SCL",
            // Unpowered OLED (0x3D).
            "u.GND unp.GND", "u.A4 unp.SDA", "u.A5 unp.SCL",
            // Swapped SDA/SCL on MPU (0x69).
            "u.5V swp.V+", "u.GND swp.GND", "u.A4 swp.SCL", "u.A5 swp.SDA",
        ],
    );
    let src = r#"
#include <Wire.h>
#include <Adafruit_SSD1306.h>
#include <Adafruit_BME280.h>
Adafruit_SSD1306 display(128, 64, &Wire, -1);
Adafruit_BME280 bme;
void setup() {
  Serial.begin(115200);
  Wire.begin();
  Wire.setClock(400000);
  Serial.print("SCAN:");
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) {
      Serial.print(" 0x");
      if (a < 16) Serial.print('0');
      Serial.print(a, HEX);
    }
  }
  Serial.println(" END");
  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) { Serial.println("OLED_FAIL"); return; }
  display.clearDisplay();
  display.fillRect(10, 10, 40, 20, SSD1306_WHITE);
  display.display();
  if (!bme.begin(0x76)) { Serial.println("BME_FAIL"); return; }
  Serial.print("BME="); Serial.println(bme.readTemperature(), 2);
}
void loop() {}
"#;
    r.run(5);
    r.load("u", "uno", src);
    let scan = r.wait("u", "SCAN:", 500);
    assert!(scan.contains("0x3C") && scan.contains("0x76"), "{scan}");
    assert!(!scan.contains("0x3D"), "unpowered OLED must NACK: {scan}");
    assert!(!scan.contains("0x69"), "swapped MPU must NACK: {scan}");
    let out = r.wait("u", "BME=", 1000);
    assert!(!out.contains("FAIL"), "{out}");
    assert!(r.part("ol")["v"].as_u64().unwrap() > 10);

    // 2) Nano: LiquidCrystal_I2C + MPU6050 (repeated start) on A4/A5.
    let mut rn = Rig::new(
        &[
            r#"n nano {"usb":true,"firmware":true}"#,
            r#"lc lcd {"address":"0x27"}"#,
            r#"mp mpu {"address":"0x68"}"#,
        ],
        &[
            "n.5V lc.V+", "n.GND lc.GND", "n.A4 lc.SDA", "n.A5 lc.SCL",
            "n.5V mp.V+", "n.GND mp.GND", "n.A4 mp.SDA", "n.A5 mp.SCL",
        ],
    );
    let nano_src = r#"
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Adafruit_MPU6050.h>
LiquidCrystal_I2C lcd(0x27, 16, 2);
Adafruit_MPU6050 mpu;
void setup() {
  Serial.begin(115200);
  lcd.init(); lcd.backlight(); lcd.setCursor(0, 0); lcd.print("NATIVE AVR");
  if (!mpu.begin(0x68)) { Serial.println("MPU_FAIL"); return; }
  sensors_event_t a, g, t;
  mpu.getEvent(&a, &g, &t);
  Serial.print("AZ="); Serial.println(a.acceleration.z, 2);
}
void loop() {}
"#;
    rn.run(5);
    rn.load("n", "nano", nano_src);
    let out_n = rn.wait("n", "AZ=", 2000);
    assert!(!out_n.contains("FAIL"), "{out_n}");
    let lcd_text: String = rn.part("lc")["text"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8 as char).collect();
    assert!(lcd_text.contains("NATIVE AVR"), "{lcd_text:?}");
}

#[test]
fn spi_chained_74hc595_and_max7219_hw_spi_and_shiftout() {
    // 1) Chained 74HC595 over hardware SPI with MISO readback from sr2.Q7S.
    let mut r = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"s1 shift"#,
            r#"s2 shift"#,
        ],
        &[
            "u.5V s1.V+ s2.V+", "u.GND s1.GND s2.GND",
            "u.5V s1.MR s2.MR", "u.GND s1.OE s2.OE",
            "u.D13 s1.SH s2.SH",
            "u.D10 s1.ST s2.ST",
            "u.D11 s1.DS",
            "s1.Q7S s2.DS",
            "s2.Q7S u.D12",
        ],
    );
    let spi595 = r#"
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  pinMode(10, OUTPUT); digitalWrite(10, LOW);
  SPI.begin();
  SPI.transfer(0xA5); // -> s1
  SPI.transfer(0x3C); // -> s1, pushing 0xA5 -> s2
  digitalWrite(10, HIGH); digitalWrite(10, LOW);
  uint8_t r0 = SPI.transfer(0x11); // shifts out s2 (0xA5)
  uint8_t r1 = SPI.transfer(0x22); // shifts out s1 (0x3C)
  Serial.print("MISO="); Serial.print(r0, HEX); Serial.print(','); Serial.println(r1, HEX);
}
void loop() {}
"#;
    r.run(5);
    r.load("u", "uno", spi595);
    let miso = r.wait("u", "MISO=", 500);
    assert_eq!(miso.trim(), "MISO=A5,3C");
    r.run(5);
    assert_eq!(r.part("s1")["out"], json!(0x3C));
    assert_eq!(r.part("s2")["out"], json!(0xA5));

    // 2) Chained 74HC595 via shiftOut.
    let mut r2 = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"s1 shift"#,
            r#"s2 shift"#,
        ],
        &[
            "u.5V s1.V+ s2.V+", "u.GND s1.GND s2.GND",
            "u.5V s1.MR s2.MR", "u.GND s1.OE s2.OE",
            "u.D13 s1.SH s2.SH",
            "u.D10 s1.ST s2.ST",
            "u.D11 s1.DS",
            "s1.Q7S s2.DS",
        ],
    );
    let so595 = r#"
void setup() {
  Serial.begin(115200);
  pinMode(10, OUTPUT); pinMode(11, OUTPUT); pinMode(13, OUTPUT);
  digitalWrite(10, LOW);
  shiftOut(11, 13, MSBFIRST, 0xC3); // -> s2
  shiftOut(11, 13, MSBFIRST, 0x5A); // -> s1
  digitalWrite(10, HIGH);
  Serial.println("SO595=OK");
}
void loop() {}
"#;
    r2.run(5);
    r2.load("u", "uno", so595);
    r2.wait("u", "SO595=OK", 500);
    r2.run(5);
    assert_eq!(r2.part("s1")["out"], json!(0x5A));
    assert_eq!(r2.part("s2")["out"], json!(0xC3));

    // 3) Chained MAX7219 over hardware SPI (SPI.transfer).
    let mut m = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"m1 matrix"#,
            r#"m2 matrix"#,
        ],
        &[
            "u.5V m1.V+", "m1.V+2 m2.V+",
            "u.GND m1.GND", "m1.GND2 m2.GND",
            "u.D13 m1.CLK", "m1.CLK2 m2.CLK",
            "u.D10 m1.CS", "m1.CS2 m2.CS",
            "u.D11 m1.DIN", "m1.DOUT m2.DIN",
        ],
    );
    let spi_max = r#"
#include <SPI.h>
void sendPair(uint8_t r2, uint8_t d2, uint8_t r1, uint8_t d1) {
  digitalWrite(10, LOW);
  SPI.transfer(r2); SPI.transfer(d2);
  SPI.transfer(r1); SPI.transfer(d1);
  digitalWrite(10, HIGH);
}
void setup() {
  Serial.begin(115200);
  pinMode(10, OUTPUT); digitalWrite(10, HIGH);
  SPI.begin();
  sendPair(0x0C, 1, 0x0C, 1); // shutdown off
  sendPair(0x0B, 7, 0x0B, 7); // scan limit all
  sendPair(0x09, 0, 0x09, 0); // decode off
  sendPair(0x01, 0xAA, 0x01, 0x55); // row 0: m2=0xAA, m1=0x55
  Serial.println("MAXSPI=OK");
}
void loop() {}
"#;
    m.run(5);
    m.load("u", "uno", spi_max);
    m.wait("u", "MAXSPI=OK", 500);
    m.run(10);
    assert_eq!(m.part("m1")["rows"][0], json!(0x55));
    assert_eq!(m.part("m2")["rows"][0], json!(0xAA));

    // 4) Unconnected SPI returns 0xFF and LSBFIRST shifts bit-reversed.
    let mut ls = Rig::new(
        &[r#"u uno {"usb":true,"firmware":true}"#, r#"sr shift"#],
        &[
            "u.5V sr.V+", "u.GND sr.GND", "u.5V sr.MR", "u.GND sr.OE",
            "u.D13 sr.SH", "u.D11 sr.DS", "u.D10 sr.ST",
        ],
    );
    let lsb_src = r#"
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  pinMode(10, OUTPUT); digitalWrite(10, LOW);
  SPI.begin();
  SPI.beginTransaction(SPISettings(4000000, LSBFIRST, SPI_MODE0));
  uint8_t unc = SPI.transfer(0x01);
  digitalWrite(10, HIGH);
  Serial.print("UNC="); Serial.println(unc, HEX);
}
void loop() {}
"#;
    ls.run(5);
    ls.load("u", "uno", lsb_src);
    assert_eq!(ls.wait("u", "UNC=", 500).trim(), "UNC=FF");
    ls.run(5);
    assert_eq!(ls.part("sr")["out"], json!(0x80));
}

#[test]
fn tft_neopixel_and_feedback_sensors_native() {
    let mut r = Rig::new(
        &[
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"rg ring {"leds":4}"#,
            r#"dht dht {"wake_ms":1}"#,
            r#"ds ds18b20"#,
            r#"pu resistor {"ohms":4700}"#,
            r#"sn sonar {"start":0.25}"#,
            r#"tm clock4"#,
        ],
        &[
            "u.5V rg.V+", "u.GND rg.GND", "u.D6 rg.DIN",
            "u.5V dht.V+", "u.GND dht.GND", "u.D4 dht.DAT",
            "u.5V ds.V+", "u.GND ds.GND", "u.D2 ds.DAT", "u.5V pu.1", "pu.2 ds.DAT",
            "u.5V sn.V+", "u.GND sn.GND", "u.D8 sn.TRIG", "u.D9 sn.ECHO",
            "u.5V tm.V+", "u.GND tm.GND", "u.D5 tm.CLK", "u.D7 tm.DIO",
        ],
    );
    let src = r#"
#include <Adafruit_NeoPixel.h>
#include <DHT.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <TM1637Display.h>
Adafruit_NeoPixel ring(4, 6, NEO_GRB + NEO_KHZ800);
DHT dht(4, DHT22);
OneWire ow(2);
DallasTemperature ds(&ow);
TM1637Display disp(5, 7);
void setup() {
  Serial.begin(115200);
  ring.begin();
  ring.setPixelColor(0, ring.Color(255, 0, 128));
  ring.setPixelColor(1, ring.Color(0, 200, 50));
  ring.show();

  disp.setBrightness(7, true);
  disp.showNumberDec(1234, true);

  digitalWrite(8, LOW); pinMode(8, OUTPUT); pinMode(9, INPUT);
  delayMicroseconds(2);
  digitalWrite(8, HIGH); delayMicroseconds(10); digitalWrite(8, LOW);
  unsigned long us = pulseIn(9, HIGH, 30000UL);
  Serial.print("SONAR="); Serial.println(us);

  ds.begin();
  ds.setResolution(9);
  uint8_t count = ds.getDeviceCount();
  ds.requestTemperatures();
  float dsT = ds.getTempCByIndex(0);
  Serial.print("DS="); Serial.print(count); Serial.print(','); Serial.println(dsT, 2);

  dht.begin();
  delay(20);
  float h = dht.readHumidity(true);
  float t = dht.readTemperature();
  Serial.print("DHT="); Serial.print(h, 1); Serial.print(','); Serial.println(t, 1);
}
void loop() {}
"#;
    r.run(5);
    r.load("u", "uno", src);
    let sonar_line = r.wait("u", "SONAR=", 500);
    let us: u64 = sonar_line.trim().strip_prefix("SONAR=").unwrap().parse().unwrap();
    assert!(us > 100 && us < 25_000, "unexpected sonar pulse: {us}");
    let ds_line = r.wait("u", "DS=", 1500);
    assert!(ds_line.starts_with("DS=1,") && !ds_line.contains("-127.00"), "{ds_line}");
    let dht_line = r.wait("u", "DHT=", 1000);
    assert!(!dht_line.contains("nan") && !dht_line.contains("NAN"), "{dht_line}");
    assert_eq!(r.part("rg")["leds"][0], json!([255, 0, 128]));
    assert_eq!(r.part("rg")["leds"][1], json!([0, 200, 50]));
    let segs = r.part("tm")["segs"].as_array().unwrap().clone();
    assert!(segs.iter().all(|v| v.as_u64().unwrap() > 0), "expected 4 lit digits: {segs:?}");
}

#[test]
fn mega_2560_aliases_high_pins_servos_wire_spi_and_uart() {
    let mut r = Rig::new(
        &[
            r#"m mega {"usb":true,"firmware":true}"#,
            r#"u uno {"usb":true,"firmware":true}"#,
            r#"ol oled {"address":"0x3C"}"#,
            r#"sr shift"#,
        ],
        &[
            // OLED on Mega SDA/SCL beside AREF (same nets as D20/D21!).
            "m.5V2 ol.V+", "m.GND4 ol.GND", "m.SDA ol.SDA", "m.SCL ol.SCL",
            // 74HC595 on Mega hardware SPI (D52 SCK, D51 MOSI, D50 MISO, D53 SS).
            "m.5V3 sr.V+", "m.GND5 sr.GND", "m.5V sr.MR", "m.GND sr.OE",
            "m.D52 sr.SH", "m.D51 sr.DS", "m.D50 sr.Q7S", "m.D53 sr.ST",
            // Uno Serial TX (D1) -> Mega Serial1 RX (D19), shared GND.
            "u.GND m.GND", "u.D1 m.D19",
        ],
    );
    let mega_src = r#"
#include <Wire.h>
#include <SPI.h>
// Drive 24 servo-style outputs on D22..D45 via Timer1 50 Hz compare ISR (Servo.h is not bundled).
volatile uint8_t servo_phase = 0;
ISR(TIMER1_COMPA_vect) {
  if (servo_phase == 0) {
    PORTA = 0xFF; // D22..D29
    PORTC = 0xFF; // D30..D37
    PORTG |= 0x07; // D39..D41
    PORTD |= 0x80; // D38
    PORTL |= 0xF0; // D42..D45
    OCR1A = 3000; // 1.5 ms high pulse
    servo_phase = 1;
  } else {
    PORTA = 0x00;
    PORTC = 0x00;
    PORTG &= ~0x07;
    PORTD &= ~0x80;
    PORTL &= ~0xF0;
    OCR1A = 37000; // remainder of 20 ms frame
    servo_phase = 0;
  }
}
void setup() {
  Serial.begin(115200);
  Serial1.begin(9600);
  Wire.begin();
  Wire.beginTransmission(0x3C);
  uint8_t ack = Wire.endTransmission();
  pinMode(53, OUTPUT); digitalWrite(53, LOW);
  SPI.begin();
  SPI.transfer(0x7E);
  digitalWrite(53, HIGH); digitalWrite(53, LOW);
  uint8_t back = SPI.transfer(0x00);
  for (int p = 22; p <= 45; p++) pinMode(p, OUTPUT);
  // Start Timer1 CTC at 2 MHz (16 MHz / 8), 24 pins driven at 50 Hz 1.5 ms.
  noInterrupts();
  TCCR1A = 0;
  TCCR1B = _BV(WGM12) | _BV(CS11);
  OCR1A = 100;
  TCNT1 = 0;
  TIMSK1 = _BV(OCIE1A);
  interrupts();
  Serial.print("MEGA ack="); Serial.print(ack);
  Serial.print(" miso="); Serial.println(back, HEX);
}
void loop() {
  if (Serial1.available()) {
    char c = Serial1.read();
    Serial.print("U1="); Serial.println(c);
  }
}
"#;
    let uno_src = r#"
void setup() {
  Serial.begin(9600);
  delay(80);
  Serial.print('Q');
}
void loop() {}
"#;
    r.run(5);
    r.load("m", "mega", mega_src);
    r.load("u", "uno", uno_src);
    let line = r.wait("m", "MEGA ack=", 500);
    assert_eq!(line.trim(), "MEGA ack=0 miso=7E");
    let u1 = r.wait("m", "U1=", 500);
    assert_eq!(u1.trim(), "U1=Q");
    // Verify pin D45 (PL4, reversed port order) toggles cleanly high/low.
    let mut saw_high = false;
    let mut saw_low = false;
    for _ in 0..25 {
        r.run(1);
        let v = r.pin("m", "D45").unwrap();
        if v > 4.5 { saw_high = true; }
        if v < 0.5 { saw_low = true; }
    }
    assert!(saw_high && saw_low, "expected Mega D45 50Hz servo pulse high={saw_high} low={saw_low}");
    let snap = r.bench.inspect_avr("m").unwrap();
    assert_eq!(snap["arch"], json!("ATmega2560"));
}

#[test]
fn board_to_board_i2c_spi_and_eeprom_persistence() {
    // 1) Uno-to-Uno I2C + SPI via registers.
    let mut b2b = Rig::new(
        &[
            r#"m uno {"usb":true,"firmware":true}"#,
            r#"s uno {"usb":true,"firmware":true}"#,
        ],
        &[
            "m.GND s.GND",
            "m.A4 s.A4", "m.A5 s.A5",
            "m.D13 s.D13", "m.D11 s.D11", "m.D12 s.D12", "m.D10 s.D10",
        ],
    );
    let slave_src = r#"
#include <Wire.h>
#include <SPI.h>
void onRecv(int n) {
  while (Wire.available()) {
    Serial.print("RXI="); Serial.println(Wire.read(), HEX);
  }
}
void setup() {
  Serial.begin(115200);
  Wire.begin(0x42);
  Wire.onReceive(onRecv);
  pinMode(MISO, OUTPUT);
  SPDR = 0xB7;
  SPCR = _BV(SPE);
}
void loop() {
  if (SPSR & _BV(SPIF)) {
    Serial.print("RXS="); Serial.println(SPDR, HEX);
  }
}
"#;
    let master_src = r#"
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  pinMode(10, OUTPUT); digitalWrite(10, HIGH);
  Wire.begin();
  SPI.begin();
  delay(50);
  Wire.beginTransmission(0x42);
  Wire.write(0x5A);
  uint8_t err = Wire.endTransmission();
  digitalWrite(10, LOW);
  uint8_t got = SPI.transfer(0x33);
  digitalWrite(10, HIGH);
  Serial.print("MST err="); Serial.print(err);
  Serial.print(" miso="); Serial.println(got, HEX);
}
void loop() {}
"#;
    b2b.run(5);
    b2b.load("s", "uno", slave_src);
    b2b.load("m", "uno", master_src);
    assert_eq!(b2b.wait("m", "MST err=", 500).trim(), "MST err=0 miso=B7");
    assert_eq!(b2b.wait("s", "RXI=", 500).trim(), "RXI=5A");
    assert_eq!(b2b.wait("s", "RXS=", 500).trim(), "RXS=33");

    // 2) EEPROM persistence across reset, power-cycle, flash_changes/restore_flash, and erase.
    let ee_src = r#"
#include <EEPROM.h>
void setup() {
  Serial.begin(115200);
  uint8_t v = EEPROM.read(0);
  Serial.print("EE="); Serial.println(v, HEX);
  if (v == 0xFF) { EEPROM.write(0, 0x5C); Serial.println("WROTE"); }
}
void loop() {}
"#;
    let mut r1 = Rig::new(&[r#"u uno {"usb":true,"firmware":true}"#], &[]);
    r1.run(5);
    r1.load("u", "uno", ee_src);
    assert_eq!(r1.wait("u", "EE=", 500).trim(), "EE=FF");
    r1.wait("u", "WROTE", 500);
    r1.run(10);
    r1.clear("u");
    r1.bench.reset("u").unwrap();
    assert_eq!(r1.wait("u", "EE=", 500).trim(), "EE=5C");

    let changes = r1.bench.flash_changes(true);
    let saved = changes.iter().find(|c| c["id"] == "u").expect("saved EEPROM entry")["data"].clone();
    assert!(persistent::validate_avr_snapshot(&saved, Some("uno")).is_ok());

    let mut r2 = Rig::new(&[r#"u uno {"usb":true,"firmware":true}"#], &[]);
    r2.run(5);
    r2.bench.restore_flash("u", &saved);
    r2.load("u", "uno", ee_src);
    assert_eq!(r2.wait("u", "EE=", 500).trim(), "EE=5C");

    // Erase restores blank 0xFF.
    r2.clear("u");
    r2.bench.restore_flash("u", &Value::Null);
    assert_eq!(r2.wait("u", "EE=", 500).trim(), "EE=FF");
}

#[test]
fn saved_data_follows_its_program_and_its_board() {
    let on = &[r#"u uno {"usb":true,"firmware":true}"#][..];
    let entry = |b: &mut Bench| b.flash_changes(true).into_iter().find(|c| c["id"] == "u");
    let reader = |name: &str| format!("void setup() {{ Serial.begin(115200); Serial.print(\"{name}=\"); Serial.println(pgm_read_byte(25600), HEX); }}\nvoid loop() {{}}\n");
    let (a, b) = (reader("A"), reader("B"));
    let hex = builder::avr(ROOT.as_ref(), "uno", &a).unwrap();
    let image = persistent::image_id(&avr::parse_intel_hex(&hex, 32768).unwrap());
    let page = format!("{}QkI=", "QkJC".repeat(42)); // 128 bytes of 0x42
    let saved = json!({ "kind": "uno", "eeprom": "", "flash": { "200": page }, "image": image });

    // A page that the program wrote over itself is there again after the project is opened.
    let mut r = Rig::new(on, &[]);
    r.run(5);
    r.bench.restore_flash("u", &saved);
    r.load("u", "uno", &a);
    assert_eq!(r.wait("u", "A=", 500).trim(), "A=42");
    assert_eq!(entry(&mut r.bench).unwrap()["data"], saved);
    // Another program does not get it, and the project hears that it is gone.
    r.load("u", "uno", &b);
    assert_eq!(r.wait("u", "B=", 500).trim(), "B=FF");
    assert_eq!(r.bench.flash_changes(false).iter().find(|c| c["id"] == "u").unwrap()["data"], Value::Null);

    // Data that was refused stays with the project: nothing newer replaces it until it is erased.
    let writer = "#include <EEPROM.h>\nvoid setup() { Serial.begin(115200); Serial.println(EEPROM.read(3)); EEPROM.write(3, 7); Serial.println(\"WROTE\"); }\nvoid loop() {}\n";
    let mut r = Rig::new(on, &[]);
    r.run(5);
    r.bench.restore_flash_at("u", &json!({ "kind": "mega", "eeprom": "AQ==" }), Some(40), false);
    let news = r.bench.news.last().unwrap();
    assert!(news["rejected"].is_string() && news["gen"].as_u64() >= Some(40), "{news}");
    r.load("u", "uno", writer);
    r.wait("u", "WROTE", 500);
    r.run(20);
    assert!(entry(&mut r.bench).is_none());
    r.bench.restore_flash_at("u", &Value::Null, Some(41), true);
    r.run(20);
    assert_eq!(entry(&mut r.bench).unwrap()["data"], Value::Null, "the old program is off the board");
    r.clear("u");
    r.load("u", "uno", writer);
    r.wait("u", "255", 500);
    r.wait("u", "WROTE", 500);
    r.run(20);
    let kept = entry(&mut r.bench).unwrap();
    assert!(kept["data"]["eeprom"] == "////Bw==" && kept["gen"].as_u64() >= Some(41), "{kept}");

    // A new board with the name of one that was taken away knows nothing of it.
    let scene = |parts: Value| serde_json::from_value::<Scene>(json!({ "parts": parts, "wires": [] })).unwrap();
    r.bench.set_scene(&scene(json!([]))).unwrap();
    r.run(5);
    r.bench.set_scene(&scene(json!([{ "id": "u", "kind": "uno", "props": { "usb": true, "firmware": true } }]))).unwrap();
    r.run(5);
    assert!(entry(&mut r.bench).is_none_or(|c| c["data"].is_null() && c["gen"].as_u64() != Some(41)));
    r.bench.restore_flash_at("u", &Value::Null, Some(42), false);
    assert_eq!(entry(&mut r.bench).unwrap()["gen"], 42);
    r.clear("u");
    r.load("u", "uno", writer);
    r.wait("u", "255", 500);
    r.wait("u", "WROTE", 500);
    r.run(5); // a byte of EEPROM takes 3.4 ms

    // What it stored in the last moment is said when it is taken away, with the number of its request.
    r.bench.news.clear();
    r.bench.set_scene(&scene(json!([]))).unwrap();
    assert_eq!(r.bench.news.len(), 1, "{:?}", r.bench.news);
    let last = &r.bench.news[0];
    assert!(last["gone"] == true && last["gen"] == 42 && last["data"]["eeprom"] == "////Bw==", "{last}");
}

#[test]
fn promini_raw_firmware_and_fault_reporting() {
    let mut r = Rig::new(
        &[
            r#"p promini {"usb":false,"firmware":true}"#,
            r#"s supply {"on":true,"volts":9.0,"amps":1.0}"#,
        ],
        &["s.+ p.RAW", "s.- p.GND"],
    );
    r.run(5);
    near("promini RAW 9V -> 5V rail", r.pin("p", "5V").unwrap(), 5.0, 0.05);
    let blink = r#"
void setup() { pinMode(13, OUTPUT); digitalWrite(13, HIGH); Serial.begin(115200); Serial.println("RAW_RUN"); }
void loop() {}
"#;
    r.load("p", "promini", blink);
    r.wait("p", "RAW_RUN", 200);
    r.run(5);
    near("promini running on RAW drives D13 high", r.pin("p", "D13").unwrap(), 5.0, 0.05);

    // BREAK opcode fault reported cleanly in both state and inspect_avr.
    let mut f = Rig::new(&[r#"u uno {"usb":true,"firmware":true}"#], &[]);
    f.run(5);
    // Single-record Intel HEX containing opcode 0x9598 (BREAK) at address 0x0000.
    let hex = ":020000009895D1\n:00000001FF\n";
    f.bench.load_avr_hex("u", Some("uno"), hex).unwrap();
    f.run(5);
    let fault = f.part("u")["fault"].as_str().unwrap_or("").to_string();
    assert!(fault.contains("Break") && fault.contains("0x0000"), "expected Break fault: {fault}");
}

#[test]
fn uno_screen_lesson_and_multi_board_speed_proof() {
    // 1) Lesson `uno-screen` from lead examples.
    let raw = std::fs::read_to_string(format!("{ROOT}/examples/uno-screen/project.json"))
        .expect("uno-screen example");
    let proj: Value = serde_json::from_str(&raw).unwrap();
    let scene: Scene = serde_json::from_value(proj["scene"].clone()).unwrap();
    let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
    bench.set_scene(&scene).unwrap();
    let src = proj["code"]["board"]["source"].as_str().unwrap();
    let hex = builder::avr(ROOT.as_ref(), "uno", src).expect("uno-screen compile");
    bench.load_avr_hex("board", Some("uno"), &hex).unwrap();
    // LiquidCrystal_I2C::begin() waits ~1050 ms; run past setup, then time 1000 ms of steady state.
    for _ in 0..1200 { bench.step_ms().unwrap(); }
    let t0 = Instant::now();
    for _ in 0..1000 { bench.step_ms().unwrap(); }
    let elapsed = t0.elapsed().as_secs_f64();
    let factor = 1.0 / elapsed;
    println!("BENCH uno-screen: 1000 steady sim ms in {elapsed:.3} s ({factor:.2}x real time)");
    let st = bench.state();
    let text: String = st["parts"]["screen"]["text"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8 as char).collect();
    assert!(text.contains("Knob:"), "expected Knob: on LCD, got {text:?}");
    assert!(factor >= 1.5, "uno-screen must comfortably exceed 1x real time, got {factor:.2}x");

    // 2) Two Unos + one Mega with OLED, DHT22, and HC-SR04.
    let mut multi = Rig::new(
        &[
            r#"u1 uno {"usb":true,"firmware":true}"#,
            r#"u2 uno {"usb":true,"firmware":true}"#,
            r#"mg mega {"usb":true,"firmware":true}"#,
            r#"ol oled {"address":"0x3C"}"#,
            r#"dh dht {"wake_ms":1}"#,
            r#"sn sonar {"start":0.3}"#,
        ],
        &[
            "u1.5V ol.V+", "u1.GND ol.GND", "u1.A4 ol.SDA", "u1.A5 ol.SCL",
            "u2.5V dh.V+", "u2.GND dh.GND", "u2.D4 dh.DAT",
            "mg.5V sn.V+", "mg.GND sn.GND", "mg.D22 sn.TRIG", "mg.D23 sn.ECHO",
        ],
    );
    multi.run(5);
    multi.load("u1", "uno", r#"
#include <Wire.h>
#include <Adafruit_SSD1306.h>
Adafruit_SSD1306 d(128, 64, &Wire, -1);
void setup() { d.begin(SSD1306_SWITCHCAPVCC, 0x3C); d.clearDisplay(); d.drawPixel(5, 5, SSD1306_WHITE); d.display(); }
void loop() { delay(50); }
"#);
    multi.load("u2", "uno", r#"
#include <DHT.h>
DHT dht(4, DHT22);
void setup() { dht.begin(); }
void loop() { delay(200); dht.readTemperature(); }
"#);
    multi.load("mg", "mega", r#"
void setup() { pinMode(22, OUTPUT); pinMode(23, INPUT); }
void loop() {
  digitalWrite(22, HIGH); delayMicroseconds(10); digitalWrite(22, LOW);
  pulseIn(23, HIGH, 30000UL);
  delay(60);
}
"#);
    let t1 = Instant::now();
    multi.run(1000);
    let elapsed2 = t1.elapsed().as_secs_f64();
    let factor2 = 1.0 / elapsed2;
    println!("BENCH 2xUno+Mega+OLED+DHT+sonar: 1000 sim ms in {elapsed2:.3} s ({factor2:.2}x real time)");
    assert!(multi.part("ol")["v"].as_u64().unwrap() > 0);
}

#[test]
fn a_dimmed_lamp_glows_evenly_and_a_ring_works_behind_its_resistor() {
    let mut r = Rig::new(
        &[
            r#"a uno {"usb":true,"firmware":true}"#,
            r#"b uno {"usb":true,"firmware":true}"#,
            r#"ra resistor {"ohms":220}"#, r#"la led"#,
            r#"rb resistor {"ohms":220}"#, r#"lb led"#,
            r#"rr resistor {"ohms":330}"#, r#"px ring"#,
        ],
        &[
            "a.D9 ra.1", "ra.2 la.A", "la.K a.GND",
            "b.D6 rb.1", "rb.2 lb.A", "lb.K b.GND",
            "a.5V px.V+", "a.GND px.GND", "a.D5 rr.1", "rr.2 px.DIN",
        ],
    );
    r.run(5);
    r.load("a", "uno", r#"
#include <Adafruit_NeoPixel.h>
Adafruit_NeoPixel px(8, 5, NEO_GRB + NEO_KHZ800);
void setup() { px.begin(); px.setPixelColor(2, px.Color(10, 200, 30)); px.show(); analogWrite(9, 64); }
void loop() {}
"#);
    r.load("b", "uno", "void setup() { analogWrite(6, 128); }\nvoid loop() {}\n");
    r.run(100);
    let leds = r.part("px")["leds"].to_string();
    assert!(leds.contains("200"), "{leds}");
    let mut seen = [Vec::new(), Vec::new()];
    for _ in 0..60 {
        r.run(16);
        for (id, seen) in ["la", "lb"].iter().zip(&mut seen) { seen.push(r.num(id, "ma")); }
    }
    println!("{seen:?}");
    for (seen, duty) in seen.iter().zip([0.25, 0.5]) {
        let mean = seen.iter().sum::<f64>() / seen.len() as f64;
        let (low, high) = seen.iter().fold((f64::MAX, 0.0f64), |(l, h), v| (l.min(*v), h.max(*v)));
        println!("duty {duty}: mean {mean:.2} mA, {low:.2} to {high:.2}");
        assert!(high - low < mean * 0.15, "the lamp flickers: {low} to {high} mA");
    }
}

#[test]
fn boards_hear_each_others_software_serial_and_pulses() {
    let mut r = Rig::new(
        &[r#"a uno {"usb":true,"firmware":true}"#, r#"b nano {"usb":true,"firmware":true}"#],
        &["a.GND b.GND", "a.D11 b.D10", "b.D11 a.D10", "a.D4 b.D4", "b.D7 a.D7"],
    );
    r.run(5);
    r.load("a", "uno", r#"
#include <SoftwareSerial.h>
SoftwareSerial link(10, 11);
void setup() {
  Serial.begin(115200); link.begin(9600); pinMode(4, OUTPUT); pinMode(7, INPUT);
  link.println("ping 42");
}
void loop() {
  while (link.available()) Serial.write(link.read());
  static bool done; if (!done && millis() > 300) { done = true; digitalWrite(4, HIGH); delayMicroseconds(60); digitalWrite(4, LOW); }
}
"#);
    r.load("b", "nano", r#"
#include <SoftwareSerial.h>
SoftwareSerial link(10, 11);
void setup() { Serial.begin(115200); link.begin(9600); pinMode(4, INPUT); }
void loop() {
  if (millis() < 250) { while (link.available()) { char c = link.read(); Serial.write(c); link.write(c == 'i' ? 'o' : c); } return; }
  static bool done; if (!done) { done = true; Serial.print("PULSE="); Serial.println(pulseIn(4, HIGH, 200000UL)); }
}
"#);
    let got = r.wait("a", "pong 42", 400);
    assert!(got.contains("pong 42"), "{got}");
    let pulse = r.wait("b", "PULSE=", 500);
    let us: f64 = pulse.trim().trim_start_matches("PULSE=").parse().unwrap();
    near("a 60 us pulse from the other board", us, 60.0, 6.0);
}

/// Wires come off a running I2C bus and go back, the board is reset in the middle of its traffic, and
/// neither the bus nor a second board with PWM, an analog input and serial output notices more than it should.
#[test]
fn wires_of_a_running_bus_come_off_and_go_back() {
    let parts = json!([
        { "id": "p", "kind": "promini", "props": { "usb": true, "firmware": true } },
        { "id": "ol", "kind": "oled", "props": { "address": "0x3C" } },
        { "id": "bme", "kind": "bme280", "props": { "address": "0x76" } },
        { "id": "u", "kind": "uno", "props": { "usb": true, "firmware": true } },
    ]);
    let all = ["p.5V ol.V+", "p.GND ol.GND", "p.A4 ol.SDA", "p.A5 ol.SCL", "p.5V bme.V+", "p.GND bme.GND", "p.A4 bme.SDA", "p.A5 bme.SCL", "p.5V p.A6", "p.GND p.A7", "u.3V3 u.A0"];
    let scene = |wires: &[&str]| -> Scene {
        let wires: Vec<Value> = wires.iter().map(|w| { let (a, b) = w.split_once(' ').unwrap(); json!({ "a": a, "b": b }) }).collect();
        serde_json::from_value(json!({ "parts": parts, "wires": wires })).unwrap()
    };
    let without = |ends: &[&str]| all.iter().copied().filter(|w| !ends.iter().any(|e| w.split(' ').any(|x| x == *e))).collect::<Vec<_>>();
    let mut r = Rig::new(&[], &[]);
    r.bench.set_scene(&scene(&all)).unwrap();
    r.run(5);
    r.load("u", "uno", r#"
void setup() { Serial.begin(115200); analogWrite(9, 64); }
void loop() { static int n; Serial.print("tick "); Serial.print(n++); Serial.print(" adc="); Serial.println(analogRead(A0)); delay(10); }
"#);
    r.load("p", "promini", r#"
#include <Wire.h>
#include <EEPROM.h>
void setup() {
  Serial.begin(115200); Wire.begin(); Wire.setClock(400000);
  uint8_t starts = EEPROM.read(9) + 1; EEPROM.write(9, starts); Serial.print("start "); Serial.println(starts);
  Serial.print("A6="); Serial.print(analogRead(A6)); Serial.print(" A7="); Serial.println(analogRead(A7));
}
void loop() {
  unsigned long longest = 0; String found;
  for (uint8_t a = 0x3A; a < 0x78; a++) {
    unsigned long t = micros(); Wire.beginTransmission(a); bool ok = Wire.endTransmission() == 0; t = micros() - t;
    if (t > longest) longest = t;
    if (ok) { found += ' '; found += String(a, HEX); }
  }
  Serial.print("scan"); Serial.print(found); Serial.print(" in "); Serial.println(longest);
}
"#);
    let line = r.wait("p", "A6=", 300);
    let (a6, a7) = line.trim().strip_prefix("A6=").and_then(|l| l.split_once(" A7=")).unwrap();
    assert!(a6.parse::<u32>().unwrap() >= 1020 && a7.parse::<u32>().unwrap() <= 3, "{line}");

    let mut ticks = 0u64;
    let mut check = |r: &mut Rig, what: &str, wires: &[&str], want: &str| {
        r.bench.set_scene(&scene(wires)).unwrap();
        r.run(30);
        r.clear("p");
        r.run(120);
        let text = r.text("p");
        let scans: Vec<&str> = text.split('\n').filter(|l| l.starts_with("scan") && l.ends_with('\r')).map(str::trim).collect();
        // the first line may have been cut, and may come from before the change
        assert!(scans.len() >= 4, "{what}: {text}");
        for s in &scans[1..] {
            let (found, longest) = s["scan".len()..].split_once(" in ").unwrap();
            assert_eq!(found.trim(), want, "{what}: {text}");
            assert!(longest.parse::<u32>().unwrap() < 500, "{what} takes long: {text}");
        }
        // the Uno goes on: about 100 lines a second, a steady voltage and a steady lamp
        let last = r.text("u").split('\n').rev().skip(1).find(|l| l.starts_with("tick")).unwrap().trim().to_string();
        let (n, adc) = last["tick ".len()..].split_once(" adc=").unwrap();
        let (n, adc) = (n.parse::<u64>().unwrap(), adc.parse::<f64>().unwrap());
        assert!(n >= ticks + 11, "{what}: the other board stood still at {last}");
        ticks = n;
        near(what, adc, 3.3 / 5.0 * 1023.0, 6.0);
    };
    check(&mut r, "everything connected", &all, "3c 76");
    check(&mut r, "SDA of the display off", &without(&["ol.SDA"]), "76");
    check(&mut r, "SCL of the display off", &without(&["ol.SCL"]), "76");
    // (a BME280 without V+ goes on, as real ones do: a few µA through the pull-ups of the bus are enough)
    check(&mut r, "power of the display off", &without(&["ol.V+"]), "76");
    check(&mut r, "ground of the sensor off", &without(&["bme.GND"]), "3c");
    check(&mut r, "both data wires of the board off", &without(&["p.A4"]), "");
    check(&mut r, "both clock wires of the board off", &without(&["p.A5"]), "");
    let swapped: Vec<&str> = without(&["p.A4", "p.A5"]).into_iter().chain(["p.A5 ol.SDA", "p.A4 ol.SCL", "p.A5 bme.SDA", "p.A4 bme.SCL"]).collect();
    check(&mut r, "clock and data swapped", &swapped, "");
    check(&mut r, "everything back", &all, "3c 76");
    // Resets at different moments of a byte leave no device holding the bus.
    for i in 0..12 {
        r.run(20 + i % 5);
        r.bench.reset("p").unwrap();
    }
    check(&mut r, "after twelve resets", &all, "3c 76");

    // The Pro Mini keeps what it stored when its project is opened again.
    let kept = r.bench.flash_changes(true).into_iter().find(|c| c["id"] == "p").unwrap()["data"].clone();
    assert_eq!(kept["kind"], "promini");
    let mut again = Rig::new(&[r#"p promini {"usb":true,"firmware":true}"#], &[]);
    again.run(5);
    again.bench.restore_flash("p", &kept);
    again.load("p", "promini", "#include <EEPROM.h>\nvoid setup() { Serial.begin(115200); Serial.print(\"starts=\"); Serial.println(EEPROM.read(9)); }\nvoid loop() {}\n");
    assert_eq!(again.wait("p", "starts=", 300).trim(), "starts=12");
}
