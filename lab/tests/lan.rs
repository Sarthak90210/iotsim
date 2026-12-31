//! The whole home network: an ESP32, an ESP8266 and a laptop on one router, with ordinary
//! Arduino libraries. Nothing here leaves this computer.
use lab::{
    bench::{Bench, Scene},
    builder,
    catalog::Catalog,
    esp8266::Program,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

/// The same sketch runs on both boards: a page, a name on the network, and MQTT.
const SKETCH: &str = r#"
#ifdef ESP8266
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPClient.h>
#include <ESP8266mDNS.h>
ESP8266WebServer server(80);
#define ME "sensor"
#else
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <ESPmDNS.h>
WebServer server(80);
#define ME "screen"
#endif
#include <PubSubClient.h>
WiFiClient line;
PubSubClient mqtt(line);
void setup() {
  Serial.begin(115200);
  WiFi.setHostname(ME "-host");  // an ESP32 takes it only before the radio starts
  WiFi.mode(WIFI_STA);
  WiFi.begin("home", "opensesame");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.println("address " + WiFi.localIP().toString());
  Serial.println(MDNS.begin(ME) ? "named" : "no name");
  server.on("/", [] { server.send(200, "text/plain", "I am " ME ", you are " + server.client().remoteIP().toString()); });
  server.begin();
  mqtt.setServer("laptop", 1883);
  mqtt.setCallback([](char* topic, uint8_t* b, unsigned n) { Serial.printf("got %s=%.*s.\n", topic, (int)n, (char*)b); });
  Serial.println("ready");
}
void loop() {
  server.handleClient();
#ifdef ESP8266
  MDNS.update();
#endif
  mqtt.loop();
  if (!Serial.available()) return;
  String c = Serial.readStringUntil('\n'), rest = c.substring(2);
  if (c[0] == 'g') {
    WiFiClient client; HTTPClient http;
    http.begin(client, rest);
    int code = http.GET();
    Serial.printf("GET %d ", code); Serial.println((code > 0 ? http.getString() : String("nothing")) + ".");
    http.end();
  } else if (c[0] == 'm') {
    Serial.printf("mqtt %d\n", mqtt.connect(ME, "state/" ME, 0, true, "gone"));
    mqtt.publish("state/" ME, "here", true);
    mqtt.subscribe("say/#");
  } else if (c[0] == 'n') {
    IPAddress ip;
    int ok = WiFi.hostByName(rest.c_str(), ip);
    Serial.printf("name %d ", ok == 1); Serial.println(ok == 1 ? ip.toString() : String("none"));
  }
}
"#;

struct Rig { b: Bench, said: HashMap<String, String>, news: Vec<Value> }
impl Rig {
    fn step(&mut self) {
        self.b.step_ms().unwrap();
        for b in &mut self.b.boards {
            let text = String::from_utf8_lossy(&std::mem::take(&mut b.serial)).into_owned();
            self.said.entry(b.id.clone()).or_default().push_str(&text);
        }
        for (id, bytes) in self.b.fabric.borrow_mut().take_esp8266_serial() { self.said.entry(id).or_default().push_str(&String::from_utf8_lossy(&bytes)); }
        self.news.append(&mut self.b.news);
    }
    /// Steps until a board's output has `text`, and forgets the output.
    fn until(&mut self, id: &str, text: &str, ms: usize) -> String {
        for _ in 0..ms {
            self.step();
            if self.said.get(id).is_some_and(|s| s.contains(text)) { return self.said.remove(id).unwrap(); }
        }
        let state = self.state(id);
        panic!("{id} never printed {text:?}: {:?}\n{state}\n{:?}", self.said.get(id), self.news);
    }
    fn heard(&mut self, what: &str, ms: usize, is: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..ms {
            if let Some(i) = self.news.iter().position(&is) { return self.news.remove(i); }
            self.step();
        }
        let state = self.state("pc");
        panic!("no {what} in {:?}\n{state}", self.news);
    }
    fn state(&mut self, id: &str) -> Value { let s = self.b.state()["parts"][id].clone(); assert!(s["fault"].is_null(), "{s}"); s }
    fn page(&mut self, url: &str) -> Value {
        self.b.laptop("pc", &json!({ "do": "page", "url": url, "request": url }));
        self.heard(url, 25_000, |e| e["k"] == "page" && e["request"] == url)
    }
    fn page_from(&mut self, url: &str) -> String { self.page(url)["text"].as_str().unwrap_or("").to_string() }
    fn ping(&mut self, to: &str) -> Value {
        self.b.laptop("pc", &json!({ "do": "ping", "to": to }));
        self.heard(to, 12_000, |e| e["k"] == "ping" && e["to"] == to && e["end"] == true)
    }
}
fn network() -> (Rig, Scene) {
    let s: Scene = serde_json::from_value(json!({ "parts": [
        { "id": "a", "kind": "esp32" }, { "id": "b", "kind": "nodemcu", "props": { "firmware": true }, "pose": { "x": 300 } },
        { "id": "pc", "kind": "laptop", "props": { "ssid": "home", "password": "opensesame" } },
        { "id": "r", "kind": "router", "props": { "ssid": "home", "password": "opensesame" }, "pose": { "x": 2000 } },
    ] })).unwrap();
    let rom = std::fs::read(Path::new(ROOT).join("roms/esp32_rev300_rom.elf")).unwrap();
    let mut b = Bench::new(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), rom);
    b.set_scene(&s).unwrap();
    (Rig { b, said: HashMap::new(), news: Vec::new() }, s)
}

#[test]
fn a_whole_home_network_works_behind_the_screen() {
    let (mut r, mut s) = network();
    let (esp32, esp8266) = std::thread::scope(|t| {
        let a = t.spawn(|| builder::arduino(ROOT.as_ref(), SKETCH, &mut |_| {}).unwrap());
        let b = t.spawn(|| builder::esp8266(ROOT.as_ref(), "nodemcu", SKETCH).unwrap());
        (a.join().unwrap(), b.join().unwrap())
    });
    r.b.load("a", esp32).unwrap();
    r.b.load_esp8266("b", "nodemcu", Program::parse(&esp8266).unwrap()).unwrap();
    let t = Instant::now();
    assert!(r.until("a", "ready", 15_000).contains("address 10.0.2.15"));
    if !r.said.get("b").is_some_and(|s| s.contains("ready")) { r.until("b", "ready", 15_000); }
    for _ in 0..200 { r.step(); }
    r.said.clear();
    eprintln!("ready after {:?}", t.elapsed());

    // the router knows everybody by name
    let router = r.state("r");
    let list: Vec<_> = router["devices"].as_array().unwrap().iter().map(|d| (d["what"].as_str().unwrap(), d["name"].as_str().unwrap(), d["ip"].as_str().unwrap())).collect();
    assert_eq!(list, [("ESP32", "screen-host", "10.0.2.15"), ("ESP8266", "sensor-host", "10.0.2.100"), ("Laptop", "laptop", "10.0.2.200")]);
    assert_eq!(router["clients"], 3);
    assert_eq!(r.state("pc")["wifi"], "Joined home");

    // pages by address, by the router's name and by the board's own .local name
    for (url, who) in [("http://10.0.2.100/", "sensor"), ("http://sensor-host/", "sensor"), ("http://sensor.local/", "sensor"), ("http://screen.local/", "screen"), ("http://screen-host.lan/", "screen")] {
        assert_eq!(r.page(url)["text"], format!("I am {who}, you are 10.0.2.200"), "{url}");
    }
    assert!(r.page("http://nobody.local/")["error"].as_str().unwrap().contains("nobody.local"));
    assert!(r.page("http://nobody/")["error"].is_string());
    assert!(r.page("http://10.0.2.100:81/")["error"].as_str().unwrap().contains("refused"));
    eprintln!("pages after {:?}", t.elapsed());

    // from board to board, both ways
    r.b.serial("a", b"g http://sensor-host/\n");
    assert!(r.until("a", ".\r\n", 8000).contains("GET 200 I am sensor, you are 10.0.2.15."));
    r.b.serial("b", b"g http://screen-host/\n");
    assert!(r.until("b", ".\r\n", 8000).contains("GET 200 I am screen, you are 10.0.2.100."));

    // pings
    for to in ["10.0.2.15", "sensor.local", "router"] {
        let p = r.ping(to);
        assert_eq!((&p["sent"], &p["got"]), (&json!(4), &json!(4)), "{p}");
    }
    // an ESP32 dozes between the beacons of its router, so it takes up to a few of them to answer
    for e in r.news.iter().filter(|e| e["k"] == "ping" && e["seq"].is_u64()) { assert!(e["ms"].as_u64().is_some_and(|ms| (1..300).contains(&ms)), "{e}"); }
    assert_eq!(r.ping("10.0.2.77")["got"], 0);
    eprintln!("pings after {:?}", t.elapsed());

    // MQTT through the laptop
    r.b.serial("a", b"m\n");
    r.until("a", "mqtt 1", 8000);
    r.b.serial("b", b"m\n");
    r.until("b", "mqtt 1", 8000);
    let m = r.heard("state of the sensor", 3000, |e| e["k"] == "mqtt" && e["topic"] == "state/sensor");
    assert_eq!((&m["text"], &m["retain"], &m["from"]), (&json!("here"), &json!(true), &json!("sensor")));
    assert_eq!(r.state("pc")["mqtt"], json!(["screen", "sensor"]));
    for _ in 0..200 { r.step(); }
    r.b.laptop("pc", &json!({ "do": "publish", "topic": "say/all", "text": "hello" }));
    r.until("a", "got say/all=hello.", 3000);
    if !r.said.get("b").is_some_and(|s| s.contains("got say/all=hello.")) { r.until("b", "got say/all=hello.", 3000); }

    // a browser window, through the laptop's proxy
    let proxy = r.state("pc")["proxy"].as_u64().unwrap() as u16;
    let get = std::thread::spawn(move || {
        let mut s = TcpStream::connect(("127.0.0.1", proxy)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        s.write_all(&[5, 1, 0]).unwrap();
        let mut b = [0; 10];
        s.read_exact(&mut b[..2]).unwrap();
        let host = b"screen.local";
        s.write_all(&[&[5, 1, 0, 3, host.len() as u8], &host[..], &[0, 80]].concat()).unwrap();
        s.read_exact(&mut b).unwrap();
        assert_eq!(b[1], 0);
        s.write_all(b"GET / HTTP/1.1\r\nHost: screen.local\r\nConnection: close\r\n\r\n").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    });
    let started = Instant::now();
    while !get.is_finished() && started.elapsed() < Duration::from_secs(30) { r.step(); std::thread::sleep(Duration::from_micros(200)); }
    assert!(get.join().unwrap().ends_with("I am screen, you are 10.0.2.200"));

    // the router's settings page: a private network from now on
    let page = r.page("http://10.0.2.2/");
    assert!(page["text"].as_str().unwrap().contains("sensor-host"), "{page}");
    r.b.laptop("pc", &json!({ "do": "page", "url": "http://router/", "method": "POST", "body": "ssid=home&password=opensesame&channel=6", "request": 1 }));
    assert_eq!(r.heard("answer", 5000, |e| e["request"] == 1)["status"], 200);
    let set = r.heard("new settings", 2000, |e| e["t"] == "props");
    assert_eq!((&set["id"], &set["props"]["internet"]), (&json!("r"), &json!(false)));
    s.parts[3].props = set["props"].as_object().unwrap().clone();
    r.b.set_scene(&s).unwrap();
    for id in ["a", "b"] {
        r.said.clear();
        r.b.serial(id, b"n example.com\n");
        r.until(id, "name 0", 20_000);
        r.b.serial(id, b"n laptop\n");
        r.until(id, "name 1 10.0.2.200", 8000);
    }
    assert!(r.page("http://93.184.215.14/")["error"].is_string());
    assert_eq!(r.ping("93.184.215.14")["got"], 0);
    assert_eq!(r.page("http://sensor.local/")["status"], 200);
    eprintln!("private after {:?}", t.elapsed());

    // a board that loses power leaves its last will, and the wrong password keeps the laptop out
    s.parts[1].props.insert("usb".into(), json!(false));
    r.b.set_scene(&s).unwrap();
    r.heard("last will", 30_000, |e| e["k"] == "mqtt" && e["topic"] == "state/sensor" && e["text"] == "gone");
    s.parts[2].props.insert("password".into(), json!("not that one"));
    r.b.set_scene(&s).unwrap();
    for _ in 0..200 { r.step(); }
    assert_eq!(r.state("pc")["wifi"], "Wrong password");
    r.b.laptop("pc", &json!({ "do": "ping", "to": "10.0.2.15" }));
    r.heard("refusal", 10, |e| e["k"] == "ping" && e["error"] == "The laptop is not on a network.");
    assert_eq!(r.state("r")["clients"], 1);
    eprintln!("done after {:?}", t.elapsed());
}

#[test]
fn the_example_dims_a_lamp_through_the_laptop() {
    let project: Value = serde_json::from_slice(&std::fs::read(Path::new(ROOT).join("examples/home-network/project.json")).unwrap()).unwrap();
    let scene: Scene = serde_json::from_value(project["scene"].clone()).unwrap();
    let rom = std::fs::read(Path::new(ROOT).join("roms/esp32_rev300_rom.elf")).unwrap();
    let mut b = Bench::new(Catalog::parse(include_bytes!("../../web/catalog.json")).unwrap(), rom);
    b.set_scene(&scene).unwrap();
    let source = |id: &str| project["code"][id]["source"].as_str().unwrap();
    b.load("lamp", builder::arduino(ROOT.as_ref(), source("lamp"), &mut |_| {}).unwrap()).unwrap();
    b.load_esp8266("sensor", "nodemcu", Program::parse(&builder::esp8266(ROOT.as_ref(), "nodemcu", source("sensor")).unwrap()).unwrap()).unwrap();
    let mut r = Rig { b, said: HashMap::new(), news: Vec::new() };
    let mut light = Vec::new();
    for (turn, level) in [(0.0, "0"), (0.5, "5"), (1.0, "100")] {
        r.b.touch("knob", &json!(turn));
        r.until("lamp", &format!("room/level {level}"), 15_000);
        let mut sum = 0.0;
        for _ in 0..100 { r.step(); sum += r.state("glow")["ma"].as_f64().unwrap(); }
        light.push(sum / 100.0);
    }
    assert!(light[0] < 0.1 && light[1] > 1.0 && light[2] > light[1] * 1.5, "{light:?}");
    assert!(r.page_from("http://sensor.local/").contains("Knob at 100%"));
}
