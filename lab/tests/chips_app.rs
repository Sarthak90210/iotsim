//! Phase 2 end-to-end tests for ESP32-S3 and ESP32-C3 through `lab::bench::Bench` with real scenes.
//!
//! Uses isolated `arduino-cli` builds under `.cache/complete/chips/` so shared caches under
//! `.cache/images` are never touched.
use lab::{
    bench::{persistent, Bench, Roms, Scene, Wire},
    builder::{self, Firmware},
    catalog::Catalog,
    python::{Progress, Upload},
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const S3_FQBN: &str = "esp32:esp32:esp32s3:FlashMode=qio,FlashSize=8M,PartitionScheme=default_8MB,PSRAM=opi,CDCOnBoot=default";
const C3_FQBN: &str = "esp32:esp32:esp32c3:FlashSize=4M,CDCOnBoot=cdc";
const CLASSIC_FQBN: &str = "esp32:esp32:esp32";

static COMPILE_LOCK: Mutex<()> = Mutex::new(());

fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

fn chip_dir(tag: &str) -> PathBuf {
    Path::new(ROOT).join(".cache/complete/chips").join(tag)
}

fn hash_str(fqbn: &str, source: &str) -> String {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in fqbn.bytes().chain([0]).chain(source.bytes()) {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    let mut h2 = 0x9e37_79b9_7f4a_7c15u64;
    for b in source.bytes().rev().chain([0]).chain(fqbn.bytes()) {
        h2 = (h2 ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}{h2:016x}")
}

fn compile_for(tag: &str, fqbn: &str, source: &str) -> Firmware {
    let _g = COMPILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let images = chip_dir("images");
    let _ = std::fs::create_dir_all(&images);
    let key = hash_str(fqbn, source);
    let bin = images.join(format!("{tag}-{key}.bin"));
    let elf = images.join(format!("{tag}-{key}.elf"));
    if let (Ok(flash), Ok(elf_bytes)) = (std::fs::read(&bin), std::fs::read(&elf)) {
        return Firmware { flash, elf: Some(elf_bytes) };
    }
    let base = chip_dir(tag);
    let sketch = base.join("sketch");
    let out = base.join("out");
    std::fs::create_dir_all(&sketch).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(sketch.join("sketch.ino"), source).unwrap();
    let cli = builder::arduino_cli().expect("arduino-cli not found");
    let user_dir = Path::new(ROOT).join("arduino");
    let output = Command::new(cli)
        .args(["compile", "--no-color", "-j", "2", "-b", fqbn, "--build-path"])
        .arg(&out)
        .arg(&sketch)
        .env("ARDUINO_DIRECTORIES_USER", &user_dir)
        .stdin(Stdio::null())
        .output()
        .expect("failed to run arduino-cli");
    if !output.status.success() {
        panic!(
            "compile failed for {tag} ({fqbn}):\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    std::fs::copy(out.join("sketch.ino.merged.bin"), &bin).unwrap();
    std::fs::copy(out.join("sketch.ino.elf"), &elf).unwrap();
    Firmware { flash: std::fs::read(&bin).unwrap(), elf: Some(std::fs::read(&elf).unwrap()) }
}

fn bench() -> Bench {
    Bench::with_roms(
        Catalog::parse(&read("web/catalog.json")).unwrap(),
        Roms {
            esp32: read("roms/esp32_rev300_rom.elf"),
            esp32s3: read("roms/esp32s3_rev0_rom.elf"),
            esp32c3: read("roms/esp32c3_rev3_rom.elf"),
        },
    )
}

fn scene(parts: Value, wires: &[(&str, &str)]) -> Scene {
    let mut s: Scene = serde_json::from_value(json!({ "parts": parts })).unwrap();
    s.wires = wires
        .iter()
        .map(|(a, b)| Wire { a: (*a).into(), b: (*b).into(), ..Default::default() })
        .collect();
    s
}

fn serial_of(b: &Bench, id: &str) -> String {
    b.boards
        .iter()
        .find(|x| x.id == id)
        .map(|x| String::from_utf8_lossy(&x.serial).into_owned())
        .unwrap_or_default()
}

fn clear_serial(b: &mut Bench, id: &str) {
    if let Some(board) = b.boards.iter_mut().find(|x| x.id == id) {
        board.serial.clear();
    }
}

fn wait_line(b: &mut Bench, id: &str, want: &str, max_ms: usize) -> String {
    for _ in 0..max_ms {
        b.step_ms().unwrap();
        let text = serial_of(b, id);
        if let Some(line) = text.split('\n').rev().skip(1).find(|l| l.contains(want)) {
            return line.trim_end_matches('\r').to_string();
        }
    }
    panic!("{id} never printed {want:?}:\n{}", serial_of(b, id));
}

fn wait_state(b: &mut Bench, max_ms: usize, mut check: impl FnMut(&Value) -> bool) -> Value {
    for _ in 0..max_ms {
        b.step_ms().unwrap();
        let st = b.state();
        if check(&st) {
            return st;
        }
    }
    b.state()
}

fn upload_python(b: &mut Bench, id: &str, source: &str, max_ms: usize) {
    let mut up = Upload::new(source);
    let mut transcript = Vec::new();
    for _ in 0..max_ms {
        b.step_ms().unwrap();
        let now = b.now_ms();
        let said = {
            let Some(board) = b.boards.iter_mut().find(|x| x.id == id) else { continue };
            std::mem::take(&mut board.serial)
        };
        transcript.extend_from_slice(&said);
        let (send, progress) = up.step(now, &said);
        if !send.is_empty() {
            b.serial(id, &send);
        }
        match progress {
            Progress::Busy => {}
            Progress::Done => return,
            Progress::Failed(e) => panic!(
                "MicroPython upload failed for {id}: {e}\n{}",
                String::from_utf8_lossy(&transcript)
            ),
        }
    }
    panic!("MicroPython upload timed out for {id}:\n{}", String::from_utf8_lossy(&transcript));
}

#[test]
fn app_blink_serial_led_and_clock() {
    let s3_src = r#"
void setup() {
  Serial.begin(115200);
  pinMode(5, OUTPUT);
  digitalWrite(5, HIGH);
  rgbLedWrite(48, 32, 64, 96);
  Serial.printf("BOOT %s flash=%u psram=%u\n", ESP.getChipModel(), ESP.getFlashChipSize(), ESP.getPsramSize());
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    if (c == 'P') Serial.printf("ECHO P t=%lu\n", (unsigned long)millis());
    else if (c == 'T') {
      uint32_t t0 = millis();
      delay(500);
      Serial.printf("DT %lu\n", (unsigned long)(millis() - t0));
    }
  }
  delay(1);
}
"#;
    let c3_src = r#"
void setup() {
  Serial.begin(115200);
  pinMode(3, OUTPUT);
  digitalWrite(3, HIGH);
  pinMode(8, OUTPUT);
  digitalWrite(8, LOW); // active-low onboard blue LED on SuperMini
  Serial.printf("BOOT %s flash=%u psram=%u\n", ESP.getChipModel(), ESP.getFlashChipSize(), ESP.getPsramSize());
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    if (c == 'P') Serial.printf("ECHO P t=%lu\n", (unsigned long)millis());
    else if (c == 'H') { digitalWrite(8, HIGH); Serial.println("LED OFF"); }
    else if (c == 'T') {
      uint32_t t0 = millis();
      delay(500);
      Serial.printf("DT %lu\n", (unsigned long)(millis() - t0));
    }
  }
  delay(1);
}
"#;
    let s3_fw = compile_for("s3", S3_FQBN, s3_src);
    let c3_fw = compile_for("c3", C3_FQBN, c3_src);
    let s = scene(
        json!([
            { "id": "s3", "kind": "esp32s3" },
            { "id": "r1", "kind": "resistor", "props": { "ohms": 220 } },
            { "id": "led1", "kind": "led" },
            { "id": "c3", "kind": "esp32c3" },
            { "id": "r2", "kind": "resistor", "props": { "ohms": 220 } },
            { "id": "led2", "kind": "led" }
        ]),
        &[
            ("s3.5", "r1.1"), ("r1.2", "led1.A"), ("led1.K", "s3.GND"),
            ("c3.3", "r2.1"), ("r2.2", "led2.A"), ("led2.K", "c3.GND"),
        ],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", s3_fw).unwrap();
    b.load("c3", c3_fw).unwrap();

    let s3_boot = wait_line(&mut b, "s3", "BOOT ", 4000);
    let c3_boot = wait_line(&mut b, "c3", "BOOT ", 4000);
    println!("[chips_app] {s3_boot} | {c3_boot}");
    assert!(s3_boot.contains("ESP32-S3") && s3_boot.contains("flash=8388608") && s3_boot.contains("psram=8388608"), "{s3_boot}");
    assert!(c3_boot.contains("ESP32-C3") && c3_boot.contains("flash=4194304") && c3_boot.contains("psram=0"), "{c3_boot}");

    let st = wait_state(&mut b, 50, |st| {
        st["parts"]["led1"]["ma"].as_f64().unwrap_or(0.0) > 1.0
            && st["parts"]["led2"]["ma"].as_f64().unwrap_or(0.0) > 1.0
            && st["parts"]["s3"]["rgb"] == json!([32, 64, 96])
            && st["parts"]["c3"]["led"] == json!(true)
    });
    assert!(st["parts"]["led1"]["ma"].as_f64().unwrap_or(0.0) > 1.0, "{st}");
    assert!(st["parts"]["led2"]["ma"].as_f64().unwrap_or(0.0) > 1.0, "{st}");
    assert_eq!(st["parts"]["s3"]["rgb"], json!([32, 64, 96]), "{st}");
    assert_eq!(st["parts"]["c3"]["led"], json!(true), "{st}");

    // Bidirectional serial (UART0 on S3, USB CDC on Arduino C3) + active-low C3 LED toggle.
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "c3");
    b.serial("s3", b"P");
    b.serial("c3", b"PH");
    assert!(wait_line(&mut b, "s3", "ECHO P", 1000).contains("ECHO P"));
    assert!(wait_line(&mut b, "c3", "ECHO P", 1000).contains("ECHO P"));
    let st_off = wait_state(&mut b, 50, |st| st["parts"]["c3"]["led"] == json!(false));
    assert_eq!(st_off["parts"]["c3"]["led"], json!(false), "{st_off}");

    // 160 MHz C3 <-> 240 MHz bench clock check.
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "c3");
    let t0 = b.now_ms();
    b.serial("s3", b"T");
    b.serial("c3", b"T");
    let s3_dt = wait_line(&mut b, "s3", "DT ", 1500);
    let c3_dt = wait_line(&mut b, "c3", "DT ", 1500);
    let elapsed = b.now_ms() - t0;
    println!("[chips_app clock] s3={s3_dt} c3={c3_dt} bench_elapsed={elapsed}ms");
    let parse_dt = |s: &str| s.split("DT ").nth(1).unwrap().trim().parse::<u64>().unwrap();
    assert_eq!(parse_dt(&s3_dt), 500);
    assert_eq!(parse_dt(&c3_dt), 500);
    assert!((495..=550).contains(&elapsed), "elapsed={elapsed}");
}

#[test]
fn app_micropython_upload_and_io() {
    let s = scene(
        json!([
            { "id": "s3", "kind": "esp32s3" },
            { "id": "c3", "kind": "esp32c3" },
            { "id": "sup", "kind": "supply", "props": { "volts": 1.65, "on": true } },
            { "id": "r1", "kind": "resistor", "props": { "ohms": 220 } },
            { "id": "led1", "kind": "led" }
        ]),
        &[
            ("sup.+", "s3.5"), ("sup.+", "c3.3"), ("sup.-", "s3.GND"), ("sup.-", "c3.GND"),
            ("c3.2", "r1.1"), ("r1.2", "led1.A"), ("led1.K", "c3.GND"),
        ],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    for _ in 0..5 { b.step_ms().unwrap(); }
    b.load("s3", builder::micropython_for(Path::new(ROOT), "esp32s3").unwrap()).unwrap();
    b.load("c3", builder::micropython_for(Path::new(ROOT), "esp32c3").unwrap()).unwrap();

    upload_python(
        &mut b,
        "s3",
        "import machine, neopixel\na = machine.ADC(machine.Pin(5))\na.atten(machine.ADC.ATTN_11DB)\nnp = neopixel.NeoPixel(machine.Pin(48), 1)\nnp[0] = (12, 34, 56)\nnp.write()\nprint('S3_MP', a.read_u16())\n",
        12_000,
    );
    let s3_line = wait_line(&mut b, "s3", "S3_MP", 4000);
    println!("[chips_app mp] {s3_line}");
    let s3_raw: u32 = s3_line.split_whitespace().nth(1).unwrap().parse().unwrap();
    assert!((20_000..45_000).contains(&s3_raw), "{s3_line}");
    let st = wait_state(&mut b, 50, |st| st["parts"]["s3"]["rgb"] == json!([12, 34, 56]));
    assert_eq!(st["parts"]["s3"]["rgb"], json!([12, 34, 56]), "{st}");

    upload_python(
        &mut b,
        "c3",
        "import machine\np = machine.Pin(2, machine.Pin.OUT)\np.value(1)\na = machine.ADC(machine.Pin(3))\na.atten(machine.ADC.ATTN_11DB)\nprint('C3_MP', a.read_u16())\n",
        12_000,
    );
    let c3_line = wait_line(&mut b, "c3", "C3_MP", 4000);
    println!("[chips_app mp] {c3_line}");
    let c3_raw: u32 = c3_line.split_whitespace().nth(1).unwrap().parse().unwrap();
    assert!((20_000..45_000).contains(&c3_raw), "{c3_line}");
    let st = wait_state(&mut b, 50, |st| st["parts"]["led1"]["ma"].as_f64().unwrap_or(0.0) > 1.0);
    assert!(st["parts"]["led1"]["ma"].as_f64().unwrap_or(0.0) > 1.0, "{st}");
}

#[test]
fn app_step_and_chip_view() {
    let src = "void setup(){ Serial.begin(115200); Serial.println(\"READY\"); }\nvoid loop(){ delay(10); }\n";
    let mut b = bench();
    b.set_scene(&scene(json!([{ "id": "s3", "kind": "esp32s3" }, { "id": "c3", "kind": "esp32c3" }]), &[])).unwrap();
    b.load("s3", compile_for("s3", S3_FQBN, src)).unwrap();
    b.load("c3", compile_for("c3", C3_FQBN, src)).unwrap();
    wait_line(&mut b, "s3", "READY", 4000);
    wait_line(&mut b, "c3", "READY", 4000);

    let s3_before = b.boards.iter_mut().find(|x| x.id == "s3").unwrap().look();
    assert_eq!(s3_before["arch"], "Xtensa LX7");
    assert_eq!(s3_before["hz"], 240);
    assert_eq!(s3_before["cores"].as_array().unwrap().len(), 2);
    assert_eq!(s3_before["cores"][0]["a"].as_array().unwrap().len(), 16);
    b.step_instruction("s3");
    let s3_after = b.boards.iter_mut().find(|x| x.id == "s3").unwrap().look();
    assert!(!s3_after["cores"][0]["code"].as_array().unwrap().is_empty());

    let c3_before = b.boards.iter_mut().find(|x| x.id == "c3").unwrap().look();
    assert_eq!(c3_before["arch"], "RV32IMC");
    assert_eq!(c3_before["hz"], 160);
    assert_eq!(c3_before["cores"].as_array().unwrap().len(), 1);
    assert_eq!(c3_before["cores"][0]["x"].as_array().unwrap().len(), 32);
    assert!(c3_before["cores"][0]["mstatus"].is_string());
    b.step_instruction("c3");
    let c3_after = b.boards.iter_mut().find(|x| x.id == "c3").unwrap().look();
    assert!(!c3_after["cores"][0]["code"].as_array().unwrap().is_empty());
    println!("[chips_app chip] s3={}Hz c3={}Hz", s3_after["hz"], c3_after["hz"]);
}

#[test]
fn app_breakdown_warnings_buttons_and_brownout() {
    let s3_src = "void setup(){ Serial.begin(115200); pinMode(5, OUTPUT); digitalWrite(5, HIGH); Serial.println(\"UP\"); }\nvoid loop(){ delay(50); }\n";
    let c3_src = "void setup(){ Serial.begin(115200); pinMode(3, OUTPUT); digitalWrite(3, HIGH); Serial.println(\"UP\"); }\nvoid loop(){ delay(50); }\n";
    let mut s = scene(
        json!([{ "id": "s3", "kind": "esp32s3" }, { "id": "c3", "kind": "esp32c3" }]),
        &[("s3.5", "s3.GND"), ("c3.3", "c3.GND")],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", compile_for("s3", S3_FQBN, s3_src)).unwrap();
    b.load("c3", compile_for("c3", C3_FQBN, c3_src)).unwrap();
    wait_line(&mut b, "s3", "UP", 4000);
    wait_line(&mut b, "c3", "UP", 4000);

    let st = wait_state(&mut b, 50, |st| {
        let w = st["warnings"].to_string();
        w.contains("s3") && w.contains("pin 5") && w.contains("c3") && w.contains("pin 3")
    });
    let w = st["warnings"].to_string();
    assert!(w.contains("s3") && w.contains("pin 5"), "{w}");
    assert!(w.contains("c3") && w.contains("pin 3"), "{w}");

    // Hold EN (RST on S3, internal EN on C3) -> board stops; release -> restarts and boots again.
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "c3");
    b.touch("s3", &json!({ "EN": true }));
    b.touch("c3", &json!({ "EN": true }));
    for _ in 0..30 { b.step_ms().unwrap(); }
    assert!(b.boards.is_empty(), "holding EN must stop both boards");
    b.touch("s3", &json!({ "EN": false }));
    b.touch("c3", &json!({ "EN": false }));
    wait_line(&mut b, "s3", "UP", 4000);
    wait_line(&mut b, "c3", "UP", 4000);

    // Cut USB power -> brownout turns both off cleanly.
    s.parts[0].props.insert("usb".into(), json!(false));
    s.parts[1].props.insert("usb".into(), json!(false));
    b.set_scene(&s).unwrap();
    let off = wait_state(&mut b, 50, |st| st["parts"]["s3"]["off"] == json!(true) && st["parts"]["c3"]["off"] == json!(true));
    assert_eq!(off["parts"]["s3"]["off"], json!(true));
    assert_eq!(off["parts"]["c3"]["off"], json!(true));
    assert!(b.boards.is_empty());
}

#[test]
fn app_adc_and_noise() {
    let s3_src = r#"
void setup() {
  Serial.begin(115200);
  int mn = 9999, mx = 0;
  for (int i = 0; i < 40; i++) {
    int mv = analogReadMilliVolts(4);
    if (mv < mn) mn = mv;
    if (mv > mx) mx = mv;
    delay(2);
  }
  Serial.printf("ADC min=%d max=%d\n", mn, mx);
}
void loop() { delay(50); }
"#;
    let c3_src = r#"
void setup() {
  Serial.begin(115200);
  int mn = 9999, mx = 0;
  for (int i = 0; i < 40; i++) {
    int mv = analogReadMilliVolts(1);
    if (mv < mn) mn = mv;
    if (mv > mx) mx = mv;
    delay(2);
  }
  int g5 = analogReadMilliVolts(5);
  Serial.printf("ADC min=%d max=%d g5=%d\n", mn, mx, g5);
}
void loop() { delay(50); }
"#;
    let s3_fw = compile_for("s3", S3_FQBN, s3_src);
    let c3_fw = compile_for("c3", C3_FQBN, c3_src);
    let parse_pair = |line: &str| -> (i32, i32) {
        let mn = line.split("min=").nth(1).unwrap().split(' ').next().unwrap().parse().unwrap();
        let mx = line.split("max=").nth(1).unwrap().split(' ').next().unwrap().parse().unwrap();
        (mn, mx)
    };
    for noise_mv in [0, 40] {
        let s = scene(
            json!([
                { "id": "s3", "kind": "esp32s3", "props": { "adc_noise_mv": noise_mv } },
                { "id": "c3", "kind": "esp32c3", "props": { "adc_noise_mv": noise_mv } },
                { "id": "sup", "kind": "supply", "props": { "volts": 1.65, "on": true } }
            ]),
            &[("sup.+", "s3.4"), ("sup.+", "c3.1"), ("sup.+", "c3.5"), ("sup.-", "s3.GND"), ("sup.-", "c3.GND")],
        );
        let mut b = bench();
        b.set_scene(&s).unwrap();
        b.load("s3", s3_fw.clone()).unwrap();
        b.load("c3", c3_fw.clone()).unwrap();
        let l3 = wait_line(&mut b, "s3", "ADC ", 4000);
        let lc = wait_line(&mut b, "c3", "ADC ", 4000);
        let (s3_mn, s3_mx) = parse_pair(&l3);
        let (c3_mn, c3_mx) = parse_pair(&lc);
        println!("[chips_app adc noise={noise_mv}] s3={l3} | c3={lc}");
        assert!((1400..=1900).contains(&s3_mn) && (1400..=1900).contains(&s3_mx), "{l3}");
        assert!((1400..=1900).contains(&c3_mn) && (1400..=1900).contains(&c3_mx), "{lc}");
        assert!(lc.contains("g5=0"), "C3 ADC2 GPIO 5 disabled in stock Arduino-ESP32: {lc}");
        if noise_mv == 0 {
            assert!(s3_mx - s3_mn <= 10 && c3_mx - c3_mn <= 10, "expected low spread at 0 noise: {l3} | {lc}");
        } else {
            assert!(s3_mx - s3_mn > 5 && c3_mx - c3_mn > 5, "expected jitter at 40 mV noise: {l3} | {lc}");
        }
    }
}

#[test]
fn app_ledc_servo_tone_and_neopixel() {
    let s3_src = r#"
#include <ESP32Servo.h>
#include <Adafruit_NeoPixel.h>
Servo sv;
Adafruit_NeoPixel px(4, 5, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(115200);
  sv.setPeriodHertz(50);
  sv.attach(6, 500, 2400);
  sv.writeMicroseconds(1500);
  tone(7, 440);
  rgbLedWrite(48, 20, 40, 60);
  px.begin();
  px.setPixelColor(0, px.Color(100, 10, 5));
  px.show();
  Serial.println("OK");
}
void loop() { delay(20); }
"#;
    let c3_src = r#"
#include <ESP32Servo.h>
#include <Adafruit_NeoPixel.h>
Servo sv;
Adafruit_NeoPixel px(4, 2, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(115200);
  sv.setPeriodHertz(50);
  sv.attach(4, 500, 2400);
  sv.writeMicroseconds(1500);
  tone(3, 440);
  px.begin();
  px.setPixelColor(0, px.Color(5, 10, 100));
  px.show();
  Serial.println("OK");
}
void loop() { delay(20); }
"#;
    let s = scene(
        json!([
            { "id": "s3", "kind": "esp32s3" },
            { "id": "sv3", "kind": "servo" },
            { "id": "bz3", "kind": "buzzer" },
            { "id": "rg3", "kind": "ring", "props": { "leds": 4 } },
            { "id": "c3", "kind": "esp32c3" },
            { "id": "svc", "kind": "servo" },
            { "id": "bzc", "kind": "buzzer" },
            { "id": "rgc", "kind": "ring", "props": { "leds": 4 } }
        ]),
        &[
            ("s3.6", "sv3.SIG"), ("s3.5V", "sv3.V+"), ("s3.GND", "sv3.GND"),
            ("s3.7", "bz3.+"), ("s3.GND", "bz3.-"),
            ("s3.5", "rg3.DIN"), ("s3.5V", "rg3.V+"), ("s3.GND", "rg3.GND"),
            ("c3.4", "svc.SIG"), ("c3.5V", "svc.V+"), ("c3.GND", "svc.GND"),
            ("c3.3", "bzc.+"), ("c3.GND", "bzc.-"),
            ("c3.2", "rgc.DIN"), ("c3.5V", "rgc.V+"), ("c3.GND", "rgc.GND"),
        ],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", compile_for("s3", S3_FQBN, s3_src)).unwrap();
    b.load("c3", compile_for("c3", C3_FQBN, c3_src)).unwrap();
    wait_line(&mut b, "s3", "OK", 4000);
    wait_line(&mut b, "c3", "OK", 4000);
    let st = wait_state(&mut b, 200, |st| {
        st["parts"]["sv3"]["us"].as_f64().unwrap_or(0.0) > 1400.0
            && st["parts"]["svc"]["us"].as_f64().unwrap_or(0.0) > 1400.0
            && st["parts"]["bz3"]["hz"].as_f64().unwrap_or(0.0) > 400.0
            && st["parts"]["bzc"]["hz"].as_f64().unwrap_or(0.0) > 400.0
            && st["parts"]["s3"]["rgb"] == json!([20, 40, 60])
            && st["parts"]["rg3"]["leds"][0] == json!([100, 10, 5])
            && st["parts"]["rgc"]["leds"][0] == json!([5, 10, 100])
    });
    assert!((st["parts"]["sv3"]["us"].as_f64().unwrap_or(0.0) - 1500.0).abs() < 60.0, "{st}");
    assert!((st["parts"]["svc"]["us"].as_f64().unwrap_or(0.0) - 1500.0).abs() < 60.0, "{st}");
    assert!((st["parts"]["bz3"]["hz"].as_f64().unwrap_or(0.0) - 440.0).abs() < 10.0, "{st}");
    assert!((st["parts"]["bzc"]["hz"].as_f64().unwrap_or(0.0) - 440.0).abs() < 10.0, "{st}");
    assert_eq!(st["parts"]["s3"]["rgb"], json!([20, 40, 60]));
    assert_eq!(st["parts"]["rg3"]["leds"][0], json!([100, 10, 5]));
    assert_eq!(st["parts"]["rgc"]["leds"][0], json!([5, 10, 100]));
}

#[test]
fn app_i2c_spi_and_uart_between_boards() {
    let s3_src = r#"
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  Wire.begin(8, 9);
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  Wire.endTransmission(false);
  Wire.requestFrom(0x76, 1);
  int id = Wire.available() ? Wire.read() : -1;
  SPI.begin(12, 13, 11, 10);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  pinMode(10, OUTPUT);
  digitalWrite(10, LOW);
  SPI.transfer(0x01); // ILI9341 SWRESET
  SPI.transfer(0x29); // DISPON
  digitalWrite(10, HIGH);
  SPI.endTransaction();
  Serial1.begin(115200, SERIAL_8N1, 17, 18);
  Serial.printf("I2C=%02x\n", id);
}
void loop() {
  static uint32_t last = 0;
  if (millis() - last > 50) { last = millis(); Serial1.println("HI_FROM_S3"); }
  if (Serial1.available()) {
    String line = Serial1.readStringUntil('\n'); line.trim();
    if (line.length()) Serial.println("RX " + line);
  }
  delay(1);
}
"#;
    let c3_src = r#"
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  Wire.begin(4, 5);
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  Wire.endTransmission(false);
  Wire.requestFrom(0x76, 1);
  int id = Wire.available() ? Wire.read() : -1;
  SPI.begin(6, 2, 7, 10);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  pinMode(10, OUTPUT);
  digitalWrite(10, LOW);
  SPI.transfer(0x01);
  digitalWrite(10, HIGH);
  SPI.endTransaction();
  Serial1.begin(115200, SERIAL_8N1, 20, 21);
  Serial.printf("I2C=%02x\n", id);
}
void loop() {
  if (Serial1.available()) {
    String line = Serial1.readStringUntil('\n'); line.trim();
    if (line.startsWith("HI_FROM_S3")) {
      Serial.println("RX " + line);
      Serial1.println("HI_FROM_C3");
    }
  }
  delay(1);
}
"#;
    let s = scene(
        json!([
            { "id": "s3", "kind": "esp32s3" },
            { "id": "bme3", "kind": "bme280" },
            { "id": "tft3", "kind": "tft" },
            { "id": "c3", "kind": "esp32c3" },
            { "id": "bmec", "kind": "bme280" },
            { "id": "tftc", "kind": "tft" }
        ]),
        &[
            ("s3.8", "bme3.SDA"), ("s3.9", "bme3.SCL"), ("s3.3V3", "bme3.V+"), ("s3.GND", "bme3.GND"),
            ("s3.12", "tft3.SCK"), ("s3.11", "tft3.MOSI"), ("s3.13", "tft3.MISO"), ("s3.10", "tft3.CS"),
            ("s3.3V3", "tft3.V+"), ("s3.GND", "tft3.GND"),
            ("c3.4", "bmec.SDA"), ("c3.5", "bmec.SCL"), ("c3.3V3", "bmec.V+"), ("c3.GND", "bmec.GND"),
            ("c3.6", "tftc.SCK"), ("c3.7", "tftc.MOSI"), ("c3.2", "tftc.MISO"), ("c3.10", "tftc.CS"),
            ("c3.3V3", "tftc.V+"), ("c3.GND", "tftc.GND"),
            ("s3.18", "c3.20"), ("c3.21", "s3.17"), ("s3.GND", "c3.GND"),
        ],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", compile_for("s3", S3_FQBN, s3_src)).unwrap();
    b.load("c3", compile_for("c3", C3_FQBN, c3_src)).unwrap();
    let i3 = wait_line(&mut b, "s3", "I2C=", 4000);
    let ic = wait_line(&mut b, "c3", "I2C=", 4000);
    println!("[chips_app i2c] s3={i3} c3={ic}");
    assert_eq!(i3, "I2C=60");
    assert_eq!(ic, "I2C=60");
    let rx_c3 = wait_line(&mut b, "c3", "RX HI_FROM_S3", 3000);
    let rx_s3 = wait_line(&mut b, "s3", "RX HI_FROM_C3", 3000);
    println!("[chips_app uart] {rx_c3} | {rx_s3}");
    let st = b.state();
    assert!(st["parts"]["tft3"]["v"].as_u64().unwrap_or(0) >= 2, "{st}");
    assert!(st["parts"]["tftc"]["v"].as_u64().unwrap_or(0) >= 2, "{st}");
}

#[test]
fn app_deep_sleep_rtc_and_saved_flash() {
    let src = r#"
#include <Preferences.h>
#include <EEPROM.h>
RTC_DATA_ATTR uint32_t rtc_boots = 0;
void setup() {
  Serial.begin(115200);
  Preferences prefs;
  prefs.begin("lab", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  EEPROM.begin(64);
  uint8_t e = EEPROM.read(0);
  if (e == 0xff) e = 0;
  e++;
  EEPROM.write(0, e);
  EEPROM.commit();
  rtc_boots++;
  Serial.printf("boot prefs=%lu eeprom=%u rtc=%lu reason=%d wake=%d\n",
    (unsigned long)n, e, (unsigned long)rtc_boots, (int)esp_reset_reason(), (int)esp_sleep_get_wakeup_cause());
  delay(20);
  if (n == 1) {
    esp_sleep_enable_timer_wakeup(200000);
    esp_deep_sleep_start();
  }
}
void loop() { delay(50); }
"#;
    let s3_fw = compile_for("s3", S3_FQBN, src);
    let c3_fw = compile_for("c3", C3_FQBN, src);
    let s = scene(json!([{ "id": "s3", "kind": "esp32s3" }, { "id": "c3", "kind": "esp32c3" }]), &[]);
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", s3_fw.clone()).unwrap();
    b.load("c3", c3_fw.clone()).unwrap();
    let s3_1 = wait_line(&mut b, "s3", "prefs=1", 4000);
    let c3_1 = wait_line(&mut b, "c3", "prefs=1", 4000);
    let s3_2 = wait_line(&mut b, "s3", "prefs=2", 4000);
    let c3_2 = wait_line(&mut b, "c3", "prefs=2", 4000);
    println!("[chips_app sleep] s3: {s3_1} -> {s3_2} | c3: {c3_1} -> {c3_2}");
    assert!(s3_2.contains("eeprom=2 rtc=2 reason=8 wake=4"), "{s3_2}");
    assert!(c3_2.contains("eeprom=2 rtc=2 reason=8 wake=4"), "{c3_2}");

    // Their radios time beacons on the chip's own clock, which must keep pace with the bench.
    for c in &b.boards { assert!(c.chip_us().abs_diff(b.now_ms() * 1000) < 2_000_000, "{}: {} us at {} ms", c.id, c.chip_us(), b.now_ms()); }

    let changes = b.flash_changes(true);
    let s3_snap = changes.iter().find(|v| v["id"] == "s3").unwrap()["data"].clone();
    let c3_snap = changes.iter().find(|v| v["id"] == "c3").unwrap()["data"].clone();
    assert_eq!(s3_snap["kind"], "esp32s3");
    assert_eq!(c3_snap["kind"], "esp32c3");
    persistent::validate_esp_snapshot(&s3_snap, Some("esp32s3")).unwrap();
    persistent::validate_esp_snapshot(&c3_snap, Some("esp32c3")).unwrap();

    // Reload into a brand-new Bench with restore_flash -> prefs=3, eeprom=3, rtc=1.
    let mut b2 = bench();
    b2.set_scene(&s).unwrap();
    b2.load("s3", s3_fw.clone()).unwrap();
    b2.load("c3", c3_fw.clone()).unwrap();
    b2.restore_flash("s3", &s3_snap);
    b2.restore_flash("c3", &c3_snap);
    let s3_3 = wait_line(&mut b2, "s3", "prefs=3", 4000);
    let c3_3 = wait_line(&mut b2, "c3", "prefs=3", 4000);
    assert!(s3_3.contains("eeprom=3 rtc=1"), "{s3_3}");
    assert!(c3_3.contains("eeprom=3 rtc=1"), "{c3_3}");

    // Erase saved data -> resets back to prefs=1, eeprom=1.
    b2.restore_flash("s3", &Value::Null);
    b2.restore_flash("c3", &Value::Null);
    let s3_e = wait_line(&mut b2, "s3", "eeprom=1", 4000);
    let c3_e = wait_line(&mut b2, "c3", "eeprom=1", 4000);
    assert!(s3_e.contains("prefs=1"), "{s3_e}");
    assert!(c3_e.contains("prefs=1"), "{c3_e}");
}

#[test]
fn app_wifi_router_laptop_and_home_network() {
    let src = r#"
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
WebServer server(80);
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("home", "opensesame");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.println("IP=" + WiFi.localIP().toString());
  server.on("/", [] { server.send(200, "text/plain", "hi " + String(ESP.getChipModel())); });
  server.begin();
}
void loop() { server.handleClient(); delay(1); }
"#;
    let s = scene(
        json!([
            { "id": "s3", "kind": "esp32s3" },
            { "id": "c3", "kind": "esp32c3" },
            { "id": "pc", "kind": "laptop", "props": { "ssid": "home", "password": "opensesame" } },
            { "id": "rt", "kind": "router", "props": { "ssid": "home", "password": "opensesame", "channel": 6 } }
        ]),
        &[],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("s3", compile_for("s3", S3_FQBN, src)).unwrap();
    b.load("c3", compile_for("c3", C3_FQBN, src)).unwrap();
    let s3_ip = wait_line(&mut b, "s3", "IP=", 10_000).split("IP=").nth(1).unwrap().to_string();
    let c3_ip = wait_line(&mut b, "c3", "IP=", 10_000).split("IP=").nth(1).unwrap().to_string();
    println!("[chips_app wifi] s3={s3_ip} c3={c3_ip}");
    let st = wait_state(&mut b, 500, |st| {
        let devs = st["parts"]["rt"]["devices"].as_array().cloned().unwrap_or_default();
        devs.iter().any(|d| d["what"] == "ESP32-S3")
            && devs.iter().any(|d| d["what"] == "ESP32-C3")
            && st["parts"]["pc"]["ip"].is_string()
    });
    let devs = st["parts"]["rt"]["devices"].as_array().unwrap();
    assert!(devs.iter().any(|d| d["what"] == "ESP32-S3"), "{devs:?}");
    assert!(devs.iter().any(|d| d["what"] == "ESP32-C3"), "{devs:?}");

    for (ip, want) in [(&s3_ip, "hi ESP32-S3"), (&c3_ip, "hi ESP32-C3")] {
        let url = format!("http://{ip}/");
        b.laptop("pc", &json!({ "do": "page", "url": url, "request": url }));
        let mut got = None;
        for _ in 0..8000 {
            b.step_ms().unwrap();
            if let Some(i) = b.news.iter().position(|e| e["k"] == "page" && e["request"] == url) {
                got = Some(b.news.remove(i));
                break;
            }
        }
        let page = got.unwrap_or_else(|| panic!("no page for {url}"));
        assert!(page["text"].as_str().unwrap_or("").contains(want), "{page}");
    }
}

#[test]
fn app_esp_now_mixed_range_and_channel() {
    let src = r#"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_mac.h>
#include <esp_wifi.h>
volatile bool send_done = false, send_ok = false, got_rx = false;
uint8_t rx_src[6]; int rx_len = 0; uint8_t rx_data[32];
void onSend(const wifi_tx_info_t *, esp_now_send_status_t s) { send_ok = (s == ESP_NOW_SEND_SUCCESS); send_done = true; }
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  memcpy(rx_src, info->src_addr, 6); rx_len = len < 32 ? len : 32; memcpy(rx_data, data, rx_len); got_rx = true;
}
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
  esp_now_init();
  esp_now_register_send_cb(onSend);
  esp_now_register_recv_cb(onRecv);
  uint8_t m[6]; esp_read_mac(m, ESP_MAC_WIFI_STA);
  Serial.printf("ready mac=%02x:%02x:%02x:%02x:%02x:%02x\n", m[0], m[1], m[2], m[3], m[4], m[5]);
}
void loop() {
  if (send_done) { send_done = false; Serial.printf("tx ok=%d\n", send_ok ? 1 : 0); }
  if (got_rx) {
    got_rx = false;
    Serial.printf("rx len=%d d0=%u src=%02x:%02x:%02x:%02x:%02x:%02x\n",
      rx_len, rx_data[0], rx_src[0], rx_src[1], rx_src[2], rx_src[3], rx_src[4], rx_src[5]);
  }
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n'); line.trim();
    int b[6], ch;
    if (sscanf(line.c_str(), "C %d", &ch) == 1) {
      esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
      Serial.printf("ch=%d\n", ch);
    } else if (sscanf(line.c_str(), "U %x:%x:%x:%x:%x:%x", b, b+1, b+2, b+3, b+4, b+5) == 6) {
      uint8_t to[6]; for (int i = 0; i < 6; i++) to[i] = b[i];
      if (!esp_now_is_peer_exist(to)) { esp_now_peer_info_t p = {}; memcpy(p.peer_addr, to, 6); esp_now_add_peer(&p); }
      uint8_t payload[4] = { 0x42, 1, 2, 3 };
      esp_now_send(to, payload, 4);
    }
  }
  delay(1);
}
"#;
    let classic_fw = compile_for("classic", CLASSIC_FQBN, src);
    let s3_fw = compile_for("s3", S3_FQBN, src);
    let c3_fw = compile_for("c3", C3_FQBN, src);
    let mut s = scene(
        json!([
            { "id": "cl", "kind": "esp32", "pose": { "x": 0, "z": 0 } },
            { "id": "s3", "kind": "esp32s3", "pose": { "x": 100, "z": 0 } },
            { "id": "c3", "kind": "esp32c3", "pose": { "x": 200, "z": 0 } }
        ]),
        &[],
    );
    let mut b = bench();
    b.set_scene(&s).unwrap();
    b.load("cl", classic_fw).unwrap();
    b.load("s3", s3_fw).unwrap();
    b.load("c3", c3_fw).unwrap();

    let cl_mac = wait_line(&mut b, "cl", "ready mac=", 5000).split("mac=").nth(1).unwrap().to_string();
    let s3_mac = wait_line(&mut b, "s3", "ready mac=", 5000).split("mac=").nth(1).unwrap().to_string();
    let c3_mac = wait_line(&mut b, "c3", "ready mac=", 5000).split("mac=").nth(1).unwrap().to_string();

    // 1. In range, same channel: all directions work.
    for (from, to, to_mac) in [("cl", "s3", &s3_mac), ("s3", "c3", &c3_mac), ("c3", "cl", &cl_mac)] {
        clear_serial(&mut b, from);
        clear_serial(&mut b, to);
        b.serial(from, format!("U {to_mac}\n").as_bytes());
        assert_eq!(wait_line(&mut b, from, "tx ok=", 2000), "tx ok=1", "{from}->{to}");
        let rx = wait_line(&mut b, to, "rx len=", 2000);
        assert!(rx.contains("d0=66"), "{from}->{to}: {rx}");
    }

    // 2. Channel mismatch: S3 switches to channel 6, C3 stays on channel 1.
    clear_serial(&mut b, "s3");
    b.serial("s3", b"C 6\n");
    assert_eq!(wait_line(&mut b, "s3", "ch=", 1000), "ch=6");
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "c3");
    b.serial("s3", format!("U {c3_mac}\n").as_bytes());
    assert_eq!(wait_line(&mut b, "s3", "tx ok=", 2000), "tx ok=0", "channel mismatch must drop ACK");
    assert!(!serial_of(&mut b, "c3").contains("rx len="));
    b.serial("s3", b"C 1\n");
    assert_eq!(wait_line(&mut b, "s3", "ch=", 1000), "ch=1");

    // 3. Out of range: move C3 far away (500 m, sensitivity_dbm -80 / low tx_dbm) -> S3->C3 drops while S3->Classic works.
    s.parts[1].props.insert("tx_dbm".into(), json!(0));
    s.parts[2].pose = json!({ "x": 500_000, "z": 0 });
    s.parts[2].props.insert("sensitivity_dbm".into(), json!(-60));
    b.set_scene(&s).unwrap();
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "c3");
    clear_serial(&mut b, "cl");
    b.serial("s3", format!("U {c3_mac}\n").as_bytes());
    assert_eq!(wait_line(&mut b, "s3", "tx ok=", 2000), "tx ok=0", "out-of-range must drop ACK");
    assert!(!serial_of(&mut b, "c3").contains("rx len="));
    clear_serial(&mut b, "s3");
    clear_serial(&mut b, "cl");
    b.serial("s3", format!("U {cl_mac}\n").as_bytes());
    let tx_cl = wait_line(&mut b, "s3", "tx ok=", 2000);
    if tx_cl != "tx ok=1" {
        let s3_ch = b.boards.iter().find(|x| x.id == "s3").map(|x| x.channel());
        let cl_ch = b.boards.iter().find(|x| x.id == "cl").map(|x| x.channel());
        let c3_ch = b.boards.iter().find(|x| x.id == "c3").map(|x| x.channel());
        panic!(
            "nearby classic failed: {tx_cl} s3_ch={s3_ch:?} cl_ch={cl_ch:?} c3_ch={c3_ch:?}\ns3={}\ncl={}\nc3={}",
            serial_of(&b, "s3"),
            serial_of(&b, "cl"),
            serial_of(&b, "c3")
        );
    }
    assert!(wait_line(&mut b, "cl", "rx len=", 2000).contains("d0=66"));
}
