//! Native sketches compiled by the official ESP8266 Arduino core. No user
//! projects, source interpretation, or pre-baked serial responses are involved.
use lab::{
    bench::{Bench, Scene},
    builder,
    catalog::Catalog,
    esp8266::Program,
};
use serde_json::{json, Value};
use std::path::Path;
const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const PROBE: &str = r#"
#include <Servo.h>
Servo arm;
volatile int n = 7;
void setup(){
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
  pinMode(D1, INPUT_PULLUP);
  pinMode(D0, OUTPUT);
  digitalWrite(D0,HIGH);
  arm.attach(D2);
  arm.writeMicroseconds(1250);
  analogWriteFreq(1000); analogWrite(D6,64);
  Serial.println("ready");
  Serial.println(n*n);
}
void loop(){
  digitalWrite(LED_BUILTIN, !digitalRead(D1));
  Serial.print(millis()); Serial.print(' '); Serial.println(analogRead(A0));
  if (Serial.available()){
    int a = Serial.read();
    Serial.print("rx "); Serial.println(a);
    arm.writeMicroseconds(1500 + a);
  }
  delay(5);
}
"#;

fn compile(kind: &str, source: &str) -> Vec<u8> {
    builder::esp8266(Path::new(ROOT), kind, source).unwrap()
}
fn scene(kind: &str) -> Scene {
    let mut scene: Scene = serde_json::from_value(json!({"parts":[
        {"id":"b","kind":kind,"props":{"firmware":true}},
        {"id":"r1","kind":"resistor","props":{"ohms":1000}},
        {"id":"r2","kind":"resistor","props":{"ohms":1000}},
        {"id":"sw","kind":"button","props":{"bounce_ms":0}},
        {"id":"arm","kind":"servo"},
        {"id":"power","kind":"supply"}
    ]}))
    .unwrap();
    for (a, b) in [
        ("b.3V3", "r1.1"),
        ("r1.2", "b.A0"),
        ("b.A0", "r2.1"),
        ("r2.2", "b.GND"),
        ("b.D1", "sw.1"),
        ("sw.2", "b.GND"),
        ("b.D2", "arm.SIG"),
        ("arm.V+", "power.+"),
        ("arm.GND", "power.-"),
        ("power.-", "b.GND"),
    ] {
        scene.wires.push(lab::bench::Wire {
            a: a.into(),
            b: b.into(),
            ..Default::default()
        });
    }
    scene
}
fn rig(s: &Scene) -> Bench {
    let mut b = Bench::new(
        Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(),
        vec![],
    );
    b.set_scene(s).unwrap();
    b
}
fn advance(b: &mut Bench, ms: usize) -> Value {
    for _ in 0..ms {
        b.step_ms().unwrap();
    }
    let s = b.state();
    assert!(s["parts"]["b"]["fault"].is_null(), "{s}");
    s["parts"].clone()
}
fn serial(b: &mut Bench) -> String {
    let bytes = b
        .fabric
        .borrow_mut()
        .take_esp8266_serial()
        .into_iter()
        .filter(|(id, _)| id == "b")
        .flat_map(|(_, v)| v)
        .collect();
    String::from_utf8(bytes).unwrap()
}
#[test]
fn xtensa_firmware_circuit_scope_and_lifecycle() {
    for kind in ["nodemcu", "d1mini"] {
        let elf = compile(kind, PROBE);
        let mut malformed = elf.clone();
        // Reject a valid sketch with an architecture mismatch or an ELF
        // segment moved into an unsupported address space.
        malformed[18] = 0;
        assert!(Program::parse(&malformed).is_err());
        malformed[18] = elf[18];
        let phoff = u32::from_le_bytes(elf[28..32].try_into().unwrap()) as usize;
        let stride = u16::from_le_bytes(elf[42..44].try_into().unwrap()) as usize;
        let count = u16::from_le_bytes(elf[44..46].try_into().unwrap()) as usize;
        let header = (0..count)
            .map(|i| phoff + i * stride)
            .find(|i| elf[*i..*i + 4] == [1, 0, 0, 0] && elf[*i + 20..*i + 24] != [0; 4])
            .unwrap();
        malformed[header + 8..header + 12].copy_from_slice(&0x60000000u32.to_le_bytes());
        assert!(Program::parse(&malformed).is_err());
        let mut s = scene(kind);
        let mut b = rig(&s);
        let program = || Program::parse(&elf).unwrap();
        b.fabric
            .borrow_mut()
            .probe(vec!["b.D6".into(), "b.D2".into()]);
        b.load_esp8266("b", kind, program()).unwrap();
        let parts = advance(&mut b, 24);
        let text = serial(&mut b);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[..2], ["ready", "49"], "{text}");
        for (line, ms) in lines[2..4].iter().zip(["0 ", "5 "]) {
            let adc: u32 = line.strip_prefix(ms).unwrap().parse().unwrap();
            assert!((525..=528).contains(&adc), "{text}");
        }
        assert!(parts["b"]["instructions"].as_u64().unwrap() > 100);
        assert!(parts["b"]["pins"]["D0"].as_f64().unwrap() > 3.2);
        assert!(parts["b"]["pins"]["D4"].as_f64().unwrap() < 0.1);
        assert_eq!(parts["arm"]["us"], 1250.0);
        let seen = b.seen();
        let edges: Vec<f64> = seen
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p[0] == 0 && p[2].as_f64().is_some_and(|v| v > 2.))
            .map(|p| p[1].as_f64().unwrap())
            .collect();
        assert!(
            edges.len() >= 23 && edges.windows(2).all(|w| (w[1] - w[0] - 1000.).abs() < 0.1),
            "{edges:?}"
        );
        let volts = parts["b"]["pins"]["D6"].as_f64().unwrap();
        assert!((volts - 3.3 * 64. / 255.).abs() < 0.02, "{volts}");
        b.touch("sw", &json!(1));
        b.serial("b", b"A");
        let parts = advance(&mut b, 27);
        assert!(parts["b"]["pins"]["D4"].as_f64().unwrap() > 3.2);
        assert_eq!(parts["arm"]["us"], 1565.0);
        assert!(serial(&mut b).contains("rx 65"));
        let before = b.inspect_esp8266("b").unwrap();
        assert_eq!(before["cores"][0]["a"].as_array().unwrap().len(), 16);
        b.step_instruction("b");
        assert_eq!(
            b.inspect_esp8266("b").unwrap()["instructions"]
                .as_u64()
                .unwrap(),
            before["instructions"].as_u64().unwrap() + 1
        );
        b.reset("b").unwrap();
        advance(&mut b, 6);
        assert!(serial(&mut b).starts_with("ready"));
        if kind == "nodemcu" {
            b.touch("b", &json!({"FLASH":true}));
            assert!(advance(&mut b, 2)["b"]["pins"]["D3"].as_f64().unwrap() < 0.1);
            b.touch("b", &json!({"FLASH":false}));
            assert!(advance(&mut b, 2)["b"]["pins"]["D3"].as_f64().unwrap() > 3.);
        }
        b.touch("b", &json!({"RST":true}));
        assert_eq!(advance(&mut b, 2)["b"]["powered"], false);
        b.touch("b", &json!({"RST":false}));
        advance(&mut b, 6);
        assert!(serial(&mut b).starts_with("ready"));
        s.parts[0].props.insert("usb".into(), json!(false));
        b.set_scene(&s).unwrap();
        assert_eq!(advance(&mut b, 4)["b"]["powered"], false);
        assert!(b.inspect_esp8266("b").is_none());
        s.parts[0].props.insert("usb".into(), json!(true));
        b.set_scene(&s).unwrap();
        advance(&mut b, 6);
        assert!(serial(&mut b).starts_with("ready"));
        assert!(b.load_esp8266("b", "wrong", program()).is_err());
        b.load_esp8266("b", kind, program()).unwrap();
        advance(&mut b, 3);
        assert!(serial(&mut b).starts_with("ready"));
        s.parts[0].props.insert("firmware".into(), json!(false));
        b.set_scene(&s).unwrap();
        assert!(b.load_esp8266("b", kind, program()).is_err());
        assert!(b.inspect_esp8266("b").is_none());
    }
}
#[test]
fn reject_unknown_targets_invalid_elf_and_build_errors() {
    assert!(builder::esp8266(Path::new(ROOT), "../uno", "").is_err());
    for bytes in [&[][..], &[0u8; 40], b"\x7fELF"] {
        assert!(Program::parse(bytes).is_err());
    }
    let err = builder::esp8266(
        Path::new(ROOT),
        "nodemcu",
        "void setup(){ NOT_VALID(); } void loop(){}",
    )
    .unwrap_err();
    assert!(err.contains("NOT_VALID"), "{err}");
}

const DEVICES: &str = r#"
#include <Wire.h>
#include <ESP8266WiFi.h>
#include <espnow.h>
extern "C" {
  #include <user_interface.h>
}
volatile int irq=0;
void IRAM_ATTR edge(){ ++irq; }
volatile uint8_t seen=0;
volatile int result=-1;
uint8_t peer[6]={255,255,255,255,255,255};
void receive(uint8_t *mac, uint8_t *data,uint8_t len){ if (len)seen=data[0]; }
void sent(uint8_t *mac,uint8_t status){result=status; }
void setup(){
  Serial.begin(115200);
  pinMode(D5,INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(D5),edge,FALLING);
  Wire.begin(D2,D1);
  Wire.setClock(400000);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  wifi_set_channel(1);
  if(esp_now_init()!=0) {Serial.println("FAIL");return;}
  esp_now_set_self_role(ESP_NOW_ROLE_COMBO);
  esp_now_register_recv_cb(receive);
  esp_now_register_send_cb(sent);
  esp_now_add_peer(peer,ESP_NOW_ROLE_COMBO,1,nullptr,0);
  Serial.println(WiFi.macAddress());
  Serial.println("ready");
}
void loop(){
  Wire.beginTransmission(0x68);
  Wire.write(0x75);
  Serial.print(Wire.endTransmission(false));
  Serial.print(' ');
  Wire.requestFrom(0x68,1);
  Serial.print(Wire.read());
  Serial.print(' ');
  Serial.println(irq);
  uint8_t msg[]={34};
  esp_now_send(peer,msg,sizeof(msg));
  Serial.printf("send=%d rx=%u ch=%u\n",result,seen,wifi_get_channel());
  delay(20);
}
"#;

#[test]
fn wired_mpu_gpio_irq_and_esp_now_peer_callbacks() {
    let mut s: Scene = serde_json::from_value(json!({
        "parts":[{"id":"b","kind":"nodemcu","props":{"firmware":true}},
                 {"id":"rx","kind":"nodemcu","props":{"firmware":true}},
                 {"id":"mpu","kind":"mpu"},{"id":"sw","kind":"button","props":{"bounce_ms":0}}],
        "wires":[{"a":"b.D1","b":"mpu.SCL"},{"a":"b.D2","b":"mpu.SDA"},
                 {"a":"b.3V3","b":"mpu.V+"},{"a":"b.GND","b":"mpu.GND"},
                 {"a":"b.D5","b":"sw.1"},{"a":"b.GND","b":"sw.2"}]
    }))
    .unwrap();
    let mut b = rig(&s);
    let elf = compile("nodemcu", DEVICES);
    for id in ["b", "rx"] {
        b.load_esp8266(id, "nodemcu", Program::parse(&elf).unwrap())
            .unwrap();
    }
    // the core's WiFi.mode() waits 100 ms for the radio before it returns
    advance(&mut b, 112);
    b.touch("sw", &json!(1));
    let state = advance(&mut b, 55);
    let lines = b
        .fabric
        .borrow_mut()
        .take_esp8266_serial()
        .into_iter()
        .map(|(k, v)| (k, String::from_utf8_lossy(&v).into_owned()))
        .collect::<std::collections::HashMap<_, _>>();
    assert!(lines["b"].contains("ready") && lines["b"].contains("0 104 1"));
    assert!(lines["rx"].contains("2 -1 0"));
    assert!(lines["b"].contains("send=0 rx=34 ch=1") && lines["rx"].contains("send=0 rx=34 ch=1"));
    assert_ne!(state["b"]["mac"], state["rx"]["mac"]);
    assert!(state["b"]["received"].as_u64().unwrap() >= 3);
    s.parts[1]
        .props
        .insert("radio_loss_percent".into(), json!(100));
    b.set_scene(&s).unwrap();
    let after = advance(&mut b, 60);
    assert_eq!(after["rx"]["received"], state["rx"]["received"]);
    assert!(after["b"]["received"].as_u64() > state["b"]["received"].as_u64());
}

#[test]
fn packaged_wireless_servo_example_tracks_both_ends_and_recovers() {
    let project: Value = serde_json::from_str(include_str!(
        "../../examples/esp8266-servo-link/project.json"
    ))
    .unwrap();
    let mut s: Scene = serde_json::from_value(project["scene"].clone()).unwrap();
    let mut b = rig(&s);
    for (id, kind) in [("leader", "nodemcu"), ("follower", "d1mini")] {
        let source = project["code"][id]["source"].as_str().unwrap();
        b.load_esp8266(id, kind, Program::parse(&compile(kind, source)).unwrap())
            .unwrap();
    }
    for angle in [0., 180., 45., 90.] {
        b.touch("turn1", &json!(angle));
        let p = advance(&mut b, 510);
        assert!(
            p["leader"]["fault"].is_null() && p["follower"]["fault"].is_null(),
            "{p}"
        );
        let got = p["arm1"]["angle"].as_f64().unwrap();
        assert!((got - angle).abs() < 2.0, "{angle} -> {got} {p}");
        assert!(p["follower"]["pins"]["D4"].as_f64().unwrap() < 0.1);
    }
    s.parts[0].props.insert("usb".into(), json!(false));
    b.set_scene(&s).unwrap();
    let off = advance(&mut b, 300);
    assert!(off["follower"]["pins"]["D4"].as_f64().unwrap() > 3.);
    b.touch("turn1", &json!(140));
    s.parts[0].props.insert("usb".into(), json!(true));
    b.set_scene(&s).unwrap();
    let restored = advance(&mut b, 360);
    let angle = restored["arm1"]["angle"].as_f64().unwrap();
    assert!((angle - 140.).abs() < 2.0, "recovery: {restored}");
}

const TIMERS: &str = r#"
#include <Ticker.h>
#include <Servo.h>
Ticker tick, once;
Servo arm;
volatile unsigned long ticks = 0, fired = 0;
void fire() { ++fired; }
void pulse() {
  ++ticks;
  digitalWrite(D5, ticks & 1);
}
void setup() {
  Serial.begin(115200);
  pinMode(D5, OUTPUT);
  digitalWrite(D5, LOW);
  tick.attach_ms(4, pulse);
  once.once_ms(11, fire);
  arm.attach(D2);
  analogWriteFreq(1000);
  analogWrite(D6, 128);
  Serial.println("start");
}
void loop() {
  arm.writeMicroseconds(1000 + ticks * 10);
  if (Serial.available()) {
    const int ch = Serial.read();
    if (ch == 'R') ESP.restart();
    if (ch == 'F') analogWriteFreq(2000);
    if (ch == 'D') tick.detach();
    Serial.print("ticks "); Serial.print(ticks);
    Serial.print(" once "); Serial.println(fired);
  }
  delay(1);
}
"#;

fn rising(trace: &Value, index: usize) -> Vec<f64> {
    trace
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p[0] == index && p[2].as_f64().is_some_and(|v| v > 2.))
        .map(|p| p[1].as_f64().unwrap())
        .collect()
}

#[test]
fn sdk_timers_pwm_refresh_and_software_restart() {
    let mut b = rig(&scene("nodemcu"));
    b.fabric
        .borrow_mut()
        .probe(vec!["b.D5".into(), "b.D2".into(), "b.D6".into()]);
    b.load_esp8266(
        "b",
        "nodemcu",
        Program::parse(&compile("nodemcu", TIMERS)).unwrap(),
    )
    .unwrap();
    advance(&mut b, 62);
    let trace = b.seen();
    let led = rising(&trace, 0);
    assert!(
        led.len() >= 7 && led.windows(2).all(|w| (w[1] - w[0] - 8000.).abs() < 1.),
        "{led:?}"
    );
    let servo = rising(&trace, 1);
    assert!(
        servo.len() >= 3 && servo.windows(2).all(|w| (w[1] - w[0] - 20000.).abs() < 0.1),
        "{servo:?}"
    );
    b.serial("b", b"F");
    advance(&mut b, 8);
    let output = serial(&mut b);
    assert!(output.contains("ticks 15 once 1"), "{output}");
    let fast = rising(&b.seen(), 2);
    assert!(
        fast.len() >= 12
            && fast
                .windows(2)
                .rev()
                .take(9)
                .all(|w| (w[1] - w[0] - 500.).abs() < 0.1),
        "{fast:?}"
    );
    b.serial("b", b"D");
    advance(&mut b, 4);
    let stopped = serial(&mut b);
    b.serial("b", b"?");
    advance(&mut b, 25);
    assert_eq!(stopped, serial(&mut b));
    b.serial("b", b"R");
    advance(&mut b, 16);
    assert!(serial(&mut b).contains("start"));
    b.serial("b", b"?");
    advance(&mut b, 5);
    let output = serial(&mut b);
    assert!(
        output.contains("once 1") && !output.contains("ticks 0"),
        "{output}"
    );
}

const SPI_TEST: &str = r#"
#include <SPI.h>
void setup(){
  Serial.begin(115200);
  pinMode(D1,OUTPUT);
  digitalWrite(D1,LOW);
  SPI.begin();
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  delay(2);
  SPI.transfer(0xA5);
  digitalWrite(D1,HIGH);
  delay(3);
  digitalWrite(D1,LOW);
  Serial.println(SPI.transfer(0x36));
  digitalWrite(D1,HIGH);
  SPI.endTransaction();
  delay(3);
  digitalWrite(D1,LOW);
  SPI.beginTransaction(SPISettings(2000000, LSBFIRST, SPI_MODE0));
  SPI.transfer(0x36);
  digitalWrite(D1,HIGH);
  SPI.endTransaction();
  SPI.end();
}
void loop(){delay(100);}
"#;

#[test]
fn real_spi_library_clocks_wired_shift_register_and_reads_miso() {
    let s: Scene = serde_json::from_value(json!({
        "parts":[{"id":"b","kind":"nodemcu","props":{"firmware":true}},{"id":"ic","kind":"shift"}],
        "wires":[{"a":"b.3V3","b":"ic.V+"},{"a":"b.3V3","b":"ic.MR"},
                 {"a":"b.GND","b":"ic.GND"},{"a":"b.GND","b":"ic.OE"},
                 {"a":"b.D5","b":"ic.SH"},{"a":"b.D7","b":"ic.DS"},
                 {"a":"b.D6","b":"ic.Q7S"},{"a":"b.D1","b":"ic.ST"}]
    }))
    .unwrap();
    let mut b = rig(&s);
    b.fabric.borrow_mut().probe(vec!["b.D5".into()]);
    b.load_esp8266(
        "b",
        "nodemcu",
        Program::parse(&compile("nodemcu", SPI_TEST)).unwrap(),
    )
    .unwrap();
    for (expected, period) in [(0xa5, 1.), (0x36, 1.), (0x6c, 0.5)] {
        let state = advance(&mut b, if expected == 0xa5 { 4 } else { 3 });
        let data = (0..8).fold(0u32, |x, i| {
            x | (u32::from(state["ic"]["pins"][format!("Q{i}")].as_f64().unwrap() > 2.) << i)
        });
        assert_eq!(data, expected, "{state}");
        let pulses = rising(&b.seen(), 0);
        assert_eq!(pulses.len(), 8, "{pulses:?}");
        assert!(
            pulses
                .windows(2)
                .all(|p| (p[1] - p[0] - period).abs() < 0.01),
            "{pulses:?}"
        );
    }
    assert_eq!(serial(&mut b).trim(), "165");
    assert!(
        b.state()["warnings"].as_array().unwrap().is_empty(),
        "{}",
        b.state()["warnings"]
    );
}
