//! End-to-end firmware build, upload, diagnostic, and MicroPython tests.
//! Uses isolated temporary workspaces so the repo's `.cache` and `arduino` folders stay untouched.
use lab::{
    bench::{Bench, Scene},
    builder,
    catalog::Catalog,
    python::{Progress, Upload},
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
static TEMP_SEQ: AtomicUsize = AtomicUsize::new(0);

fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

fn copy_dir(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap_or_else(|e| panic!("mkdir {}: {e}", dst.display()));
    for entry in std::fs::read_dir(src).unwrap_or_else(|e| panic!("readdir {}: {e}", src.display())) {
        let entry = entry.unwrap();
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir(&from, &to);
        } else {
            std::fs::copy(&from, &to)
                .unwrap_or_else(|e| panic!("copy {} -> {}: {e}", from.display(), to.display()));
        }
    }
}

struct TempWorkspace {
    path: PathBuf,
}

impl TempWorkspace {
    fn new(tag: &str) -> TempWorkspace {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "esp32-lab-fw-{tag}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(path.join("arduino/libraries")).unwrap();
        TempWorkspace { path }
    }

    fn install_repo_library(&self, name: &str) {
        let src = Path::new(ROOT).join("arduino/libraries").join(name);
        let dst = self.path.join("arduino/libraries").join(name);
        copy_dir(&src, &dst);
    }

    fn cached_images(&self) -> Vec<PathBuf> {
        std::fs::read_dir(self.path.join(".cache/images"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .collect()
    }

    fn build(&self, source: &str) -> (Result<builder::Firmware, String>, Vec<String>) {
        let mut lines = Vec::new();
        let res = builder::arduino(&self.path, source, &mut |l| lines.push(l.to_string()));
        (res, lines)
    }

    fn build_ok(&self, name: &str, source: &str) -> (builder::Firmware, Vec<String>) {
        let (res, lines) = self.build(source);
        let fw = res.unwrap_or_else(|e| panic!("{name} failed: {e}\n{}", lines.join("\n")));
        assert_eq!(fw.flash.len(), 4 << 20, "{name}: expected 4 MB flash image");
        assert_eq!(
            fw.flash.get(0x1000),
            Some(&0xe9),
            "{name}: missing ESP32 bootloader magic at 0x1000"
        );
        assert!(fw.elf.is_some(), "{name}: expected ELF symbols alongside flash image");
        (fw, lines)
    }
}

impl Drop for TempWorkspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct Rig {
    bench: Bench,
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
        // Let the regulator rail settle so `bench.load` starts powered boards immediately.
        for _ in 0..5 {
            bench.step_ms().unwrap();
        }
        Rig { bench }
    }

    fn run(&mut self, ms: u64) {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
        }
    }

    fn board(&self, id: &str) -> &lab::world::Board {
        self.bench
            .boards
            .iter()
            .find(|b| b.id == id)
            .unwrap_or_else(|| panic!("board {id} is not running"))
    }

    fn text(&self, id: &str) -> String {
        self.bench
            .boards
            .iter()
            .find(|b| b.id == id)
            .map(|b| String::from_utf8_lossy(&b.serial).into_owned())
            .unwrap_or_default()
    }

    fn clear(&mut self, id: &str) {
        if let Some(b) = self.bench.boards.iter_mut().find(|b| b.id == id) {
            b.serial.clear();
        }
    }

    fn wait_complete_line(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            let txt = self.text(id);
            if let Some(line) = txt.split('\n').rev().skip(1).find(|l| l.contains(want)) {
                return line.trim_end_matches('\r').to_string();
            }
        }
        let fault = self.board(id).fault.clone();
        let serial = self.text(id);
        panic!(
            "{id} never printed complete line {want:?} in {ms} ms (fault={fault:?}). Serial:\n{serial}\nState:\n{:#}",
            self.state()
        );
    }

    fn state(&mut self) -> Value {
        self.bench.state()
    }

    fn part(&mut self, id: &str) -> Value {
        self.state()["parts"][id].clone()
    }

    fn pin(&mut self, id: &str, pin: &str) -> f64 {
        self.part(id)["pins"][pin]
            .as_f64()
            .unwrap_or_else(|| panic!("missing pin {id}.{pin}"))
    }

    fn upload_python(&mut self, id: &str, source: &str, max_ms: u64) -> String {
        let mut up = Upload::new(source);
        let mut transcript = Vec::new();
        for _ in 0..max_ms {
            self.bench.step_ms().unwrap();
            let now = self.bench.now_ms();
            let said = {
                let Some(b) = self.bench.boards.iter_mut().find(|b| b.id == id) else {
                    panic!("board {id} is not running during MicroPython upload");
                };
                std::mem::take(&mut b.serial)
            };
            transcript.extend_from_slice(&said);
            let (send, progress) = up.step(now, &said);
            if !send.is_empty() {
                self.bench.serial(id, &send);
            }
            match progress {
                Progress::Busy => {}
                Progress::Done => return String::from_utf8_lossy(&transcript).into_owned(),
                Progress::Failed(e) => panic!(
                    "MicroPython upload failed: {e}\nTranscript so far:\n{}",
                    String::from_utf8_lossy(&transcript)
                ),
            }
        }
        panic!(
            "MicroPython upload did not finish in {max_ms} ms.\nTranscript:\n{}",
            String::from_utf8_lossy(&transcript)
        );
    }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, slack: f64) {
    assert!(
        (got - want).abs() <= slack,
        "{what} is {got}, expected {want} within {slack}"
    );
}

#[test]
fn arduino_diagnostics_correction_and_libraries() {
    let ws = TempWorkspace::new("diag-lib");
    let sketch_prefix = format!("{}/", ws.path.join(".cache/build/sketch").display())
        .replace('/', std::path::MAIN_SEPARATOR_STR);

    // 1. Syntax error produces useful, path-stripped diagnostics and caches nothing.
    let syntax_err = r#"void setup() {
  Serial.begin(115200);
  int broken = 42
}
void loop() {}
"#;
    let (res, lines) = ws.build(syntax_err);
    let err = res.expect_err("syntax error must fail to compile");
    let diag = lines.join("\n");
    assert!(err.contains("build failed"), "unexpected error text: {err}");
    assert!(
        diag.contains("sketch.ino:4:") && diag.contains("error:") && diag.contains("expected"),
        "expected useful syntax diagnostic with line number:\n{diag}"
    );
    assert!(
        !diag.contains(&sketch_prefix),
        "temp sketch directory should be stripped from diagnostics:\n{diag}"
    );
    assert!(
        ws.cached_images().is_empty(),
        "failed syntax-error build must not write cached images"
    );

    // 2. Missing library fails clearly and names the missing header.
    let missing_header = "NoSuchLabLibrary_9f3a.h";
    let missing_lib = format!(
        "#include <{missing_header}>\nvoid setup() {{}}\nvoid loop() {{}}\n"
    );
    let (res, lines) = ws.build(&missing_lib);
    assert!(res.is_err(), "missing library must fail to compile");
    let diag = lines.join("\n");
    assert!(
        diag.contains(missing_header) && diag.contains("No such file or directory"),
        "expected missing header diagnostic:\n{diag}"
    );
    assert!(
        !diag.contains(&sketch_prefix),
        "temp sketch directory should be stripped from diagnostics:\n{diag}"
    );
    assert!(
        ws.cached_images().is_empty(),
        "failed missing-library build must not write cached images"
    );

    // 3. Successful correction in the same temp workspace compiles, caches, and runs.
    let corrected = r#"void setup() {
  Serial.begin(115200);
  pinMode(18, OUTPUT);
  digitalWrite(18, HIGH);
  Serial.println("CORRECTED=1");
}
void loop() {
  Serial.println("ALIVE");
  delay(50);
}
"#;
    let (fw_ok, lines_ok) = ws.build_ok("corrected", corrected);
    assert!(
        lines_ok.iter().any(|l| l.contains("bytes")),
        "expected compiler size summary lines, got:\n{}",
        lines_ok.join("\n")
    );
    let (fw_cached, lines_cached) = ws.build_ok("corrected-cached", corrected);
    assert_eq!(fw_cached.flash, fw_ok.flash, "cached flash must match");
    assert_eq!(fw_cached.elf, fw_ok.elf, "cached ELF must match");
    assert!(
        lines_cached
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "expected cache hit message, got:\n{}",
        lines_cached.join("\n")
    );

    // A later failing build must NOT return the earlier cached image.
    let (res_after_ok, lines_after_ok) = ws.build(syntax_err);
    assert!(res_after_ok.is_err(), "broken sketch after good build must still fail");
    assert!(
        lines_after_ok.join("\n").contains("sketch.ino:4:"),
        "expected syntax error diagnostic after good build:\n{}",
        lines_after_ok.join("\n")
    );

    let mut rig = Rig::new(
        &[
            "b esp32",
            "led led",
            "r resistor {\"ohms\":220}",
        ],
        &["b.18 r.1", "r.2 led.A", "b.GND led.K"],
    );
    rig.bench.load("b", fw_ok).unwrap();
    rig.wait_complete_line("b", "CORRECTED=1", 2000);
    rig.wait_complete_line("b", "ALIVE", 2000);
    assert!(rig.board("b").fault.is_none());
    rig.run(20); // an LED shows the mean of 20 ms
    near("corrected GPIO18 high", rig.pin("b", "18"), 3.3, 0.25);
    assert!(
        rig.part("led")["ma"].as_f64().unwrap() > 2.0,
        "LED should light on corrected sketch: {:#}",
        rig.part("led")
    );

    // 4. Representative installed library (ESP32Servo) fails before install,
    //    then succeeds together with bundled core library (Ticker) once installed.
    let lib_sketch = r#"#include <ESP32Servo.h>
#include <Ticker.h>

Servo servo;
Ticker ticker;
volatile int ticks = 0;
void onTick() { ticks++; }

void setup() {
  Serial.begin(115200);
  servo.setPeriodHertz(50);
  servo.attach(25, 500, 2500);
  servo.write(135);
  ticker.attach_ms(50, onTick);
  Serial.println("LIB_READY");
}

void loop() {
  Serial.printf("ticks=%d\n", ticks);
  delay(60);
}
"#;
    let (res_missing_servo, lines_missing_servo) = ws.build(lib_sketch);
    assert!(
        res_missing_servo.is_err(),
        "ESP32Servo sketch must fail before ESP32Servo is installed in workspace"
    );
    assert!(
        lines_missing_servo.join("\n").contains("ESP32Servo.h"),
        "expected missing ESP32Servo.h diagnostic:\n{}",
        lines_missing_servo.join("\n")
    );

    ws.install_repo_library("ESP32Servo");
    let (fw_lib, _) = ws.build_ok("servo-and-ticker", lib_sketch);
    let mut lib_rig = Rig::new(
        &["b esp32", "p supply {\"volts\":5,\"amps\":3}", "s servo"],
        &["p.+ s.V+", "p.- s.GND b.GND", "b.25 s.SIG"],
    );
    lib_rig.bench.load("b", fw_lib).unwrap();
    lib_rig.wait_complete_line("b", "LIB_READY", 3000);
    lib_rig.run(1200);
    near(
        "servo angle from ESP32Servo",
        lib_rig.part("s")["angle"].as_f64().unwrap(),
        135.0,
        2.0,
    );
    let tick_line = lib_rig.wait_complete_line("b", "ticks=", 1000);
    let ticks: i64 = tick_line
        .trim()
        .strip_prefix("ticks=")
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        ticks >= 10,
        "bundled Ticker callback should have fired repeatedly in >1200 ms, got {tick_line}"
    );
    assert!(lib_rig.board("b").fault.is_none());
}

#[test]
fn arduino_alternating_uploads_stop_prior_firmware() {
    let ws = TempWorkspace::new("alternate");

    let alpha_src = r#"unsigned long seq = 0;
void setup() {
  Serial.begin(115200);
  pinMode(18, OUTPUT); digitalWrite(18, HIGH);
  pinMode(19, OUTPUT); digitalWrite(19, LOW);
  tone(23, 440);
  Serial.println("BOOT=ALPHA");
}
void loop() {
  Serial.printf("FW=ALPHA seq=%lu\n", seq++);
  delay(50);
}
"#;
    let beta_src = r#"unsigned long seq = 0;
void setup() {
  Serial.begin(115200);
  pinMode(18, OUTPUT); digitalWrite(18, LOW);
  pinMode(19, OUTPUT); digitalWrite(19, HIGH);
  // Deliberately does not touch GPIO 23 so we verify ALPHA's tone does not persist.
  Serial.println("BOOT=BETA");
}
void loop() {
  Serial.printf("FW=BETA seq=%lu\n", seq++);
  delay(50);
}
"#;

    let (fw_alpha, _) = ws.build_ok("alpha", alpha_src);
    let (fw_beta, _) = ws.build_ok("beta", beta_src);

    let mut rig = Rig::new(
        &[
            "b esp32",
            "la led",
            "ra resistor {\"ohms\":220}",
            "lb led",
            "rb resistor {\"ohms\":220}",
            "buz buzzer",
        ],
        &[
            "b.18 ra.1",
            "ra.2 la.A",
            "b.19 rb.1",
            "rb.2 lb.A",
            "b.23 buz.+",
            "b.GND la.K lb.K buz.-",
        ],
    );

    let rounds: [(&str, &str, &builder::Firmware, f64, f64, f64); 4] = [
        ("ALPHA", "BETA", &fw_alpha, 3.3, 0.0, 440.0),
        ("BETA", "ALPHA", &fw_beta, 0.0, 3.3, 0.0),
        ("ALPHA", "BETA", &fw_alpha, 3.3, 0.0, 440.0),
        ("BETA", "ALPHA", &fw_beta, 0.0, 3.3, 0.0),
    ];

    let mut prev_ms = 0u64;
    for (i, (active, forbidden, fw, want_18, want_19, want_hz)) in rounds.iter().enumerate() {
        rig.clear("b");
        rig.bench.load("b", (*fw).clone()).unwrap();
        assert_eq!(rig.bench.boards.len(), 1, "round {i}: expected single board");
        assert_eq!(rig.bench.boards[0].id, "b", "round {i}: board id changed");

        let boot_marker = format!("BOOT={active}");
        let loop_marker = format!("FW={active} seq=0");
        let later_marker = format!("FW={active} seq=3");
        rig.wait_complete_line("b", &boot_marker, 3000);
        rig.wait_complete_line("b", &loop_marker, 3000);
        rig.wait_complete_line("b", &later_marker, 3000);
        rig.run(150);

        let serial = rig.text("b");
        assert!(
            !serial.contains(forbidden),
            "round {i}: prior firmware {forbidden} leaked output after uploading {active}:\n{serial}"
        );
        assert_eq!(
            serial.matches(&boot_marker).count(),
            1,
            "round {i}: expected single boot of {active}:\n{serial}"
        );
        assert!(rig.board("b").fault.is_none(), "round {i}: board faulted");
        let now_ms = rig.bench.now_ms();
        assert!(
            now_ms > prev_ms,
            "round {i}: bench clock should keep advancing ({now_ms} > {prev_ms})"
        );
        prev_ms = now_ms;

        near(&format!("round {i} pin 18"), rig.pin("b", "18"), *want_18, 0.25);
        near(&format!("round {i} pin 19"), rig.pin("b", "19"), *want_19, 0.25);
        near(
            &format!("round {i} buzzer hz"),
            rig.part("buz")["hz"].as_f64().unwrap(),
            *want_hz,
            1.0,
        );
        let ma_a = rig.part("la")["ma"].as_f64().unwrap();
        let ma_b = rig.part("lb")["ma"].as_f64().unwrap();
        if *want_18 > 1.0 {
            assert!(ma_a > 2.0 && ma_b < 0.1, "round {i}: expected LED A on, B off ({ma_a}, {ma_b})");
        } else {
            assert!(ma_a < 0.1 && ma_b > 2.0, "round {i}: expected LED B on, A off ({ma_a}, {ma_b})");
        }
    }
}

#[test]
fn micropython_success_io_timing_errors_and_recovery() {
    let mp_fw = builder::micropython(ROOT.as_ref()).expect("shipped MicroPython firmware");
    assert_eq!(mp_fw.flash.len(), 4 << 20);
    assert_eq!(mp_fw.flash.get(0x1000), Some(&0xe9));

    let mut rig = Rig::new(
        &[
            "b esp32",
            "led led",
            "r resistor {\"ohms\":220}",
            "key button",
        ],
        &["b.18 r.1", "r.2 led.A", "b.GND led.K key.2", "b.19 key.1"],
    );
    rig.bench.load("b", mp_fw).unwrap();

    // 1. Success + >256 byte chunking + UTF-8/quotes/backslashes + GPIO I/O + timing.
    let script_io = concat!(
        "# UTF-8 & escaping check: café 'single' \"double\" \\backslash\\\n",
        "# Padding comment to guarantee Upload splits main.py across multiple 256-byte raw-REPL chunks: ",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
        "from machine import Pin\n",
        "import time\n",
        "out = Pin(18, Pin.OUT)\n",
        "btn = Pin(19, Pin.IN, Pin.PULL_UP)\n",
        "out.value(1)\n",
        "print('MP_START', len('café'), \"'q'\\\"\\\\\")\n",
        "n = 0\n",
        "while True:\n",
        "    t0 = time.ticks_ms()\n",
        "    time.sleep_ms(120)\n",
        "    dt = time.ticks_diff(time.ticks_ms(), t0)\n",
        "    v = btn.value()\n",
        "    out.value(v)\n",
        "    print('MP_IO n={} btn={} dt={}'.format(n, v, dt))\n",
        "    n += 1\n",
    );
    assert!(script_io.len() > 256, "test script must exceed one 256-byte chunk");
    rig.upload_python("b", script_io, 15_000);
    let start_line = rig.wait_complete_line("b", "MP_START", 5000);
    assert!(
        start_line.contains("MP_START 4 'q'\"\\"),
        "escaped bytes/UTF-8 corrupted on upload: {start_line:?}"
    );
    let first = rig.wait_complete_line("b", "MP_IO n=0", 5000);
    assert!(first.contains("btn=1"), "pull-up button should read 1: {first}");
    let dt0: f64 = first
        .split_whitespace()
        .find_map(|w| w.strip_prefix("dt="))
        .unwrap()
        .parse()
        .unwrap();
    near("MicroPython sleep_ms(120) timing", dt0, 120.0, 25.0);
    near("MP GPIO18 high while button open", rig.pin("b", "18"), 3.3, 0.25);
    assert!(rig.part("led")["ma"].as_f64().unwrap() > 2.0);

    // Measure bench elapsed time across two subsequent iterations (2 * 120 ms).
    rig.clear("b");
    let t_before = rig.bench.now_ms();
    rig.wait_complete_line("b", "MP_IO ", 3000);
    let t_mid = rig.bench.now_ms();
    let next_line = {
        rig.clear("b");
        rig.wait_complete_line("b", "MP_IO ", 3000)
    };
    let t_after = rig.bench.now_ms();
    let dt_next: f64 = next_line
        .split_whitespace()
        .find_map(|w| w.strip_prefix("dt="))
        .unwrap()
        .parse()
        .unwrap();
    near("bench time between MP_IO prints", (t_after - t_mid) as f64, 120.0, 30.0);
    near("second MP ticks_diff(120)", dt_next, 120.0, 25.0);
    assert!(t_mid >= t_before);

    // Press the button; input flips to 0 and script mirrors it onto GPIO18 / LED.
    rig.bench.touch("key", &json!(1));
    rig.clear("b");
    let pressed = rig.wait_complete_line("b", "btn=0", 3000);
    assert!(pressed.contains("MP_IO"), "unexpected pressed line: {pressed}");
    // Allow the 1 ms voltage averaging window in the fabric to settle after out.value(0).
    rig.run(3);
    near("MP GPIO18 low while button pressed", rig.pin("b", "18"), 0.0, 0.25);
    rig.run(20); // the LED reports the mean of the last 20 ms
    assert!(rig.part("led")["ma"].as_f64().unwrap() < 0.1);
    rig.bench.touch("key", &json!(0));

    // 2. Syntax error stops prior script and prints useful SyntaxError referencing main.py.
    let syntax_err = "def broken(:\n    pass\n";
    rig.upload_python("b", syntax_err, 15_000);
    let err_line = rig.wait_complete_line("b", "SyntaxError", 5000);
    let after_syntax = {
        rig.run(400);
        rig.text("b")
    };
    assert!(
        after_syntax.contains("main.py") && after_syntax.contains("line 1"),
        "expected main.py line number in SyntaxError:\n{after_syntax}"
    );
    assert!(
        !after_syntax.contains("MP_IO"),
        "prior MP_IO script must not keep running after syntax error:\n{after_syntax}"
    );
    assert!(rig.board("b").fault.is_none(), "SyntaxError must not fault chip: {err_line}");

    // 3. Recovery from syntax error onto the same running MicroPython board.
    let recovered = concat!(
        "from machine import Pin\n",
        "import time\n",
        "Pin(18, Pin.OUT).value(1)\n",
        "print('MP_RECOVERED_SYNTAX')\n",
        "time.sleep_ms(50)\n",
        "print('MP_RECOVERED_ALIVE')\n",
    );
    rig.upload_python("b", recovered, 15_000);
    rig.wait_complete_line("b", "MP_RECOVERED_SYNTAX", 5000);
    rig.wait_complete_line("b", "MP_RECOVERED_ALIVE", 5000);
    rig.run(3);
    near("GPIO18 high after syntax recovery", rig.pin("b", "18"), 3.3, 0.25);

    // 4. Runtime error reports traceback with main.py, line number, and exception type.
    let runtime_err = concat!(
        "print('MP_BEFORE_CRASH')\n",
        "def boom():\n",
        "    return 1 // 0\n",
        "boom()\n",
        "print('MP_AFTER_CRASH')\n",
    );
    rig.upload_python("b", runtime_err, 15_000);
    rig.wait_complete_line("b", "MP_BEFORE_CRASH", 5000);
    rig.wait_complete_line("b", "ZeroDivisionError", 5000);
    let after_rt = {
        rig.run(300);
        rig.text("b")
    };
    assert!(
        after_rt.contains("Traceback") && after_rt.contains("main.py") && after_rt.contains("line 3"),
        "expected traceback pointing at main.py line 3:\n{after_rt}"
    );
    assert!(
        !after_rt.contains("MP_AFTER_CRASH"),
        "code after uncaught exception must not execute:\n{after_rt}"
    );
    assert!(rig.board("b").fault.is_none(), "runtime error must not fault chip");

    // 5. Recovery from runtime error into a busy loop, then overwrite that running loop.
    let loop_one = concat!(
        "from machine import Pin\n",
        "import time\n",
        "Pin(18, Pin.OUT).value(0)\n",
        "while True:\n",
        "    print('MP_LOOP_ONE')\n",
        "    time.sleep_ms(40)\n",
    );
    rig.upload_python("b", loop_one, 15_000);
    rig.wait_complete_line("b", "MP_LOOP_ONE", 5000);
    rig.run(3);
    near("GPIO18 low in MP_LOOP_ONE", rig.pin("b", "18"), 0.0, 0.25);

    let loop_two = concat!(
        "from machine import Pin\n",
        "import time\n",
        "Pin(18, Pin.OUT).value(1)\n",
        "while True:\n",
        "    print('MP_LOOP_TWO')\n",
        "    time.sleep_ms(60)\n",
    );
    rig.upload_python("b", loop_two, 15_000);
    rig.wait_complete_line("b", "MP_LOOP_TWO", 5000);
    rig.clear("b");
    rig.run(400);
    let after_two = rig.text("b");
    assert!(
        after_two.contains("MP_LOOP_TWO") && !after_two.contains("MP_LOOP_ONE"),
        "prior loop must stop after uploading loop_two:\n{after_two}"
    );
    rig.run(3);
    near("GPIO18 high in MP_LOOP_TWO", rig.pin("b", "18"), 3.3, 0.25);
    assert!(rig.board("b").fault.is_none());
}

#[test]
fn micropython_upload_interrupts_program_printing_prompt_like_text() {
    let mp_fw = builder::micropython(ROOT.as_ref()).expect("shipped MicroPython firmware");
    let mut rig = Rig::new(&["b esp32"], &[]);
    rig.bench.load("b", mp_fw).unwrap();

    // First script prints text containing ">>> " repeatedly.
    let noisy = concat!(
        "import time\n",
        "while True:\n",
        "    print('fake >>> prompt')\n",
        "    time.sleep_ms(30)\n",
    );
    rig.upload_python("b", noisy, 15_000);
    rig.wait_complete_line("b", "fake >>> prompt", 5000);

    // Replacing it over serial must still cleanly interrupt, write main.py, and reboot.
    let clean = "print('MP_REPLACED_NOISY')\n";
    rig.upload_python("b", clean, 15_000);
    rig.wait_complete_line("b", "MP_REPLACED_NOISY", 5000);
    rig.run(300);
    let after = rig.text("b");
    assert!(
        !after.contains("fake >>> prompt"),
        "noisy prior script kept running after replacement:\n{after}"
    );
    assert!(rig.board("b").fault.is_none());
}

#[test]
fn micropython_upload_reports_raw_repl_error_and_timeout() {
    // Raw REPL error response must surface as Progress::Failed with the error text.
    let mut up = Upload::new("print(1)");
    let (send, p) = up.step(0, b"");
    assert_eq!(send, b"\x03");
    assert!(matches!(p, Progress::Busy));

    let (send, p) = up.step(10, b">>> ");
    assert_eq!(send, b"\x01");
    assert!(matches!(p, Progress::Busy));

    let (send, p) = up.step(20, b"raw REPL; CTRL-B to exit\r\n>");
    assert!(!send.is_empty());
    assert!(matches!(p, Progress::Busy));

    // Drain the f=open('main.py','wb') command chunks.
    let mut t = 30;
    loop {
        let (chunk, p) = up.step(t, b"");
        assert!(matches!(p, Progress::Busy));
        if chunk.is_empty() {
            break;
        }
        t += 10;
    }

    let (_, p) = up.step(t, b"OK\x04OSError: [Errno 28] ENOSPC\x04>");
    match p {
        Progress::Failed(msg) => assert!(msg.contains("ENOSPC"), "unexpected error: {msg}"),
        _ => panic!("expected Progress::Failed on raw REPL error"),
    }

    // Timeout after 60 s with no prompt.
    let mut up = Upload::new("print(1)");
    let (_, p) = up.step(1000, b"");
    assert!(matches!(p, Progress::Busy));
    let (_, p) = up.step(61_001, b"");
    match p {
        Progress::Failed(msg) => assert!(msg.contains("did not answer"), "unexpected timeout: {msg}"),
        _ => panic!("expected Progress::Failed on timeout"),
    }

    // False prompt printed by a running script must trigger Ctrl-C + Ctrl-A retry instead of hanging.
    let mut up = Upload::new("print(1)");
    let (send, p) = up.step(0, b"");
    assert_eq!(send, b"\x03");
    assert!(matches!(p, Progress::Busy));
    let (send, p) = up.step(10, b"fake >>> prompt\r\n");
    assert_eq!(send, b"\x01");
    assert!(matches!(p, Progress::Busy));
    let (send, p) = up.step(100, b"fake >>> prompt\r\n");
    assert!(send.is_empty());
    assert!(matches!(p, Progress::Busy));
    let (send, p) = up.step(510, b"");
    assert_eq!(send, b"\x03\x01");
    assert!(matches!(p, Progress::Busy));
    let (send, p) = up.step(520, b"raw REPL; CTRL-B to exit\r\n>");
    assert!(!send.is_empty(), "expected raw REPL file open after retry succeeded");
    assert!(matches!(p, Progress::Busy));
}

#[test]
fn arduino_rebuilds_when_local_library_header_changes_in_place() {
    let ws = TempWorkspace::new("lib-edit");
    let lib_dir = ws.path.join("arduino/libraries/LocalFixture");
    let src_dir = lib_dir.join("src");
    std::fs::create_dir_all(&src_dir).unwrap();
    std::fs::write(
        lib_dir.join("library.properties"),
        concat!(
            "name=LocalFixture\n",
            "version=1.0.0\n",
            "author=Test\n",
            "maintainer=Test\n",
            "sentence=Local library cache invalidation fixture\n",
            "paragraph=Local library cache invalidation fixture\n",
            "category=Other\n",
            "architectures=*\n",
        ),
    )
    .unwrap();
    let header_path = src_dir.join("LocalFixture.h");
    let v1_header = "#pragma once\n#define LOCAL_TAG \"AAA\"\n#define LOCAL_PIN 18\n";
    let v2_header = "#pragma once\n#define LOCAL_TAG \"BBB\"\n#define LOCAL_PIN 19\n";
    assert_eq!(v1_header.len(), v2_header.len(), "header length must stay identical");
    std::fs::write(&header_path, v1_header).unwrap();

    let sketch = r#"#include <LocalFixture.h>
void setup() {
  Serial.begin(115200);
  pinMode(18, OUTPUT); digitalWrite(18, LOW);
  pinMode(19, OUTPUT); digitalWrite(19, LOW);
  digitalWrite(LOCAL_PIN, HIGH);
  Serial.printf("LOCAL_TAG=%s\n", LOCAL_TAG);
}
void loop() {
  Serial.printf("LOCAL_TAG=%s\n", LOCAL_TAG);
  delay(50);
}
"#;

    let (fw_v1, _) = ws.build_ok("local-lib-v1", sketch);
    let mut rig = Rig::new(
        &[
            "b esp32",
            "r1 resistor {\"ohms\":10000}",
            "r2 resistor {\"ohms\":10000}",
        ],
        &["b.18 r1.1", "b.19 r2.1", "b.GND r1.2 r2.2"],
    );
    rig.bench.load("b", fw_v1).unwrap();
    rig.wait_complete_line("b", "LOCAL_TAG=AAA", 3000);
    rig.run(3);
    near("v1 GPIO18 high", rig.pin("b", "18"), 3.3, 0.25);
    near("v1 GPIO19 low", rig.pin("b", "19"), 0.0, 0.25);

    // Confirm arduino-cli searched only this workspace's libraries folder (not global user libs).
    let opts: Value = serde_json::from_slice(
        &std::fs::read(ws.path.join(".cache/build/out/build.options.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        opts["otherLibrariesFolders"].as_str(),
        Some(ws.path.join("arduino/libraries").to_string_lossy().as_ref()),
        "arduino-cli must use only workspace libraries: {opts:#}"
    );

    // Unchanged rebuild hits cache.
    let (_, hit_lines) = ws.build_ok("local-lib-v1-cached", sketch);
    assert!(
        hit_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "unchanged library and sketch should reuse cache:\n{}",
        hit_lines.join("\n")
    );

    // Edit the exact same header in place with the same filename, byte length, and version.
    let v1_mtime = std::fs::metadata(&header_path).unwrap().modified().unwrap();
    std::fs::write(&header_path, v2_header).unwrap();
    let (fw_v2, v2_lines) = ws.build_ok("local-lib-v2", sketch);
    assert!(
        !v2_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "editing local library header must invalidate cache even with same name, length, and version:\n{}",
        v2_lines.join("\n")
    );

    rig.clear("b");
    rig.bench.load("b", fw_v2).unwrap();
    rig.wait_complete_line("b", "LOCAL_TAG=BBB", 3000);
    rig.run(150);
    let serial = rig.text("b");
    assert!(
        !serial.contains("LOCAL_TAG=AAA"),
        "stale v1 library behavior ran after in-place header edit:\n{serial}"
    );
    near("v2 GPIO18 low", rig.pin("b", "18"), 0.0, 0.25);
    near("v2 GPIO19 high", rig.pin("b", "19"), 3.3, 0.25);
    assert!(rig.board("b").fault.is_none());

    // Edit in place again with identical filename, length, version, AND restored older mtime.
    let v3_header = "#pragma once\n#define LOCAL_TAG \"CCC\"\n#define LOCAL_PIN 18\n";
    assert_eq!(v3_header.len(), v2_header.len(), "v3 header length must stay identical");
    std::fs::write(&header_path, v3_header).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&header_path)
        .unwrap()
        .set_modified(v1_mtime)
        .unwrap();
    let (fw_v3, v3_lines) = ws.build_ok("local-lib-v3-same-mtime", sketch);
    assert!(
        !v3_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "same-mtime header edit must still invalidate cache:\n{}",
        v3_lines.join("\n")
    );
    rig.clear("b");
    rig.bench.load("b", fw_v3).unwrap();
    rig.wait_complete_line("b", "LOCAL_TAG=CCC", 3000);
    rig.run(150);
    let serial = rig.text("b");
    assert!(
        !serial.contains("LOCAL_TAG=BBB") && !serial.contains("LOCAL_TAG=AAA"),
        "stale library behavior ran after same-mtime header edit:\n{serial}"
    );
    near("v3 GPIO18 high", rig.pin("b", "18"), 3.3, 0.25);
    near("v3 GPIO19 low", rig.pin("b", "19"), 0.0, 0.25);
    assert!(rig.board("b").fault.is_none());

    // Rebuilding again with no edits must hit the cache (no unnecessary churn).
    let (_, v3_hit_lines) = ws.build_ok("local-lib-v3-cached", sketch);
    assert!(
        v3_hit_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "unchanged v3 library and sketch should hit cache:\n{}",
        v3_hit_lines.join("\n")
    );

    // Reverting to v1 restores the cached v1 image without recompiling.
    std::fs::write(&header_path, v1_header).unwrap();
    let (_, v1_restored_lines) = ws.build_ok("local-lib-v1-restored", sketch);
    assert!(
        v1_restored_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "reverting to identical v1 content should hit v1 cache:\n{}",
        v1_restored_lines.join("\n")
    );
    std::fs::write(&header_path, v3_header).unwrap();

    // Adding a file invalidates cache; removing it restores the exact v3 cache entry.
    let extra = src_dir.join("UnusedExtra.h");
    let images_before_add = ws.cached_images().len();
    std::fs::write(&extra, "#pragma once\n").unwrap();
    let (_, add_lines) = ws.build_ok("local-lib-v3-added", sketch);
    assert!(
        !add_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "adding a file under arduino/libraries must invalidate cache:\n{}",
        add_lines.join("\n")
    );
    assert!(ws.cached_images().len() > images_before_add);

    std::fs::remove_file(&extra).unwrap();
    let (_, removed_lines) = ws.build_ok("local-lib-v3-removed", sketch);
    assert!(
        removed_lines
            .iter()
            .any(|l| l.contains("Unchanged since an earlier build")),
        "removing the added file should restore the deterministic v3 cache hit:\n{}",
        removed_lines.join("\n")
    );
}
