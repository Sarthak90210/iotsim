//! Every part driven by real firmware: an Arduino sketch with the libraries people use for it,
//! compiled by the ESP32 toolchain. The first run compiles the sketches, which takes minutes.
use lab::{bench::{Bench, Scene}, builder, catalog::Catalog};
use serde_json::{json, Value};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
fn read(p: &str) -> Vec<u8> { std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}")) }

struct Rig { bench: Bench }
impl Rig {
    /// `parts` are "id kind" or "id kind {props}", `wires` are "a.PIN b.PIN c.PIN" on one net.
    fn new(parts: &[&str], wires: &[&str]) -> Rig {
        let parts: Vec<Value> = parts.iter().map(|p| {
            let mut w = p.splitn(3, ' ');
            let (id, kind) = (w.next().unwrap(), w.next().unwrap());
            json!({"id": id, "kind": kind, "props": serde_json::from_str::<Value>(w.next().unwrap_or("{}")).unwrap()})
        }).collect();
        let wires: Vec<Value> = wires.iter().flat_map(|w| { let e: Vec<&str> = w.split(' ').collect(); e.windows(2).map(|p| json!({"a": p[0], "b": p[1]})).collect::<Vec<_>>() }).collect();
        let scene: Scene = serde_json::from_value(json!({"parts": parts, "wires": wires})).unwrap();
        let mut bench = Bench::new(Catalog::parse(&read("web/catalog.json")).unwrap(), read("roms/esp32_rev300_rom.elf"));
        bench.set_scene(&scene).unwrap();
        Rig { bench }
    }
    fn load(&mut self, id: &str, sketch: &str) {
        let source = String::from_utf8(read(&format!("lab/tests/sketches/{sketch}.ino"))).unwrap();
        let mut log = String::new();
        let image = builder::arduino(ROOT.as_ref(), &source, &mut |l| { log += l; log += "\n"; }).unwrap_or_else(|e| panic!("{sketch}: {e}\n{log}"));
        self.bench.load(id, image).unwrap();
    }
    fn run(&mut self, ms: u64) { for _ in 0..ms { self.bench.step_ms().unwrap(); } }
    /// Runs until the board has printed `want`, and returns that line.
    fn wait(&mut self, id: &str, want: &str, ms: u64) -> String {
        for _ in 0..ms { self.bench.step_ms().unwrap(); if let Some(l) = self.text(id).split('\n').rev().skip(1).find(|l| l.contains(want)) { return l.into(); } }
        panic!("{id} never said {want:?} in {ms} ms. It said:\n{}\n{:#}", self.text(id), self.state());
    }
    /// The next complete line with these fields, after `ms` for things to settle.
    fn fields(&mut self, id: &str, after: u64, first: &str) -> impl Fn(&str) -> f64 {
        self.run(after);
        self.clear(id);
        let line = self.wait(id, first, 6000);
        move |key| line.split_whitespace().find_map(|w| w.strip_prefix(key)?.strip_prefix('=')).unwrap_or_else(|| panic!("no {key} in {line}")).parse().unwrap_or(f64::NAN)
    }
    fn text(&self, id: &str) -> String { self.bench.boards.iter().find(|b| b.id == id).map(|b| String::from_utf8_lossy(&b.serial).into_owned()).unwrap_or_default() }
    fn clear(&mut self, id: &str) { if let Some(b) = self.bench.boards.iter_mut().find(|b| b.id == id) { b.serial.clear(); } }
    fn state(&mut self) -> Value { self.bench.state() }
    fn part(&mut self, id: &str) -> Value { self.state()["parts"][id].clone() }
    fn warned(&mut self, text: &str) -> bool { self.state()["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains(text)) }
}
#[track_caller]
fn near(what: &str, got: f64, want: f64, slack: f64) { assert!((got - want).abs() <= slack, "{what} is {got}, expected {want} within {slack}"); }

#[test]
fn analog_digital_pwm_and_sound() {
    let mut r = Rig::new(
        &["b esp32", "led led", "rled resistor {\"ohms\":220}", "key button", "pot pot", "ldr ldr", "rl resistor {\"ohms\":10000}", "t tmp36", "buz buzzer", "stray resistor"],
        &["b.18 rled.1", "rled.2 led.A", "b.19 key.1", "b.GND led.K key.2 pot.1 rl.1 t.GND buz.-", "b.3V3 pot.2 ldr.1 t.V+", "b.34 pot.W", "b.35 ldr.2 rl.2", "b.32 t.OUT", "b.23 buz.+", "b.25 b.33", "b.4 stray.1"]);
    r.load("b", "basics");
    r.bench.sense("ldr", &json!({"lux": 10.0}));
    let f = r.fields("b", 600, "btn=");
    near("pot in the middle, in mV,", f("pot"), 1650.0, 60.0);
    near("TMP36 at 22 degrees", f("tmp"), 720.0, 40.0);
    near("DAC at half scale", f("dac"), 1656.0, 60.0);
    assert_eq!(f("btn"), 1.0, "the pull-up holds an open button high");
    assert!((3.0..38.0).contains(&f("bare")), "a bare wire flickers, but it read {} of 40", f("bare"));
    let (dim, s) = (f("ldr"), r.state());
    near("LED current at a quarter duty", s["parts"]["led"]["ma"].as_f64().unwrap(), 1.44, 0.2);
    near("buzzer tone", s["parts"]["buz"]["hz"].as_f64().unwrap(), 440.0, 1.0);
    r.bench.touch("key", &json!(1)); r.bench.touch("pot", &json!(1.0)); r.bench.sense("ldr", &json!({"lux": 2000.0}));
    let f = r.fields("b", 400, "btn=");
    assert_eq!(f("btn"), 0.0, "the pressed button pulls the pin to ground");
    assert!(f("pot") > 3000.0 || f("pot") < 200.0, "the pot reached an end: {}", f("pot"));
    assert!(f("ldr") > dim + 300.0, "more light, more voltage: {dim} then {}", f("ldr"));
}

#[test]
fn echo_dht_and_motion() {
    let mut r = Rig::new(
        &["b esp32", "s sonar", "r1 resistor {\"ohms\":1000}", "r2 resistor {\"ohms\":2000}", "d dht {\"humidity\":61}", "up resistor {\"ohms\":10000}", "p pir {\"warm_up_s\":0.5,\"hold_s\":1}"],
        &["b.VIN s.V+ p.V+", "b.GND s.GND r2.2 d.GND p.GND", "b.5 s.TRIG", "s.ECHO r1.1", "r1.2 r2.1 b.18", "b.3V3 d.V+ up.1", "up.2 d.DAT b.4", "b.27 p.OUT"]);
    r.load("b", "timing");
    r.bench.sense("s", &json!({"cm": 40.0}));
    let f = r.fields("b", 5000, "cm=");
    near("distance", f("cm"), 40.0, 1.0);
    near("humidity", f("h"), 61.0, 0.6);
    near("temperature", f("t"), 22.0, 0.6);
    assert_eq!(f("pir"), 0.0);
    r.bench.sense("s", &json!({"cm": null})); r.bench.sense("p", &json!({"motion": 1.0}));
    let f = r.fields("b", 300, "cm=");
    assert!(f("cm") > 400.0, "nothing in range gives the long pulse, not {}", f("cm"));
    assert_eq!((f("pir"), f("moves")), (1.0, 1.0), "the motion sensor raised its line once and the interrupt saw it");
    r.bench.sense("p", &json!({"motion": 0.0}));
    let f = r.fields("b", 1500, "cm=");
    assert_eq!(f("pir"), 0.0, "it lets go after its hold time");
    assert!(!r.warned("protection diode"), "the divider keeps ECHO below 3.3 V");
}

#[test]
fn displays_and_motion_tracker_share_a_bus() {
    let mut r = Rig::new(&["b esp32", "o oled", "l lcd", "m mpu"],
        &["b.21 o.SDA l.SDA m.SDA", "b.22 o.SCL l.SCL m.SCL", "b.GND o.GND l.GND m.GND", "b.3V3 o.V+ m.V+", "b.VIN l.V+"]);
    r.load("b", "i2c");
    assert_eq!(r.wait("b", "found", 3000).trim(), "found 27 3c 68", "the bus scan");
    assert_eq!(r.wait("b", "oled=", 3000).trim(), "oled=1 mpu=1");
    let f = r.fields("b", 500, "x=");
    near("gravity", f("z"), 9.81, 1.5);
    r.bench.touch("m", &json!([0.0, 90.0]));
    r.bench.sense("m", &json!({"g": [0.0, 1.0, 0.0], "dps": [0.0, 0.0, 100.0]}));
    let f = r.fields("b", 400, "x=");
    near("gravity on its side", f("y"), 9.81, 1.5); near("rotation in rad/s", f("gz"), 1.745, 0.15);
    let s = r.state();
    let lcd: Vec<u8> = s["parts"]["l"]["text"].as_array().unwrap().iter().map(|c| c.as_u64().unwrap() as u8).collect();
    assert_eq!(String::from_utf8_lossy(&lcd), "Hello lab          row two      ");
    assert_eq!((&s["parts"]["l"]["on"], &s["parts"]["l"]["light"]), (&json!(true), &json!(true)));
    let px = s["parts"]["o"]["px"].as_str().unwrap();
    assert!(px.chars().filter(|c| *c != 'A').count() > 40, "the OLED shows something: {px}");
}

#[test]
fn keypad_ring_and_joystick() {
    let mut r = Rig::new(&["b esp32", "k keypad", "n ring", "j joystick"],
        &["b.13 k.R1", "b.12 k.R2", "b.14 k.R3", "b.27 k.R4", "b.26 k.C1", "b.25 k.C2", "b.33 k.C3", "b.32 k.C4", "b.5 n.DIN", "b.VIN n.V+", "b.GND n.GND j.GND", "b.3V3 j.V+", "b.34 j.VRX", "b.35 j.VRY", "b.18 j.SW"]);
    r.load("b", "matrix");
    r.wait("b", "sw=1", 3000);
    for (key, name) in [(0, '1'), (6, '6'), (13, '0'), (15, 'D')] {
        r.clear("b"); r.bench.touch("k", &json!(key)); r.run(100); r.bench.touch("k", &Value::Null); r.run(150);
        assert!(r.text("b").contains(&format!("key={name}")), "key {name}: {}", r.text("b"));
    }
    let leds = r.part("n")["leds"].clone();
    assert_eq!((&leds[0], &leds[1], &leds[2], &leds[15]), (&json!([255, 0, 0]), &json!([0, 128, 0]), &json!([0, 0, 0]), &json!([0, 0, 64])));
    let f = r.fields("b", 0, "x=");
    near("stick at rest", f("x"), 1900.0, 250.0);
    r.bench.touch("j", &json!([1.0, -1.0, 1]));
    let f = r.fields("b", 150, "x=");
    assert!((f("x") - f("y")).abs() > 3800.0 && f("sw") == 0.0, "x {} y {} sw {}", f("x"), f("y"), f("sw"));
}

#[test]
fn servo_relay_motor_and_brownout() {
    let mut r = Rig::new(&["b esp32", "p supply {\"volts\":5,\"amps\":3}", "s servo", "re relay", "m motor"],
        &["p.+ s.V+ re.V+ re.COM", "p.- s.GND re.GND m.- b.GND", "b.25 s.SIG", "b.26 re.IN", "re.NO m.+"]);
    r.load("b", "power");
    r.run(1200);
    near("servo angle", r.part("s")["angle"].as_f64().unwrap(), 135.0, 2.0);
    assert_eq!((r.part("re")["on"].clone(), r.part("m")["rpm"].clone()), (json!(false), json!(0.0)));
    r.bench.serial("b", b"1"); r.run(1500);
    assert_eq!(r.part("re")["on"], json!(true));
    let rpm = r.part("m")["rpm"].as_f64().unwrap();
    assert!((6000.0..13000.0).contains(&rpm), "motor at {rpm} rpm on 5 V");
    r.bench.serial("b", b"0"); r.run(5000);
    assert!(r.part("m")["rpm"].as_f64().unwrap().abs() < 200.0, "it runs down");

    // the same motor straight on the regulator of the board starves the chip as it starts
    let mut r = Rig::new(&["b esp32", "key button", "m motor {\"ohms\":1}"], &["b.3V3 key.1", "key.2 m.+", "b.GND m.-"]);
    r.load("b", "power");
    r.run(700);
    let boots = |r: &Rig| r.text("b").matches("rst:0x").count();
    assert_eq!(boots(&r), 1);
    r.bench.touch("key", &json!(1)); r.run(60);
    assert!(r.warned("regulator"), "{:#}", r.state());
    r.bench.touch("key", &json!(0)); r.run(700);
    assert_eq!(r.part("b")["fault"], Value::Null);
    assert!(boots(&r) == 1 && r.text("b").matches("reset reason").count() == 1, "the board lost power and started again: {}", r.text("b"));
}

#[test]
fn supply_limits_its_current_and_says_so_once() {
    let rig = |amps: f64| Rig::new(&["b esp32", &format!("p supply {{\"volts\":5,\"amps\":{amps}}}"), "r resistor {\"ohms\":220}"], &["p.+ r.1", "p.- r.2 b.GND"]);
    let mut r = rig(0.01);
    r.run(50);
    // it holds still from the start, and complains once
    for _ in 0..400 {
        r.run(1);
        let p = r.part("p");
        assert_eq!((p["volts"].as_f64().unwrap(), p["ma"].as_f64().unwrap()), (2.2, 10.0));
        assert_eq!(r.state()["warnings"].as_array().unwrap().iter().filter(|w| w.as_str().unwrap().contains("limit")).count(), 1, "{:#}", r.state()["warnings"]);
    }
    let mut r = rig(3.0);
    r.run(50);
    let p = r.part("p");
    near("current", p["ma"].as_f64().unwrap(), 22.7, 0.05);
    assert!(!r.warned("limit"));
}

#[test]
fn board_buttons_and_supply_switch() {
    let mut r = Rig::new(&["b esp32", "psu supply {\"volts\":5}", "load resistor {\"ohms\":1000}"], &["psu.+ load.1", "psu.- load.2 b.GND"]);
    r.load("b", "buttons");
    r.wait("b", "up ", 1500);
    r.clear("b");
    r.bench.touch("b", &json!({"BOOT": true})); r.wait("b", "boot=0", 100);
    r.bench.touch("b", &json!({"BOOT": false})); r.wait("b", "boot=1", 100);
    // EN stops the chip for as long as it is held, and the program starts again after it
    r.bench.touch("b", &json!({"EN": true})); r.run(30); r.clear("b"); r.run(200);
    assert_eq!(r.text("b"), "", "it runs with EN held low");
    near("EN when pressed", r.part("b")["pins"]["EN"].as_f64().unwrap(), 0.0, 0.05);
    r.bench.touch("b", &json!({"EN": false})); r.wait("b", "up ", 1500);
    // the supply's switch
    near("supply on", r.part("psu")["volts"].as_f64().unwrap(), 5.0, 0.02);
    let mut scene: Scene = serde_json::from_value(json!({"parts": [{"id": "psu", "kind": "supply", "props": {"on": false}}, {"id": "load", "kind": "resistor", "props": {"ohms": 1000}}], "wires": [{"a": "psu.+", "b": "load.1"}, {"a": "psu.-", "b": "load.2"}]})).unwrap();
    r.bench.set_scene(&scene).unwrap(); r.run(20);
    near("supply off", r.part("psu")["volts"].as_f64().unwrap(), 0.0, 0.02); assert_eq!(r.part("psu")["off"], json!(true));
    scene.parts[0].props.insert("on".into(), json!(true)); r.bench.set_scene(&scene).unwrap(); r.run(20);
    near("supply on again", r.part("psu")["volts"].as_f64().unwrap(), 5.0, 0.02);
}

#[test]
fn a_floating_circuit_has_one_reference() {
    let mut r = Rig::new(&["b esp32", "p supply {\"volts\":5,\"amps\":1}", "r resistor {\"ohms\":220}"], &["p.+ r.1", "p.- r.2"]);
    r.run(50);
    for (part, high, low) in [("p", "+", "-"), ("r", "1", "2")] {
        let pins = r.part(part)["pins"].clone();
        near(high, pins[high].as_f64().unwrap(), 5.0, 0.011);
        near(low, pins[low].as_f64().unwrap(), 0.0, 0.011);
    }
}

#[test]
fn uart_link_needs_a_common_ground() {
    let mut r = Rig::new(&["a esp32", "b esp32"], &["a.17 b.16", "b.17 a.16", "a.GND b.GND"]);
    r.load("a", "link"); r.load("b", "link");
    let (at_a, at_b) = (r.wait("a", "ping", 3000), r.wait("b", "ping", 3000));
    let mac = |l: &str| l.rsplit(' ').next().unwrap().trim().to_string();
    assert_ne!(mac(&at_a), mac(&at_b), "every board has its own address");
    // two circuits of their own, joined by the signal wire only
    let own = ["a esp32 {\"usb\":false}", "b esp32 {\"usb\":false}", "pa supply", "pb supply"];
    let mut r = Rig::new(&own, &["pa.+ a.VIN", "pa.- a.GND", "pb.+ b.VIN", "pb.- b.GND", "a.17 b.16"]);
    r.load("a", "link"); r.load("b", "link"); r.run(1500);
    assert!(!r.text("b").contains("ping"), "without a common ground nothing arrives");
    assert!(r.warned("does not share its ground"), "{:#}", r.state());
}

#[test]
fn wifi_through_the_router() {
    // a page on this computer, for the boards to fetch
    let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = host.local_addr().unwrap().port();
    std::thread::spawn(move || for mut s in host.incoming().flatten() {
        use std::io::{Read, Write};
        let _ = s.read(&mut [0; 1024]);
        let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom computer");
    });
    let mut r = Rig::new(&["a esp32", "b esp32", "net router {\"ssid\":\"bench\",\"password\":\"password1\"}"], &[]);
    r.load("a", "wifi"); r.load("b", "wifi");
    assert!(r.wait("a", "sees bench on 6", 8000).contains("sees"));
    assert!(r.wait("a", "joined as", 8000).contains("10.0.2.15"));
    assert!(r.wait("b", "joined as", 8000).contains("10.0.2.16"));
    assert_eq!(r.part("net")["clients"], json!(2));
    r.bench.serial("a", format!("http://10.0.2.2:{port}/\n").as_bytes());
    assert_eq!(r.wait("a", "got", 6000).trim(), "got 200 from computer");
    r.bench.serial("a", b"http://10.0.2.16/\n"); r.clear("a");
    assert_eq!(r.wait("a", "got", 6000).trim(), "got 200 hello from 10.0.2.16", "one board reads the other's page");
}

#[test]
fn esp_now_reports_what_was_not_delivered() {
    let mut r = Rig::new(&["a esp32", "b esp32"], &[]);
    r.load("a", "delivery"); r.load("b", "delivery");
    r.wait("a", "I am", 3000);
    let mac = r.wait("b", "I am", 3000).trim()[5..].to_string();
    r.bench.serial("a", format!("{mac}\n").as_bytes());
    let line = r.wait("a", "delivery", 3000);
    let us: f64 = line.split(' ').nth(3).unwrap().parse().unwrap();
    assert!(line.contains("ok") && (500.0..3000.0).contains(&us), "{line}");
    assert!(r.text("b").contains("received 1"));
    // the other board goes dark
    r.bench.set_scene(&serde_json::from_value(json!({"parts": [{"id": "a", "kind": "esp32"}, {"id": "b", "kind": "esp32", "props": {"usb": false}}]})).unwrap()).unwrap();
    r.run(300); r.clear("a");
    assert!(r.wait("a", "delivery", 3000).contains("failed"));
}

#[test]
fn transistors_motor_driver_and_batteries() {
    let mut r = Rig::new(
        &["b esp32", "nine battery9", "drv l298n {\"ena_jumper\":false}", "m motor {\"max_volts\":9,\"rpm_per_volt\":1500,\"propeller_ma\":200}", "aa aa4", "q mosfet", "m2 motor", "d diode",
          "t npn", "rb resistor {\"ohms\":1000}", "led led", "rl resistor {\"ohms\":100}", "rc resistor {\"ohms\":10000}", "c cap {\"uf\":10}"],
        &["nine.+ drv.12V", "nine.- drv.GND b.GND aa.- q.S t.E c.-", "b.25 drv.IN1", "b.26 drv.IN2", "b.27 drv.ENA", "drv.OUT1 m.+", "drv.OUT2 m.-",
          "aa.+ m2.+ d.K", "m2.- d.A q.D", "b.32 q.G", "b.33 rb.1", "rb.2 t.B", "b.VIN rl.1", "rl.2 led.A", "led.K t.C", "b.4 rc.1", "rc.2 c.+ b.34"]);
    r.load("b", "switching");
    let f = r.fields("b", 900, "rc=");
    near("half of 3.3 V after the filter, in mV,", f("rc"), 1650.0, 60.0);
    let rpm = |r: &mut Rig, id: &str| r.part(id)["rpm"].as_f64().unwrap();
    assert_eq!((rpm(&mut r, "m"), rpm(&mut r, "m2"), r.part("led")["ma"].as_f64().unwrap()), (0.0, 0.0, 0.0));
    r.bench.serial("b", b"f"); r.run(2500);
    let full = rpm(&mut r, "m");
    assert!((6000.0..12000.0).contains(&full), "full speed is {full} rpm: {:#}", r.state());
    r.bench.serial("b", b"h"); r.run(2500);
    let half = rpm(&mut r, "m");
    // The current stops in every pause and the motor coasts, so a light load slows it little. A
    // simulation of this circuit in steps of 1 us gives 86 %.
    assert!((full * 0.7..full * 0.92).contains(&half), "at half duty it turns at {half} of {full} rpm");
    r.bench.serial("b", b"r"); r.run(4000);
    near("backwards", rpm(&mut r, "m"), -full, full * 0.1);
    r.bench.serial("b", b"sm"); r.run(2500);
    assert!(rpm(&mut r, "m2") > 8000.0, "the MOSFET runs the motor on the AA cells: {}", rpm(&mut r, "m2"));
    assert!(r.part("aa")["ma"].as_f64().unwrap() > 200.0);
    r.bench.serial("b", b"l"); r.run(100);
    near("LED current through the NPN", r.part("led")["ma"].as_f64().unwrap(), 26.0, 5.0);
    r.bench.serial("b", b"n"); r.run(60);
    assert!(!r.warned("spike"), "the diode takes the current over: {:#}", r.state());
}

#[test]
fn stepper_follows_and_slips() {
    let mut r = Rig::new(&["b esp32", "p supply", "s stepper"], &["p.+ s.+", "p.- s.- b.GND", "b.25 s.IN1", "b.26 s.IN2", "b.27 s.IN3", "b.14 s.IN4"]);
    r.load("b", "stepper");
    r.wait("b", "ready", 2000);
    r.bench.serial("b", b"a"); r.wait("b", "done a", 3000);
    let at = |r: &mut Rig| r.part("s")["angle"].as_f64().unwrap();
    let start = at(&mut r);
    near("a quarter turn", start, 90.4, 1.0);
    r.bench.serial("b", b"b"); r.wait("b", "done b", 5000);
    let back = at(&mut r);
    near("half a turn back", back - start, -180.9, 1.0);
    r.bench.serial("b", b"c"); r.wait("b", "done c", 3000);
    let slipped = at(&mut r) - back;
    assert!(slipped.abs() < 120.0, "at 60 rpm it loses steps, but it turned {slipped}");
}

#[test]
fn shift_register_digits_and_encoder() {
    let seg = ["Q0 A", "Q1 B", "Q2 C", "Q3 D", "Q4 E", "Q5 F", "Q6 G", "Q7 DP"];
    let mut parts = vec!["b esp32".to_string(), "u shift".into(), "d digit".into(), "t clock4".into(), "e encoder".into()];
    let mut wires = vec!["b.3V3 u.V+ u.MR t.V+ e.V+".to_string(), "b.GND u.GND u.OE d.K1 t.GND e.GND".into(), "b.23 u.DS".into(), "b.18 u.SH".into(), "b.5 u.ST".into(), "u.Q7S b.19".into(), "b.22 t.CLK".into(), "b.21 t.DIO".into(), "b.32 e.CLK".into(), "b.33 e.DT".into(), "b.25 e.SW".into()];
    for (i, s) in seg.iter().enumerate() { let (q, p) = s.split_once(' ').unwrap(); parts.push(format!("r{i} resistor {{\"ohms\":330}}")); wires.push(format!("u.{q} r{i}.1")); wires.push(format!("r{i}.2 d.{p}")); }
    let (p, w): (Vec<&str>, Vec<&str>) = (parts.iter().map(|s| s.as_str()).collect(), wires.iter().map(|s| s.as_str()).collect());
    let mut r = Rig::new(&p, &w);
    r.load("b", "digits");
    let lit = |r: &mut Rig| r.part("d")["ma"].as_array().unwrap().iter().enumerate().fold(0u8, |v, (i, ma)| v | u8::from(ma.as_f64().unwrap() > 2.0) << i);
    r.wait("b", "bits sent", 3000); r.run(20);
    assert_eq!(lit(&mut r), 0x06, "the digit shows 1: {:#}", r.state());
    assert_eq!(r.part("t")["segs"], json!([0x06, 0x5b | 0x80, 0x4f, 0x66]), "the clock shows 12:34");
    assert!(r.wait("b", "spi sent", 2000).contains("got 7f"), "what was in the register comes back: {}", r.text("b"));
    r.run(20);
    assert_eq!(lit(&mut r), 0x5b, "the digit shows 2");
    assert!(!r.warned("nothing drives"), "{:#}", r.state()["warnings"]);
    r.bench.touch("e", &json!([90.0, 0])); r.run(400);
    r.bench.touch("e", &json!([90.0, 1])); r.run(50); r.bench.touch("e", &json!([90.0, 0]));
    let f = r.fields("b", 100, "turns=");
    assert_eq!((f("turns"), f("presses")), (5.0, 1.0), "five clicks clockwise and one press");
    r.bench.touch("e", &json!([-18.0, 0]));
    let f = r.fields("b", 400, "turns=");
    assert_eq!(f("turns"), -1.0, "and six back");
}

#[test]
fn climate_sensors_and_colour_display() {
    let mut r = Rig::new(
        &["b esp32", "a ds18b20 {\"start\":0.5}", "c ds18b20 {\"start\":0.25}", "up resistor {\"ohms\":4700}", "m bme280 {\"humidity\":44,\"hectopascals\":987}", "g gas {\"warm_up_s\":0.3}", "d1 resistor {\"ohms\":10000}", "d2 resistor {\"ohms\":15000}", "d3 resistor {\"ohms\":10000}", "d4 resistor {\"ohms\":33000}", "s tft"],
        &["b.3V3 a.V+ c.V+ up.1 m.V+ s.V+ s.LED", "b.4 up.2 a.DAT c.DAT", "b.GND a.GND c.GND m.GND g.GND s.GND d2.2 d4.2", "b.21 m.SDA", "b.22 m.SCL", "b.VIN g.V+", "g.AO d1.1", "d1.2 d2.1 b.34", "g.DO d3.1", "d3.2 d4.1 b.35",
          "b.15 s.CS", "b.2 s.DC", "b.17 s.RST", "b.23 s.MOSI", "b.18 s.SCK", "b.19 s.MISO"]);
    r.load("b", "climate");
    assert_eq!(r.wait("b", "probes=", 4000).trim(), "probes=2 bme=1");
    r.wait("b", "drawn", 6000);
    let s = r.part("s");
    near("backlight", s["light"].as_f64().unwrap(), 0.95, 0.15);
    let frame = s["frame"].as_str().unwrap();
    // the top left corner is red and what lies under it is blue, as RGB565 with the low byte first
    let px = |x: usize, y: usize| { let at = (y * 240 + x) * 2; let b = decode(&frame[at / 3 * 4..(at / 3 * 4 + 8).min(frame.len())]); u16::from_le_bytes([b[at % 3], b[at % 3 + 1]]) };
    assert_eq!((px(5, 5), px(100, 100), px(239, 319), px(5, 30)), (0xf800, 0x001f, 0xffff, 0x001f));
    let f = r.fields("b", 1500, "a=");
    let (hot, cold) = (f("a").max(f("b")), f("a").min(f("b")));
    near("one probe", hot, 35.0, 0.1); near("the other", cold, -10.0, 0.1);
    near("air", f("t"), 22.0, 0.1); near("humidity", f("h"), 44.0, 0.3); near("pressure", f("p"), 987.0, 0.3);
    let clean = f("gas");
    assert_eq!(f("alarm"), 0.0, "in clean air: {:#} {:#}", r.part("g"), r.part("b")["pins"]);
    r.bench.touch("g", &json!(0.9));
    let f = r.fields("b", 1000, "a=");
    assert!(f("gas") > clean * 2.0 && f("alarm") == 1.0, "gas raises it from {clean} to {} mV, alarm {}", f("gas"), f("alarm"));
}
fn decode(s: &str) -> Vec<u8> {
    let v: Vec<u32> = s.bytes().map(|c| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".iter().position(|x| *x == c).unwrap_or(0) as u32).collect();
    v.chunks(4).flat_map(|c| { let n = c.iter().fold(0, |n, x| n << 6 | x); [(n >> 16) as u8, (n >> 8) as u8, n as u8] }).collect()
}
