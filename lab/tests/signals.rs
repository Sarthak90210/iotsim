//! Deterministic signal, oscilloscope edge, processor debug, and ESP-NOW integration tests.
//!
//! These tests exercise the real ESP32 machine-code emulator, nodal circuit solver,
//! scope probe event stream, and multi-board air model. They validate analytical and
//! model-internal contracts; physical board comparison procedures live in `documentation/HARDWARE.md`.

use lab::{
    bench::{Bench, Scene},
    builder,
    catalog::Catalog,
    world::{airtime_us, signal},
};
use serde_json::{json, Value};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

struct Rig {
    bench: Bench,
}

impl Rig {
    fn new(parts: Vec<Value>, wires: Vec<Value>) -> Rig {
        let scene: Scene = serde_json::from_value(json!({ "parts": parts, "wires": wires })).unwrap();
        let mut bench = Bench::new(
            Catalog::parse(&read("web/catalog.json")).unwrap(),
            read("roms/esp32_rev300_rom.elf"),
        );
        bench.set_scene(&scene).unwrap();
        Rig { bench }
    }

    fn load_source(&mut self, id: &str, source: &str) {
        let mut log = String::new();
        let image = builder::arduino(ROOT.as_ref(), source, &mut |l| {
            log += l;
            log += "\n";
        })
        .unwrap_or_else(|e| panic!("build failed: {e}\n{log}"));
        self.bench.load(id, image).unwrap();
    }

    fn run(&mut self, ms: u64) {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
        }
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

    fn wait(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms {
            self.bench.step_ms().unwrap();
            if let Some(l) = self
                .text(id)
                .split('\n')
                .rev()
                .skip(1)
                .find(|l| l.contains(want))
            {
                return l.trim_end_matches('\r').to_string();
            }
        }
        panic!(
            "{id} never said {want:?} in {ms} ms. It said:\n{}\n{:#}",
            self.text(id),
            self.bench.state()
        );
    }

    fn state(&mut self) -> Value {
        self.bench.state()
    }

    fn set_scene(&mut self, parts: Vec<Value>, wires: Vec<Value>) {
        let scene: Scene = serde_json::from_value(json!({ "parts": parts, "wires": wires })).unwrap();
        self.bench.set_scene(&scene).unwrap();
    }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, slack: f64) {
    assert!(
        (got - want).abs() <= slack,
        "{what} is {got}, expected {want} within {slack}"
    );
}

fn kv(line: &str, key: &str) -> String {
    let prefix = format!("{key}=");
    line.split_whitespace()
        .find_map(|w| w.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("no {key}= in {line:?}"))
        .to_string()
}

fn kv_f64(line: &str, key: &str) -> f64 {
    kv(line, key)
        .parse()
        .unwrap_or_else(|e| panic!("bad float for {key} in {line:?}: {e}"))
}

fn kv_u64(line: &str, key: &str) -> u64 {
    kv(line, key)
        .parse()
        .unwrap_or_else(|e| panic!("bad u64 for {key} in {line:?}: {e}"))
}

const ESP_NOW_SKETCH: &str = r#"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_mac.h>
#include <esp_wifi.h>

struct __attribute__((packed)) Msg {
  uint32_t seq;
  uint32_t tx_us;
};

uint8_t bcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
uint32_t next_seq = 1;
volatile uint32_t last_sent_us = 0;
volatile uint32_t last_seq = 0;
volatile bool last_is_bcast = false;
volatile bool send_done = false;
volatile bool send_ok = false;
volatile uint32_t send_lat = 0;

volatile bool rx_ready = false;
Msg rx_msg;
uint32_t rx_at_us = 0;
int rx_rssi = 0;
int rx_ch = 0;
uint8_t rx_src[6];

void onSend(const wifi_tx_info_t *, esp_now_send_status_t s) {
  send_lat = micros() - last_sent_us;
  send_ok = (s == ESP_NOW_SEND_SUCCESS);
  send_done = true;
}

void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len != sizeof(Msg)) return;
  memcpy((void *)&rx_msg, data, sizeof(Msg));
  rx_at_us = micros();
  rx_rssi = info->rx_ctrl ? info->rx_ctrl->rssi : 0;
  rx_ch = info->rx_ctrl ? info->rx_ctrl->channel : 0;
  memcpy((void *)rx_src, info->src_addr, 6);
  rx_ready = true;
}

void sendMsg(const uint8_t *addr, bool is_bcast) {
  if (!esp_now_is_peer_exist(addr)) {
    esp_now_peer_info_t p = {};
    memcpy(p.peer_addr, addr, 6);
    esp_now_add_peer(&p);
  }
  Msg m = { next_seq++, (uint32_t)micros() };
  last_seq = m.seq;
  last_is_bcast = is_bcast;
  last_sent_us = m.tx_us;
  send_done = false;
  esp_err_t err = esp_now_send(addr, (const uint8_t *)&m, sizeof(m));
  if (err != ESP_OK) Serial.printf("txerr=%d\n", (int)err);
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
  if (esp_now_init() != ESP_OK) { Serial.println("init_fail"); return; }
  esp_now_register_send_cb(onSend);
  esp_now_register_recv_cb(onRecv);
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, bcast, 6);
  esp_now_add_peer(&p);
  uint8_t m[6]; esp_read_mac(m, ESP_MAC_WIFI_STA);
  Serial.printf("ready mac=%02x:%02x:%02x:%02x:%02x:%02x ch=1\n", m[0], m[1], m[2], m[3], m[4], m[5]);
}

void loop() {
  if (send_done) {
    send_done = false;
    Serial.printf("%s seq=%lu ok=%d lat=%lu tx_us=%lu\n",
      last_is_bcast ? "txb" : "txu",
      (unsigned long)last_seq,
      send_ok ? 1 : 0,
      (unsigned long)send_lat,
      (unsigned long)last_sent_us);
  }
  if (rx_ready) {
    Msg m;
    noInterrupts();
    memcpy(&m, (const void *)&rx_msg, sizeof(Msg));
    uint32_t at = rx_at_us;
    int rssi = rx_rssi;
    int ch = rx_ch;
    uint8_t src[6];
    memcpy(src, (const void *)rx_src, 6);
    rx_ready = false;
    interrupts();
    Serial.printf("rx seq=%lu tx_us=%lu rx_us=%lu rssi=%d ch=%d src=%02x:%02x:%02x:%02x:%02x:%02x\n",
      (unsigned long)m.seq,
      (unsigned long)m.tx_us,
      (unsigned long)at,
      rssi,
      ch,
      src[0], src[1], src[2], src[3], src[4], src[5]);
  }
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n');
    line.trim();
    if (line == "B") {
      sendMsg(bcast, true);
    } else if (line.startsWith("U ")) {
      int b[6];
      if (sscanf(line.c_str() + 2, "%x:%x:%x:%x:%x:%x", b, b+1, b+2, b+3, b+4, b+5) == 6) {
        uint8_t to[6];
        for (int i = 0; i < 6; i++) to[i] = (uint8_t)b[i];
        sendMsg(to, false);
      }
    } else if (line.startsWith("C ")) {
      int ch = line.substring(2).toInt();
      esp_err_t err = esp_wifi_set_channel((uint8_t)ch, WIFI_SECOND_CHAN_NONE);
      Serial.printf("setch=%d err=%d\n", ch, (int)err);
    }
  }
  delay(1);
}
"#;

const SIGNALS_SKETCH: &str = r#"
void setup() {
  Serial.begin(115200);
  ledcAttach(18, 5000, 10);
  ledcWrite(18, 256);   // 25.0% duty at 5000 Hz => 50 us high / 200 us period
  ledcAttach(25, 50, 16);
  ledcWrite(25, 4915);  // 4915/65535 = 7.5% duty at 50 Hz => 1500 us high / 20000 us period
  pinMode(17, OUTPUT);
  digitalWrite(17, LOW);
  pinMode(19, INPUT);
  Serial.println("sig_ready");
}

void loop() {
  if (Serial.available()) {
    char c = (char)Serial.read();
    if (c == 'P') {
      digitalWrite(17, HIGH);
      delay(20);
      digitalWrite(17, LOW);
      Serial.println("pulse_done");
    } else if (c == 'M') {
      unsigned long us = pulseIn(19, HIGH, 60000);
      Serial.printf("pw_us=%lu\n", us);
    } else if (c == 'A') {
      Serial.printf("adc_mv=%lu\n", (unsigned long)analogReadMilliVolts(34));
    } else if (c == 'Z') {
      ledcWrite(18, 0);
      Serial.println("pwm_off");
    } else if (c == 'U') {
      Serial.write(0x55);
      Serial.write('\n');
    }
  }
  delay(1);
}
"#;

#[test]
fn esp_now_broadcast_multi_receiver_timestamps_and_rssi() {
    let tx_pose = json!({ "x": 0.0, "y": 0.0, "z": 0.0 });
    let rx1_pose = json!({ "x": 100.0, "y": 0.0, "z": 0.0 });
    let rx2_pose = json!({ "x": 1000.0, "y": 0.0, "z": 0.0 });
    let rx3_pose = json!({ "x": 10000.0, "y": 0.0, "z": 0.0 });

    let parts = vec![
        json!({ "id": "tx", "kind": "esp32", "pose": tx_pose }),
        json!({ "id": "rx1", "kind": "esp32", "pose": rx1_pose }),
        json!({ "id": "rx2", "kind": "esp32", "pose": rx2_pose }),
        json!({ "id": "rx3", "kind": "esp32", "pose": rx3_pose }),
    ];
    let mut r = Rig::new(parts, vec![]);
    for id in ["tx", "rx1", "rx2", "rx3"] {
        r.load_source(id, ESP_NOW_SKETCH);
    }
    let tx_mac = kv(&r.wait("tx", "ready", 4000), "mac");
    for id in ["rx1", "rx2", "rx3"] {
        r.wait(id, "ready", 4000);
    }
    // Check analytical free-space RSSI values directly from `world::signal`.
    let want_rssi = [
        ("rx1", signal(&tx_pose, &rx1_pose, 20.0, 5.0).round()),
        ("rx2", signal(&tx_pose, &rx2_pose, 20.0, 5.0).round()),
        ("rx3", signal(&tx_pose, &rx3_pose, 20.0, 5.0).round()),
    ];
    near("rx1 free-space RSSI", want_rssi[0].1, -10.0, 0.0);
    near("rx2 free-space RSSI", want_rssi[1].1, -30.0, 0.0);
    near("rx3 free-space RSSI", want_rssi[2].1, -50.0, 0.0);

    let frames_before = r.bench.frames;
    let mut tx_times = Vec::new();
    let mut rx_times: [Vec<u64>; 3] = [Vec::new(), Vec::new(), Vec::new()];

    for seq in 1..=3u64 {
        for id in ["tx", "rx1", "rx2", "rx3"] {
            r.clear(id);
        }
        r.bench.serial("tx", b"B\n");
        let txb = r.wait("tx", "txb seq=", 1000);
        assert_eq!(kv_u64(&txb, "seq"), seq, "{txb}");
        assert_eq!(kv_u64(&txb, "ok"), 1, "broadcast send status: {txb}");
        let lat = kv_u64(&txb, "lat");
        let tx_us = kv_u64(&txb, "tx_us");
        // An 8-byte ESP-NOW payload sits inside an 802.11b action frame (> 36 bytes) plus
        // 10 us SIFS + 14-byte ACK airtime (airtime_us(10) = 304 us), queued within 200 us SLICE.
        let min_air = airtime_us(36) + 10 + airtime_us(10);
        assert!(
            lat >= min_air && lat <= 5000,
            "broadcast TX callback latency {lat} us outside [{min_air}, 5000]: {txb}"
        );
        tx_times.push(tx_us);

        for (i, (id, expected_rssi)) in want_rssi.iter().enumerate() {
            let line = r.wait(id, &format!("rx seq={seq} "), 1000);
            assert_eq!(kv(&line, "src"), tx_mac, "{id}: {line}");
            assert_eq!(kv_u64(&line, "ch"), 1, "{id}: {line}");
            assert_eq!(kv_u64(&line, "tx_us"), tx_us, "{id}: {line}");
            near(&format!("{id} RSSI"), kv_f64(&line, "rssi"), *expected_rssi, 0.0);
            rx_times[i].push(kv_u64(&line, "rx_us"));
        }
        r.run(25);
    }

    assert_eq!(
        r.bench.frames - frames_before,
        3,
        "exactly 3 broadcast frames should cross the air"
    );

    // Consecutive inter-packet intervals on every receiver track sender tx_us deltas.
    for k in 0..2 {
        let tx_dt = tx_times[k + 1] - tx_times[k];
        for (i, id) in ["rx1", "rx2", "rx3"].iter().enumerate() {
            let rx_dt = rx_times[i][k + 1] - rx_times[i][k];
            let skew = (rx_dt as f64 - tx_dt as f64).abs();
            assert!(
                skew <= 2500.0,
                "{id} inter-packet delta {rx_dt} us drifted from sender delta {tx_dt} us by {skew} us"
            );
        }
    }
}

#[test]
fn esp_now_loss_absent_channel_and_recovery() {
    let base_parts = |rx1_props: Value| {
        vec![
            json!({ "id": "tx", "kind": "esp32", "pose": { "x": 0.0, "y": 0.0, "z": 0.0 } }),
            json!({ "id": "rx1", "kind": "esp32", "pose": { "x": 100.0, "y": 0.0, "z": 0.0 }, "props": rx1_props }),
            json!({ "id": "rx2", "kind": "esp32", "pose": { "x": 100.0, "y": 0.0, "z": 0.0 } }),
        ]
    };
    let mut r = Rig::new(base_parts(json!({})), vec![]);
    for id in ["tx", "rx1", "rx2"] {
        r.load_source(id, ESP_NOW_SKETCH);
    }
    r.wait("tx", "ready", 4000);
    let rx1_mac = kv(&r.wait("rx1", "ready", 4000), "mac");
    r.wait("rx2", "ready", 4000);

    // Baseline: unicast and broadcast both succeed.
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u1 = r.wait("tx", "txu seq=", 1000);
    assert_eq!(kv_u64(&u1, "ok"), 1, "baseline unicast: {u1}");
    r.wait("rx1", "rx seq=1 ", 1000);

    // 1. Absent recipient (power off rx1 via usb=false): unicast fails, broadcast reaches rx2 only.
    r.set_scene(base_parts(json!({ "usb": false })), vec![]);
    r.run(100);
    assert_eq!(r.state()["parts"]["rx1"]["off"], json!(true));
    r.clear("tx");
    r.clear("rx1");
    r.clear("rx2");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_off = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_off, "ok"), 0, "powered-off recipient must fail ACK: {u_off}");
    r.bench.serial("tx", b"B\n");
    let b_off = r.wait("tx", "txb seq=", 1000);
    assert_eq!(kv_u64(&b_off, "ok"), 1, "broadcast stays ok with absent receiver: {b_off}");
    r.wait("rx2", "rx seq=3 ", 1000);
    assert!(!r.text("rx1").contains("rx seq="), "dark rx1 received: {}", r.text("rx1"));

    // Recovery from power off.
    r.set_scene(base_parts(json!({ "usb": true })), vec![]);
    r.wait("rx1", "ready", 4000);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_rec = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_rec, "ok"), 1, "recovered unicast: {u_rec}");
    r.wait("rx1", "rx seq=4 ", 1000);

    // 2. 100% packet loss on rx1: unicast fails, broadcast reaches rx2 only; then recover to 0%.
    r.set_scene(base_parts(json!({ "radio_loss_percent": 100 })), vec![]);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.clear("rx2");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_loss = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_loss, "ok"), 0, "100% loss must fail ACK: {u_loss}");
    r.bench.serial("tx", b"B\n");
    r.wait("tx", "txb seq=", 1000);
    r.wait("rx2", "rx seq=6 ", 1000);
    assert!(!r.text("rx1").contains("rx seq="), "lossy rx1 received: {}", r.text("rx1"));

    r.set_scene(base_parts(json!({ "radio_loss_percent": 0 })), vec![]);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_loss_rec = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_loss_rec, "ok"), 1, "loss recovery unicast: {u_loss_rec}");
    r.wait("rx1", "rx seq=7 ", 1000);

    // 3. Out of radio range (10 km -> -110 dBm < -98 dBm sensitivity), then back in range.
    let far_parts = vec![
        json!({ "id": "tx", "kind": "esp32", "pose": { "x": 0.0, "y": 0.0, "z": 0.0 } }),
        json!({ "id": "rx1", "kind": "esp32", "pose": { "x": 10_000_000.0, "y": 0.0, "z": 0.0 } }),
        json!({ "id": "rx2", "kind": "esp32", "pose": { "x": 100.0, "y": 0.0, "z": 0.0 } }),
    ];
    r.set_scene(far_parts, vec![]);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_far = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_far, "ok"), 0, "out-of-range recipient must fail ACK: {u_far}");
    assert!(!r.text("rx1").contains("rx seq="));

    r.set_scene(base_parts(json!({})), vec![]);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_near = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_near, "ok"), 1, "in-range recovery: {u_near}");
    r.wait("rx1", "rx seq=9 ", 1000);

    // 4. Channel mismatch (rx1 on channel 6 while tx is on channel 1), then restore channel 1.
    r.clear("rx1");
    r.bench.serial("rx1", b"C 6\n");
    assert_eq!(kv_u64(&r.wait("rx1", "setch=", 1000), "err"), 0);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_ch = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_ch, "ok"), 0, "channel mismatch must fail ACK: {u_ch}");
    assert!(!r.text("rx1").contains("rx seq="));

    r.bench.serial("rx1", b"C 1\n");
    assert_eq!(kv_u64(&r.wait("rx1", "setch=", 1000), "err"), 0);
    r.run(20);
    r.clear("tx");
    r.clear("rx1");
    r.bench.serial("tx", format!("U {rx1_mac}\n").as_bytes());
    let u_ch_rec = r.wait("tx", "txu seq=", 1500);
    assert_eq!(kv_u64(&u_ch_rec, "ok"), 1, "channel recovery: {u_ch_rec}");
    r.wait("rx1", "rx seq=11 ", 1000);
}

#[test]
fn deterministic_voltage_divider() {
    // Pure bench divider: 5.0 V supply (0.02 ohm internal) -> 10k / 20k -> 3.3333 V.
    let parts = vec![
        json!({ "id": "p", "kind": "supply", "props": { "volts": 5.0, "amps": 3.0, "ohms": 0.02 } }),
        json!({ "id": "r1", "kind": "resistor", "props": { "ohms": 10000.0 } }),
        json!({ "id": "r2", "kind": "resistor", "props": { "ohms": 20000.0 } }),
    ];
    let wires = vec![
        json!({ "a": "p.+", "b": "r1.1" }),
        json!({ "a": "r1.2", "b": "r2.1" }),
        json!({ "a": "r2.2", "b": "p.-" }),
    ];
    let mut r = Rig::new(parts.clone(), wires.clone());
    r.bench.fabric.borrow_mut().probe(vec!["r1.2".into()]);
    r.run(50);

    let want_unloaded = 5.0 * 20_000.0 / (0.02 + 10_000.0 + 20_000.0);
    let mid_state = r.state()["parts"]["r1"]["pins"]["2"].as_f64().unwrap();
    near("divider midpoint state", mid_state, want_unloaded, 0.01);
    let seen = r.bench.seen();
    let arr = seen.as_array().unwrap();
    assert!(!arr.is_empty(), "expected scope sample on divider midpoint");
    let v_scope = arr.last().unwrap()[2].as_f64().unwrap();
    near("divider midpoint scope", v_scope, want_unloaded, 0.001);

    // Loading r1.2 with 20k in parallel with 20k gives 10k bottom leg => exact 2.500 V.
    let mut loaded_parts = parts;
    loaded_parts.push(json!({ "id": "r3", "kind": "resistor", "props": { "ohms": 20000.0 } }));
    let mut loaded_wires = wires;
    loaded_wires.push(json!({ "a": "r1.2", "b": "r3.1" }));
    loaded_wires.push(json!({ "a": "r3.2", "b": "p.-" }));
    r.set_scene(loaded_parts, loaded_wires);
    r.run(50);

    let want_loaded = 5.0 * 10_000.0 / (0.02 + 10_000.0 + 10_000.0);
    near(
        "loaded divider state",
        r.state()["parts"]["r1"]["pins"]["2"].as_f64().unwrap(),
        want_loaded,
        0.01,
    );
    let seen_loaded = r.bench.seen();
    let v_loaded = seen_loaded.as_array().unwrap().last().unwrap()[2]
        .as_f64()
        .unwrap();
    near("loaded divider scope", v_loaded, want_loaded, 0.001);
}

#[test]
fn pwm_timing_multi_frequency_scope_edges_and_debug() {
    let parts = vec![
        json!({ "id": "b", "kind": "esp32", "props": { "adc_noise_mv": 0 } }),
        json!({ "id": "r1", "kind": "resistor", "props": { "ohms": 10000.0 } }),
        json!({ "id": "r2", "kind": "resistor", "props": { "ohms": 20000.0 } }),
        json!({ "id": "ra", "kind": "resistor", "props": { "ohms": 10000.0 } }),
        json!({ "id": "rb", "kind": "resistor", "props": { "ohms": 10000.0 } }),
        json!({ "id": "rp", "kind": "resistor", "props": { "ohms": 10000.0 } }),
        json!({ "id": "ru", "kind": "resistor", "props": { "ohms": 100000.0 } }),
        json!({ "id": "s", "kind": "servo" }),
        json!({ "id": "p", "kind": "supply", "props": { "volts": 5.0, "amps": 3.0 } }),
    ];
    let wires = vec![
        // 5000 Hz 25% PWM on b.18 into 10k / 20k divider -> 2.198 V high, 0 V low.
        json!({ "a": "b.18", "b": "r1.1" }),
        json!({ "a": "r1.2", "b": "r2.1" }),
        json!({ "a": "r2.2", "b": "b.GND" }),
        // 3V3 / 2 divider on b.34 (1.65 V) for firmware ADC check with zero synthetic noise.
        json!({ "a": "b.3V3", "b": "ra.1" }),
        json!({ "a": "ra.2", "b": "rb.1" }),
        json!({ "a": "rb.1", "b": "b.34" }),
        json!({ "a": "rb.2", "b": "b.GND" }),
        // Load resistors so GPIO 17 and UART0 TX (GPIO 1) have wired nets for probing.
        json!({ "a": "b.17", "b": "rp.1" }),
        json!({ "a": "rp.2", "b": "b.GND" }),
        json!({ "a": "b.1", "b": "ru.1" }),
        json!({ "a": "ru.2", "b": "b.GND" }),
        // 50 Hz 1500 us servo PWM on b.25, also looped back to b.19 for pulseIn edge timing.
        json!({ "a": "p.+", "b": "s.V+" }),
        json!({ "a": "p.-", "b": "s.GND" }),
        json!({ "a": "s.GND", "b": "b.GND" }),
        json!({ "a": "b.25", "b": "s.SIG" }),
        json!({ "a": "s.SIG", "b": "b.19" }),
    ];
    let mut r = Rig::new(parts, wires);
    r.load_source("b", SIGNALS_SKETCH);
    r.wait("b", "sig_ready", 4000);
    // Let servo reach target and ADC settle.
    r.run(800);

    // 1. Servo position at 1500 us pulse (midpoint of 500..2500 us => 90 deg).
    let servo_state = r.state()["parts"]["s"].clone();
    near("servo angle", servo_state["angle"].as_f64().unwrap(), 90.0, 1.5);
    near("servo pulse", servo_state["us"].as_f64().unwrap(), 1500.0, 2.0);

    // 2. Firmware pulseIn on b.19 sees the 1500 us PWM pulse queued by Fabric::clock_chips.
    r.clear("b");
    r.bench.serial("b", b"M");
    let pw_line = r.wait("b", "pw_us=", 500);
    near("pulseIn 50Hz 1500us", kv_f64(&pw_line, "pw_us"), 1500.0, 15.0);

    // 3. Firmware ADC reading on 3V3 / 2 divider (1.65 V) with adc_noise_mv = 0.
    r.clear("b");
    r.bench.serial("b", b"A");
    let adc_line = r.wait("b", "adc_mv=", 500);
    near("ADC on 1.65V divider", kv_f64(&adc_line, "adc_mv"), 1650.0, 50.0);

    // 4. Simultaneous multi-frequency scope probes: b.18 (5 kHz, 25%), r1.2 (5 kHz, 25%, 2.2 V),
    //    b.25 (50 Hz, 7.5%), b.17 (digital pulse edges), b.1 (UART0 0x55 bit stream).
    let probes = vec![
        "b.18".into(),
        "r1.2".into(),
        "b.25".into(),
        "b.17".into(),
        "b.1".into(),
    ];
    r.bench.fabric.borrow_mut().probe(probes);
    let initial = r.bench.seen();
    let evs = initial.as_array().unwrap();

    fn last_for(arr: &[Value], ch: u64) -> &Value {
        arr.iter()
            .rev()
            .find(|e| e[0].as_u64() == Some(ch))
            .unwrap_or_else(|| panic!("no scope event for probe {ch} in {arr:?}"))
    }

    let check_pwm = |e: &Value, label: &str, want_hz: f64, want_duty: f64, want_high_v: f64| {
        let hz = e[2].as_f64().unwrap_or_else(|| panic!("{label}: expected PWM, got {e}"));
        let phases = e[3].as_array().unwrap_or_else(|| panic!("{label}: missing phases in {e}"));
        assert_eq!(
            phases.len(),
            2,
            "{label}: expected 2 coalesced phases [high, low], got {phases:?}"
        );
        near(&format!("{label} hz"), hz, want_hz, want_hz * 0.005);
        let duty = phases[0][0].as_f64().unwrap();
        let hi_v = phases[0][1].as_f64().unwrap();
        let lo_v = phases[1][1].as_f64().unwrap();
        near(&format!("{label} duty"), duty, want_duty, 0.001);
        near(&format!("{label} end"), phases[1][0].as_f64().unwrap(), 1.0, 1e-9);
        near(&format!("{label} high V"), hi_v, want_high_v, 0.02);
        near(&format!("{label} low V"), lo_v, 0.0, 0.01);
        near(
            &format!("{label} pulse us"),
            duty * 1e6 / hz,
            want_duty * 1e6 / want_hz,
            2.0,
        );
    };

    check_pwm(last_for(evs, 0), "b.18", 5000.0, 0.25, 3.29);
    // 3.3 V through pin_ohms=30 + 10k / 20k divider => 3.3 * 20000 / 30030 = 2.198 V.
    check_pwm(last_for(evs, 1), "r1.2", 5000.0, 0.25, 3.3 * 20_000.0 / 30_030.0);
    check_pwm(last_for(evs, 2), "b.25", 50.0, 4915.0 / 65535.0, 3.29);

    // 5. GPIO digital pulse edges on probe 3 (b.17): 0 -> 3.3 -> 0 lasting ~20 ms.
    r.clear("b");
    r.bench.serial("b", b"P");
    r.wait("b", "pulse_done", 500);
    let pulse_evs = r.bench.seen();
    let p3: Vec<(f64, f64)> = pulse_evs
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e[0].as_u64() == Some(3) && e.get(3).is_none())
        .map(|e| (e[1].as_f64().unwrap(), e[2].as_f64().unwrap()))
        .collect();
    let rise = p3.iter().find(|(_, v)| *v > 2.5).unwrap_or_else(|| panic!("no rising edge: {p3:?}"));
    let fall = p3
        .iter()
        .find(|(t, v)| *t > rise.0 && *v < 0.5)
        .unwrap_or_else(|| panic!("no falling edge after {rise:?}: {p3:?}"));
    near("GPIO pulse width ms", (fall.0 - rise.0) / 1000.0, 20.0, 2.0);
    near("GPIO high V", rise.1, 3.3, 0.05);

    // 6. UART0 bit edges on probe 4 (b.1) for byte 0x55 ('U', LSB-first: 0,1,0,1,0,1,0,1,0,1).
    r.clear("b");
    r.bench.serial("b", b"U");
    r.run(10);
    let uart_evs = r.bench.seen();
    let p4: Vec<(f64, f64)> = uart_evs
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e[0].as_u64() == Some(4) && e.get(3).is_none())
        .map(|e| (e[1].as_f64().unwrap(), e[2].as_f64().unwrap()))
        .collect();
    assert!(p4.len() >= 10, "expected UART start+8+stop edges for 0x55, got {p4:?}");
    // ESP32 UART baud divider yields ~115942 baud (8.625 us/bit, 0.64% from nominal 115200).
    let nominal_bit_us = 1e6 / 115200.0;
    let expected_bits = [0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0];
    let start_idx = p4
        .windows(expected_bits.len())
        .position(|w| {
            w.iter()
                .zip(expected_bits)
                .all(|((_, v), b)| if b > 0.5 { *v > 2.5 } else { *v < 0.5 })
                && w.windows(2)
                    .all(|pair| ((pair[1].0 - pair[0].0) - nominal_bit_us).abs() < 0.1)
        })
        .unwrap_or_else(|| panic!("no 115200 baud 0x55 frame in {p4:?}"));
    let first_bit = p4[start_idx + 1].0 - p4[start_idx].0;
    for k in 0..9 {
        let dt = p4[start_idx + k + 1].0 - p4[start_idx + k].0;
        near("UART bit spacing us", dt, nominal_bit_us, 0.1);
        near("UART bit uniformity us", dt, first_bit, 0.01);
    }

    // 7. Stopping PWM on b.18 transitions probe 0 back to steady Volts(0.0).
    r.clear("b");
    r.bench.serial("b", b"Z");
    r.wait("b", "pwm_off", 500);
    r.run(5);
    let stop_evs = r.bench.seen();
    let last_b18 = last_for(stop_evs.as_array().unwrap(), 0);
    assert!(last_b18.get(3).is_none(), "expected DC Volts after pwm_off, got {last_b18}");
    near("b.18 off V", last_b18[2].as_f64().unwrap(), 0.0, 0.01);

    // 8. Processor debugging data (`Board::look()`) and single-instruction stepping.
    let look1 = r.bench.boards[0].look();
    r.run(20);
    let look2 = r.bench.boards[0].look();

    let is_hex8 = |v: &Value| {
        v.as_str()
            .is_some_and(|s| s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    let cores1 = look1["cores"].as_array().unwrap();
    let cores2 = look2["cores"].as_array().unwrap();
    assert_eq!(cores1.len(), 2, "ESP32 must expose 2 cores");
    assert_eq!(cores2.len(), 2);
    for (i, c) in cores2.iter().enumerate() {
        assert!(is_hex8(&c["pc"]), "core {i} pc: {c}");
        assert!(is_hex8(&c["ps"]), "core {i} ps: {c}");
        assert!(c["waiting"].is_boolean(), "core {i} waiting: {c}");
        let regs = c["a"].as_array().unwrap();
        assert_eq!(regs.len(), 16, "core {i} must expose a0..a15");
        assert!(regs.iter().all(is_hex8), "core {i} regs: {regs:?}");
        let code = c["code"].as_array().unwrap();
        assert!(!code.is_empty(), "core {i} disasm empty");
        assert_eq!(
            code[0][0].as_str().unwrap().to_lowercase(),
            c["pc"].as_str().unwrap().to_lowercase(),
            "first disassembled address must match pc"
        );
        assert!(
            c["in"].as_str().is_some_and(|s| !s.is_empty()),
            "core {i} symbol name missing: {c}"
        );
    }
    let c1 = look1["cycles"].as_u64().unwrap();
    let c2 = look2["cycles"].as_u64().unwrap();
    assert!(c2 > c1, "cycles must advance: {c1} -> {c2}");
    assert_eq!(c2, r.bench.boards[0].cycles());
    assert!(
        look2["mips"].as_f64().unwrap() > 0.0,
        "expected positive MIPS in {look2}"
    );

    let pc_before = look2["cores"][0]["pc"].as_str().unwrap().to_string();
    let cyc_before = r.bench.boards[0].cycles();
    let mut pc_changed = false;
    for _ in 0..32 {
        r.bench.step_instruction("b");
        let after = r.bench.boards[0].look();
        if after["cores"][0]["pc"].as_str().unwrap() != pc_before {
            pc_changed = true;
            break;
        }
    }
    let cyc_after = r.bench.boards[0].cycles();
    assert!(
        cyc_after > cyc_before,
        "single-stepping must advance cycles: {cyc_before} -> {cyc_after}"
    );
    assert!(
        pc_changed || r.bench.boards[0].m.core_waiting(0),
        "single-stepping either advances PC or core 0 is waiting on an interrupt"
    );
}

/// The LX106 must interoperate with the actual ESP32 firmware driver in both
/// directions, including acknowledgement of an addressed frame.
#[test]
fn mixed_esp32_esp8266_unicast_echo_and_channel_isolation() {
    let mut r=Rig::new(vec![
        json!({"id":"tx","kind":"esp32"}),
        json!({"id":"echo","kind":"d1mini","props":{"firmware":true},"pose":{"x":100}})
    ],vec![]);
    r.load_source("tx",ESP_NOW_SKETCH);
    let elf=builder::esp8266(ROOT.as_ref(),"d1mini",r#"
#include <ESP8266WiFi.h>
#include <espnow.h>
#include <user_interface.h>
void sent(uint8_t *addr, uint8_t status) { Serial.println(status ? "lost" : "ack"); }
void recv(uint8_t *src, uint8_t *data, uint8_t len) {
  if (len != 8) return;
  if (!esp_now_is_peer_exist(src)) esp_now_add_peer(src, ESP_NOW_ROLE_COMBO, 1, nullptr, 0);
  data[0] += 100;
  esp_now_send(src, data, len);
}
void setup(){
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  wifi_set_channel(1);
  if (esp_now_init() != 0) return;
  esp_now_set_self_role(ESP_NOW_ROLE_COMBO);
  esp_now_register_recv_cb(recv);
  esp_now_register_send_cb(sent);
}
void loop(){ delay(50); }
"#).unwrap();
    r.bench.load_esp8266("echo","d1mini",lab::esp8266::Program::parse(&elf).unwrap()).unwrap();
    r.wait("tx","ready",4000);
    let echo=r.state()["parts"]["echo"].clone();
    assert!(echo["fault"].is_null(),"{echo}");
    let mac=echo["mac"].as_str().unwrap().to_lowercase();
    r.bench.serial("tx",format!("U {mac}\n").as_bytes());
    let result=r.wait("tx","txu seq=1",200);
    assert_eq!(kv_u64(&result,"ok"),1,"{result}");
    let got=r.wait("tx","rx seq=101",100);
    assert_eq!(kv(&got,"src"),mac);
    assert_eq!(kv_u64(&got,"ch"),1);
    r.run(8);
    assert_eq!(r.bench.fabric.borrow_mut().take_esp8266_serial(),vec![("echo".into(),b"ack\r\n".to_vec())]);
    r.clear("tx");
    r.bench.serial("tx",b"C 6\n");
    r.wait("tx","setch=6 err=0",100);
    r.bench.serial("tx",b"B\n");
    r.wait("tx","txb seq=2",200);
    r.run(20);
    assert_eq!(r.state()["parts"]["echo"]["received"],1);
    r.bench.serial("tx",b"C 1\n");
    r.wait("tx","setch=1 err=0",100);
    r.bench.serial("tx",b"B\n");
    r.wait("tx","rx seq=103",200);
}
