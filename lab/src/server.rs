//! The local web server and the thread that runs the bench in real time.
use crate::bench::{Bench, Roms, Scene};
use crate::builder::{self, Firmware};
use crate::catalog::Catalog;
use crate::python::{Progress, Upload};
use crate::world::EspKind;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime};
use tungstenite::{handshake::server::{ErrorResponse, Request, Response}, Message};

enum Cmd {
    Page(Value), Firmware(String, Firmware), Python(String, String, String), Joined,
    EspStart(String, u64),
    EspFinish(String, String, u64, Result<(Box<crate::esp8266::Program>, Vec<u8>), String>),
    AvrStart(String, u64),
    AvrFinish(String, String, u64, Result<String, String>),
    AvrHex(String, String),
    /// Something for a board that the page numbered. It is dropped when that board is gone,
    /// even if another one has its name now.
    For(u64, String, Box<Cmd>),
}

/// Everything waiting for one page. The bench makes about 60 updates a second. A page that
/// acknowledges them gets only as many as it can show, so its picture and its controls stay
/// current on a busy computer. Text and build results always go straight through, and scope
/// edges travel with the state they belong to.
#[derive(Default)]
struct Outbox { ready: VecDeque<String>, state: Option<Value>, seen: Option<Value>, unshown: usize, acknowledges: bool }
impl Outbox {
    const AHEAD: usize = 2;
    /// The most scope edges that wait. Beyond it the busiest probes lose their oldest ones.
    const EDGES: usize = 400_000;
    /// Every probe keeps its newest edges, up to an even share, so a quiet one keeps all it has.
    fn trim(edges: &mut Vec<Value>, probes: usize) {
        let share = Self::EDGES / 2 / probes.max(1);
        let mut kept = HashMap::<u64, usize>::new();
        let mut keep: Vec<bool> = edges.iter().rev().map(|e| { let n = kept.entry(e[0].as_u64().unwrap_or(0)).or_default(); *n += 1; *n <= share }).collect();
        edges.retain(|_| keep.pop().unwrap_or(true));
    }
    fn behind(&self) -> bool { self.acknowledges && self.unshown >= Self::AHEAD }
    fn push(&mut self, v: &Value) {
        match v["t"].as_str() {
            Some("state") => {
                let mut v = v.clone();
                // a picture travels once, so it moves on to the update that replaces this one
                if let Some(mut old) = self.state.take().filter(|o| o["epoch"] == v["epoch"]) {
                    for (id, part) in v["parts"].as_object_mut().into_iter().flatten() {
                        if part.get("v").is_none() || part.get("frame").is_some() { continue; }
                        // another part may have taken over the name: the rest of the two must look alike
                        let Some(part) = part.as_object_mut() else { continue };
                        let Some(was) = old["parts"].get_mut(id).and_then(Value::as_object_mut) else { continue };
                        if was.len() != part.len() + 1 || !part.keys().all(|k| was.contains_key(k)) { continue; }
                        if let Some(frame) = was.remove("frame") { part.insert("frame".into(), frame); }
                    }
                }
                self.state = Some(v);
            }
            Some("seen") => match &mut self.seen {
                Some(old) if old["pins"] == v["pins"] && old["epoch"] == v["epoch"] => {
                    if let (Some(all), Some(new)) = (old["events"].as_array_mut(), v["events"].as_array()) {
                        all.extend_from_slice(new);
                        if all.len() > Self::EDGES { Self::trim(all, v["pins"].as_array().map_or(1, Vec::len)); }
                    }
                    old["us"] = v["us"].clone();
                }
                old => if let Some(before) = old.replace(v.clone()) { self.ready.push_back(before.to_string()); },
            },
            kind => {
                if kind == Some("cleared") { (self.state, self.seen) = (None, None); }
                self.ready.push_back(v.to_string());
            }
        }
        self.release();
    }
    fn release(&mut self) {
        if self.behind() { return; }
        self.ready.extend(self.seen.take().map(|v| v.to_string()));
        if let Some(v) = self.state.take() { self.unshown += 1; self.ready.push_back(v.to_string()); }
    }
    fn acknowledged(&mut self) { self.acknowledges = true; self.unshown = self.unshown.saturating_sub(1); self.release(); }
}

#[derive(Clone, Default)]
struct Pages(Arc<Mutex<Vec<Weak<Mutex<Outbox>>>>>);
impl Pages {
    fn join(&self) -> Arc<Mutex<Outbox>> { let page = Arc::default(); self.0.lock().unwrap().push(Arc::downgrade(&page)); page }
    fn send(&self, v: Value) { self.0.lock().unwrap().retain(|p| p.upgrade().map(|p| p.lock().unwrap().push(&v)).is_some()); }
}

struct App {
    assets: PathBuf, root: PathBuf, port: u16, cmds: Mutex<mpsc::Sender<Cmd>>, pages: Pages,
    /// boards that run what another toolchain builds: where that is, and when it was last loaded
    watched: Mutex<HashMap<String, (String, PathBuf, Option<SystemTime>, Option<u64>)>>,
    // Serialize build completion with clearing the bench so a compiler from
    // the previous project cannot publish messages or load its firmware.
    build_generation: Mutex<u64>,
    /// The page whose project is on the bench, and its connection. There is one bench, so one page at a
    /// time works with it: what the others send for the bench is not carried out.
    owner: Mutex<Option<(u64, String)>>,
    // Serialize project reads, atomic writes, renames and deletes so disk
    // versions and project.json bytes cannot race or tear.
    project_lock: Mutex<()>,
    // Short-lived cache of installed Arduino cores for /api/examples?meta=1.
    cores_cache: Mutex<Option<(Instant, Vec<String>, bool)>>,
}

pub fn serve(root: PathBuf, port: u16) -> std::io::Result<()> {
    // A desktop installation keeps read-only assets outside the user's projects.
    let assets = std::env::var_os("LAB_ASSETS").map(PathBuf::from).unwrap_or_else(|| root.clone());
    let roms = Roms {
        esp32: std::fs::read(assets.join("roms/esp32_rev300_rom.elf"))?,
        esp32s3: std::fs::read(assets.join("roms/esp32s3_rev0_rom.elf"))?,
        esp32c3: std::fs::read(assets.join("roms/esp32c3_rev3_rom.elf"))?,
    };
    let catalog = std::fs::read(assets.join("web/catalog.json"))?;
    Catalog::parse(&catalog).map_err(std::io::Error::other)?;
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    let port = listener.local_addr()?.port();
    let (tx, rx) = mpsc::channel();
    let app = Arc::new(App { assets, root, port, cmds: Mutex::new(tx), pages: Pages::default(), watched: Default::default(), build_generation: Mutex::new(0), owner: Mutex::new(None), project_lock: Mutex::new(()), cores_cache: Mutex::new(None) });
    let pages = app.pages.clone();
    let pythons: HashMap<String, Result<Firmware, String>> = ["esp32", "esp32s3", "esp32c3"]
        .into_iter()
        .map(|k| (k.to_string(), builder::micropython_for(&app.assets, k)))
        .collect();
    std::thread::spawn(move || run_bench(roms, catalog, port, pythons, rx, pages));
    let watcher = app.clone();
    std::thread::spawn(move || loop { std::thread::sleep(Duration::from_secs(1)); watcher.reload_changed(); });
    println!("ESP32 lab is running at http://127.0.0.1:{port}");
    for s in listener.incoming().flatten() { let app = app.clone(); std::thread::spawn(move || { let _ = app.connection(s); }); }
    Ok(())
}

fn run_bench(roms: Roms, catalog: Vec<u8>, port: u16, python: HashMap<String, Result<Firmware, String>>, rx: mpsc::Receiver<Cmd>, pages: Pages) {
    let empty = || {
        let mut b = Bench::with_roms(
            Catalog::parse(&catalog).expect("read at the start"),
            Roms { esp32: roms.esp32.clone(), esp32s3: roms.esp32s3.clone(), esp32c3: roms.esp32c3.clone() },
        );
        b.guard_port(port);
        b
    };
    let mut bench = empty();
    let (mut running, mut speed) = (true, 1.0f64);
    let (mut wall, mut base_ms, mut shown) = (Instant::now(), 0u64, Instant::now());
    let mut measured = (Instant::now(), 0u64, 1.0f64);
    // which boards hold MicroPython, and the programs on their way to them
    let (mut pythons, mut uploads) = (std::collections::HashSet::<String>::new(), HashMap::<String, Upload>::new());
    // pictures of colour displays only travel when they change
    let mut pictures = HashMap::<String, Value>::new();
    let (mut watched_chip, mut looked) = (String::new(), Instant::now());
    // Later than any epoch of a server that ran before this one.
    let mut epoch: u64 = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let mut kept = Instant::now();
    let mut woken: Option<Cmd> = None;
    // While a page takes over what the boards saved, to open another project, no time passes: what a
    // sketch wrote after that would be lost. If the page never comes back, the bench goes on by itself.
    let mut held: Option<Instant> = None;
    // The page that has the bench, and what the boards of pages that lost it had to say about saved data.
    // A page may not be connected in that moment, so its last words wait until it takes the bench again.
    let mut page = Value::Null;
    let mut farewells: Vec<(Value, Vec<Value>)> = Vec::new();
    let report = |id: &str, r: Result<(), String>| if let Err(e) = r { pages.send(json!({"t":"error","id":id,"text":e})); };
    loop {
        while let Some(cmd) = woken.take().or_else(|| rx.try_recv().ok()) {
            match cmd {
                Cmd::Joined => { pictures.clear(); pages.send(json!({"t":"mode","running":running,"speed":speed})); }
                Cmd::For(born, id, _) if bench.born(&id) != Some(born) => pages.send(json!({"t":"build","id":id,"born":born,"state":"failed","line":"The board was removed before its program was ready."})),
                Cmd::For(_, _, inner) => woken = Some(*inner),
                Cmd::Firmware(id, _) if !bench.has_part(&id) => pages.send(json!({"t":"build","id":id,"state":"failed","line":"The board was removed before its program was ready."})),
                Cmd::Firmware(id, image) => { pythons.remove(&id); uploads.remove(&id); report(&id, bench.load(&id, image)); pages.send(json!({"t":"booted","id":id})); }
                Cmd::EspStart(id, ticket) => {
                    if let Some(b) = bench.fabric.borrow_mut().lx106(&id) { b.pending_upload = Some(ticket); }
                }
                Cmd::EspFinish(id, kind, ticket, result) => {
                    let pending = bench.fabric.borrow_mut().lx106(&id).and_then(|b| b.pending_upload);
                    if pending.is_some_and(|x| x != ticket) { continue; }
                    let result = if pending.is_none() {
                        Err("The ESP8266 was removed or disabled. Select the board and upload again.".into())
                    } else {
                        result.and_then(|(program, bin)| { bench.load_esp8266(&id, &kind, *program)?; bench.share_esp8266_build(&id, &bin); Ok(()) })
                    };
                    match result {
                        Ok(()) => {
                            pages.send(json!({"t":"booted","id":id,"epoch":epoch}));
                            pages.send(json!({"t":"build","id":id,"state":"done","line":"Loaded ESP8266 firmware on the LX106.","epoch":epoch}));
                        }
                        Err(e) => pages.send(json!({"t":"build","id":id,"state":"failed","line":e,"epoch":epoch})),
                    }
                }
                Cmd::AvrStart(id, ticket) => {
                    if let Some(b) = bench.fabric.borrow_mut().avr(&id) { b.pending_upload = Some(ticket); }
                }
                Cmd::AvrFinish(id, kind, ticket, result) => {
                    let pending = bench.fabric.borrow_mut().avr(&id).and_then(|b| b.pending_upload);
                    if pending.is_some_and(|x| x != ticket) { continue; }
                    let result = if pending.is_none() {
                        Err("The AVR board was removed or disabled. Select the board and upload again.".into())
                    } else {
                        result.and_then(|hex| bench.load_avr_hex(&id, Some(&kind), &hex))
                    };
                    match result {
                        Ok(()) => {
                            pages.send(json!({"t":"booted","id":id,"epoch":epoch}));
                            pages.send(json!({"t":"build","id":id,"state":"done","line":"Loaded AVR firmware natively.","epoch":epoch}));
                        }
                        Err(e) => pages.send(json!({"t":"build","id":id,"state":"failed","line":e,"epoch":epoch})),
                    }
                }
                Cmd::AvrHex(id, hex) => {
                    match bench.load_avr_hex(&id, None, &hex) {
                        Ok(()) => {
                            pages.send(json!({"t":"booted","id":id,"epoch":epoch}));
                            pages.send(json!({"t":"build","id":id,"state":"done","line":"Loaded AVR .hex firmware natively.","epoch":epoch}));
                        }
                        Err(e) => pages.send(json!({"t":"build","id":id,"state":"failed","line":e,"epoch":epoch})),
                    }
                }
                Cmd::Python(id, kind, source) => match python.get(&kind) {
                    Some(Ok(firmware)) => {
                        if pythons.insert(id.clone()) { report(&id, bench.load(&id, firmware.clone())); }
                        uploads.insert(id, Upload::new(&source));
                    }
                    Some(Err(e)) => report(&id, Err(e.clone())),
                    None => report(&id, Err(format!("MicroPython is not available for {kind}."))),
                },
                Cmd::Page(v) => {
                    let id = v["id"].as_str().unwrap_or("").to_string();
                    match v["t"].as_str().unwrap_or("") {
                        "scene" => {
                            report("", serde_json::from_value::<Scene>(v["scene"].clone()).map_err(|e| format!("Scene: {e}")).and_then(|s| bench.set_scene(&s)));
                            // a board that was taken away does not leave its MicroPython to the next one with its name
                            pythons.retain(|id| bench.has_firmware(id));
                            uploads.retain(|id, _| bench.has_firmware(id));
                        }
                        "touch" => bench.touch(&id, &v["value"]),
                        "sense" => bench.sense(&id, &v["value"]),
                        "reset" => report(&id, bench.reset(&id)),
                        "lan" => bench.laptop(&id, &v),
                        "flash" => {
                            let fresh = v["fresh"].as_bool() == Some(true);
                            if fresh { pythons.remove(&id); uploads.remove(&id); }
                            bench.restore_flash_at(&id, &v["data"], v["gen"].as_u64(), fresh);
                            if let Some(born) = v["born"].as_u64() { bench.set_born(&id, born); }
                        }
                        "flush_flash" => {
                            let req = v["request"].as_str().map(String::from);
                            let stale = v.get("epoch").and_then(Value::as_u64).is_some_and(|e| e != epoch);
                            if !stale && v["hold"].as_bool() == Some(true) { held = Some(Instant::now() + Duration::from_secs(30)); }
                            let changes = if stale {
                                for m in farewells.iter().filter(|f| f.0 == v["page"]).flat_map(|f| &f.1) { let mut m = m.clone(); m["epoch"] = v["epoch"].clone(); pages.send(m); }
                                0
                            } else {
                                // boards that left say their last words before the answer
                                for mut m in std::mem::take(&mut bench.news) { m["epoch"] = json!(epoch); pages.send(m); }
                                let all = v["all"].as_bool() == Some(true);
                                if all { for m in &bench.last_words { let mut m = m.clone(); m["epoch"] = json!(epoch); pages.send(m); } }
                                let list = bench.flash_changes(all);
                                let n = list.len();
                                for mut change in list { change["t"] = json!("flash"); change["epoch"] = json!(epoch); pages.send(change); }
                                kept = Instant::now();
                                n
                            };
                            if let Some(request) = req {
                                let mut ack = json!({ "t": "flushed_flash", "request": request, "epoch": epoch, "changes": changes });
                                if stale { ack["stale"] = json!(true); }
                                pages.send(ack);
                            }
                        }
                        "clear" => {
                            // the page that had the bench until now hears its last words first
                            let mut last: Vec<Value> = std::mem::take(&mut bench.news);
                            last.extend(bench.last_words.iter().cloned());
                            last.extend(bench.flash_changes(true).into_iter().map(|mut m| { m["t"] = json!("flash"); m }));
                            for m in &mut last { m["epoch"] = json!(epoch); pages.send(m.clone()); }
                            farewells.retain(|f| f.0 != v["page"] && f.0 != page);
                            if page != v["page"] && !last.is_empty() { farewells.push((page, last)); }
                            if farewells.len() > 32 { farewells.remove(0); }
                            page = v["page"].clone();
                            held = None;
                            bench = empty(); pythons.clear(); uploads.clear(); pictures.clear();
                            (wall, base_ms) = (Instant::now(), 0);
                            measured = (Instant::now(), 0, 1.0);
                            epoch += 1;
                            pages.send(json!({"t":"cleared","epoch":epoch,"page":v["page"]}));
                        }
                        "probe" => bench.fabric.borrow_mut().probe(serde_json::from_value(v["pins"].clone()).unwrap_or_default()),
                        // the page looks into one chip at a time
                        "go" => if held.take().is_some() { (wall, base_ms) = (Instant::now(), bench.now_ms()); },
                        "chip" => watched_chip = id,
                        "step" => if !running && held.is_none() { bench.step_instruction(&id); looked = Instant::now() - Duration::from_secs(1); },
                        "serial" => bench.serial(&id, v["text"].as_str().unwrap_or("").as_bytes()),
                        "mode" => {
                            running = v["running"].as_bool().unwrap_or(running); speed = v["speed"].as_f64().unwrap_or(speed).clamp(0.01, 4.0);
                            (wall, base_ms) = (Instant::now(), bench.now_ms());
                            pages.send(json!({"t":"mode","running":running,"speed":speed}));
                        }
                        _ => {}
                    }
                }
            }
        }
        if held.is_some_and(|t| t <= Instant::now()) { held = None; (wall, base_ms) = (Instant::now(), bench.now_ms()); }
        let now_ms = bench.now_ms();
        let due = base_ms + (wall.elapsed().as_secs_f64() * 1000.0 * speed) as u64;
        if running && held.is_none() && now_ms < due {
            // fall behind rather than freeze the page when the computer cannot keep up
            if due - now_ms > 100 { (wall, base_ms) = (Instant::now(), now_ms); }
            let t = Instant::now();
            while bench.now_ms() < due && t.elapsed() < Duration::from_millis(12) {
                report("", bench.step_ms());
                let now = bench.now_ms();
                uploads.retain(|id, up| {
                    let Some(b) = bench.boards.iter_mut().find(|b| &b.id == id) else { return true };
                    let (send, progress) = up.step(now, &std::mem::take(&mut b.serial));
                    if !send.is_empty() { b.send_serial(&send); }
                    match progress {
                        Progress::Busy => true,
                        Progress::Done => { pages.send(json!({"t":"build","id":id,"state":"done"})); false }
                        Progress::Failed(e) => { pages.send(json!({"t":"build","id":id,"state":"failed","line":e})); false }
                    }
                });
            }
        } else if let Ok(cmd) = rx.recv_timeout(Duration::from_millis(1)) { woken = Some(cmd); }
        if shown.elapsed() >= Duration::from_millis(16) {
            shown = Instant::now();
            if measured.0.elapsed() > Duration::from_millis(500) { let ms = bench.now_ms(); measured = (Instant::now(), ms, (ms - measured.1) as f64 / measured.0.elapsed().as_secs_f64() / 1000.0); }
            for b in &mut bench.boards { if !b.serial.is_empty() { 
                let text = String::from_utf8_lossy(&std::mem::take(&mut b.serial)).into_owned();
                pages.send(json!({"t":"serial","id":b.id,"text":text,"ms":now_ms,"epoch":epoch}));
                for line in text.lines().filter_map(|l| l.split_once("Backtrace:")) { pages.send(json!({"t":"serial","id":b.id,"text":backtrace(b, line.1),"note":true,"epoch":epoch})); }
            } }
            for (id, bytes) in bench.fabric.borrow_mut().take_esp8266_serial() {
                pages.send(json!({"t":"serial","id":id,"text":String::from_utf8_lossy(&bytes),"ms":now_ms,"epoch":epoch}));
            }
            for (id, bytes) in bench.fabric.borrow_mut().take_avr_serial() {
                pages.send(json!({"t":"serial","id":id,"text":String::from_utf8_lossy(&bytes),"ms":now_ms,"epoch":epoch}));
            }
            for mut m in std::mem::take(&mut bench.news) { m["epoch"] = json!(epoch); pages.send(m); }
            // what sketches save on their boards belongs to the project
            if kept.elapsed() > Duration::from_millis(500) {
                kept = Instant::now();
                for mut change in bench.flash_changes(false) { change["t"] = json!("flash"); change["epoch"] = json!(epoch); pages.send(change); }
            }
            let seen = bench.seen();
            if !bench.fabric.borrow().probe_ends.is_empty() { pages.send(json!({"t":"seen","events":seen,"pins":bench.fabric.borrow().probe_ends,"us":bench.now_ms()*1000,"epoch":epoch})); }
            if looked.elapsed() > Duration::from_millis(125) {
                looked = Instant::now();
                let look = bench.boards.iter_mut().find(|b| b.id == watched_chip).map(|b| b.look())
                    .or_else(|| bench.inspect_esp8266(&watched_chip))
                    .or_else(|| bench.inspect_avr(&watched_chip));
                if let Some(mut look) = look { look["t"] = json!("chip"); look["id"] = json!(watched_chip); look["epoch"] = json!(epoch); pages.send(look); }
            }
            let mut s = bench.state();
            // a display that comes back after it was removed is a new one, and sends its picture again
            pictures.retain(|id, _| s["parts"].get(id).is_some());
            for (id, o) in s["parts"].as_object_mut().into_iter().flatten().filter_map(|(id, o)| Some((id, o.as_object_mut()?))) {
                if o.contains_key("frame") && pictures.insert(id.clone(), o["v"].clone()) == Some(o["v"].clone()) { o.remove("frame"); }
            }
            s["rate"] = json!((measured.2 * 100.0).round() / 100.0);
            s["epoch"] = json!(epoch);
            pages.send(s);
        }
    }
}

/// The functions behind the addresses of a crash report: `0x400d1234:0x3ffb2230 ...`.
fn backtrace(b: &crate::world::Board, addresses: &str) -> String {
    let calls = addresses.split_whitespace().filter_map(|w| u32::from_str_radix(w.split(':').next()?.strip_prefix("0x")?, 16).ok());
    calls.map(|a| b.function(a)).filter(|f| !f.is_empty()).map(|f| format!("  in {f}\n")).collect()
}

impl App {
    /// Loads the firmware of other toolchains again when they have built it anew.
    fn reload_changed(&self) {
        for (id, (kind, path, loaded, born)) in self.watched.lock().unwrap().iter_mut() {
            let built = builder::built_at(path);
            // a build writes its files over a second or so
            let settled = built.and_then(|t| t.elapsed().ok()).is_some_and(|e| e > Duration::from_millis(1500));
            if built == *loaded || !settled { continue; }
            *loaded = built;
            if path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("hex")) {
                match std::fs::read_to_string(path) {
                    Ok(hex) => self.command_for(*born, id, Cmd::AvrHex(id.clone(), hex)),
                    Err(e) => self.pages.send(json!({"t":"build","id":id,"born":born,"state":"failed","line":format!("Could not read HEX file: {e}")})),
                }
                continue;
            }
            match builder::load_for(path, kind) {
                Ok(f) => { self.command_for(*born, id, Cmd::Firmware(id.clone(), f)); self.pages.send(json!({"t":"build","id":id,"born":born,"state":"done","line":"Loaded the new build."})); }
                Err(e) => self.pages.send(json!({"t":"build","id":id,"born":born,"state":"failed","line":e})),
            }
        }
    }
    fn command_for(&self, born: Option<u64>, id: &str, c: Cmd) {
        self.command(match born { Some(b) => Cmd::For(b, id.into(), Box::new(c)), None => c });
    }
    fn command(&self, c: Cmd) { let _ = self.cmds.lock().unwrap().send(c); }
    fn collection(&self, folder: &str) -> PathBuf {
        if folder == "examples" { self.assets.join(folder) } else { self.root.join(folder) }
    }
    /// Only this lab's own page may talk to the server: it starts compilers on this computer.
    fn trusted(&self, host: Option<&str>, origin: Option<&str>) -> bool {
        let ours = [format!("127.0.0.1:{}", self.port), format!("localhost:{}", self.port)];
        host.is_some_and(|h| ours.iter().any(|o| o == h)) && origin.is_none_or(|o| ours.iter().any(|h| o == format!("http://{h}")))
    }

    fn connection(self: Arc<Self>, mut s: TcpStream) -> std::io::Result<()> {
        s.set_nodelay(true)?;
        s.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut head = [0u8; 8192];
        let n = loop { let n = s.peek(&mut head)?; if n == 0 { return Ok(()); } if head[..n].windows(4).any(|w| w == b"\r\n\r\n") || n == head.len() { break n; } std::thread::sleep(Duration::from_millis(1)); };
        let text = String::from_utf8_lossy(&head[..n]).into_owned();
        let header = |name: &str| text.lines().skip(1).take_while(|l| !l.is_empty()).find_map(|l| { let (k, v) = l.split_once(':')?; k.eq_ignore_ascii_case(name).then(|| v.trim().to_string()) });
        if header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket")) { self.page(s); return Ok(()); }
        if !self.trusted(header("host").as_deref(), header("origin").as_deref()) { return reply(&mut s, 403, "text/plain", b"This server only answers its own page."); }
        let mut parts = text.split_whitespace();
        let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or("/"));
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let end = text.find("\r\n\r\n").map_or(n, |i| i + 4);
        s.read_exact(&mut vec![0u8; end])?;
        match (method, path) {
            // the user's projects, and the examples that come with the lab
            ("GET", "/api/projects" | "/api/examples") => {
                let _guard = (path == "/api/projects").then(|| self.project_lock.lock().unwrap_or_else(|e| e.into_inner()));
                let mut names: Vec<String> = std::fs::read_dir(self.collection(&path[5..])).into_iter().flatten().flatten().filter(|e| e.path().join("project.json").exists()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
                names.sort();
                if path == "/api/examples" && query.split('&').any(|kv| kv == "meta=1") {
                    let (cores, arduino_cli) = self.installed_cores();
                    let dir = self.collection("examples");
                    let mut examples: Vec<Value> = names.iter().map(|name| {
                        let about = read_example_about(&dir.join(name).join("about.json"));
                        json!({ "name": name, "about": about })
                    }).collect();
                    examples.sort_by(|a, b| {
                        let ord = |v: &Value| v["about"]["order"].as_i64().unwrap_or(i64::MAX);
                        ord(a).cmp(&ord(b)).then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
                    });
                    return reply(&mut s, 200, "application/json", json!({ "examples": examples, "cores": cores, "arduinoCli": arduino_cli }).to_string().as_bytes());
                }
                reply(&mut s, 200, "application/json", json!(names).to_string().as_bytes())
            }
            ("GET", p) if p.starts_with("/api/projects/") || p.starts_with("/api/examples/") => {
                let (folder, name) = p[5..].split_once('/').unwrap_or_default();
                if !builder::safe_name(name) { return reply(&mut s, 400, "text/plain", b"Bad name"); }
                let _guard = (folder == "projects").then(|| self.project_lock.lock().unwrap_or_else(|e| e.into_inner()));
                let path = self.collection(folder).join(name).join("project.json");
                match std::fs::read(&path) {
                    Ok(bytes) => {
                        let version = project_version(&bytes);
                        reply_with_headers(&mut s, 200, "application/json", &bytes, &[("X-Project-Version", &version)])
                    }
                    Err(_) => reply(&mut s, 404, "text/plain", b"Not found"),
                }
            }
            ("DELETE", p) if p.starts_with("/api/projects/") => {
                let name = &p[14..];
                if !builder::safe_name(name) { return reply(&mut s, 400, "text/plain", b"Bad name"); }
                let _guard = self.project_lock.lock().unwrap_or_else(|e| e.into_inner());
                let dir = self.root.join("projects").join(name);
                if !dir.is_dir() { return reply(&mut s, 404, "text/plain", b"Not found"); }
                match std::fs::remove_dir_all(&dir) {
                    Ok(()) => { sync_dir(&self.root.join("projects")); reply(&mut s, 200, "text/plain", b"ok") }
                    Err(e) => reply(&mut s, 500, "text/plain", format!("Could not delete: {e}").as_bytes()),
                }
            }
            ("POST", p) if p.starts_with("/api/firmware/") => {
                let id = &p[14..];
                if !builder::safe_name(id) { return reply(&mut s, 400, "text/plain", b"Bad name"); }
                let len: usize = header("content-length").and_then(|l| l.parse().ok()).unwrap_or(0);
                if len == 0 || len > 16 << 20 { return reply(&mut s, 400, "text/plain", b"Send a .bin or .hex file up to 16 MB."); }
                let born = query.split('&').find_map(|kv| kv.strip_prefix("board=")).and_then(|b| b.parse().ok());
                let mut body = vec![0u8; len];
                s.read_exact(&mut body)?;
                if query.split('&').any(|kv| kv == "avr=1") || body.first() == Some(&b':') {
                    let Ok(text) = String::from_utf8(body) else { return reply(&mut s, 400, "text/plain", b"This is not a valid Intel HEX file."); };
                    if avr::parse_intel_hex(&text, 262_144).is_err() { return reply(&mut s, 400, "text/plain", b"This is not a valid Intel HEX file."); }
                    self.command_for(born, id, Cmd::AvrHex(id.into(), text));
                    return reply(&mut s, 200, "text/plain", b"ok");
                }
                let boot_off = query.split('&').find_map(|kv| kv.strip_prefix("kind="))
                    .and_then(EspKind::from_kind)
                    .map(EspKind::boot_offset);
                let ok = match boot_off {
                    Some(off) => body.get(off) == Some(&0xe9),
                    None => body.get(0x1000) == Some(&0xe9) || body.first() == Some(&0xe9),
                };
                if !ok { return reply(&mut s, 400, "text/plain", b"This is not a full flash image."); }
                self.command_for(born, id, Cmd::Firmware(id.into(), Firmware { flash: body, elf: None }));
                reply(&mut s, 200, "text/plain", b"ok")
            }
            ("GET", p) => match asset(&self.assets.join("web"), if p == "/" { "index.html" } else { &p[1..] }) {
                Ok(path) => file(&mut s, &path),
                Err(code) => reply(&mut s, code, "text/plain", if code == 400 { b"Bad path" } else { b"Not found" }),
            },
            _ => reply(&mut s, 405, "text/plain", b"Not allowed"),
        }
    }

    fn page(self: Arc<Self>, s: TcpStream) {
        #[allow(clippy::result_large_err)]
        let check = |r: &Request, res: Response| -> Result<Response, ErrorResponse> {
            let h = |n: &str| r.headers().get(n).and_then(|v| v.to_str().ok());
            if h("origin").is_some() && self.trusted(h("host"), h("origin")) { Ok(res) } else { let mut e = ErrorResponse::new(None); *e.status_mut() = tungstenite::http::StatusCode::FORBIDDEN; Err(e) }
        };
        let Ok(mut ws) = tungstenite::accept_hdr(s, check) else { return };
        let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(4)));
        let outbox = self.pages.join();
        static NEXT_PAGE: AtomicU64 = AtomicU64::new(1);
        let me = NEXT_PAGE.fetch_add(1, Ordering::Relaxed);
        self.command(Cmd::Joined);
        self.talk(&mut ws, &outbox, me);
        let mut owner = self.owner.lock().unwrap();
        if owner.as_ref().is_some_and(|o| o.0 == me) { *owner = None; self.command(Cmd::Page(json!({"t":"go"}))); }
    }

    fn talk(self: &Arc<Self>, ws: &mut tungstenite::WebSocket<TcpStream>, outbox: &Mutex<Outbox>, me: u64) {
        let next = || outbox.lock().unwrap().ready.pop_front();
        // the name that a page gives itself stays the same when its connection breaks
        let mut name = format!("#{me}");
        loop {
            while let Some(m) = next() { if ws.send(Message::Text(m)).is_err() { return; } }
            match ws.read() {
                Ok(Message::Text(t)) => if let Ok(v) = serde_json::from_str::<Value>(&t) {
                    match v["t"].as_str() {
                        Some("ack") => outbox.lock().unwrap().acknowledged(),
                        Some("hello") => {
                            if let Some(n) = v["page"].as_str().filter(|n| !n.is_empty() && n.len() <= 64) { name = n.into(); }
                            let mut owner = self.owner.lock().unwrap();
                            if let Some(o) = owner.as_mut().filter(|o| o.1 == name) { o.0 = me; }
                            let of = owner.as_ref().map(|o| o.1.clone());
                            outbox.lock().unwrap().push(&json!({"t":"hello","owner":of}));
                        }
                        _ => self.clone().from_page(v, me, &name),
                    }
                },
                Ok(Message::Close(_)) => return,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return,
            }
        }
    }

    fn from_page(self: Arc<Self>, mut v: Value, me: u64, name: &str) {
        // Kept until the message is on its way, so that no message of another page overtakes a change of owner.
        let app = self.clone();
        let mut owner = app.owner.lock().unwrap();
        let theirs = owner.as_ref().is_some_and(|o| o.0 != me);
        match v["t"].as_str() {
            Some("save" | "rename" | "libraries" | "core") => drop(owner),
            Some("clear") => { *owner = Some((me, name.into())); v["page"] = json!(name); }
            // it only asks, and gets the last words of the bench it had
            Some("flush_flash") => { v["page"] = json!(name); if theirs { v["hold"] = json!(false); } }
            _ if theirs => return,
            _ => {}
        }
        match v["t"].as_str() {
            Some("save") => self.save_project(&v),
            Some("rename") => self.rename_project(&v),
            Some("build") => {
                static NEXT_UPLOAD: AtomicU64 = AtomicU64::new(1);
                let ticket = NEXT_UPLOAD.fetch_add(1, Ordering::Relaxed);
                let generation = *self.build_generation.lock().unwrap();
                if v.get("esp8266").is_some() {
                    self.command(Cmd::EspStart(v["id"].as_str().unwrap_or("").to_owned(), ticket));
                } else if v.get("avr").is_some() {
                    self.command(Cmd::AvrStart(v["id"].as_str().unwrap_or("").to_owned(), ticket));
                }
                std::thread::spawn(move || self.build(&v, generation, ticket));
            }
            Some("libraries") => { std::thread::spawn(move || self.libraries(&v)); }
            Some("core") => { std::thread::spawn(move || self.core(v["install"].as_str().unwrap_or(""))); }
            Some("scene") => {
                // files are only watched for boards that are still there
                let parts = v["scene"]["parts"].as_array();
                self.watched.lock().unwrap().retain(|id, (kind, ..)| parts.is_some_and(|p| p.iter().any(|p| p["id"].as_str() == Some(id) && p["kind"].as_str() == Some(kind))));
                self.command(Cmd::Page(v));
            }
            Some("clear") => {
                let mut generation = self.build_generation.lock().unwrap();
                *generation += 1;
                self.watched.lock().unwrap().clear();
                self.command(Cmd::Page(v));
            }
            _ => self.command(Cmd::Page(v)),
        }
    }
}

impl App {
    fn send_saved(&self, req: Option<&str>, project: &str, rev: Option<u64>, ok: bool, version: Option<&str>, conflict: bool, deleted: bool, error: Option<&str>) {
        let Some(id) = req else { return };
        let mut msg = json!({"t":"saved","request":id,"project":project,"ok":ok});
        if let Some(r) = rev { msg["rev"] = json!(r); }
        if let Some(ver) = version { msg[if ok { "version" } else { "diskVersion" }] = json!(ver); }
        if conflict { msg["conflict"] = json!(true); }
        if deleted { msg["deleted"] = json!(true); }
        if let Some(e) = error { msg["error"] = json!(e); }
        self.pages.send(msg);
    }

    fn save_project(&self, v: &Value) {
        let name = v["project"].as_str().unwrap_or("");
        let req = v["request"].as_str();
        let rev = v["rev"].as_u64();
        let base = v["baseVersion"].as_str();
        if !builder::safe_name(name) {
            self.send_saved(req, name, rev, false, None, false, false, Some("Bad project name."));
            self.pages.send(json!({"t":"error","text":"Bad project name."}));
            return;
        }
        let on_disk = || std::fs::read(self.root.join("projects").join(name).join("project.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        let checked = valid_project_data(&v["data"]).or_else(|reason| match on_disk() {
            Some(disk) => valid_project_data(&without_old_faults(&v["data"], &disk)),
            None => Err(reason),
        });
        if let Err(reason) = checked {
            let err = format!("Invalid project data: {reason}");
            self.send_saved(req, name, rev, false, None, false, false, Some(&err));
            self.pages.send(json!({"t":"error","text":format!("Could not save: {err}")}));
            return;
        }
        let bytes = match serde_json::to_vec_pretty(&v["data"]) {
            Ok(b) => b,
            Err(e) => {
                let err = format!("Could not save: {e}");
                self.send_saved(req, name, rev, false, None, false, false, Some(&err));
                self.pages.send(json!({"t":"error","text":err}));
                return;
            }
        };
        let _guard = self.project_lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.root.join("projects").join(name);
        let target = dir.join("project.json");
        let (cur_bytes, cur_version) = match std::fs::read(&target) {
            Ok(b) => { let ver = project_version(&b); (Some(b), ver) }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (None, "absent".to_string()),
            Err(e) => {
                let err = format!("Could not save: {e}");
                self.send_saved(req, name, rev, false, None, false, false, Some(&err));
                self.pages.send(json!({"t":"error","text":err}));
                return;
            }
        };
        let same_payload = cur_bytes.as_deref().is_some_and(|c| c == bytes.as_slice() || serde_json::from_slice::<Value>(c).ok().as_ref() == Some(&v["data"]));
        if let Some(expected) = base {
            if expected != cur_version {
                if same_payload {
                    self.send_saved(req, name, rev, true, Some(&cur_version), false, false, None);
                    return;
                }
                let deleted = cur_version == "absent";
                let err = if deleted { "Project was removed on disk." } else { "Project changed on disk." };
                self.send_saved(req, name, rev, false, Some(&cur_version), true, deleted, Some(err));
                return;
            }
        }
        if same_payload {
            self.send_saved(req, name, rev, true, Some(&cur_version), false, false, None);
            return;
        }
        match write_project_atomic(&dir, &bytes) {
            Ok(()) => {
                let ver = project_version(&bytes);
                self.send_saved(req, name, rev, true, Some(&ver), false, false, None);
            }
            Err(e) => {
                let err = format!("Could not save: {e}");
                self.send_saved(req, name, rev, false, Some(&cur_version), false, false, Some(&err));
                self.pages.send(json!({"t":"error","text":err}));
            }
        }
    }

    fn rename_project(&self, v: &Value) {
        let (from, to) = (v["project"].as_str().unwrap_or(""), v["to"].as_str().unwrap_or(""));
        let req = v["request"].as_str();
        let send_err = |text: String| {
            let mut msg = json!({"t":"error","op":"rename","from":from,"to":to,"text":text});
            if let Some(id) = req { msg["request"] = json!(id); }
            self.pages.send(msg);
        };
        if !builder::safe_name(from) || !builder::safe_name(to) {
            send_err("Bad project name.".into());
            return;
        }
        let _guard = self.project_lock.lock().unwrap_or_else(|e| e.into_inner());
        let folder = self.root.join("projects");
        let r = if from == to {
            if folder.join(from).is_dir() { Ok(()) } else { Err(format!("Project {from} was not found.")) }
        } else if !folder.join(from).is_dir() {
            Err(format!("Project {from} was not found."))
        } else if folder.join(to).exists() {
            Err(format!("There is already a project called {to}."))
        } else {
            std::fs::rename(folder.join(from), folder.join(to)).map_err(|e| format!("Could not rename: {e}")).inspect(|_| sync_dir(&folder))
        };
        match r {
            Ok(()) => {
                let mut msg = json!({"t":"renamed","from":from,"to":to});
                if let Some(id) = req { msg["request"] = json!(id); }
                self.pages.send(msg);
            }
            Err(e) => send_err(e),
        }
    }

    /// Makes what is in a board's editor run on the board.
    fn build(&self, v: &Value, generation: u64, ticket: u64) {
        let id = v["id"].as_str().unwrap_or("").to_string();
        let source = v["source"].as_str().unwrap_or("");
        let lang = v["lang"].as_str().unwrap_or("arduino");
        let born = v["born"].as_u64();
        let say = |state: &str, line: &str| self.pages.send(json!({"t":"build","id":id,"born":born,"state":state,"line":line}));
        let esp_kind = v.get("esp").and_then(Value::as_str).filter(|k| EspKind::from_kind(k).is_some()).unwrap_or("esp32").to_string();
        {
            let current = self.build_generation.lock().unwrap();
            if generation != *current { return; }
            self.watched.lock().unwrap().remove(&id);
            say("started", "");
            if v.get("esp8266").is_some() && (lang != "arduino" || v.get("avr").is_some()) {
                return say("failed", "Choose an Arduino sketch for the ESP8266.");
            }
            // The board says itself when it has the MicroPython program.
            if lang == "python" { return self.command_for(born, &id, Cmd::Python(id.clone(), esp_kind, source.into())); }
        }
        if let Some(raw) = v.get("esp8266") {
            let kind = raw.as_str().unwrap_or("");
            let result = builder::esp8266_image(&self.root, kind, source)
                .and_then(|(elf, bin)| Ok((Box::new(crate::esp8266::Program::parse_with_bin(&elf, Some(&bin))?), bin)));
            let current = self.build_generation.lock().unwrap();
            if generation == *current {
                self.command_for(born, &id, Cmd::EspFinish(id.clone(), kind.to_string(), ticket, result));
            }
            return;
        }
        if let Some(kind) = v["avr"].as_str() {
            let file = (lang == "file").then(|| PathBuf::from(source.trim().trim_matches('"')));
            let result = if let Some(path) = &file {
                std::fs::read_to_string(path).map_err(|e| format!("Could not read HEX file: {e}"))
            } else {
                builder::avr(&self.root, kind, source)
            };
            let current = self.build_generation.lock().unwrap();
            if generation == *current {
                if let (Ok(_), Some(path)) = (&result, file) {
                    let built = builder::built_at(&path);
                    self.watched.lock().unwrap().insert(id.clone(), (kind.to_string(), path, built, born));
                }
                self.command_for(born, &id, Cmd::AvrFinish(id.clone(), kind.to_string(), ticket, result));
            }
            return;
        }
        let file = (lang == "file").then(|| PathBuf::from(source.trim().trim_matches('"')));
        let firmware = if let Some(path) = &file {
            builder::load_for(path, &esp_kind)
        } else {
            builder::arduino_for(&self.root, &esp_kind, source, &mut |line| {
                let current = self.build_generation.lock().unwrap();
                if generation == *current { self.pages.send(json!({"t":"build","id":id,"born":born,"line":line})); }
            })
        };
        let current = self.build_generation.lock().unwrap();
        if generation != *current { return; }
        match firmware {
            Ok(f) => {
                if let Some(path) = file {
                    let built = builder::built_at(&path);
                    self.watched.lock().unwrap().insert(id.clone(), (esp_kind, path, built, born));
                }
                self.command_for(born, &id, Cmd::Firmware(id.clone(), f));
                say("done", "");
            }
            Err(e) => say("failed", &e),
        }
    }

    /// Installed Arduino cores from arduino-cli, cached briefly so opening the chooser stays snappy.
    fn installed_cores(&self) -> (Vec<String>, bool) {
        if let Some((at, cores, has_cli)) = self.cores_cache.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if at.elapsed() < Duration::from_secs(15) {
                return (cores.clone(), *has_cli);
            }
        }
        let Some(cli) = builder::arduino_cli() else {
            *self.cores_cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), Vec::new(), false));
            return (Vec::new(), false);
        };
        let mut cores = Vec::new();
        let has_cli = std::process::Command::new(cli)
            .args(["core", "list", "--format", "json"])
            .env("ARDUINO_DIRECTORIES_USER", self.root.join("arduino"))
            .stdin(std::process::Stdio::null())
            .output()
            .ok()
            .is_some_and(|out| {
                if !out.status.success() { return false; }
                cores = parse_installed_cores(&out.stdout);
                true
            });
        *self.cores_cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), cores.clone(), has_cli));
        (cores, has_cli)
    }

    /// Installs an Arduino core because the user asked for it. One at a time.
    fn core(&self, id: &str) {
        static BUSY: AtomicBool = AtomicBool::new(false);
        if BUSY.swap(true, Ordering::AcqRel) { return self.pages.send(json!({"t":"core","id":id,"done":true,"error":"Another core is being installed. Wait for it."})); }
        let result = builder::install_core(id, |line| self.pages.send(json!({"t":"core","id":id,"line":line})));
        *self.cores_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
        BUSY.store(false, Ordering::Release);
        self.pages.send(json!({"t":"core","id":id,"done":true,"error":result.err()}));
    }

    /// The Arduino library list: what is installed, what the index has, and adding one.
    fn libraries(&self, v: &Value) {
        let mut answer = json!({"t":"libraries"});
        if let Some(name) = v["install"].as_str() { if let Err(e) = builder::install(&self.root, name) { answer["error"] = json!(e); } }
        if let Some(text) = v["search"].as_str() { match builder::search(&self.root, text) { Ok(found) => answer["found"] = found, Err(e) => answer["error"] = json!(e) } }
        answer["installed"] = json!(builder::installed(&self.root.join("arduino/libraries")));
        self.pages.send(answer);
    }
}

fn read_example_about(path: &Path) -> Value {
    let Ok(bytes) = std::fs::read(path) else { return Value::Null };
    let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else { return Value::Null };
    let Some(obj) = raw.as_object() else { return Value::Null };
    let text = |k: &str| obj.get(k).and_then(Value::as_str).map(String::from);
    let needs: Vec<String> = obj.get("needs").and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let mut out = serde_json::Map::new();
    if let Some(t) = text("title") { out.insert("title".into(), json!(t)); }
    if let Some(g) = text("goal") { out.insert("goal".into(), json!(g)); }
    out.insert("needs".into(), json!(needs));
    if let Some(tr) = text("try") { out.insert("try".into(), json!(tr)); }
    if let Some(l) = text("look") { out.insert("look".into(), json!(l)); }
    if let Some(ord) = obj.get("order").and_then(Value::as_i64) { out.insert("order".into(), json!(ord)); }
    Value::Object(out)
}

fn parse_installed_cores(stdout: &[u8]) -> Vec<String> {
    let Ok(val) = serde_json::from_slice::<Value>(stdout) else { return Vec::new() };
    let rows = val.get("platforms").and_then(Value::as_array).or_else(|| val.as_array());
    let mut ids: Vec<String> = rows.into_iter().flatten().filter_map(|p| {
        let installed = p.get("installed_version").or_else(|| p.get("installed")).and_then(Value::as_str).unwrap_or("");
        if installed.is_empty() { return None; }
        p.get("id").and_then(Value::as_str).map(String::from)
    }).collect();
    ids.sort();
    ids.dedup();
    ids
}

/// `data` without the saved data that was unusable before and is unchanged. One such board does not
/// keep the rest of its project from being saved.
fn without_old_faults(data: &Value, disk: &Value) -> Value {
    let mut rest = data.clone();
    if let Some(flash) = rest.get_mut("flash").and_then(Value::as_object_mut) {
        flash.retain(|id, entry| disk["flash"].get(id) != Some(entry) || crate::bench::persistent::validate_project_flash(&json!({ id: entry })).is_ok());
    }
    rest
}

fn valid_project_data(data: &Value) -> Result<(), String> {
    let obj = data.as_object().ok_or_else(|| "project must be an object.".to_string())?;
    let scene = obj.get("scene").and_then(Value::as_object).ok_or_else(|| "missing scene object.".to_string())?;
    if !scene.get("parts").is_some_and(Value::is_array) { return Err("scene.parts must be an array.".into()); }
    if !scene.get("wires").is_some_and(Value::is_array) { return Err("scene.wires must be an array.".into()); }
    if !obj.get("code").is_none_or(Value::is_object) { return Err("code must be an object.".into()); }
    if !obj.get("probes").is_none_or(|p| p.is_null() || p.is_array()) { return Err("probes must be an array or null.".into()); }
    if !obj.get("guide").is_none_or(|g| g.is_null() || g.is_object()) { return Err("guide must be an object or null.".into()); }
    if let Some(flash) = obj.get("flash") {
        crate::bench::persistent::validate_project_flash(flash)?;
    }
    let mut kinds = HashMap::new();
    for part in scene["parts"].as_array().into_iter().flatten() {
        let id = part["id"].as_str().filter(|id| !id.is_empty()).ok_or("Every part needs an id.")?;
        if kinds.insert(id, part["kind"].as_str().unwrap_or("")).is_some() { return Err(format!("Two parts have the id '{id}'.")); }
    }
    for id in obj.get("flash").and_then(Value::as_object).into_iter().flatten().map(|(id, _)| id) {
        if !kinds.contains_key(id.as_str()) { return Err(format!("Saved data for '{id}' belongs to no part.")); }
    }
    Ok(())
}

fn write_project_atomic(dir: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    std::fs::create_dir_all(dir)?;
    let target = dir.join("project.json");
    let tmp = dir.join(format!(".project.json.{}.{}.tmp", std::process::id(), NEXT_TMP.fetch_add(1, Ordering::Relaxed)));
    let write_result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return write_result;
    }
    sync_dir(dir);
    Ok(())
}

fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(folder) = std::fs::File::open(dir) {
        let _ = folder.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

fn project_version(bytes: &[u8]) -> String {
    format!("{}:{}", bytes.len(), sha256_hex(bytes))
}

fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 { w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]); }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1); d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h = [
            h[0].wrapping_add(a), h[1].wrapping_add(b), h[2].wrapping_add(c), h[3].wrapping_add(d),
            h[4].wrapping_add(e), h[5].wrapping_add(f), h[6].wrapping_add(g), h[7].wrapping_add(hh),
        ];
    }
    let mut out = String::with_capacity(64);
    for word in h { out.push_str(&format!("{word:08x}")); }
    out
}

/// The file that `name` means inside `root`, or the HTTP status that says why there is none.
/// Only plain names are taken, and links must stay inside too.
fn asset(root: &Path, name: &str) -> Result<PathBuf, u16> {
    let plain = !name.is_empty() && !name.contains(['\\', ':', '\0']) && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && Path::new(name).components().all(|c| matches!(c, std::path::Component::Normal(_)));
    if !plain { return Err(400); }
    let root = root.canonicalize().map_err(|_| 404u16)?;
    let path = root.join(name).canonicalize().map_err(|_| 404u16)?;
    if path.starts_with(&root) && path.is_file() { Ok(path) } else { Err(404) }
}

fn file(s: &mut TcpStream, path: &Path) -> std::io::Result<()> {
    let kind = match path.extension().and_then(|e| e.to_str()).unwrap_or("") { "txt" => "text/plain; charset=utf-8", "html" => "text/html; charset=utf-8", "js" | "mjs" => "text/javascript", "css" => "text/css", "json" => "application/json", "wasm" => "application/wasm", "glb" => "model/gltf-binary", "woff2" => "font/woff2", "svg" => "image/svg+xml", "ttf" => "font/ttf", _ => "application/octet-stream" };
    match std::fs::read(path) { Ok(b) => reply(s, 200, kind, &b), Err(_) => reply(s, 404, "text/plain", b"Not found") }
}
fn reply(s: &mut TcpStream, code: u16, kind: &str, body: &[u8]) -> std::io::Result<()> {
    reply_with_headers(s, code, kind, body, &[])
}
fn reply_with_headers(s: &mut TcpStream, code: u16, kind: &str, body: &[u8], extra: &[(&str, &str)]) -> std::io::Result<()> {
    write!(s, "HTTP/1.1 {code} \r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\n", body.len())?;
    for (k, v) in extra { write!(s, "{k}: {v}\r\n")?; }
    write!(s, "Connection: close\r\n\r\n")?;
    s.write_all(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn drain(o: &mut Outbox) -> Vec<Value> { o.ready.drain(..).map(|s| serde_json::from_str(&s).unwrap()).collect() }
    fn state(ms: u64, part: Value) -> Value { json!({"t":"state","ms":ms,"epoch":0,"parts":{"tft":part}}) }

    #[test]
    fn a_slow_page_gets_the_newest_state_and_loses_no_text_edges_or_pictures() {
        let mut o = Outbox::default();
        o.push(&state(0, json!({"v":0})));
        o.acknowledged();
        assert_eq!(drain(&mut o).len(), 1);
        for i in 1..=100u64 {
            o.push(&json!({"t":"seen","events":[[0, i, 3.3]],"pins":["b.2"],"us":i,"epoch":0}));
            o.push(&state(i, if i == 50 { json!({"v":i,"frame":"picture"}) } else { json!({"v":i}) }));
            o.push(&json!({"t":"serial","id":"b","text":i.to_string()}));
        }
        let first = drain(&mut o);
        assert_eq!(first.iter().filter(|m| m["t"] == "state").count(), Outbox::AHEAD);
        assert_eq!(first.iter().filter(|m| m["t"] == "serial").count(), 100);
        o.acknowledged();
        let next = drain(&mut o);
        let shown = next.iter().find(|m| m["t"] == "state").unwrap();
        assert_eq!((&shown["ms"], &shown["parts"]["tft"]["frame"]), (&json!(100), &json!("picture")));
        let edges: usize = first.iter().chain(&next).filter(|m| m["t"] == "seen").map(|m| m["events"].as_array().unwrap().len()).sum();
        assert_eq!(edges, 100);
        assert!(o.state.is_none() && o.seen.is_none());
    }

    #[test]
    fn clearing_drops_updates_of_the_old_bench_and_silent_clients_get_everything() {
        let mut o = Outbox::default();
        for i in 0..5 { o.push(&state(i, json!({}))); }
        assert_eq!(drain(&mut o).len(), 5);
        o.acknowledged();
        o.push(&state(9, json!({})));
        assert!(drain(&mut o).is_empty() && o.state.is_some());
        o.push(&json!({"t":"cleared","epoch":1}));
        assert!(o.state.is_none());
        assert_eq!(drain(&mut o)[0]["t"], "cleared");
    }

    #[test]
    fn a_flood_on_one_probe_leaves_a_quiet_probe_its_only_edge() {
        let mut o = Outbox { acknowledges: true, unshown: Outbox::AHEAD, ..Default::default() };
        let seen = |events: Vec<Value>| json!({"t":"seen","events":events,"pins":["b.3V3","b.2"],"us":0,"epoch":0});
        o.push(&seen(vec![json!([0, 0, 3.3])]));
        for k in 0..21 { o.push(&seen((0..20_000).map(|i| json!([1, k * 20_000 + i, i % 2])).collect())); }
        let edges = o.seen.as_ref().unwrap()["events"].as_array().unwrap();
        assert_eq!(edges[0], json!([0, 0, 3.3]));
        assert_eq!(edges.last().unwrap()[1], json!(419_999));
        assert!(edges.len() < Outbox::EDGES);
        assert!(edges[1..].windows(2).all(|w| w[0][1].as_u64() < w[1][1].as_u64()));
    }

    #[test]
    fn a_picture_does_not_move_to_another_kind_of_display() {
        let mut o = Outbox { acknowledges: true, unshown: Outbox::AHEAD, ..Default::default() };
        o.push(&state(1, json!({"v":1,"frame":"picture"})));
        o.push(&state(2, json!({"v":1,"text":["hello"]})));
        assert!(o.state.unwrap()["parts"]["tft"].get("frame").is_none());
    }

    #[test]
    fn only_files_inside_the_web_folder_are_served() {
        let dir = std::env::temp_dir().join(format!("bench-asset-{}", std::process::id()));
        let web = dir.join("web");
        std::fs::create_dir_all(web.join("parts")).unwrap();
        for f in ["secret.txt", "web/index.html", "web/parts/a.js"] { std::fs::write(dir.join(f), "x").unwrap(); }
        for ok in ["index.html", "parts/a.js"] { assert!(asset(&web, ok).is_ok(), "{ok}"); }
        let secret = dir.join("secret.txt").display().to_string();
        for bad in ["", "/etc/passwd", secret.as_str(), "../secret.txt", "parts/../../secret.txt", "./index.html", "parts//a.js", "parts\\a.js", "C:/x", "a\0b"] { assert_eq!(asset(&web, bad), Err(400), "{bad}"); }
        for none in ["parts", "nothing.js", "index.html/x"] { assert_eq!(asset(&web, none), Err(404), "{none}"); }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("secret.txt"), web.join("link.txt")).unwrap();
            assert_eq!(asset(&web, "link.txt"), Err(404));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn projects_with_twin_parts_or_ownerless_data_are_not_saved() {
        let data = |parts: Value, flash: Value| json!({ "scene": { "parts": parts, "wires": [] }, "code": {}, "flash": flash });
        assert!(valid_project_data(&data(json!([{ "id": "a", "kind": "from-the-future" }]), json!({ "a": { "1": "AAAA" } }))).is_ok());
        assert!(valid_project_data(&data(json!([{ "id": "a", "kind": "led" }, { "id": "a", "kind": "led" }]), json!({}))).unwrap_err().contains("Two parts"));
        assert!(valid_project_data(&data(json!([{ "kind": "led" }]), json!({}))).is_err());
        // Bad data that the project had before stays and does not stop a save. New bad data does.
        let parts = json!([{ "id": "a", "kind": "uno" }, { "id": "b", "kind": "uno" }]);
        let bad = json!({ "kind": "uno", "eeprom": "A".repeat(1400) });
        let old = data(parts.clone(), json!({ "a": bad }));
        let new = data(parts.clone(), json!({ "a": bad, "b": { "kind": "uno", "eeprom": "AQ==" } }));
        assert!(valid_project_data(&new).is_err() && valid_project_data(&without_old_faults(&new, &old)).is_ok());
        assert!(valid_project_data(&without_old_faults(&data(parts, json!({ "a": bad, "b": bad })), &old)).is_err());
        assert!(valid_project_data(&data(json!([]), json!({ "gone": { "1": "AAAA" } }))).unwrap_err().contains("belongs to no part"));
    }
}
