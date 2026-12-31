//! Persistent storage for classic ESP32 boards: Preferences/NVS, EEPROM,
//! SPIFFS, LittleFS, MicroPython filesystem check, layout compatibility,
//! validation of untrusted flash payloads, overflow reporting and isolation.
use lab::{
    bench::{persistent, Bench, Scene, Wire},
    builder,
    catalog::Catalog,
    python::{Progress, Upload},
};
use serde_json::{json, Map, Value};
use std::path::Path;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const SECTOR: usize = persistent::SECTOR;

fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

fn compile_esp32(source: &str) -> builder::Firmware {
    let mut lines = Vec::new();
    builder::arduino(Path::new(ROOT), source, &mut |l| lines.push(l.to_string()))
        .unwrap_or_else(|e| panic!("ESP32 build failed: {e}\n{}", lines.join("\n")))
}

fn scene(parts: Value, wires: &[(&str, &str)]) -> Scene {
    let mut s: Scene = serde_json::from_value(json!({ "parts": parts })).unwrap();
    s.wires = wires
        .iter()
        .map(|(a, b)| Wire { a: (*a).into(), b: (*b).into(), ..Default::default() })
        .collect();
    s
}

fn rig(s: &Scene) -> Bench {
    let mut b = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
    b.set_scene(s).unwrap();
    for _ in 0..5 {
        b.step_ms().unwrap();
    }
    b
}

fn clear_serial(b: &mut Bench, id: &str) {
    if let Some(board) = b.boards.iter_mut().find(|board| board.id == id) {
        board.serial.clear();
    }
}

fn serial_of(b: &Bench, id: &str) -> String {
    b.boards
        .iter()
        .find(|board| board.id == id)
        .map(|board| String::from_utf8_lossy(&board.serial).into_owned())
        .unwrap_or_default()
}

fn wait_line(b: &mut Bench, id: &str, want: &str, max_ms: usize) -> String {
    for _ in 0..max_ms {
        b.step_ms().unwrap();
        let text = serial_of(b, id);
        if let Some(line) = text.split('\n').rev().skip(1).find(|l| l.contains(want)) {
            return line.trim_end_matches('\r').to_string();
        }
    }
    panic!("{id} never printed line {want:?}:\n{}", serial_of(b, id));
}

fn upload_python(b: &mut Bench, id: &str, source: &str, max_ms: usize) {
    let mut up = Upload::new(source);
    let mut transcript = Vec::new();
    for _ in 0..max_ms {
        b.step_ms().unwrap();
        let now = b.now_ms();
        let said = {
            let board = b.boards.iter_mut().find(|board| board.id == id).unwrap();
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
                "MicroPython upload failed: {e}\n{}",
                String::from_utf8_lossy(&transcript)
            ),
        }
    }
    panic!(
        "MicroPython upload timed out.\n{}",
        String::from_utf8_lossy(&transcript)
    );
}

fn power_cycle(b: &mut Bench, s: &mut Scene, idx: usize) {
    s.parts[idx].props.insert("usb".into(), json!(false));
    b.set_scene(s).unwrap();
    for _ in 0..30 {
        b.step_ms().unwrap();
    }
    s.parts[idx].props.insert("usb".into(), json!(true));
    b.set_scene(s).unwrap();
    for _ in 0..5 {
        b.step_ms().unwrap();
    }
}

fn base64_bytes(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    bytes
        .chunks(3)
        .flat_map(|c| {
            let n = u32::from(c[0]) << 16
                | u32::from(*c.get(1).unwrap_or(&0)) << 8
                | u32::from(*c.get(2).unwrap_or(&0));
            (0..4).map(move |i| if i <= c.len() { SET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' })
        })
        .collect()
}

/// Builds a valid dummy firmware image with a custom partition layout and valid MD5.
fn synthetic_firmware(partitions: &[(u8, u8, u32, u32, &str, u32)]) -> builder::Firmware {
    let mut flash = vec![0xffu8; 4 << 20];
    flash[0x1000] = 0xe9;
    let pt = &mut flash[persistent::PART_TABLE_OFFSET..persistent::PART_TABLE_OFFSET + persistent::PART_TABLE_SIZE];
    for (i, &(typ, sub, off, size, label, flags)) in partitions.iter().enumerate() {
        let pos = i * persistent::PART_ENTRY_SIZE;
        pt[pos..pos + 2].copy_from_slice(&0x50aau16.to_le_bytes());
        pt[pos + 2] = typ;
        pt[pos + 3] = sub;
        pt[pos + 4..pos + 8].copy_from_slice(&off.to_le_bytes());
        pt[pos + 8..pos + 12].copy_from_slice(&size.to_le_bytes());
        let name = label.as_bytes();
        pt[pos + 12..pos + 28].fill(0);
        pt[pos + 12..pos + 12 + name.len()].copy_from_slice(name);
        pt[pos + 28..pos + 32].copy_from_slice(&flags.to_le_bytes());
    }
    let md5_pos = partitions.len() * persistent::PART_ENTRY_SIZE;
    pt[md5_pos..md5_pos + 2].copy_from_slice(&0xebebu16.to_le_bytes());
    // Compute RFC 1321 MD5 via the same partition parser check: reuse a tiny copy? No, call into python/md5? Wait: build via PartitionTable test helper?
    // Even simpler: compute MD5 directly here so this integration test stays standalone.
    let digest = md5(&pt[..md5_pos]);
    pt[md5_pos + 16..md5_pos + 32].copy_from_slice(&digest);
    builder::Firmware { flash, elf: None }
}

fn md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];
    let (mut a0, mut b0, mut c0, mut d0) = (0x6745_2301u32, 0xefcd_ab89u32, 0x98ba_dcfeu32, 0x1032_5476u32);
    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bit_len.to_le_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, w) in m.iter_mut().enumerate() {
            *w = u32::from_le_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let f = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
            a = d; d = c; c = b; b = b.wrapping_add(f.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a); b0 = b0.wrapping_add(b); c0 = c0.wrapping_add(c); d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

const NVS_EEPROM_V1: &str = r#"
#include <Preferences.h>
#include <EEPROM.h>
Preferences prefs;
void setup() {
  Serial.begin(115200);
  prefs.begin("bench", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  EEPROM.begin(64);
  uint8_t e = EEPROM.read(0); if (e == 0xff) e = 0;
  e += 1;
  EEPROM.write(0, e);
  bool ok = EEPROM.commit();
  Serial.printf("NVS_V1 n=%lu e=%u ok=%d\n", (unsigned long)n, e, ok ? 1 : 0);
}
void loop() { delay(50); }
"#;

const NVS_EEPROM_V2: &str = r#"
#include <Preferences.h>
#include <EEPROM.h>
Preferences prefs;
void setup() {
  Serial.begin(115200);
  prefs.begin("bench", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  EEPROM.begin(64);
  uint8_t e = EEPROM.read(0); if (e == 0xff) e = 0;
  e += 1;
  EEPROM.write(0, e);
  bool ok = EEPROM.commit();
  Serial.printf("NVS_V2 n=%lu e=%u ok=%d\n", (unsigned long)n, e, ok ? 1 : 0);
}
void loop() { delay(50); }
"#;

const SPIFFS_SKETCH: &str = r#"
#include <SPIFFS.h>
void setup() {
  Serial.begin(115200);
  if (!SPIFFS.begin(true)) { Serial.println("SPIFFS_FAIL"); return; }
  File f = SPIFFS.open("/log.txt", "a");
  f.print('S');
  f.close();
  f = SPIFFS.open("/log.txt", "r");
  size_t len = f.size();
  f.close();
  Serial.printf("SPIFFS_LEN=%u\n", (unsigned)len);
}
void loop() { delay(50); }
"#;

const LITTLEFS_SKETCH: &str = r#"
#include <LittleFS.h>
void setup() {
  Serial.begin(115200);
  if (!LittleFS.begin(true)) { Serial.println("LFS_FAIL"); return; }
  File f = LittleFS.open("/log.txt", "a");
  f.print('L');
  f.close();
  f = LittleFS.open("/log.txt", "r");
  size_t len = f.size();
  f.close();
  Serial.printf("LFS_LEN=%u\n", (unsigned)len);
}
void loop() { delay(50); }
"#;

#[test]
fn micropython_files_persist_across_reset_power_reopen_and_erase() {
    let mp_fw = builder::micropython(Path::new(ROOT)).expect("bundled MicroPython");
    let mut s = scene(json!([{"id":"m","kind":"esp32"}]), &[]);
    let mut b = rig(&s);
    b.load("m", mp_fw.clone()).unwrap();

    // Write a file via open('x','w') and verify it is captured by the VFS partition allowance.
    upload_python(&mut b, "m", "open('x', 'w').write('hello-mp')\nprint('MP_WROTE')\n", 20_000);
    wait_line(&mut b, "m", "MP_WROTE", 5000);
    let changes = b.flash_changes(true);
    let saved = changes.iter().find(|c| c["id"] == "m").expect("expected exported MicroPython VFS")["data"].clone();
    assert_eq!(saved["kind"], "esp32");
    let keys: Vec<u16> = saved["sectors"].as_object().unwrap().keys().map(|k| k.parse().unwrap()).collect();
    assert!(!keys.is_empty() && keys.iter().all(|&k| k >= 512 && k < 1024), "unexpected VFS sectors: {keys:?}");

    // Reset keeps x.
    clear_serial(&mut b, "m");
    b.reset("m").unwrap();
    upload_python(&mut b, "m", "print('MP_RESET', open('x').read())\n", 20_000);
    assert_eq!(wait_line(&mut b, "m", "MP_RESET", 5000), "MP_RESET hello-mp");

    // USB power cycle keeps x.
    clear_serial(&mut b, "m");
    power_cycle(&mut b, &mut s, 0);
    upload_python(&mut b, "m", "print('MP_POWER', open('x').read())\n", 20_000);
    assert_eq!(wait_line(&mut b, "m", "MP_POWER", 5000), "MP_POWER hello-mp");

    // Fresh Bench restores saved MicroPython VFS before boot.
    let saved2 = b.flash_changes(true).iter().find(|c| c["id"] == "m").unwrap()["data"].clone();
    let mut fresh = rig(&s);
    fresh.try_restore_flash("m", &saved2).unwrap();
    fresh.load("m", mp_fw).unwrap();
    upload_python(&mut fresh, "m", "print('MP_REOPEN', open('x').read())\n", 20_000);
    assert_eq!(wait_line(&mut fresh, "m", "MP_REOPEN", 5000), "MP_REOPEN hello-mp");

    // Erase removes x.
    clear_serial(&mut fresh, "m");
    fresh.try_restore_flash("m", &Value::Null).unwrap();
    upload_python(&mut fresh, "m", "import os\nprint('MP_ERASED', 'x' in os.listdir())\n", 20_000);
    assert_eq!(wait_line(&mut fresh, "m", "MP_ERASED", 5000), "MP_ERASED False");
}

#[test]
fn esp32_nvs_eeprom_spiffs_and_littlefs_survive_lifecycle() {
    let fw1 = compile_esp32(NVS_EEPROM_V1);
    let fw2 = compile_esp32(NVS_EEPROM_V2);
    let spiffs_fw = compile_esp32(SPIFFS_SKETCH);
    let lfs_fw = compile_esp32(LITTLEFS_SKETCH);

    // 1. NVS + EEPROM with two independent ESP32 boards in the same bench.
    let mut s = scene(json!([{"id":"a","kind":"esp32"},{"id":"b","kind":"esp32"}]), &[]);
    let mut b = rig(&s);
    b.load("a", fw1.clone()).unwrap();
    b.load("b", fw1.clone()).unwrap();
    assert_eq!(wait_line(&mut b, "a", "NVS_V1", 5000), "NVS_V1 n=1 e=1 ok=1");
    assert_eq!(wait_line(&mut b, "b", "NVS_V1", 5000), "NVS_V1 n=1 e=1 ok=1");

    // Reset keeps data.
    clear_serial(&mut b, "a");
    b.reset("a").unwrap();
    assert_eq!(wait_line(&mut b, "a", "NVS_V1", 5000), "NVS_V1 n=2 e=2 ok=1");

    // USB power cycle keeps data.
    clear_serial(&mut b, "a");
    power_cycle(&mut b, &mut s, 0);
    assert_eq!(wait_line(&mut b, "a", "NVS_V1", 5000), "NVS_V1 n=3 e=3 ok=1");

    // Compatible re-upload (different sketch, same partition table) keeps data.
    clear_serial(&mut b, "a");
    b.load("a", fw2.clone()).unwrap();
    assert_eq!(wait_line(&mut b, "a", "NVS_V2", 5000), "NVS_V2 n=4 e=4 ok=1");

    // Export and restore into a completely fresh Bench (staged before firmware loads!).
    let changes = b.flash_changes(true);
    let saved_a = changes.iter().find(|c| c["id"] == "a").unwrap()["data"].clone();
    let saved_b = changes.iter().find(|c| c["id"] == "b").unwrap()["data"].clone();
    assert_eq!(saved_a["kind"], "esp32");
    assert_eq!(saved_a["layout"].as_str().unwrap().len(), 64);
    assert!(saved_a["sectors"].is_object());

    let mut fresh = rig(&s);
    fresh.try_restore_flash("a", &saved_a).unwrap();
    fresh.try_restore_flash("b", &saved_b).unwrap();
    fresh.load("a", fw2.clone()).unwrap();
    fresh.load("b", fw1.clone()).unwrap();
    assert_eq!(wait_line(&mut fresh, "a", "NVS_V2", 5000), "NVS_V2 n=5 e=5 ok=1");
    assert_eq!(wait_line(&mut fresh, "b", "NVS_V1", 5000), "NVS_V1 n=2 e=2 ok=1");

    // Erasing board `a` clears only `a`; `b` keeps its counter.
    clear_serial(&mut fresh, "a");
    fresh.try_restore_flash("a", &Value::Null).unwrap();
    assert_eq!(wait_line(&mut fresh, "a", "NVS_V2", 5000), "NVS_V2 n=1 e=1 ok=1");
    clear_serial(&mut fresh, "b");
    fresh.reset("b").unwrap();
    assert_eq!(wait_line(&mut fresh, "b", "NVS_V1", 5000), "NVS_V1 n=3 e=3 ok=1");

    // 2. SPIFFS lifecycle.
    let mut sp_scene = scene(json!([{"id":"sp","kind":"esp32"}]), &[]);
    let mut sp = rig(&sp_scene);
    sp.load("sp", spiffs_fw.clone()).unwrap();
    assert_eq!(wait_line(&mut sp, "sp", "SPIFFS_LEN=", 10000), "SPIFFS_LEN=1");
    clear_serial(&mut sp, "sp");
    sp.reset("sp").unwrap();
    assert_eq!(wait_line(&mut sp, "sp", "SPIFFS_LEN=", 10000), "SPIFFS_LEN=2");
    clear_serial(&mut sp, "sp");
    power_cycle(&mut sp, &mut sp_scene, 0);
    assert_eq!(wait_line(&mut sp, "sp", "SPIFFS_LEN=", 10000), "SPIFFS_LEN=3");
    let sp_saved = sp.flash_changes(true)[0]["data"].clone();
    let mut sp2 = rig(&sp_scene);
    sp2.try_restore_flash("sp", &sp_saved).unwrap();
    sp2.load("sp", spiffs_fw.clone()).unwrap();
    assert_eq!(wait_line(&mut sp2, "sp", "SPIFFS_LEN=", 10000), "SPIFFS_LEN=4");
    clear_serial(&mut sp2, "sp");
    sp2.try_restore_flash("sp", &Value::Null).unwrap();
    assert_eq!(wait_line(&mut sp2, "sp", "SPIFFS_LEN=", 10000), "SPIFFS_LEN=1");

    // 3. LittleFS lifecycle.
    let mut lf_scene = scene(json!([{"id":"lf","kind":"esp32"}]), &[]);
    let mut lf = rig(&lf_scene);
    lf.load("lf", lfs_fw.clone()).unwrap();
    assert_eq!(wait_line(&mut lf, "lf", "LFS_LEN=", 10000), "LFS_LEN=1");
    clear_serial(&mut lf, "lf");
    lf.reset("lf").unwrap();
    assert_eq!(wait_line(&mut lf, "lf", "LFS_LEN=", 10000), "LFS_LEN=2");
    clear_serial(&mut lf, "lf");
    power_cycle(&mut lf, &mut lf_scene, 0);
    assert_eq!(wait_line(&mut lf, "lf", "LFS_LEN=", 10000), "LFS_LEN=3");
    let lf_saved = lf.flash_changes(true)[0]["data"].clone();
    let mut lf2 = rig(&lf_scene);
    lf2.try_restore_flash("lf", &lf_saved).unwrap();
    lf2.load("lf", lfs_fw.clone()).unwrap();
    assert_eq!(wait_line(&mut lf2, "lf", "LFS_LEN=", 10000), "LFS_LEN=4");
    clear_serial(&mut lf2, "lf");
    lf2.try_restore_flash("lf", &Value::Null).unwrap();
    assert_eq!(wait_line(&mut lf2, "lf", "LFS_LEN=", 10000), "LFS_LEN=1");
}

#[test]
fn esp32_incompatible_layout_corruption_and_overflow_are_safe() {
    let fw_a = synthetic_firmware(&[
        (0x01, 0x02, 0x9000, 0x5000, "nvs", 0),
        (0x01, 0x00, 0xe000, 0x2000, "otadata", 0),
        (0x00, 0x10, 0x10000, 0x140000, "app0", 0),
        (0x01, 0x82, 0x290000, 0x160000, "spiffs", 0),
    ]);
    let fw_b = synthetic_firmware(&[
        (0x01, 0x02, 0x9000, 0x6000, "nvs", 0),
        (0x00, 0x00, 0x10000, 0x1f0000, "factory", 0),
        (0x01, 0x82, 0x200000, 0x1f0000, "spiffs", 0),
    ]);
    let pt_a = persistent::PartitionTable::parse("esp32", &fw_a.flash).unwrap();

    let s = scene(json!([{"id":"b1","kind":"esp32"}]), &[]);
    let mut b = rig(&s);
    let good_snap = json!({
        "kind": "esp32",
        "layout": pt_a.layout,
        "sectors": { "9": base64_bytes(b"NVS_KEEP") }
    });
    b.try_restore_flash("b1", &good_snap).unwrap();

    // Reject invalid payloads without disturbing the staged snapshot.
    let bad_code = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "16": base64_bytes(b"CODE") } });
    let bad_boot = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "1": base64_bytes(b"BOOT") } });
    let bad_ota = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "14": base64_bytes(b"OTAD") } });
    let wrong_kind = json!({ "kind": "esp32s3", "layout": pt_a.layout, "sectors": {} });
    let plain_lx = json!({ "9": base64_bytes(b"LX") });
    let bad_key = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "09": base64_bytes(b"X") } });
    let bad_b64 = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "9": "not!b64" } });
    let extra_key = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": {}, "exec": true });
    let big_sec = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": { "9": base64_bytes(&vec![1; SECTOR + 1]) } });
    let mut over = Map::new();
    for i in 0..129 {
        over.insert((0x290 + i).to_string(), json!(base64_bytes(&vec![2; SECTOR])));
    }
    let overflow = json!({ "kind": "esp32", "layout": pt_a.layout, "sectors": over });

    for bad in [wrong_kind, plain_lx, bad_key, bad_b64, extra_key, big_sec, overflow] {
        assert!(b.try_restore_flash("b1", &bad).is_err(), "must reject {bad}");
    }
    assert!(persistent::validate_project_flash(&json!({ "b1": bad_code })).is_ok()); // sector containment checked against firmware table

    // Code/bootloader/otadata sectors are rejected outright and keep existing good data untouched.
    b.load("b1", fw_a.clone()).unwrap();
    for forbidden in [bad_code, bad_boot, bad_ota] {
        assert!(b.try_restore_flash("b1", &forbidden).is_err());
        assert!(b.flash_incompatible("b1").is_none());
    }
    let exported = b.flash_changes(true);
    assert_eq!(exported[0]["data"]["sectors"]["9"], json!(base64_bytes(b"NVS_KEEP")));

    // Switching to incompatible layout B skips old data visibly and keeps it untouched.
    b.news.clear();
    b.load("b1", fw_b.clone()).unwrap();
    assert!(b.flash_incompatible("b1").is_some(), "expected incompatible notice");
    assert!(b.news.iter().any(|n| n.get("incompatible").is_some()));
    let live_b = b.boards[0].m.read_flash(9 * SECTOR, 8).unwrap();
    assert_eq!(live_b, &[0xff; 8], "incompatible data must not be applied to layout B");
    assert!(b.flash_changes(true).iter().all(|c| c.get("data").is_none()), "must not overwrite saved layout A data");

    // Switching back to layout A restores the retained snapshot intact.
    b.load("b1", fw_a.clone()).unwrap();
    assert!(b.flash_incompatible("b1").is_none());
    let live_a = b.boards[0].m.read_flash(9 * SECTOR, 8).unwrap();
    assert_eq!(live_a, b"NVS_KEEP");

    // A board that is taken away leaves neither its program nor its data to the next with its name.
    let mut other = rig(&s);
    other.try_restore_flash("b1", &good_snap).unwrap();
    other.load("b1", fw_a.clone()).unwrap();
    other.set_scene(&scene(json!([]), &[])).unwrap();
    assert!(!other.has_firmware("b1") && other.flash_changes(true).is_empty());
    other.set_scene(&s).unwrap();
    other.step_ms().unwrap();
    assert!(other.boards.is_empty() && other.flash_changes(true).is_empty());

    // Another project's data comes in while an incompatible program is loaded: the program goes
    // first, so nothing is refused, and nothing of the old one is reported.
    let mut other = rig(&s);
    other.load("b1", fw_b.clone()).unwrap();
    other.restore_flash_at("b1", &good_snap, Some(9), true);
    assert!(other.boards.is_empty() && other.news.is_empty(), "{:?}", other.news);
    other.load("b1", fw_a.clone()).unwrap();
    assert_eq!(other.boards[0].m.read_flash(9 * SECTOR, 8).unwrap(), b"NVS_KEEP");
    assert_eq!(other.flash_changes(true)[0]["gen"], 9);
    // What an ESP32 wrote in the moment before it was taken away is said with its last number.
    other.boards[0].m.write_flash(9 * SECTOR, b"NVS_LAST").unwrap();
    other.set_scene(&scene(json!([]), &[])).unwrap();
    let last = other.news.last().unwrap();
    assert!(last["gone"] == true && last["gen"] == 9 && last["data"]["sectors"]["9"].as_str().unwrap().starts_with("TlZTX0xBU1"), "{last}");

    // Live overflow (> 512 KiB) reports `skipped` and never truncates.
    let big_spiffs = vec![0x5au8; 129 * SECTOR];
    b.boards[0].m.write_flash(0x290 * SECTOR, &big_spiffs).unwrap();
    let ov = b.flash_changes(true);
    let skipped = ov.iter().find(|c| c["id"] == "b1").unwrap();
    assert!(skipped["skipped"].as_u64().unwrap() > 512 * 1024, "{skipped}");
    assert!(skipped.get("data").is_none(), "must never emit truncated data");

    // Switching board id `b1` to another kind drops ESP32 state and rejects wrong-kind payloads.
    let swapped = scene(json!([{"id":"b1","kind":"nodemcu","props":{"firmware":true}}]), &[]);
    b.set_scene(&swapped).unwrap();
    assert!(b.try_restore_flash("b1", &good_snap).is_err());

    // Two benches with identical board IDs never share saved state.
    let mut b_one = rig(&s);
    let mut b_two = rig(&s);
    b_one.try_restore_flash("b1", &good_snap).unwrap();
    b_one.load("b1", fw_a.clone()).unwrap();
    b_two.load("b1", fw_a).unwrap();
    assert_eq!(b_one.boards[0].m.read_flash(9 * SECTOR, 8).unwrap(), b"NVS_KEEP");
    assert_eq!(b_two.boards[0].m.read_flash(9 * SECTOR, 8).unwrap(), &[0xff; 8]);
}
