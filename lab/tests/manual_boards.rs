//! Tests for the four manual I/O breakout boards (Uno R3, Nano V3, NodeMCU v2, D1 mini).
//! Covers official pinout layout in catalog.json, rails, ground/rail aliases, High/Low/Input
//! output behavior (including source & sink current limits), USB-off behavior, and LED loads.
use lab::{bench::{Bench, Scene}, catalog::Catalog};
use serde_json::{json, Value};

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
    /// An LED reports the mean of the last 20 ms.
    fn run(&mut self, ms: u64) { for _ in 0..ms { self.bench.step_ms().unwrap(); } }
    fn state(&mut self) -> Value { self.bench.state() }
    fn pin(&mut self, id: &str, name: &str) -> Option<f64> {
        self.state()["parts"][id]["pins"][name].as_f64()
    }
    fn part_num(&mut self, id: &str, key: &str) -> f64 {
        self.state()["parts"][id][key].as_f64().unwrap_or_else(|| panic!("missing {id}.{key} in {}", self.state()["parts"][id]))
    }
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, tol: f64) {
    assert!((got - want).abs() <= tol, "{what}: got {got}, expected {want} ± {tol}");
}

#[test]
fn catalog_pinouts_and_manual_labels() {
    let raw: Value = serde_json::from_slice(&read("web/catalog.json")).unwrap();
    let expected: [(&str, usize, Vec<&str>, Vec<&str>); 6] = [
        (
            "uno", 14,
            vec!["NC", "IOREF", "RESET", "3V3", "5V", "GND", "GND2", "VIN", "A0", "A1", "A2", "A3", "A4", "A5"],
            vec!["SCL", "SDA", "AREF", "GND3", "D13", "D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "D1", "D0"],
        ),
        (
            "nano", 15,
            vec!["D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "GND2", "RESET2", "D0", "D1"],
            vec!["D13", "3V3", "AREF", "A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "5V", "RESET", "GND", "VIN"],
        ),
        (
            "nodemcu", 15,
            vec!["A0", "RSV1", "RSV2", "SD3", "SD2", "SD1", "CMD", "SD0", "CLK", "GND", "3V3", "EN", "RST", "GND2", "VIN"],
            vec!["D0", "D1", "D2", "D3", "D4", "3V3_2", "GND3", "D5", "D6", "D7", "D8", "RX", "TX", "GND4", "3V3_3"],
        ),
        (
            "d1mini", 8,
            vec!["RST", "A0", "D0", "D5", "D6", "D7", "D8", "3V3"],
            vec!["TX", "RX", "D1", "D2", "D3", "D4", "GND", "5V"],
        ),
        (
            "promini", 12,
            vec!["D1", "D0", "RESET", "GND", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"],
            vec!["RAW", "GND2", "RESET2", "5V", "A3", "A2", "A1", "A0", "D13", "D12", "D11", "D10", "A4", "A5", "A6", "A7"],
        ),
        (
            "mega", 24,
            vec!["NC", "IOREF", "RESET", "3V3", "5V", "GND", "GND2", "VIN", "A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12", "A13", "A14", "A15"],
            vec![
                "SCL", "SDA", "AREF", "GND3", "D13", "D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "D1", "D0", "D14", "D15", "D16", "D17", "D18", "D19", "D20", "D21",
                "5V2", "5V3", "D22", "D23", "D24", "D25", "D26", "D27", "D28", "D29", "D30", "D31", "D32", "D33", "D34", "D35", "D36", "D37", "D38", "D39", "D40", "D41", "D42", "D43", "D44", "D45", "D46", "D47", "D48", "D49", "D50", "D51", "D52", "D53", "GND4", "GND5",
            ],
        ),
    ];

    for (kind, left_count, left, right) in expected {
        let entry = &raw[kind];
        let note = entry["note"].as_str().unwrap().to_lowercase();
        assert!(note.contains("manual i/o"), "{kind} note must clearly state manual I/O: {note}");
        if matches!(kind, "uno" | "nano" | "promini") {
            assert!(note.contains("atmega328p"));
        } else if kind == "mega" {
            assert!(note.contains("atmega2560"));
        } else {
            assert!(note.contains("lx106") && note.contains("firmware"));
            assert_eq!(entry["params"]["firmware"]["default"], false);
        }
        assert_eq!(entry["leftCount"].as_u64().unwrap() as usize, left_count, "{kind} leftCount");
        let pins: Vec<&str> = entry["pins"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        let mut want = left;
        want.extend(right);
        assert_eq!(pins, want, "{kind} official pin order");
        let opts: Vec<&str> = entry["params"]["output"]["options"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert!(opts.iter().all(|o| o.starts_with('D') && pins.contains(o)), "{kind} invalid output option in {opts:?}");
        let levels: Vec<&str> = entry["params"]["level"]["options"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(levels, vec!["Input", "High", "Low"], "{kind} levels");
    }
}

#[test]
fn rails_and_usb_off_for_all_boards() {
    let mut r = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
            "n nano {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
            "m nodemcu {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
            "d d1mini {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
        ],
        &[],
    );
    r.run(25);

    near("uno 3V3", r.pin("u", "3V3").unwrap(), 3.3, 0.01);
    near("uno 5V", r.pin("u", "5V").unwrap(), 5.0, 0.01);
    near("uno IOREF", r.pin("u", "IOREF").unwrap(), 5.0, 0.01);
    assert_eq!(r.pin("u", "VIN"), None, "uno VIN must not be powered by USB");
    assert_eq!(r.pin("u", "NC"), None, "uno NC must remain unconnected");
    near("uno D2 high", r.pin("u", "D2").unwrap(), 5.0, 0.01);
    near("uno GND2", r.pin("u", "GND2").unwrap(), 0.0, 0.01);
    near("uno GND3", r.pin("u", "GND3").unwrap(), 0.0, 0.01);

    near("nano 3V3", r.pin("n", "3V3").unwrap(), 3.3, 0.01);
    near("nano 5V", r.pin("n", "5V").unwrap(), 5.0, 0.01);
    assert_eq!(r.pin("n", "VIN"), None, "nano VIN must not be powered by USB");
    near("nano D2 high", r.pin("n", "D2").unwrap(), 5.0, 0.01);
    near("nano GND2", r.pin("n", "GND2").unwrap(), 0.0, 0.01);

    near("nodemcu 3V3", r.pin("m", "3V3").unwrap(), 3.3, 0.01);
    near("nodemcu 3V3_2", r.pin("m", "3V3_2").unwrap(), 3.3, 0.01);
    near("nodemcu 3V3_3", r.pin("m", "3V3_3").unwrap(), 3.3, 0.01);
    near("nodemcu VIN (via SS14)", r.pin("m", "VIN").unwrap(), 4.65, 0.05);
    near("nodemcu D2 high", r.pin("m", "D2").unwrap(), 3.3, 0.01);
    near("nodemcu GND2", r.pin("m", "GND2").unwrap(), 0.0, 0.01);
    near("nodemcu GND3", r.pin("m", "GND3").unwrap(), 0.0, 0.01);
    near("nodemcu GND4", r.pin("m", "GND4").unwrap(), 0.0, 0.01);

    near("d1mini 3V3", r.pin("d", "3V3").unwrap(), 3.3, 0.01);
    near("d1mini 5V", r.pin("d", "5V").unwrap(), 5.0, 0.01);
    near("d1mini D2 high", r.pin("d", "D2").unwrap(), 3.3, 0.01);

    // USB off: rails and manual outputs must all drop to unpowered/unanchored.
    let mut off = Rig::new(
        &[
            "u uno {\"usb\":false,\"output\":\"D2\",\"level\":\"High\"}",
            "n nano {\"usb\":false,\"output\":\"D2\",\"level\":\"Low\"}",
            "m nodemcu {\"usb\":false,\"output\":\"D2\",\"level\":\"High\"}",
            "d d1mini {\"usb\":false,\"output\":\"D2\",\"level\":\"High\"}",
        ],
        &[],
    );
    off.run(25);
    for (id, pins) in [
        ("u", &["3V3", "5V", "IOREF", "VIN", "D2"][..]),
        ("n", &["3V3", "5V", "VIN", "D2"][..]),
        ("m", &["3V3", "3V3_2", "3V3_3", "VIN", "D2"][..]),
        ("d", &["3V3", "5V", "D2"][..]),
    ] {
        for p in pins {
            assert_eq!(off.pin(id, p), None, "{id}.{p} must be unpowered with USB off");
        }
    }
}

#[test]
fn output_high_low_input_and_current_limits() {
    // High driving an LED through 220 ohm on AVR (5 V) and ESP8266 (3.3 V).
    let mut hi = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
            "ru resistor {\"ohms\":220}", "lu led",
            "d d1mini {\"usb\":true,\"output\":\"D2\",\"level\":\"High\"}",
            "rd resistor {\"ohms\":220}", "ld led",
        ],
        &["u.D2 ru.1", "ru.2 lu.A", "lu.K u.GND", "d.D2 rd.1", "rd.2 ld.A", "ld.K d.GND"],
    );
    hi.run(25);
    // (5.0 - 1.8) / (25 + 220 + 10) = 12.55 mA; (3.3 - 1.8) / 255 = 5.88 mA
    near("uno D2 LED mA", hi.part_num("lu", "ma"), 12.55, 0.3);
    near("d1mini D2 LED mA", hi.part_num("ld", "ma"), 5.88, 0.3);

    // High shorted to GND must hit source current limit (40 mA AVR, 12 mA ESP8266).
    let mut src_lim = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D13\",\"level\":\"High\"}", "ru resistor {\"ohms\":1}",
            "n nano {\"usb\":true,\"output\":\"D13\",\"level\":\"High\"}", "rn resistor {\"ohms\":1}",
            "m nodemcu {\"usb\":true,\"output\":\"D4\",\"level\":\"High\"}", "rm resistor {\"ohms\":1}",
            "d d1mini {\"usb\":true,\"output\":\"D4\",\"level\":\"High\"}", "rd resistor {\"ohms\":1}",
        ],
        &["u.D13 ru.1", "ru.2 u.GND", "n.D13 rn.1", "rn.2 n.GND", "m.D4 rm.1", "rm.2 m.GND", "d.D4 rd.1", "rd.2 d.GND"],
    );
    src_lim.run(25);
    near("uno source limit V across 1 ohm", src_lim.pin("u", "D13").unwrap(), 0.04, 0.01);
    near("nano source limit V across 1 ohm", src_lim.pin("n", "D13").unwrap(), 0.04, 0.01);
    near("nodemcu source limit V across 1 ohm", src_lim.pin("m", "D4").unwrap(), 0.012, 0.005);
    near("d1mini source limit V across 1 ohm", src_lim.pin("d", "D4").unwrap(), 0.012, 0.005);

    // Low open-circuit reads 0 V; Low sinking from rail through 1 ohm must cap at 40 mA (AVR) / 12 mA (ESP8266).
    let mut lo = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D2\",\"level\":\"Low\"}",
            "d d1mini {\"usb\":true,\"output\":\"D2\",\"level\":\"Low\"}",
            "n nano {\"usb\":true,\"output\":\"D3\",\"level\":\"Low\"}", "rn resistor {\"ohms\":1}",
            "m nodemcu {\"usb\":true,\"output\":\"D5\",\"level\":\"Low\"}", "rm resistor {\"ohms\":1}",
        ],
        &["n.5V rn.1", "rn.2 n.D3", "m.3V3 rm.1", "rm.2 m.D5"],
    );
    lo.run(25);
    near("uno D2 low open", lo.pin("u", "D2").unwrap(), 0.0, 0.01);
    near("d1mini D2 low open", lo.pin("d", "D2").unwrap(), 0.0, 0.01);
    // Sinking 40 mA from 5 V leaves n.D3 at 5.0 - 0.04*1 = 4.96 V (not pulled near 0 V with 200 mA!).
    near("nano sink-limited D3 V", lo.pin("n", "D3").unwrap(), 4.96, 0.02);
    // Sinking 12 mA from 3.3 V leaves m.D5 at 3.3 - 0.012*1 = 3.288 V (not 132 mA!).
    near("nodemcu sink-limited D5 V", lo.pin("m", "D5").unwrap(), 3.29, 0.02);

    // Low sinking LED current from supply rail.
    let mut sink_led = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D2\",\"level\":\"Low\"}",
            "ru resistor {\"ohms\":220}", "lu led",
            "d d1mini {\"usb\":true,\"output\":\"D4\",\"level\":\"Low\"}",
            "rd resistor {\"ohms\":220}", "ld led",
        ],
        &["u.5V ru.1", "ru.2 lu.A", "lu.K u.D2", "d.3V3 rd.1", "rd.2 ld.A", "ld.K d.D4"],
    );
    sink_led.run(25);
    near("uno D2 sink LED mA", sink_led.part_num("lu", "ma"), 12.55, 0.3);
    near("d1mini D4 sink LED mA", sink_led.part_num("ld", "ma"), 5.88, 0.3);

    // Input mode is high-Z: unanchored when open, follows external pull-up/pull-down cleanly.
    let mut inp = Rig::new(
        &[
            "u uno {\"usb\":true,\"output\":\"D2\",\"level\":\"Input\"}",
            "n nano {\"usb\":true,\"output\":\"D2\",\"level\":\"Input\"}", "rpu resistor {\"ohms\":10000}",
            "d d1mini {\"usb\":true,\"output\":\"D2\",\"level\":\"Input\"}", "rpd resistor {\"ohms\":10000}",
            "m nodemcu {\"usb\":true,\"output\":\"3V3\",\"level\":\"High\"}",
        ],
        &["n.5V rpu.1", "rpu.2 n.D2", "d.D2 rpd.1", "rpd.2 d.GND"],
    );
    inp.run(25);
    assert_eq!(inp.pin("u", "D2"), None, "open Input pin must float (unanchored)");
    near("nano Input pulled up to 5 V", inp.pin("n", "D2").unwrap(), 5.0, 0.01);
    near("d1mini Input pulled down to GND", inp.pin("d", "D2").unwrap(), 0.0, 0.01);
    // Invalid non-D output prop must be ignored (3V3 remains 3.3 V, not driven to 0 V or stuck).
    near("nodemcu ignores non-D output prop", inp.pin("m", "3V3").unwrap(), 3.3, 0.01);
}

#[test]
fn rail_limits_aliases_and_nodemcu_vin_diode() {
    // Ground aliases, IOREF=5V, SDA=A4, SCL=A5, RESET2=RESET, 3V3_2/3=3V3.
    let mut alias = Rig::new(
        &[
            "u uno {\"usb\":true}",
            "ru resistor {\"ohms\":220}", "lu led",
            "r_sda resistor {\"ohms\":1000}", "r_scl resistor {\"ohms\":1000}",
            "n nano {\"usb\":false}",
            "s supply {\"on\":true,\"volts\":5.0,\"amps\":1.0}",
            "r_rst resistor {\"ohms\":1000}",
            "m nodemcu {\"usb\":true}",
            "rm resistor {\"ohms\":220}", "lm led",
        ],
        &[
            // Uno LED between IOREF and GND3 (no wire on 5V or GND!).
            "u.IOREF ru.1", "ru.2 lu.A", "lu.K u.GND3",
            // Uno SDA<->A4 and SCL<->A5 continuity.
            "u.5V r_sda.1", "r_sda.2 u.SDA",
            "u.5V r_scl.1", "r_scl.2 u.SCL",
            // Nano RESET2<->RESET and GND2<->GND with USB OFF.
            "s.+ r_rst.1", "r_rst.2 n.RESET2", "s.- n.GND2",
            // NodeMCU LED between 3V3_3 and GND4.
            "m.3V3_3 rm.1", "rm.2 lm.A", "lm.K m.GND4",
        ],
    );
    alias.run(25);
    near("uno IOREF->GND3 LED mA", alias.part_num("lu", "ma"), 13.9, 0.3);
    near("uno A4 follows SDA", alias.pin("u", "A4").unwrap(), 5.0, 0.01);
    near("uno A5 follows SCL", alias.pin("u", "A5").unwrap(), 5.0, 0.01);
    near("nano RESET follows RESET2 (USB off)", alias.pin("n", "RESET").unwrap(), 5.0, 0.02);
    near("nodemcu 3V3_3->GND4 LED mA", alias.part_num("lm", "ma"), 6.5, 0.3);

    // 3V3 rail current limits (50 mA AVR, 300 mA ESP8266) and NodeMCU VIN Schottky blocking.
    let mut lim = Rig::new(
        &[
            "u uno {\"usb\":true}", "ru resistor {\"ohms\":1}",
            "d d1mini {\"usb\":true}", "rd resistor {\"ohms\":1}",
            "m nodemcu {\"usb\":true}",
            "ext supply {\"on\":true,\"volts\":6.0,\"amps\":1.0}",
        ],
        &["u.3V3 ru.1", "ru.2 u.GND", "d.3V3 rd.1", "rd.2 d.GND", "ext.+ m.VIN", "ext.- m.GND"],
    );
    lim.run(25);
    near("uno 3V3 limit 50 mA across 1 ohm", lim.pin("u", "3V3").unwrap(), 0.05, 0.01);
    near("d1mini 3V3 limit 300 mA across 1 ohm", lim.pin("d", "3V3").unwrap(), 0.30, 0.02);
    // External 6.0 V on NodeMCU VIN stays at 6.0 V (SS14 diode blocks backfeed to USB 5 V).
    near("nodemcu VIN accepts external 6 V", lim.pin("m", "VIN").unwrap(), 6.0, 0.05);
}

#[test]
fn promini_power_aliases_and_no_3v3() {
    let raw: Value = serde_json::from_slice(&read("web/catalog.json")).unwrap();
    let pins: Vec<&str> = raw["promini"]["pins"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(!pins.contains(&"3V3"), "Pro Mini 5V variant has no 3V3 pin");
    assert_eq!(raw["promini"]["params"]["usb"]["label"], "5 V serial adapter power");

    let mut r = Rig::new(
        &[
            "p promini {\"usb\":true,\"output\":\"D13\",\"level\":\"High\"}",
            "rp resistor {\"ohms\":220}", "lp led",
            "raw_ok promini {\"usb\":false,\"output\":\"D2\",\"level\":\"High\"}",
            "ext supply {\"on\":true,\"volts\":9.0,\"amps\":1.0}",
            "raw_off promini {\"usb\":false,\"output\":\"D2\",\"level\":\"High\"}",
            "raw_hi promini {\"usb\":false}",
            "hi_sup supply {\"on\":true,\"volts\":14.0,\"amps\":1.0}",
            "raw_lo promini {\"usb\":false}",
            "lo_sup supply {\"on\":true,\"volts\":3.5,\"amps\":1.0}",
            "r_rst resistor {\"ohms\":1000}",
        ],
        &[
            "p.D13 rp.1", "rp.2 lp.A", "lp.K p.GND2",
            "ext.+ raw_ok.RAW", "ext.- raw_ok.GND",
            "hi_sup.+ raw_hi.RAW", "hi_sup.- raw_hi.GND",
            "lo_sup.+ raw_lo.RAW", "lo_sup.- raw_lo.GND",
            "p.5V r_rst.1", "r_rst.2 raw_off.RESET2", "p.GND raw_off.GND",
        ],
    );
    r.run(25);
    near("promini 5V rail", r.pin("p", "5V").unwrap(), 5.0, 0.01);
    near("promini D13 LED mA via GND2", r.part_num("lp", "ma"), 12.55, 0.3);
    assert_eq!(r.pin("p", "RAW"), None, "RAW must not be driven by adapter 5 V");
    // RAW at 9 V regulates 5 V and powers D2 High with no warning.
    near("promini RAW 9V regulates 5V", r.pin("raw_ok", "5V").unwrap(), 5.0, 0.05);
    near("promini RAW 9V drives D2 High", r.pin("raw_ok", "D2").unwrap(), 5.0, 0.05);
    assert_eq!(r.pin("raw_off", "5V"), None, "unpowered Pro Mini must not have 5V");
    assert_eq!(r.pin("raw_off", "D2"), None, "unpowered Pro Mini must not drive D2");
    near("promini RESET aliases RESET2", r.pin("raw_off", "RESET").unwrap(), 5.0, 0.02);
    let warns = r.state()["warnings"].as_array().unwrap().clone();
    assert!(!warns.iter().any(|w| w.as_str().unwrap().starts_with("raw_ok:")), "unexpected warning on valid 9V RAW: {warns:?}");
    assert!(warns.iter().any(|w| w.as_str().unwrap().starts_with("raw_hi:") && w.as_str().unwrap().contains("12 V")), "expected >12 V RAW warning: {warns:?}");
    assert!(warns.iter().any(|w| w.as_str().unwrap().starts_with("raw_lo:") && w.as_str().unwrap().contains("too low")), "expected low RAW warning: {warns:?}");
}
