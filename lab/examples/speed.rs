//! How fast one ESP32 runs, in bench seconds per real second, for sketches people often write.
//! cargo run --release --locked --manifest-path lab/Cargo.toml --example speed [name]
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::json;
use std::{path::Path, time::Instant};

#[cfg(unix)]
fn cpu_seconds() -> f64 {
    // utime + stime from /proc/self/stat on Linux, fallback to clock_gettime(CLOCK_PROCESS_CPUTIME_ID).
    if let Ok(stat) = std::fs::read_to_string("/proc/self/stat") {
        if let Some(after) = stat.rsplit_once(") ").map(|(_, r)| r) {
            let mut f = after.split_whitespace();
            if let (Some(ut), Some(st)) = (f.nth(11), f.next()) {
                if let (Ok(u), Ok(s)) = (ut.parse::<f64>(), st.parse::<f64>()) {
                    return (u + s) / 100.0;
                }
            }
        }
    }
    0.0
}
#[cfg(not(unix))]
fn cpu_seconds() -> f64 { 0.0 }

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const SKETCHES: [(&str, &str); 8] = [
    ("counts", "volatile uint32_t n; void setup() { Serial.begin(115200); Serial.println(\"go\"); } void loop() { n++; }"),
    ("nothing", "void setup() {} void loop() {}"),
    ("rests", "void setup() { pinMode(2, OUTPUT); } void loop() { digitalWrite(2, millis() / 500 % 2); delay(10); }"),
    ("blinks without delay", "unsigned long t; bool on; void setup() { pinMode(2, OUTPUT); Serial.begin(115200); } void loop() { if (millis() - t >= 500) { t = millis(); on = !on; digitalWrite(2, on); Serial.println(on); } }"),
    ("reads a button", "void setup() { pinMode(2, OUTPUT); pinMode(4, INPUT_PULLUP); } void loop() { digitalWrite(2, !digitalRead(4)); }"),
    ("reads a knob, dims", "void setup() { analogWrite(25, 1); } void loop() { analogWrite(25, analogRead(34) >> 4); }"),
    ("web server and dimmer", "#include <WiFi.h>\n#include <WebServer.h>\nWebServer server(80); void setup() { analogWrite(25, 90); WiFi.begin(\"lab\", \"password1\"); while (WiFi.status() != WL_CONNECTED) delay(50); server.begin(); } void loop() { server.handleClient(); }"),
    ("radio and a busy loop", "#include <WiFi.h>\nvoid setup() { pinMode(2, OUTPUT); pinMode(4, INPUT_PULLUP); WiFi.begin(\"lab\", \"password1\"); while (WiFi.status() != WL_CONNECTED) delay(50); } void loop() { digitalWrite(2, !digitalRead(4)); }"),
];

fn main() {
    let only = std::env::args().nth(1);
    let rom = std::fs::read(Path::new(ROOT).join("roms/esp32_rev300_rom.elf")).unwrap();
    for (name, sketch) in SKETCHES.iter().filter(|(n, _)| only.as_deref().is_none_or(|o| n.contains(o))) {
        let scene: Scene = serde_json::from_value(json!({
            "parts": [{ "id": "a", "kind": "esp32" }, { "id": "r", "kind": "resistor" }, { "id": "l", "kind": "led" }, { "id": "w", "kind": "router" }],
            "wires": [{ "a": "a.25", "b": "r.1" }, { "a": "r.2", "b": "l.A" }, { "a": "l.K", "b": "a.GND" }, { "a": "a.34", "b": "a.3V3" }, { "a": "a.4", "b": "a.GND" }] })).unwrap();
        let mut b = Bench::new(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), rom.clone());
        b.set_scene(&scene).unwrap();
        b.load("a", builder::arduino(ROOT.as_ref(), sketch, &mut |_| {}).unwrap()).unwrap();
        for _ in 0..3000 { b.step_ms().unwrap(); }
        let (n, t, cpu0) = (b.boards[0].m.insns(), Instant::now(), cpu_seconds());
        for _ in 0..2000 { b.step_ms().unwrap(); }
        let (s, cs) = (t.elapsed().as_secs_f64(), (cpu_seconds() - cpu0).max(1e-9));
        let board = &mut b.boards[0];
        let insns = board.m.insns() - n;
        let (vq, bb) = match &board.m {
            lab::world::ChipMachine::Classic(m) => (format!("{:?}", m.vq_stats), format!("{:?}", m.bb_stats)),
            _ => ("-".into(), "-".into()),
        };
        println!("{name:24} {:5.2}x  {:4.0} M instructions/s  (cpu {:5.2}x {:4.0} M/cpu-s)  {:?}  vq {vq} bb {bb}",
            2.0 / s, insns as f64 / s / 1e6, 2.0 / cs, insns as f64 / cs / 1e6, board.fault);
    }
}
