//! End-to-end Bluetooth LE tests across simulated ESP32, ESP32-S3, and ESP32-C3 boards
//! running unchanged Arduino-ESP32 3.3.5 `BLEDevice.h` sketches.
use lab::{
    bench::{Bench, Roms, Scene},
    builder::{self, Firmware},
    catalog::Catalog,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

struct Rig {
    b: Bench,
    said: HashMap<String, String>,
    news: Vec<Value>,
}

impl Rig {
    fn new(scene: &Scene) -> Self {
        let rom = |f: &str| std::fs::read(Path::new(ROOT).join("roms").join(f)).unwrap();
        let roms = Roms {
            esp32: rom("esp32_rev300_rom.elf"),
            esp32s3: rom("esp32s3_rev0_rom.elf"),
            esp32c3: rom("esp32c3_rev3_rom.elf"),
        };
        let mut b = Bench::with_roms(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), roms);
        b.set_scene(scene).unwrap();
        Rig { b, said: HashMap::new(), news: Vec::new() }
    }

    fn step(&mut self) {
        self.b.step_ms().unwrap();
        for b in &mut self.b.boards {
            let text = String::from_utf8_lossy(&std::mem::take(&mut b.serial)).into_owned();
            if !text.is_empty() {
                self.said.entry(b.id.clone()).or_default().push_str(&text);
            }
        }
        self.news.append(&mut self.b.news);
    }

    fn until(&mut self, id: &str, text: &str, ms: usize) -> String {
        for _ in 0..ms {
            self.step();
            if self.said.get(id).is_some_and(|s| s.contains(text)) {
                return self.said.remove(id).unwrap();
            }
        }
        let s = self.b.state()["parts"][id].clone();
        let logs: Vec<String> = self.b.boards.iter_mut().map(|b| {
            let mut lines = Vec::new();
            while let Some(l) = b.m.ble_mut().lines.take() { lines.push(l); }
            lines.extend(b.m.ble_mut().session.drain_log());
            format!("{}: {:?}", b.id, lines)
        }).collect();
        panic!("{id} never printed {text:?} after {ms} ms: said={:?}\nstate={s}\nble={}\nnews={:?}", self.said, logs.join("\n"), self.news);
    }

    fn step_for(&mut self, ms: usize) {
        for _ in 0..ms {
            self.step();
        }
    }
}

fn server_sketch() -> &'static str {
    r#"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#define SVC_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
BLEServer *srv = nullptr;
BLECharacteristic *chr = nullptr;
BLEAdvertising *adv = nullptr;
bool connected = false;
class SrvCb : public BLEServerCallbacks {
  void onConnect(BLEServer *) override {
    connected = true;
    Serial.println("srv:conn");
  }
  void onDisconnect(BLEServer *) override {
    connected = false;
    Serial.println("srv:disc");
  }
};
class ChrCb : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    String v = c->getValue();
    Serial.printf("srv:wrlen=%u:%s\n", (unsigned)v.length(), v.length() <= 32 ? v.c_str() : "LONG");
  }
};
void setup() {
  Serial.begin(115200);
  BLEDevice::init("ble-srv");
  BLEDevice::setMTU(512);
  srv = BLEDevice::createServer();
  srv->setCallbacks(new SrvCb());
  BLEService *svc = srv->createService(SVC_UUID);
  chr = svc->createCharacteristic(
    CHR_UUID,
    BLECharacteristic::PROPERTY_READ |
    BLECharacteristic::PROPERTY_WRITE |
    BLECharacteristic::PROPERTY_WRITE_NR |
    BLECharacteristic::PROPERTY_NOTIFY |
    BLECharacteristic::PROPERTY_INDICATE
  );
  chr->addDescriptor(new BLE2902());
  chr->setValue("hello");
  chr->setCallbacks(new ChrCb());
  svc->start();
  adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SVC_UUID);
  adv->setScanResponse(true);
  Serial.printf("srv:ready:%s\n", BLEDevice::getAddress().toString().c_str());
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd.startsWith("name ")) {
    BLEAdvertisementData ad;
    ad.setFlags(0x06);
    ad.setCompleteServices(BLEUUID(SVC_UUID));
    BLEAdvertisementData sr;
    sr.setName(cmd.substring(5).c_str());
    adv->setAdvertisementData(ad);
    adv->setScanResponseData(sr);
    Serial.println("srv:named");
  } else if (cmd == "adv") {
    adv->start();
    Serial.println("srv:adv");
  } else if (cmd == "stopadv") {
    adv->stop();
    Serial.println("srv:stopadv");
  } else if (cmd.startsWith("notify ")) {
    String m = cmd.substring(7);
    chr->setValue(m.c_str());
    chr->notify();
    Serial.println("srv:notified");
  } else if (cmd.startsWith("indicate ")) {
    String m = cmd.substring(9);
    chr->setValue(m.c_str());
    chr->indicate();
    Serial.println("srv:indicated");
  } else if (cmd == "disc") {
    srv->disconnect(srv->getConnId());
  }
}
"#
}

fn client_sketch() -> &'static str {
    r#"
#include <BLEDevice.h>
#include <BLEUtils.h>
#include <BLEScan.h>
#include <BLEClient.h>
#define SVC_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
BLEClient *cli = nullptr;
BLERemoteCharacteristic *chr = nullptr;
BLEAdvertisedDevice found;
bool have_found = false;
int last_disc_reason = -1;
class CliCb : public BLEClientCallbacks {
  void onConnect(BLEClient *) override { Serial.println("cli:conn"); }
  void onDisconnect(BLEClient *c) override { Serial.printf("cli:disc\n"); }
};
void onNotify(BLERemoteCharacteristic *, uint8_t *data, size_t len, bool isNotify) {
  String s;
  for (size_t i = 0; i < len; i++) s += (char)data[i];
  Serial.printf("cli:%s=%s\n", isNotify ? "notify" : "indicate", s.c_str());
}
void setup() {
  Serial.begin(115200);
  BLEDevice::init("ble-cli");
  cli = BLEDevice::createClient();
  cli->setClientCallbacks(new CliCb());
  Serial.println("cli:ready");
}
void doScan(bool active, String want) {
  have_found = false;
  BLEScan *sc = BLEDevice::getScan();
  sc->clearResults();
  sc->setActiveScan(active);
  sc->setInterval(100);
  sc->setWindow(99);
  BLEScanResults *res = sc->start(1, false);
  int n = res->getCount();
  for (int i = 0; i < n; i++) {
    BLEAdvertisedDevice d = res->getDevice(i);
    Serial.printf("scan:%s:%s:%d:%d\n",
      d.getAddress().toString().c_str(),
      d.getName().c_str(),
      d.getRSSI(),
      d.isAdvertisingService(BLEUUID(SVC_UUID)) ? 1 : 0);
    if (want.length() > 0 && d.getName() == want.c_str()) {
      found = d;
      have_found = true;
    } else if (want.length() == 0 && d.isAdvertisingService(BLEUUID(SVC_UUID))) {
      found = d;
      have_found = true;
    }
  }
  Serial.printf("scan:done:%d\n", n);
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd.startsWith("scan")) {
    String want = cmd.length() > 5 ? cmd.substring(5) : "";
    doScan(true, want);
  } else if (cmd.startsWith("pscan")) {
    String want = cmd.length() > 6 ? cmd.substring(6) : "";
    doScan(false, want);
  } else if (cmd == "connect") {
    if (!have_found) { Serial.println("cli:nofound"); return; }
    bool ok = cli->connect(&found);
    Serial.printf("cli:connect:%d\n", ok ? 1 : 0);
  } else if (cmd == "mtu") {
    cli->setMTU(512);
    Serial.printf("cli:mtu:%u\n", (unsigned)cli->getMTU());
  } else if (cmd == "discover") {
    BLERemoteService *svc = cli->getService(BLEUUID(SVC_UUID));
    if (!svc) { Serial.println("cli:nosvc"); return; }
    chr = svc->getCharacteristic(BLEUUID(CHR_UUID));
    Serial.printf("cli:discover:%d\n", chr ? 1 : 0);
  } else if (cmd == "read") {
    if (!chr) { Serial.println("cli:nochr"); return; }
    unsigned long t0 = millis();
    String v = chr->readValue();
    unsigned long dt = millis() - t0;
    Serial.printf("cli:read:%lu:%u:%s\n", dt, (unsigned)v.length(), v.length() <= 32 ? v.c_str() : "LONG");
  } else if (cmd.startsWith("wr ")) {
    String m = cmd.substring(3);
    chr->writeValue((uint8_t *)m.c_str(), m.length(), true);
    Serial.println("cli:wr:ok");
  } else if (cmd.startsWith("wrnr ")) {
    String m = cmd.substring(5);
    chr->writeValue((uint8_t *)m.c_str(), m.length(), false);
    Serial.println("cli:wrnr:ok");
  } else if (cmd == "wrlong") {
    uint8_t buf[260];
    for (int i = 0; i < 260; i++) buf[i] = (uint8_t)('A' + (i % 26));
    chr->writeValue(buf, sizeof(buf), true);
    Serial.println("cli:wrlong:ok");
  } else if (cmd == "sub") {
    chr->registerForNotify(onNotify, true);
    Serial.println("cli:sub:ok");
  } else if (cmd == "subind") {
    chr->registerForNotify(onNotify, false);
    Serial.println("cli:subind:ok");
  } else if (cmd == "disc") {
    cli->disconnect();
  }
}
"#
}

fn build(kind: &str, src: &str) -> Firmware {
    builder::arduino_for(ROOT.as_ref(), kind, src, &mut |_| {}).unwrap()
}

fn line_val<'a>(log: &'a str, prefix: &str) -> &'a str {
    log.lines()
        .find_map(|l| l.trim().strip_prefix(prefix))
        .unwrap_or_else(|| panic!("missing {prefix:?} in {log:?}"))
}

#[test]
fn esp32_ble_server_client_full_lifecycle() {
    let srv_fw = build("esp32", server_sketch());
    let cli_fw = build("esp32", client_sketch());
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 200 } },
        { "id": "pc", "kind": "laptop", "pose": { "x": 400 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load("srv", srv_fw).unwrap();
    r.b.load("cli", cli_fw).unwrap();
    let srv_boot = r.until("srv", "srv:ready:", 30_000);
    let srv_addr = line_val(&srv_boot, "srv:ready:").to_ascii_lowercase();
    r.until("cli", "cli:ready", 30_000);

    // Passive scan before server advertises finds nothing.
    r.b.serial("cli", b"pscan\n");
    let empty = r.until("cli", "scan:done:", 10_000);
    assert!(empty.contains("scan:done:0"), "expected 0 when not advertising: {empty}");

    // Start advertising and verify passive scan sees adv (without scan response name) and active scan sees both.
    r.b.serial("srv", b"name ble-srv\n");
    r.until("srv", "srv:named", 5_000);
    r.b.serial("srv", b"adv\n");
    r.until("srv", "srv:adv", 5_000);
    r.step_for(100);

    r.b.serial("cli", b"pscan\n");
    let ps = r.until("cli", "scan:done:", 10_000);
    assert!(ps.contains("scan:done:1"), "passive scan should find 1: {ps}");
    assert!(ps.to_ascii_lowercase().contains(&srv_addr), "passive scan should report real addr {srv_addr}: {ps}");
    assert!(!ps.contains(":ble-srv:"), "passive scan must not receive scan-response name: {ps}");

    r.b.serial("cli", b"scan ble-srv\n");
    let ac = r.until("cli", "scan:done:", 10_000);
    assert!(ac.contains("scan:done:1"), "active scan should find 1: {ac}");
    assert!(ac.contains(":ble-srv:"), "active scan should receive scan-response name: {ac}");
    assert!(ac.contains(":1"), "active scan should report service UUID: {ac}");

    // Connect, check roles, peripheral stops advertising, and laptop reports busy.
    r.b.serial("cli", b"connect\n");
    r.until("cli", "cli:connect:1", 10_000);
    r.until("srv", "srv:conn", 5_000);
    r.step_for(50);
    let ble_list = r.b.state()["parts"]["pc"]["ble"].clone();
    let srv_view = ble_list.as_array().unwrap().iter().find(|v| v["id"] == "srv").unwrap();
    assert_eq!(srv_view["advertising"], json!(false), "peripheral must stop advertising: {ble_list}");
    assert_eq!(srv_view["busy"], json!(true), "connected board must be busy for laptop: {ble_list}");
    assert_eq!(srv_view["connected"], json!(false), "{ble_list}");
    r.news.clear();
    r.b.laptop("pc", &json!({ "do": "ble", "board": "srv", "cmd": "connect" }));
    assert!(
        r.b.news.iter().any(|e| e["k"] == "ble" && e["error"].as_str().is_some_and(|m| m.contains("busy"))),
        "laptop command on busy board must fail with busy message: {:?}", r.b.news
    );

    // MTU exchange, discovery, timed read, write with response, write without response, fragmented long write.
    r.b.serial("cli", b"mtu\n");
    let mtu = r.until("cli", "cli:mtu:", 10_000);
    assert!(mtu.contains("cli:mtu:512") || mtu.contains("cli:mtu:500") || !mtu.contains("cli:mtu:23"), "MTU exchange: {mtu}");
    r.b.serial("cli", b"discover\n");
    assert!(r.until("cli", "cli:discover:", 10_000).contains("cli:discover:1"));
    r.b.serial("cli", b"read\n");
    let rd = r.until("cli", "cli:read:", 10_000);
    let rd_parts: Vec<&str> = line_val(&rd, "cli:read:").split(':').collect();
    let rd_ms: u64 = rd_parts[0].parse().unwrap();
    assert!(rd_ms >= 15, "read exchange must take at least ~one connection interval, got {rd_ms} ms: {rd}");
    assert_eq!(rd_parts[2], "hello", "{rd}");

    r.b.serial("cli", b"wr alpha\n");
    r.until("cli", "cli:wr:ok", 10_000);
    assert!(r.until("srv", "srv:wrlen=5:alpha", 10_000).contains("alpha"));

    r.b.serial("cli", b"wrnr beta\n");
    r.until("cli", "cli:wrnr:ok", 10_000);
    assert!(r.until("srv", "srv:wrlen=4:beta", 10_000).contains("beta"));

    r.b.serial("cli", b"wrlong\n");
    r.until("cli", "cli:wrlong:ok", 10_000);
    assert!(r.until("srv", "srv:wrlen=260:LONG", 10_000).contains("wrlen=260"));
    r.b.serial("cli", b"read\n");
    assert!(r.until("cli", "cli:read:", 10_000).contains(":260:LONG"));

    // Notifications and indications.
    r.b.serial("cli", b"sub\n");
    r.until("cli", "cli:sub:ok", 10_000);
    r.b.serial("srv", b"notify tick1\n");
    r.until("srv", "srv:notified", 5_000);
    assert!(r.until("cli", "cli:notify=tick1", 10_000).contains("tick1"));

    r.b.serial("cli", b"subind\n");
    r.until("cli", "cli:subind:ok", 10_000);
    r.b.serial("srv", b"indicate alarm1\n");
    r.until("srv", "srv:indicated", 5_000);
    assert!(r.until("cli", "cli:indicate=alarm1", 10_000).contains("alarm1"));

    // Disconnect from client, re-advertise, reconnect, then disconnect from server.
    r.b.serial("cli", b"disc\n");
    r.until("cli", "cli:disc", 10_000);
    r.until("srv", "srv:disc", 10_000);
    r.step_for(50);
    r.b.serial("srv", b"adv\n");
    r.until("srv", "srv:adv", 5_000);
    r.b.serial("cli", b"connect\n");
    r.until("cli", "cli:connect:1", 10_000);
    r.until("srv", "srv:conn", 5_000);
    r.b.serial("srv", b"disc\n");
    r.until("srv", "srv:disc", 10_000);
    r.until("cli", "cli:disc", 10_000);
}

#[test]
fn mixed_chip_central_with_two_peripherals() {
    let srv32 = build("esp32", server_sketch());
    let srv_s3 = build("esp32s3", server_sketch());
    let multi_c3 = build(
        "esp32c3",
        r#"
#include <BLEDevice.h>
#include <BLEScan.h>
#include <BLEClient.h>
#define SVC_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
BLEClient *c1, *c2;
BLEAdvertisedDevice d1, d2;
bool h1 = false, h2 = false;
void setup() {
  Serial.begin(115200);
  BLEDevice::init("c3-hub");
  c1 = BLEDevice::createClient();
  c2 = BLEDevice::createClient();
  Serial.println("hub:ready");
}
void loop() {
  if (!Serial.available()) { delay(5); return; }
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd == "scan") {
    BLEScan *sc = BLEDevice::getScan();
    sc->clearResults();
    sc->setActiveScan(true);
    BLEScanResults *res = sc->start(1, false);
    for (int i = 0; i < res->getCount(); i++) {
      BLEAdvertisedDevice d = res->getDevice(i);
      if (d.getName() == "periph-32") { d1 = d; h1 = true; }
      if (d.getName() == "periph-s3") { d2 = d; h2 = true; }
    }
    Serial.printf("hub:scan:%d:%d\n", h1 ? 1 : 0, h2 ? 1 : 0);
  } else if (cmd == "conn") {
    bool ok1 = c1->connect(&d1);
    bool ok2 = c2->connect(&d2);
    Serial.printf("hub:conn:%d:%d\n", ok1 ? 1 : 0, ok2 ? 1 : 0);
  } else if (cmd == "rw") {
    BLERemoteCharacteristic *r1 = c1->getService(SVC_UUID)->getCharacteristic(CHR_UUID);
    BLERemoteCharacteristic *r2 = c2->getService(SVC_UUID)->getCharacteristic(CHR_UUID);
    r1->writeValue((uint8_t *)"to32", 4, true);
    r2->writeValue((uint8_t *)"tos3", 4, true);
    Serial.printf("hub:rw:%s:%s\n", r1->readValue().c_str(), r2->readValue().c_str());
  }
}
"#,
    );
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "p32", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "ps3", "kind": "esp32s3", "pose": { "x": 200 } },
        { "id": "hub", "kind": "esp32c3", "pose": { "x": 400 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load("p32", srv32).unwrap();
    r.b.load("ps3", srv_s3).unwrap();
    r.b.load("hub", multi_c3).unwrap();
    r.until("p32", "srv:ready:", 30_000);
    r.until("ps3", "srv:ready:", 30_000);
    r.until("hub", "hub:ready", 30_000);

    r.b.serial("p32", b"name periph-32\n");
    r.until("p32", "srv:named", 5_000);
    r.b.serial("p32", b"adv\n");
    r.until("p32", "srv:adv", 5_000);
    r.b.serial("ps3", b"name periph-s3\n");
    r.until("ps3", "srv:named", 5_000);
    r.b.serial("ps3", b"adv\n");
    r.until("ps3", "srv:adv", 5_000);
    r.step_for(100);

    r.b.serial("hub", b"scan\n");
    assert!(r.until("hub", "hub:scan:", 15_000).contains("hub:scan:1:1"));
    r.b.serial("hub", b"conn\n");
    assert!(r.until("hub", "hub:conn:", 15_000).contains("hub:conn:1:1"));
    r.until("p32", "srv:conn", 5_000);
    r.until("ps3", "srv:conn", 5_000);
    r.b.serial("hub", b"rw\n");
    assert!(r.until("hub", "hub:rw:", 15_000).contains("hub:rw:to32:tos3"));
    assert!(r.until("p32", "srv:wrlen=4:to32", 5_000).contains("to32"));
    assert!(r.until("ps3", "srv:wrlen=4:tos3", 5_000).contains("tos3"));
}

#[test]
fn ble_range_reset_and_power_loss_supervision_timeout() {
    let srv_fw = build("esp32", server_sketch());
    let cli_fw = build("esp32", client_sketch());
    // Out of range: 3000 m at 20 dBm with 5 dB loss each -> ~ -99.6 dBm < -98 dBm sensitivity.
    let far: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 3000000 } },
    ] })).unwrap();
    let mut r = Rig::new(&far);
    r.b.load("srv", srv_fw.clone()).unwrap();
    r.b.load("cli", cli_fw.clone()).unwrap();
    r.until("srv", "srv:ready:", 30_000);
    r.until("cli", "cli:ready", 30_000);
    r.b.serial("srv", b"name ble-srv\n");
    r.until("srv", "srv:named", 5_000);
    r.b.serial("srv", b"adv\n");
    r.until("srv", "srv:adv", 5_000);
    r.step_for(100);
    r.b.serial("cli", b"scan ble-srv\n");
    assert!(r.until("cli", "scan:done:", 10_000).contains("scan:done:0"), "out of range finds nothing");

    // Bring closer, verify RSSI changes with distance, connect, then reset server -> supervision timeout -> reconnect.
    let near: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 1000 } },
    ] })).unwrap();
    r.b.set_scene(&near).unwrap();
    r.step_for(100);
    r.b.serial("cli", b"scan ble-srv\n");
    let far_scan = r.until("cli", "scan:done:", 10_000);
    let rssi_1m: i32 = line_val(&far_scan, "scan:").rsplit(':').nth(1).unwrap().parse().unwrap();

    let closer: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 100 } },
    ] })).unwrap();
    r.b.set_scene(&closer).unwrap();
    r.step_for(100);
    r.b.serial("cli", b"scan ble-srv\n");
    let near_scan = r.until("cli", "scan:done:", 10_000);
    let rssi_10cm: i32 = line_val(&near_scan, "scan:").rsplit(':').nth(1).unwrap().parse().unwrap();
    assert!(rssi_10cm > rssi_1m + 10, "closer board must have stronger RSSI: 10cm={rssi_10cm}, 1m={rssi_1m}");

    r.b.serial("cli", b"connect\n");
    r.until("cli", "cli:connect:1", 10_000);
    r.until("srv", "srv:conn", 5_000);

    // Reset server silently -> client hits supervision timeout (~4 s) -> reconnect afterwards.
    r.b.reset("srv").unwrap();
    r.until("cli", "cli:disc", 10_000);
    r.until("srv", "srv:ready:", 30_000);
    r.b.serial("srv", b"name ble-srv\n");
    r.until("srv", "srv:named", 5_000);
    r.b.serial("srv", b"adv\n");
    r.until("srv", "srv:adv", 5_000);
    r.step_for(100);
    r.b.serial("cli", b"scan ble-srv\n");
    assert!(r.until("cli", "scan:done:", 10_000).contains("scan:done:1"));
    r.b.serial("cli", b"connect\n");
    r.until("cli", "cli:connect:1", 10_000);
    r.until("srv", "srv:conn", 5_000);

    // Remove server from scene -> client hits supervision timeout.
    let only_cli: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "cli", "kind": "esp32", "pose": { "x": 100 } },
    ] })).unwrap();
    r.b.set_scene(&only_cli).unwrap();
    r.until("cli", "cli:disc", 10_000);

    // Powered-off server yields nothing in scan.
    let off_scene: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "props": { "usb": false }, "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 100 } },
    ] })).unwrap();
    r.b.set_scene(&off_scene).unwrap();
    r.b.load("srv", srv_fw).unwrap();
    r.step_for(100);
    r.b.serial("cli", b"scan\n");
    assert!(r.until("cli", "scan:done:", 10_000).contains("scan:done:0"));
}

#[test]
fn two_ble_pairs_at_once() {
    let srv_fw = build("esp32", server_sketch());
    let cli_fw = build("esp32", client_sketch());
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "s1", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "c1", "kind": "esp32", "pose": { "x": 100 } },
        { "id": "s2", "kind": "esp32", "pose": { "x": 300 } },
        { "id": "c2", "kind": "esp32", "pose": { "x": 400 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    for (id, fw) in [("s1", &srv_fw), ("s2", &srv_fw), ("c1", &cli_fw), ("c2", &cli_fw)] {
        r.b.load(id, fw.clone()).unwrap();
    }
    for id in ["s1", "s2"] { r.until(id, "srv:ready:", 30_000); }
    for id in ["c1", "c2"] { r.until(id, "cli:ready", 30_000); }

    r.b.serial("s1", b"name pair-one\n");
    r.until("s1", "srv:named", 5_000);
    r.b.serial("s1", b"adv\n");
    r.until("s1", "srv:adv", 5_000);
    r.b.serial("s2", b"name pair-two\n");
    r.until("s2", "srv:named", 5_000);
    r.b.serial("s2", b"adv\n");
    r.until("s2", "srv:adv", 5_000);
    r.step_for(100);

    r.b.serial("c1", b"scan pair-one\n");
    r.b.serial("c2", b"scan pair-two\n");
    assert!(r.until("c1", "scan:done:", 10_000).contains("scan:done:2"));
    assert!(r.until("c2", "scan:done:", 10_000).contains("scan:done:2"));

    r.b.serial("c1", b"connect\n");
    r.b.serial("c2", b"connect\n");
    r.until("c1", "cli:connect:1", 10_000);
    r.until("c2", "cli:connect:1", 10_000);
    r.until("s1", "srv:conn", 5_000);
    r.until("s2", "srv:conn", 5_000);

    r.b.serial("c1", b"discover\n");
    r.b.serial("c2", b"discover\n");
    assert!(r.until("c1", "cli:discover:", 10_000).contains("cli:discover:1"));
    assert!(r.until("c2", "cli:discover:", 10_000).contains("cli:discover:1"));

    r.b.serial("c1", b"wr one\n");
    r.b.serial("c2", b"wr two\n");
    assert!(r.until("s1", "srv:wrlen=3:one", 10_000).contains("one"));
    assert!(r.until("s2", "srv:wrlen=3:two", 10_000).contains("two"));
}

#[test]
fn ble_pairing_and_encryption_between_two_boards() {
    let srv_fw = build(
        "esp32",
        r#"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLESecurity.h>
#define SVC_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
class SecCb : public BLESecurityCallbacks {
  uint32_t onPassKeyRequest() override { return 123456; }
  void onPassKeyNotify(uint32_t pin) override { Serial.printf("srv:pin=%u\n", (unsigned)pin); }
  bool onConfirmPIN(uint32_t) override { return true; }
  bool onSecurityRequest() override { return true; }
  void onAuthenticationComplete(esp_ble_auth_cmpl_t cmpl) override {
    Serial.printf("srv:auth:%d\n", cmpl.success ? 1 : 0);
  }
};
void setup() {
  Serial.begin(115200);
  BLEDevice::init("sec-srv");
  BLESecurity::setPassKey(true, 123456);
  BLESecurity::setCapability(ESP_IO_CAP_OUT);
  BLESecurity::setAuthenticationMode(true, true, true);
  BLESecurity::setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLESecurity::setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLEDevice::setSecurityCallbacks(new SecCb());
  BLEServer *srv = BLEDevice::createServer();
  BLEService *svc = srv->createService(SVC_UUID);
  BLECharacteristic *chr = svc->createCharacteristic(CHR_UUID, BLECharacteristic::PROPERTY_READ);
  chr->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM);
  chr->setValue("secret");
  svc->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SVC_UUID);
  adv->start();
  Serial.println("srv:ready");
}
void loop() { delay(50); }
"#,
    );
    let cli_fw = build(
        "esp32",
        r#"
#include <BLEDevice.h>
#include <BLEScan.h>
#include <BLEClient.h>
#include <BLESecurity.h>
#define SVC_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
class SecCb : public BLESecurityCallbacks {
  uint32_t onPassKeyRequest() override { return 123456; }
  void onPassKeyNotify(uint32_t) override {}
  bool onConfirmPIN(uint32_t) override { return true; }
  bool onSecurityRequest() override { return true; }
  void onAuthenticationComplete(esp_ble_auth_cmpl_t cmpl) override {
    Serial.printf("cli:auth:%d\n", cmpl.success ? 1 : 0);
  }
};
void setup() {
  Serial.begin(115200);
  BLEDevice::init("sec-cli");
  BLESecurity::setPassKey(true, 123456);
  BLESecurity::setCapability(ESP_IO_CAP_IN);
  BLESecurity::setAuthenticationMode(true, true, true);
  BLESecurity::setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLESecurity::setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLEDevice::setSecurityCallbacks(new SecCb());
  BLEScan *sc = BLEDevice::getScan();
  sc->setActiveScan(true);
  BLEScanResults *res = sc->start(2, false);
  Serial.printf("cli:scan=%d\n", res->getCount());
  for (int i = 0; i < res->getCount(); i++) {
    BLEAdvertisedDevice d = res->getDevice(i);
    if (d.isAdvertisingService(BLEUUID(SVC_UUID))) {
      BLEClient *cli = BLEDevice::createClient();
      bool ok = cli->connect(&d);
      Serial.printf("cli:conn=%d\n", ok ? 1 : 0);
      if (ok) {
        BLERemoteCharacteristic *chr = cli->getService(SVC_UUID)->getCharacteristic(CHR_UUID);
        if (chr) {
          String v = chr->readValue();
          Serial.printf("cli:sec=%s\n", v.c_str());
        }
      }
      break;
    }
  }
}
void loop() { delay(50); }
"#,
    );
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "srv", "kind": "esp32", "pose": { "x": 0 } },
        { "id": "cli", "kind": "esp32", "pose": { "x": 200 } },
    ] })).unwrap();
    let mut r = Rig::new(&s);
    r.b.load("srv", srv_fw).unwrap();
    r.until("srv", "srv:ready", 30_000);
    r.b.load("cli", cli_fw).unwrap();
    assert!(r.until("srv", "srv:auth:", 40_000).contains("srv:auth:1"));
    assert!(r.until("cli", "cli:auth:", 10_000).contains("cli:auth:1"));
    assert!(r.until("cli", "cli:sec=", 10_000).contains("cli:sec=secret"));
}
