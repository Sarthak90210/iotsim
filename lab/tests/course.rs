//! Integration tests for P4: soil moisture sensor, water level sensor, Pro Mini firmware build,
//! and the warm build cache for AVR and ESP8266 sketches.
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

struct Rig { bench: Bench }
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

struct TempWorkspace(PathBuf);
impl TempWorkspace {
    fn new(tag: &str) -> TempWorkspace {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let ns = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = Path::new(ROOT).join(format!(".cache/complete/course/tmp-{tag}-{}-{ns}-{n}", std::process::id()));
        std::fs::create_dir_all(dir.join("arduino/libraries")).unwrap();
        TempWorkspace(dir)
    }
}
impl Drop for TempWorkspace {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

const SOIL_WATER_SKETCH: &str = r#"
void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
}
void loop() {
  Serial.print("soil=");
  Serial.print(analogReadMilliVolts(34));
  Serial.print(" water=");
  Serial.println(analogReadMilliVolts(35));
  delay(80);
}
"#;

#[test]
fn soil_and_waterlevel_electrical_adc_and_power_loss() {
    let mut r = Rig::new(
        &[
            "b esp32",
            "s soil",
            "w waterlevel",
            "p supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}",
            "load resistor {\"ohms\":1000}",
        ],
        &[
            "p.+ s.V+ w.V+",
            "p.- s.GND w.GND b.GND load.2",
            "b.34 s.AO",
            "b.35 w.AO",
        ],
    );
    r.load_source("b", SOIL_WATER_SKETCH);
    r.bench.touch("s", &json!(0.0));
    r.bench.touch("w", &json!(0.0));
    r.run(1200);
    r.clear("b");
    let line0 = r.wait("b", "soil=", 1500);
    let parse = |line: &str, key: &str| -> f64 {
        line.split_whitespace().find_map(|w| w.strip_prefix(key)?.strip_prefix('=')).unwrap().parse().unwrap()
    };
    let (s_dry, w_dry) = (parse(&line0, "soil"), parse(&line0, "water"));
    near("soil dry V", r.part("s")["volts"].as_f64().unwrap(), 3.0, 0.02);
    // ESP32 11 dB ADC attenuation compresses slightly near 3.0 V (~2879 mV) and floors near 0 V (~142 mV).
    assert!((2750.0..=3100.0).contains(&s_dry), "soil dry ADC mV out of range: {s_dry}");
    near("water empty V", r.part("w")["volts"].as_f64().unwrap(), 0.0, 0.02);
    assert!(w_dry <= 200.0, "water empty ADC mV out of range: {w_dry}");
    assert_eq!(r.part("s")["powered"], json!(true));
    assert_eq!(r.part("w")["powered"], json!(true));
    assert!(r.part("p")["ma"].as_f64().unwrap() > 4.0, "sensors draw supply current");

    let ma_dry = r.part("p")["ma"].as_f64().unwrap();
    r.bench.touch("s", &json!(1.0));
    r.bench.touch("w", &json!(0.75));
    r.run(1500);
    r.clear("b");
    let line1 = r.wait("b", "soil=", 1500);
    let (s_wet, w_wet) = (parse(&line1, "soil"), parse(&line1, "water"));
    assert!(s_wet < s_dry - 1200.0, "soil wet ({s_wet}) should drop well below dry ({s_dry})");
    near("soil wet mV", s_wet, 1200.0, 120.0);
    assert!(w_wet > w_dry + 1500.0, "water immersed ({w_wet}) should rise well above dry ({w_dry})");
    assert_eq!(r.part("s")["moisture"], json!(100.0));
    assert_eq!(r.part("w")["depth_mm"], json!(30.0));
    assert!(r.part("p")["ma"].as_f64().unwrap() > ma_dry + 5.0, "water sensor current grows with depth");

    // Check finite output impedance (1 kohm load halves voltage on 1 kohm output impedance).
    let mut loaded = Rig::new(
        &["p supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}", "s soil", "r resistor {\"ohms\":1000}"],
        &["p.+ s.V+", "p.- s.GND r.2", "s.AO r.1"],
    );
    loaded.bench.touch("s", &json!(0.0));
    loaded.run(1200);
    near("soil loaded AO", loaded.part("s")["volts"].as_f64().unwrap(), 1.5, 0.08);

    // Unpowered sensors draw no current and stop driving AO; wrong rails emit warnings.
    let mut bad = Rig::new(
        &["p supply {\"on\":true,\"volts\":2.0,\"amps\":1.0}", "s soil", "w waterlevel"],
        &["p.+ s.V+", "p.- s.GND"],
    );
    bad.run(20);
    assert_eq!(bad.part("s")["powered"], json!(false));
    assert_eq!(bad.part("w")["powered"], json!(false));
    assert!(bad.warned("too little"), "expected undervoltage warning: {:#}", bad.state()["warnings"]);

    let mut over = Rig::new(
        &["p supply {\"on\":true,\"volts\":7.0,\"amps\":1.0}", "s soil", "w waterlevel"],
        &["p.+ s.V+ w.V+", "p.- s.GND w.GND"],
    );
    over.run(20);
    assert!(over.warned("limit"), "expected overvoltage warning: {:#}", over.state()["warnings"]);
}

#[test]
fn promini_and_esp8266_warm_build_cache_roundtrip() {
    let ws = TempWorkspace::new("cache");
    let promini_src = r#"
void setup() {
  pinMode(13, OUTPUT);
  Serial.begin(9600);
}
void loop() {
  digitalWrite(13, HIGH);
  int a6 = analogRead(A6);
  int a7 = analogRead(A7);
  Serial.println(a6 + a7);
  delay(100);
}
"#;
    let t0 = Instant::now();
    let hex1 = builder::avr(&ws.0, "promini", promini_src).expect("promini cold compile");
    let cold_ms = t0.elapsed().as_millis();
    assert!(hex1.contains(":00000001FF"));

    let t1 = Instant::now();
    let hex2 = builder::avr(&ws.0, "promini", promini_src).expect("promini warm cache hit");
    let warm_ms = t1.elapsed().as_millis();
    assert_eq!(hex1, hex2);
    assert!(warm_ms < cold_ms || warm_ms < 500, "warm cache ({warm_ms} ms) should beat cold ({cold_ms} ms)");

    // Corrupting cached file recovers cleanly by recompiling.
    let cache_dir = ws.0.join(".cache/avr/images");
    let entry = std::fs::read_dir(&cache_dir).unwrap().filter_map(Result::ok)
        .find(|e| e.path().extension().is_some_and(|x| x == "cache")).unwrap().path();
    let mut bytes = std::fs::read(&entry).unwrap();
    *bytes.last_mut().unwrap() ^= 0xff;
    std::fs::write(&entry, &bytes).unwrap();
    let hex3 = builder::avr(&ws.0, "promini", promini_src).expect("promini rebuild after corruption");
    assert_eq!(hex3, hex1);

    // Distinct FQBN (uno) does not reuse promini cache entry.
    let uno_hex = builder::avr(&ws.0, "uno", &promini_src.replace("A6", "A0").replace("A7", "A1"))
        .expect("uno compile");
    assert!(uno_hex.contains(":00000001FF"));
    assert_ne!(uno_hex, hex1);

    // ESP8266 warm build cache hit.
    let lx_src = "void setup(){Serial.begin(115200);pinMode(LED_BUILTIN,OUTPUT);}void loop(){delay(50);}";
    let e0 = Instant::now();
    let elf1 = builder::esp8266(&ws.0, "d1mini", lx_src).expect("d1mini cold compile");
    let e_cold = e0.elapsed().as_millis();
    assert!(elf1.starts_with(b"\x7fELF"));
    let e1 = Instant::now();
    let elf2 = builder::esp8266(&ws.0, "d1mini", lx_src).expect("d1mini warm cache hit");
    let e_warm = e1.elapsed().as_millis();
    assert_eq!(elf1, elf2);
    assert!(e_warm < e_cold || e_warm < 500, "d1mini warm cache ({e_warm} ms) should beat cold ({e_cold} ms)");
}
