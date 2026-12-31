//! Phase 1 verification harness for ESP32-S3 and ESP32-C3 in the engine.
//!
//! Compiles real unmodified Arduino-ESP32 3.3.5 sketches with `arduino-cli` into isolated
//! `--build-path` folders under `.cache/complete/chips/` (leaving shared caches untouched)
//! and executes them on the engine cores, plus MicroPython 1.29.0 from `roms/`.
use esp_periph::i2c::I2cDevice;
use esp_soc::board::{BoardModel, Pads, SpiPins};
use esp_soc::nat::{HostFwdSpec, Nat, StdTransport};
use esp_soc::wifi::{ApConfig, PeerFrame, TxEnd};
use esp_soc::{SocBus, Stop};
use lab::builder::{self, Firmware};
use lab::python::{Progress, Upload};
use lab::world::airtime_us;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::sync::Mutex;
use std::time::Instant;

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const S3_FQBN: &str = "esp32:esp32:esp32s3:FlashMode=qio,FlashSize=8M,PartitionScheme=default_8MB,PSRAM=opi,CDCOnBoot=default";
const C3_FQBN: &str = "esp32:esp32:esp32c3:FlashSize=4M,CDCOnBoot=cdc";
const CLASSIC_FQBN: &str = "esp32:esp32:esp32";

static COMPILE_LOCK: Mutex<()> = Mutex::new(());

fn read(p: &str) -> Vec<u8> {
    std::fs::read(format!("{ROOT}/{p}")).unwrap_or_else(|e| panic!("{p}: {e}"))
}

fn chip_dir(tag: &str) -> PathBuf {
    Path::new(ROOT).join(".cache/complete/chips").join(tag)
}

fn hash_str(fqbn: &str, source: &str) -> String {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in fqbn.bytes().chain([0]).chain(source.bytes()) {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    let mut h2 = 0x9e37_79b9_7f4a_7c15u64;
    for b in source.bytes().rev().chain([0]).chain(fqbn.bytes()) {
        h2 = (h2 ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}{h2:016x}")
}

fn compile_for(tag: &str, fqbn: &str, source: &str) -> Firmware {
    let _g = COMPILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let images = chip_dir("images");
    let _ = std::fs::create_dir_all(&images);
    let key = hash_str(fqbn, source);
    let bin = images.join(format!("{tag}-{key}.bin"));
    let elf = images.join(format!("{tag}-{key}.elf"));
    if let (Ok(flash), Ok(elf_bytes)) = (std::fs::read(&bin), std::fs::read(&elf)) {
        return Firmware { flash, elf: Some(elf_bytes) };
    }
    let base = chip_dir(tag);
    let sketch = base.join("sketch");
    let out = base.join("out");
    std::fs::create_dir_all(&sketch).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(sketch.join("sketch.ino"), source).unwrap();
    let cli = builder::arduino_cli().expect("arduino-cli not found");
    let user_dir = Path::new(ROOT).join("arduino");
    let output = Command::new(cli)
        .args(["compile", "--no-color", "-j", "2", "-b", fqbn, "--build-path"])
        .arg(&out)
        .arg(&sketch)
        .env("ARDUINO_DIRECTORIES_USER", &user_dir)
        .stdin(Stdio::null())
        .output()
        .expect("failed to run arduino-cli");
    if !output.status.success() {
        panic!(
            "compile failed for {tag} ({fqbn}):\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    std::fs::copy(out.join("sketch.ino.merged.bin"), &bin).unwrap();
    std::fs::copy(out.join("sketch.ino.elf"), &elf).unwrap();
    Firmware {
        flash: std::fs::read(&bin).unwrap(),
        elf: Some(std::fs::read(&elf).unwrap()),
    }
}

fn flash_image(size: usize, files: &[(usize, Vec<u8>)]) -> Vec<u8> {
    let mut chip = vec![0xff; size];
    for (at, bytes) in files {
        chip[*at..*at + bytes.len()].copy_from_slice(bytes);
    }
    chip
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChipKind {
    Classic,
    S3,
    C3,
}

impl ChipKind {
    fn hz(self) -> u64 {
        match self {
            ChipKind::Classic | ChipKind::S3 => 240_000_000,
            ChipKind::C3 => 160_000_000,
        }
    }
    fn fqbn(self) -> &'static str {
        match self {
            ChipKind::Classic => CLASSIC_FQBN,
            ChipKind::S3 => S3_FQBN,
            ChipKind::C3 => C3_FQBN,
        }
    }
    fn tag(self) -> &'static str {
        match self {
            ChipKind::Classic => "classic",
            ChipKind::S3 => "s3",
            ChipKind::C3 => "c3",
        }
    }
    fn rom(self) -> &'static str {
        match self {
            ChipKind::Classic => "roms/esp32_rev300_rom.elf",
            ChipKind::S3 => "roms/esp32s3_rev0_rom.elf",
            ChipKind::C3 => "roms/esp32c3_rev3_rom.elf",
        }
    }
    fn flash_size(self) -> usize {
        match self {
            ChipKind::Classic | ChipKind::C3 => 4 << 20,
            ChipKind::S3 => 8 << 20,
        }
    }
}

#[derive(Default)]
struct ProbeState {
    pads_calls: u64,
    last_pads: Pads,
    gpio_edges: Vec<(u64, u8, bool)>,
    analog_pending: Vec<(u8, f32)>,
    rmt_frames: Vec<(u8, Vec<bool>)>,
    spi_calls: Vec<(u8, SpiPins, Vec<u8>, usize)>,
    i2c_regs: HashMap<(u8, u8), Vec<u8>>,
    i2c_writes: Vec<(u8, u8, Vec<u8>)>,
    uart_tx: Vec<(u64, u64, u8)>,
    resets: u32,
}

struct MockI2c {
    pins: (u8, u8),
    addr: u8,
    state: Rc<RefCell<ProbeState>>,
    buf: Vec<u8>,
    ptr: usize,
    first: bool,
    cur: Vec<u8>,
}

impl I2cDevice for MockI2c {
    fn pins(&self) -> Option<(u8, u8)> {
        Some(self.pins)
    }
    fn start(&mut self, read: bool) -> bool {
        if !read {
            self.first = true;
            self.cur.clear();
        }
        true
    }
    fn write(&mut self, b: u8) -> bool {
        self.cur.push(b);
        if self.first {
            self.ptr = usize::from(b);
            self.first = false;
        } else {
            let mut st = self.state.borrow_mut();
            let reg = st.i2c_regs.entry(self.pins).or_insert_with(|| self.buf.clone());
            if self.ptr < reg.len() {
                reg[self.ptr] = b;
            }
            self.ptr = self.ptr.wrapping_add(1) % 256;
        }
        true
    }
    fn read(&mut self) -> u8 {
        let st = self.state.borrow();
        let reg = st.i2c_regs.get(&self.pins).unwrap_or(&self.buf);
        let v = reg.get(self.ptr).copied().unwrap_or(0xff);
        self.ptr = self.ptr.wrapping_add(1) % 256;
        v
    }
    fn stop(&mut self) {
        if !self.cur.is_empty() {
            let bytes = std::mem::take(&mut self.cur);
            self.state.borrow_mut().i2c_writes.push((self.pins.0, self.addr, bytes));
        }
    }
}

struct ProbeBoard {
    state: Rc<RefCell<ProbeState>>,
    i2c_list: Vec<(u8, u8, (u8, u8), Vec<u8>)>,
}

impl BoardModel for ProbeBoard {
    fn name(&self) -> &'static str {
        "probe"
    }
    fn uses_pads(&self) -> bool {
        true
    }
    fn uses_uart_pins(&self) -> bool {
        true
    }
    fn uses_spi_pins(&self) -> bool {
        true
    }
    fn pads_at(&mut self, _cycle: u64, pads: &Pads) {
        let mut st = self.state.borrow_mut();
        st.pads_calls += 1;
        st.last_pads = *pads;
    }
    fn gpio_output_at(&mut self, cycle: u64, changes: &[(u8, bool)], _en: u64, _out: u64) {
        let mut st = self.state.borrow_mut();
        for &(pin, level) in changes {
            st.gpio_edges.push((cycle, pin, level));
        }
    }
    fn take_analog(&mut self) -> Vec<(u8, f32)> {
        std::mem::take(&mut self.state.borrow_mut().analog_pending)
    }
    fn rmt_frame(&mut self, pin: u8, bits: &[bool]) {
        self.state.borrow_mut().rmt_frames.push((pin, bits.to_vec()));
    }
    fn i2c_devices(&mut self) -> Vec<(u8, u8, Box<dyn I2cDevice>)> {
        self.i2c_list
            .iter()
            .map(|(bus, addr, pins, init)| {
                self.state.borrow_mut().i2c_regs.entry(*pins).or_insert_with(|| init.clone());
                (
                    *bus,
                    *addr,
                    Box::new(MockI2c {
                        pins: *pins,
                        addr: *addr,
                        state: self.state.clone(),
                        buf: init.clone(),
                        ptr: 0,
                        first: true,
                        cur: Vec::new(),
                    }) as Box<dyn I2cDevice>,
                )
            })
            .collect()
    }
    fn spi_transfer_pins(&mut self, host: u8, pins: SpiPins, tx: &[u8], rx_len: usize) -> Vec<u8> {
        self.state.borrow_mut().spi_calls.push((host, pins, tx.to_vec(), rx_len));
        // Echo bitwise-inverted TX bytes (and 0xa5 if rx_len > tx.len()).
        (0..rx_len).map(|i| tx.get(i).map_or(0xa5, |b| !b)).collect()
    }
    fn uart_tx(&mut self, cycle: u64, route: esp_soc::uart::UartRoute, byte: u8) {
        self.state.borrow_mut().uart_tx.push((cycle, route.tx_pins, byte));
    }
    fn guest_reset(&mut self, _cycle: u64, _cause: u32) {
        self.state.borrow_mut().resets += 1;
    }
}

enum ChipMachine {
    Classic(esp32::Machine),
    S3(esp32s3::Machine),
    C3(esp32c3::Machine),
}

fn mac_for(id: &str, prefix: [u8; 3]) -> [u8; 6] {
    let h = id
        .bytes()
        .fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193))
        .to_be_bytes();
    [prefix[0], prefix[1], prefix[2], h[0] ^ h[3], h[1], h[2] & 0xfc]
}

impl ChipMachine {
    fn new(kind: ChipKind, id: &str, fw: &Firmware, psram_bytes: usize, probe: Option<(Rc<RefCell<ProbeState>>, Vec<(u8, u8, (u8, u8), Vec<u8>)>)>) -> Self {
        let rom = read(kind.rom());
        let mac = mac_for(id, match kind {
            ChipKind::Classic => [0x24, 0x6f, 0x28],
            ChipKind::S3 => [0x34, 0x85, 0x18],
            ChipKind::C3 => [0x60, 0x55, 0xf9],
        });
        let board: Option<Box<dyn BoardModel>> = probe.map(|(st, i2c)| {
            Box::new(ProbeBoard { state: st, i2c_list: i2c }) as Box<dyn BoardModel>
        });
        match kind {
            ChipKind::Classic => {
                let mut m = esp32::machine(mac, kind.flash_size());
                m.console.mask = 0;
                m.load_rom(&rom).unwrap();
                m.write_flash(0, &fw.flash).unwrap();
                if let Some(elf) = &fw.elf { m.add_symbols(elf).unwrap(); }
                if let Some(b) = board { m.bus.board = b; m.bus.attach_board_devices(); }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::Classic(m)
            }
            ChipKind::S3 => {
                let mut m = esp32s3::machine(mac);
                m.bus.set_flash_size(kind.flash_size());
                m.bus.set_psram_size(psram_bytes).unwrap();
                m.console.mask = 0;
                m.load_rom(&rom).unwrap();
                m.write_flash(0, &fw.flash).unwrap();
                if let Some(elf) = &fw.elf { m.add_symbols(elf).unwrap(); }
                if let Some(b) = board { m.bus.board = b; m.bus.attach_board_devices(); }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::S3(m)
            }
            ChipKind::C3 => {
                let mut m = esp32c3::machine(mac, kind.flash_size());
                m.console.mask = 0;
                m.load_rom(&rom).unwrap();
                m.write_flash(0, &fw.flash).unwrap();
                if let Some(elf) = &fw.elf { m.add_symbols(elf).unwrap(); }
                if let Some(b) = board { m.bus.board = b; m.bus.attach_board_devices(); }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::C3(m)
            }
        }
    }
    fn kind(&self) -> ChipKind {
        match self {
            ChipMachine::Classic(_) => ChipKind::Classic,
            ChipMachine::S3(_) => ChipKind::S3,
            ChipMachine::C3(_) => ChipKind::C3,
        }
    }
    fn cycles(&self) -> u64 {
        match self {
            ChipMachine::Classic(m) => m.bus.cycles(),
            ChipMachine::S3(m) => m.bus.cycles(),
            ChipMachine::C3(m) => m.bus.cycles(),
        }
    }
    fn run_to_us(&mut self, us: u64, uart0: &mut Vec<u8>, usb: &mut Vec<u8>) {
        let kind = self.kind();
        let hz = kind.hz();
        let target = us * (hz / 1_000_000);
        macro_rules! step {
            ($m:expr) => {{
                while $m.bus.cycles() < target {
                    $m.max_cycles = target;
                    match $m.run(u64::MAX) {
                        Stop::Halted => break,
                        Stop::SwReset => { $m.reboot(); }
                        other => panic!("unexpected stop on {kind:?}: {other:?} (last_fault={:?})", $m.bus.last_fault()),
                    }
                }
                $m.drain_console();
                uart0.append(&mut $m.console.uart0);
                usb.append(&mut $m.console.usb);
            }};
        }
        match self {
            ChipMachine::Classic(m) => step!(m),
            ChipMachine::S3(m) => step!(m),
            ChipMachine::C3(m) => step!(m),
        }
    }
    fn send_serial(&mut self, bytes: &[u8]) {
        match self {
            ChipMachine::Classic(m) => m.bus.serial_input(bytes),
            ChipMachine::S3(m) => m.bus.uart_input(0, bytes),
            ChipMachine::C3(m) => m.bus.serial_input(bytes),
        }
    }
    fn send_usb(&mut self, bytes: &[u8]) {
        match self {
            ChipMachine::Classic(m) => m.bus.serial_input(bytes),
            ChipMachine::S3(m) => m.bus.serial_input(bytes),
            ChipMachine::C3(m) => m.bus.serial_input(bytes),
        }
    }
    fn send_uart0(&mut self, bytes: &[u8]) {
        match self {
            ChipMachine::Classic(m) => m.bus.uart_input(0, bytes),
            ChipMachine::S3(m) => m.bus.uart_input(0, bytes),
            ChipMachine::C3(m) => m.bus.uart_input(0, bytes),
        }
    }
    fn gpio_set_input(&mut self, pin: u8, level: bool) {
        match self {
            ChipMachine::Classic(m) => m.bus.gpio_set_input(pin, level),
            ChipMachine::S3(m) => m.bus.gpio_set_input(pin, level),
            ChipMachine::C3(m) => m.bus.gpio_set_input(pin, level),
        }
    }
    fn gpio_release_input(&mut self, pin: u8) {
        match self {
            ChipMachine::Classic(m) => m.bus.gpio_release_input(pin),
            ChipMachine::S3(m) => m.bus.gpio_release_input(pin),
            ChipMachine::C3(m) => m.bus.gpio_release_input(pin),
        }
    }
    fn pwm_output(&self, pin: u8) -> Option<(f64, u32)> {
        match self {
            ChipMachine::Classic(m) => m.bus.pwm_output(pin),
            ChipMachine::S3(m) => m.bus.pwm_output(pin),
            ChipMachine::C3(m) => m.bus.pwm_output(pin),
        }
    }
    fn flash_image(&self) -> Vec<u8> {
        match self {
            ChipMachine::Classic(m) => m.flash_image().unwrap(),
            ChipMachine::S3(m) => m.flash_image().unwrap(),
            ChipMachine::C3(m) => m.flash_image().unwrap(),
        }
    }
    fn attach_wifi(&mut self, cfg: ApConfig, nat: Option<Nat>) {
        match self {
            ChipMachine::Classic(m) => m.bus.attach_wifi(cfg, nat).unwrap(),
            ChipMachine::S3(m) => m.bus.attach_wifi(cfg, nat).unwrap(),
            ChipMachine::C3(m) => m.bus.attach_wifi(cfg, nat).unwrap(),
        }
    }
    fn take_peer_frames(&mut self) -> Vec<(u8, Vec<u8>)> {
        match self {
            ChipMachine::Classic(m) => m.bus.periph.wifi.link.take_peer_frames(),
            ChipMachine::S3(m) => m.bus.periph.wifi.link.take_peer_frames(),
            ChipMachine::C3(m) => m.bus.periph.wifi.link.take_peer_frames(),
        }
    }
    fn slot_mac(&self, n: u32) -> [u8; 6] {
        match self {
            ChipMachine::Classic(m) => m.bus.periph.wifi.slot_mac(n),
            ChipMachine::S3(m) => m.bus.periph.wifi.slot_mac(n),
            ChipMachine::C3(m) => m.bus.periph.wifi.slot_mac(n),
        }
    }
    fn push_peer_frame(&mut self, f: PeerFrame) {
        match self {
            ChipMachine::Classic(m) => m.bus.periph.wifi.link.push_peer_frame(f),
            ChipMachine::S3(m) => { m.bus.periph.wifi.link.push_peer_frame(f); m.bus.refresh_tick_budget(); }
            ChipMachine::C3(m) => { m.bus.periph.wifi.link.push_peer_frame(f); m.bus.periph.refresh_work(); }
        }
    }
    fn end_peer_tx(&mut self, end: TxEnd) {
        match self {
            ChipMachine::Classic(m) => m.bus.periph.wifi.link.end_peer_tx(end),
            ChipMachine::S3(m) => { m.bus.periph.wifi.link.end_peer_tx(end); m.bus.refresh_tick_budget(); }
            ChipMachine::C3(m) => { m.bus.periph.wifi.link.end_peer_tx(end); m.bus.periph.refresh_work(); }
        }
    }
}

fn console_for(kind: ChipKind, uart0: &[u8], usb: &[u8]) -> String {
    match kind {
        ChipKind::Classic | ChipKind::S3 => String::from_utf8_lossy(uart0).into_owned(),
        ChipKind::C3 => String::from_utf8_lossy(usb).into_owned(),
    }
}

fn run_until_line(m: &mut ChipMachine, uart0: &mut Vec<u8>, usb: &mut Vec<u8>, want: &str, max_ms: u64) -> String {
    let start_ms = m.cycles() / (m.kind().hz() / 1000);
    for step in 1..=max_ms {
        m.run_to_us((start_ms + step) * 1000, uart0, usb);
        let text = console_for(m.kind(), uart0, usb);
        if let Some(line) = text.split('\n').rev().skip(1).find(|l| l.contains(want)) {
            return line.trim_end_matches('\r').to_string();
        }
    }
    panic!(
        "{:?} never printed {want:?} in {max_ms} ms.\nUART0:\n{}\nUSB:\n{}",
        m.kind(),
        String::from_utf8_lossy(uart0),
        String::from_utf8_lossy(usb)
    );
}

#[track_caller]
fn near(what: &str, got: f64, want: f64, slack: f64) {
    assert!((got - want).abs() <= slack, "{what} is {got}, expected {want} within {slack}");
}

// ---------------------------------------------------------------------------
// Proof 1: Blink, Serial, millis()/delay() within 0.1%, ESP.getChipModel()
// ---------------------------------------------------------------------------
#[test]
fn proof1_blink_serial_timing_and_chip_model() {
    for (kind, pin, psram) in [(ChipKind::S3, 2, 8 << 20), (ChipKind::C3, 8, 0)] {
        let src = format!(
            r#"
void setup() {{
  Serial.begin(115200);
  pinMode({pin}, OUTPUT);
  Serial.printf("model=%s flash=%lu psram=%lu\n",
    ESP.getChipModel(), (unsigned long)ESP.getFlashChipSize(), (unsigned long)ESP.getPsramSize());
}}
unsigned long n = 0;
void loop() {{
  digitalWrite({pin}, n & 1);
  delay(100);
  Serial.printf("tick n=%lu ms=%lu\n", ++n, (unsigned long)millis());
}}
"#
        );
        let fw = compile_for(kind.tag(), kind.fqbn(), &src);
        let st = Rc::new(RefCell::new(ProbeState::default()));
        let mut m = ChipMachine::new(kind, "p1", &fw, psram, Some((st.clone(), vec![])));
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        let info = run_until_line(&mut m, &mut u0, &mut usb, "model=", 4000);
        println!("[proof1 {:?}] {info}", kind);
        match kind {
            ChipKind::S3 => {
                assert!(info.contains("ESP32-S3"), "{info}");
                assert!(info.contains("flash=8388608"), "{info}");
                assert!(info.contains("psram=8388608"), "expected 8MB OPI PSRAM: {info}");
            }
            ChipKind::C3 => {
                assert!(info.contains("ESP32-C3"), "{info}");
                assert!(info.contains("flash=4194304"), "{info}");
            }
            _ => unreachable!(),
        }
        let l1 = run_until_line(&mut m, &mut u0, &mut usb, "tick n=1 ", 1000);
        let t1_sim_ms = m.cycles() as f64 / (kind.hz() as f64 / 1000.0);
        let ms1: f64 = l1.split("ms=").nth(1).unwrap().parse().unwrap();
        let l11 = run_until_line(&mut m, &mut u0, &mut usb, "tick n=11 ", 2000);
        let t11_sim_ms = m.cycles() as f64 / (kind.hz() as f64 / 1000.0);
        let ms11: f64 = l11.split("ms=").nth(1).unwrap().parse().unwrap();
        let guest_dt = ms11 - ms1;
        let sim_dt = t11_sim_ms - t1_sim_ms;
        let err_pct = ((guest_dt - sim_dt) / sim_dt).abs() * 100.0;
        println!("[proof1 {:?}] guest_dt={guest_dt} ms sim_dt={sim_dt:.3} ms err={err_pct:.4}%", kind);
        assert!(err_pct <= 0.1, "{kind:?} timing drift {err_pct:.4}% > 0.1%");
        let edges: Vec<_> = st.borrow().gpio_edges.iter().filter(|e| e.1 == pin).copied().collect();
        assert!(edges.len() >= 8, "{kind:?} expected blink toggles on pin {pin}, got {edges:?}");
        assert!(st.borrow().pads_calls > 0, "{kind:?} expected pads_at calls");
    }
}

// ---------------------------------------------------------------------------
// Proof 2: digitalRead with internal pull-ups/pull-downs, interrupts, host input
// ---------------------------------------------------------------------------
#[test]
fn proof2_digital_pullups_interrupts_and_host_input() {
    for (kind, pin_in, pin_irq, pin_pd, psram) in [
        (ChipKind::S3, 4, 5, 6, 8 << 20),
        (ChipKind::C3, 3, 4, 5, 0),
    ] {
        let src = format!(
            r#"
volatile int edges = 0;
void IRAM_ATTR isr() {{ edges++; }}
void setup() {{
  Serial.begin(115200);
  pinMode({pin_in}, INPUT_PULLUP);
  pinMode({pin_irq}, INPUT_PULLUP);
  pinMode({pin_pd}, INPUT_PULLDOWN);
  attachInterrupt({pin_irq}, isr, FALLING);
  Serial.println("ready");
}}
void loop() {{
  Serial.printf("in=%d irq=%d pd=%d edges=%d\n", digitalRead({pin_in}), digitalRead({pin_irq}), digitalRead({pin_pd}), edges);
  delay(20);
}}
"#
        );
        let fw = compile_for(kind.tag(), kind.fqbn(), &src);
        let st = Rc::new(RefCell::new(ProbeState::default()));
        let mut m = ChipMachine::new(kind, "p2", &fw, psram, Some((st.clone(), vec![])));
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        run_until_line(&mut m, &mut u0, &mut usb, "ready", 4000);
        let base = run_until_line(&mut m, &mut u0, &mut usb, "in=1 irq=1 pd=0 edges=0", 500);
        println!("[proof2 {:?}] base: {base}", kind);
        let pads = st.borrow().last_pads;
        assert_ne!(pads.pull_up & (1 << pin_in), 0, "{kind:?} pull_up missing for {pin_in}");
        assert_ne!(pads.pull_up & (1 << pin_irq), 0, "{kind:?} pull_up missing for {pin_irq}");
        assert_ne!(pads.pull_down & (1 << pin_pd), 0, "{kind:?} pull_down missing for {pin_pd}");

        m.gpio_set_input(pin_in, false);
        m.gpio_set_input(pin_irq, false);
        m.gpio_set_input(pin_pd, true);
        let low = run_until_line(&mut m, &mut u0, &mut usb, "in=0 irq=0 pd=1 edges=1", 500);
        println!("[proof2 {:?}] driven: {low}", kind);

        m.gpio_release_input(pin_in);
        m.gpio_release_input(pin_irq);
        m.gpio_release_input(pin_pd);
        let back = run_until_line(&mut m, &mut u0, &mut usb, "in=1 irq=1 pd=0 edges=1", 500);
        println!("[proof2 {:?}] released: {back}", kind);

        m.gpio_set_input(pin_irq, false);
        let e2 = run_until_line(&mut m, &mut u0, &mut usb, "edges=2", 500);
        println!("[proof2 {:?}] second edge: {e2}", kind);
    }
}

// ---------------------------------------------------------------------------
// Proof 3: analogRead / analogReadMilliVolts (including S3 ADC2)
// ---------------------------------------------------------------------------
#[test]
fn proof3_analog_read_and_millivolts() {
    let s3_src = r#"
#include <WiFi.h>
void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  Serial.println("ready");
}
void loop() {
  Serial.printf("a1=%d m1=%lu a4=%d m4=%lu a6=%d m6=%lu a11=%d m11=%lu a14=%d m14=%lu\n",
    analogRead(1), (unsigned long)analogReadMilliVolts(1),
    analogRead(4), (unsigned long)analogReadMilliVolts(4),
    analogRead(6), (unsigned long)analogReadMilliVolts(6),
    analogRead(11), (unsigned long)analogReadMilliVolts(11),
    analogRead(14), (unsigned long)analogReadMilliVolts(14));
  delay(50);
}
"#;
    let c3_src = r#"
void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  Serial.println("ready");
}
void loop() {
  Serial.printf("a0=%d m0=%lu a1=%d m1=%lu a2=%d m2=%lu a3=%d m3=%lu a4=%d m4=%lu a5=%d m5=%lu\n",
    analogRead(0), (unsigned long)analogReadMilliVolts(0),
    analogRead(1), (unsigned long)analogReadMilliVolts(1),
    analogRead(2), (unsigned long)analogReadMilliVolts(2),
    analogRead(3), (unsigned long)analogReadMilliVolts(3),
    analogRead(4), (unsigned long)analogReadMilliVolts(4),
    analogRead(5), (unsigned long)analogReadMilliVolts(5));
  delay(50);
}
"#;
    let parse = |line: &str, k: &str| -> f64 {
        line.split_whitespace().find_map(|w| w.strip_prefix(k)?.strip_prefix('=')).unwrap().parse().unwrap()
    };

    // S3 ADC1 + ADC2
    let fw = compile_for("s3", S3_FQBN, s3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(ChipKind::S3, "p3s3", &fw, 8 << 20, Some((st.clone(), vec![])));
    st.borrow_mut().analog_pending = vec![(1, 0.50), (4, 1.25), (6, 2.00), (11, 1.65), (14, 2.60)];
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    run_until_line(&mut m, &mut u0, &mut usb, "ready", 4000);
    let line = run_until_line(&mut m, &mut u0, &mut usb, "m1=", 500);
    println!("[proof3 S3] {line}");
    for (k, want) in [("m1", 500.0), ("m4", 1250.0), ("m6", 2000.0), ("m11", 1650.0), ("m14", 2600.0)] {
        near(&format!("S3 {k}"), parse(&line, k), want, 40.0);
    }

    // C3 ADC1 + ADC2 (GPIO 5)
    let fw = compile_for("c3", C3_FQBN, c3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(ChipKind::C3, "p3c3", &fw, 0, Some((st.clone(), vec![])));
    st.borrow_mut().analog_pending = vec![(0, 0.50), (1, 1.00), (2, 1.65), (3, 2.10), (4, 2.60), (5, 1.40)];
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    run_until_line(&mut m, &mut u0, &mut usb, "ready", 4000);
    let line = run_until_line(&mut m, &mut u0, &mut usb, "m0=", 500);
    println!("[proof3 C3] {line}");
    for (k, want) in [("m0", 500.0), ("m1", 1000.0), ("m2", 1650.0), ("m3", 2100.0), ("m4", 2600.0)] {
        near(&format!("C3 {k}"), parse(&line, k), want, 45.0);
    }
    // Unmodified Arduino-ESP32 3.3.5 builds IDF without CONFIG_ADC_ONESHOT_FORCE_USE_ADC2_ON_C3,
    // so ADC2 (GPIO 5) returns 0 on C3.
    assert_eq!(parse(&line, "m5"), 0.0, "C3 ADC2 disabled by stock IDF sdkconfig: {line}");
}

// ---------------------------------------------------------------------------
// Proof 4: ledcWrite / analogWrite / tone / ESP32Servo
// ---------------------------------------------------------------------------
#[test]
fn proof4_ledc_analog_write_tone_and_servo() {
    for (kind, p_ledc, p_aw, p_tone, p_servo, psram) in [
        (ChipKind::S3, 4, 5, 6, 7, 8 << 20),
        (ChipKind::C3, 2, 3, 4, 5, 0),
    ] {
        let src = format!(
            r#"
#include <ESP32Servo.h>
Servo s;
void setup() {{
  Serial.begin(115200);
  // Attach ESP32Servo first so on C3 (no MCPWM) it claims LEDC channel 0 before ledcAttach auto-allocates.
  s.attach({p_servo}, 500, 2500);
  s.write(90);
  ledcAttach({p_ledc}, 5000, 10);
  ledcWrite({p_ledc}, 256);
  analogWrite({p_aw}, 128);
  tone({p_tone}, 440);
  Serial.println("pwm_ready");
}}
void loop() {{ delay(50); }}
"#
        );
        let fw = compile_for(kind.tag(), kind.fqbn(), &src);
        let mut m = ChipMachine::new(kind, "p4", &fw, psram, None);
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        run_until_line(&mut m, &mut u0, &mut usb, "pwm_ready", 4000);
        // Let the slowest PWM timer (50 Hz servo = 20 ms period) wrap so latched duties apply.
        let now_us = m.cycles() / (kind.hz() / 1_000_000);
        m.run_to_us(now_us + 60_000, &mut u0, &mut usb);
        let ledc = m.pwm_output(p_ledc);
        let aw = m.pwm_output(p_aw);
        let tn = m.pwm_output(p_tone);
        let sv = m.pwm_output(p_servo);
        println!("[proof4 {:?}] ledc={ledc:?} aw={aw:?} tone={tn:?} servo={sv:?}", kind);
        let (hz, d) = ledc.expect("ledc output missing");
        near("ledc hz", hz, 5000.0, 25.0);
        near("ledc duty", d as f64 / 65535.0, 0.25, 0.01);
        let (_hz, d) = aw.expect("analogWrite output missing");
        near("analogWrite duty", d as f64 / 65535.0, 0.5, 0.02);
        let (hz, d) = tn.expect("tone output missing");
        near("tone hz", hz, 440.0, 5.0);
        near("tone duty", d as f64 / 65535.0, 0.5, 0.02);
        let (hz, d) = sv.expect("servo output missing");
        near("servo hz", hz, 50.0, 0.5);
        near("servo pulse us", (d as f64 / 65535.0) * 1e6 / hz, 1500.0, 25.0);
    }
}

// ---------------------------------------------------------------------------
// Proof 5: Wire (I2C) and SPI at the pin level
// ---------------------------------------------------------------------------
#[test]
fn proof5_wire_and_spi_pin_level() {
    let s3_src = r#"
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  Wire.begin(8, 9);
  Wire1.begin(17, 18);
  uint8_t r0 = 0, r1 = 0;
  Wire.beginTransmission(0x42); Wire.write(0x01); Wire.endTransmission(false);
  Wire.requestFrom(0x42, 1); if (Wire.available()) r0 = Wire.read();
  Wire1.beginTransmission(0x43); Wire1.write(0x02); Wire1.endTransmission(false);
  Wire1.requestFrom(0x43, 1); if (Wire1.available()) r1 = Wire1.read();
  // Wrong address must NACK
  Wire.beginTransmission(0x55); int err = Wire.endTransmission();

  SPI.begin(12, 13, 11, 10);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(10, LOW);
  uint8_t b0 = SPI.transfer(0x9f);
  uint8_t b1 = SPI.transfer(0x55);
  digitalWrite(10, HIGH);
  SPI.endTransaction();
  Serial.printf("i2c0=%02x i2c1=%02x nack=%d spi=%02x,%02x\n", r0, r1, err, b0, b1);
}
void loop() { delay(50); }
"#;
    let c3_src = r#"
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  Wire.begin(4, 5);
  uint8_t r0 = 0;
  Wire.beginTransmission(0x42); Wire.write(0x01); Wire.endTransmission(false);
  Wire.requestFrom(0x42, 1); if (Wire.available()) r0 = Wire.read();
  Wire.beginTransmission(0x55); int err = Wire.endTransmission();

  SPI.begin(6, 2, 7, 10);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(10, LOW);
  uint8_t b0 = SPI.transfer(0x9f);
  uint8_t b1 = SPI.transfer(0x55);
  digitalWrite(10, HIGH);
  SPI.endTransaction();
  Serial.printf("i2c0=%02x nack=%d spi=%02x,%02x\n", r0, err, b0, b1);
}
void loop() { delay(50); }
"#;
    let mut reg0 = vec![0u8; 256]; reg0[1] = 0xab;
    let mut reg1 = vec![0u8; 256]; reg1[2] = 0xcd;

    let fw = compile_for("s3", S3_FQBN, s3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(
        ChipKind::S3, "p5s3", &fw, 8 << 20,
        Some((st.clone(), vec![(0, 0x42, (8, 9), reg0.clone()), (1, 0x43, (17, 18), reg1)])),
    );
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    let line = run_until_line(&mut m, &mut u0, &mut usb, "i2c0=", 4000);
    println!("[proof5 S3] {line} spi_calls={:?}", st.borrow().spi_calls);
    assert_eq!(line, "i2c0=ab i2c1=cd nack=2 spi=60,aa", "{line}");
    assert!(st.borrow().spi_calls.iter().any(|c| c.1.sclk & (1 << 12) != 0 && c.1.mosi & (1 << 11) != 0 && c.1.miso == Some(13)));

    let fw = compile_for("c3", C3_FQBN, c3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(
        ChipKind::C3, "p5c3", &fw, 0,
        Some((st.clone(), vec![(0, 0x42, (4, 5), reg0)])),
    );
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    let line = run_until_line(&mut m, &mut u0, &mut usb, "i2c0=", 4000);
    println!("[proof5 C3] {line} spi_calls={:?}", st.borrow().spi_calls);
    assert_eq!(line, "i2c0=ab nack=2 spi=60,aa", "{line}");
    assert!(st.borrow().spi_calls.iter().any(|c| c.1.sclk & (1 << 6) != 0 && c.1.mosi & (1 << 7) != 0 && c.1.miso == Some(2)));
}

// ---------------------------------------------------------------------------
// Proof 6: NeoPixel (WS2812) through RMT, including rgbLedWrite on S3 GPIO 48
// ---------------------------------------------------------------------------
#[test]
fn proof6_neopixel_rmt_and_rgb_led_write() {
    let s3_src = r#"
#include <Adafruit_NeoPixel.h>
Adafruit_NeoPixel strip(4, 5, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(115200);
  rgbLedWrite(48, 0x12, 0x34, 0x56);
  strip.begin();
  strip.setPixelColor(0, strip.Color(255, 0, 0));
  strip.setPixelColor(1, strip.Color(0, 128, 0));
  strip.setPixelColor(3, strip.Color(0, 0, 64));
  strip.show();
  Serial.println("leds_done");
}
void loop() { delay(50); }
"#;
    let c3_src = r#"
#include <Adafruit_NeoPixel.h>
Adafruit_NeoPixel strip(4, 3, NEO_GRB + NEO_KHZ800);
void setup() {
  Serial.begin(115200);
  strip.begin();
  strip.setPixelColor(0, strip.Color(255, 0, 0));
  strip.setPixelColor(1, strip.Color(0, 128, 0));
  strip.setPixelColor(3, strip.Color(0, 0, 64));
  strip.show();
  Serial.println("leds_done");
}
void loop() { delay(50); }
"#;
    let decode = |bits: &[bool], n: usize| {
        let mut chain = esp_soc::devices::Ws2812Chain::new(n);
        chain.from_bits(bits);
        chain.leds
    };

    let fw = compile_for("s3", S3_FQBN, s3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(ChipKind::S3, "p6s3", &fw, 8 << 20, Some((st.clone(), vec![])));
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    run_until_line(&mut m, &mut u0, &mut usb, "leds_done", 4000);
    m.run_to_us(m.cycles() / 240 + 5000, &mut u0, &mut usb);
    let frames = st.borrow().rmt_frames.clone();
    println!("[proof6 S3] frames={}", frames.len());
    for (p, b) in &frames { println!("  pin={p} bits={}", b.len()); }
    let f48 = frames.iter().find(|(p, b)| *p == 48 && b.len() >= 24).expect("no RMT frame on S3 GPIO 48");
    assert_eq!(decode(&f48.1, 1), vec![[0x12, 0x34, 0x56]]);
    let f5 = frames.iter().find(|(p, b)| *p == 5 && b.len() >= 96).expect("no RMT frame on S3 GPIO 5");
    assert_eq!(decode(&f5.1, 4), vec![[255, 0, 0], [0, 128, 0], [0, 0, 0], [0, 0, 64]]);

    let fw = compile_for("c3", C3_FQBN, c3_src);
    let st = Rc::new(RefCell::new(ProbeState::default()));
    let mut m = ChipMachine::new(ChipKind::C3, "p6c3", &fw, 0, Some((st.clone(), vec![])));
    let (mut u0, mut usb) = (Vec::new(), Vec::new());
    run_until_line(&mut m, &mut u0, &mut usb, "leds_done", 4000);
    m.run_to_us(m.cycles() / 160 + 5000, &mut u0, &mut usb);
    let frames = st.borrow().rmt_frames.clone();
    println!("[proof6 C3] frames={}", frames.len());
    let f3 = frames.iter().find(|(p, b)| *p == 3 && b.len() >= 96).expect("no RMT frame on C3 GPIO 3");
    assert_eq!(decode(&f3.1, 4), vec![[255, 0, 0], [0, 128, 0], [0, 0, 0], [0, 0, 64]]);
}

// ---------------------------------------------------------------------------
// Proof 7: Preferences/EEPROM across reboot & deep sleep with timer + RTC mem
// ---------------------------------------------------------------------------
#[test]
fn proof7_preferences_eeprom_and_deep_sleep() {
    let src = r#"
#include <Preferences.h>
#include <EEPROM.h>
RTC_DATA_ATTR uint32_t rtc_boots = 0;
void setup() {
  Serial.begin(115200);
  Preferences prefs;
  prefs.begin("lab", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  EEPROM.begin(64);
  uint8_t e = EEPROM.read(0);
  if (e == 0xff) e = 0;
  e++;
  EEPROM.write(0, e);
  EEPROM.commit();
  rtc_boots++;
  int reason = (int)esp_reset_reason();
  int wake = (int)esp_sleep_get_wakeup_cause();
  Serial.printf("boot prefs=%lu eeprom=%u rtc=%lu reason=%d wake=%d\n",
    (unsigned long)n, e, (unsigned long)rtc_boots, reason, wake);
  delay(20);
  if (n == 1) {
    ESP.restart();
  } else if (n == 2) {
    esp_sleep_enable_timer_wakeup(200000);
    esp_deep_sleep_start();
  }
}
void loop() { delay(50); }
"#;
    for (kind, psram) in [(ChipKind::S3, 8 << 20), (ChipKind::C3, 0)] {
        let fw = compile_for(kind.tag(), kind.fqbn(), src);
        let mut m = ChipMachine::new(kind, "p7", &fw, psram, None);
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        let b1 = run_until_line(&mut m, &mut u0, &mut usb, "prefs=1 ", 4000);
        println!("[proof7 {:?}] 1: {b1}", kind);
        assert!(b1.contains("eeprom=1 rtc=1"), "{b1}");
        let b2 = run_until_line(&mut m, &mut u0, &mut usb, "prefs=2 ", 4000);
        println!("[proof7 {:?}] 2: {b2}", kind);
        // RTC_DATA_ATTR resets on ESP.restart() (SW reset), and survives deep sleep.
        assert!(b2.contains("eeprom=2 rtc=1") && b2.contains("reason=3"), "{b2}");
        let b3 = run_until_line(&mut m, &mut u0, &mut usb, "prefs=3 ", 4000);
        println!("[proof7 {:?}] 3: {b3}", kind);
        assert!(b3.contains("eeprom=3 rtc=2") && b3.contains("reason=8") && b3.contains("wake=4"), "expected timer wake (4) and RTC_DATA_ATTR=2: {b3}");
        // Save flash and boot a brand new machine (power cycle): NVS + EEPROM stay, RTC resets to 1.
        let saved = Firmware { flash: m.flash_image(), elf: fw.elf.clone() };
        let mut m2 = ChipMachine::new(kind, "p7", &saved, psram, None);
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        let b4 = run_until_line(&mut m2, &mut u0, &mut usb, "prefs=4 ", 4000);
        println!("[proof7 {:?}] powercycle: {b4}", kind);
        assert!(b4.contains("eeprom=4 rtc=1"), "{b4}");
    }
}

// ---------------------------------------------------------------------------
// Proof 8: Wi-Fi station + web server + ESP-NOW (S3<->S3, C3<->C3, S3<->C3,
//          S3<->Classic, C3<->Classic)
// ---------------------------------------------------------------------------
#[test]
fn proof8_wifi_station_and_web_server() {
    use std::io::{Read, Write};
    let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let host_port = host.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut s in host.incoming().flatten() {
            let _ = s.read(&mut [0; 1024]);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom computer");
        }
    });
    let wifi_src = r#"
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
WebServer server(80);
void setup() {
  Serial.begin(115200);
  int n = WiFi.scanNetworks();
  for (int i = 0; i < n; i++) Serial.printf("sees %s on %d\n", WiFi.SSID(i).c_str(), WiFi.channel(i));
  WiFi.begin("bench", "password1");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.printf("joined as %s\n", WiFi.localIP().toString().c_str());
  server.on("/", [] { server.send(200, "text/plain", "hello from " + WiFi.localIP().toString()); });
  server.begin();
}
void loop() {
  server.handleClient();
  if (Serial.available()) {
    String url = Serial.readStringUntil('\n');
    url.trim();
    HTTPClient http;
    http.begin(url);
    int code = http.GET();
    Serial.printf("got %d %s\n", code, code > 0 ? http.getString().c_str() : "");
  }
  delay(1);
}
"#;
    for (idx, (kind, psram)) in [(ChipKind::S3, 8 << 20), (ChipKind::C3, 0)].into_iter().enumerate() {
        let fw = compile_for(kind.tag(), kind.fqbn(), wifi_src);
        let mut m = ChipMachine::new(kind, "p8w", &fw, psram, None);
        let guest_ip = [10, 0, 2, 15 + idx as u8];
        let mut tr = StdTransport::new();
        let web_port = tr
            .listen(&HostFwdSpec { udp: false, bind: ([127, 0, 0, 1], 0).into(), guest_ip, guest_port: 80 })
            .unwrap()
            .port();
        let nat = Nat::with_transport(false, Box::new(tr));
        let ap = ApConfig {
            ssid: "bench".into(),
            bssid: [0x02, 0x4c, 0x41, 0x42, 0, 1],
            channel: 6,
            psk: Some("password1".into()),
            epoch_s: None,
            sta_ip: Some(guest_ip),
        };
        m.attach_wifi(ap, Some(nat));
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        let seen = run_until_line(&mut m, &mut u0, &mut usb, "sees bench on 6", 10_000);
        let joined = run_until_line(&mut m, &mut u0, &mut usb, "joined as", 10_000);
        println!("[proof8 wifi {:?}] {seen} | {joined}", kind);
        m.send_serial(format!("http://10.0.2.2:{host_port}/\n").as_bytes());
        let got = run_until_line(&mut m, &mut u0, &mut usb, "got ", 8000);
        println!("[proof8 wifi {:?}] {got}", kind);
        assert_eq!(got, "got 200 from computer");

        // Fetch the board's own WebServer page from the host over loopback.
        let (tx_done, rx_body) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut body = String::new();
            if let Ok(mut sock) = std::net::TcpStream::connect(("127.0.0.1", web_port)) {
                let _ = sock.write_all(b"GET / HTTP/1.1\r\nHost: board\r\nConnection: close\r\n\r\n");
                let _ = sock.read_to_string(&mut body);
            }
            let _ = tx_done.send(body);
        });
        let start = m.cycles() / (kind.hz() / 1000);
        let mut resp = None;
        for step in 1..=5000 {
            m.run_to_us((start + step) * 1000, &mut u0, &mut usb);
            if let Ok(b) = rx_body.try_recv() { resp = Some(b); break; }
        }
        let body = resp.expect("WebServer did not answer");
        println!("[proof8 web {:?}] {:?}", kind, body.lines().last().unwrap_or(""));
        assert!(body.contains(&format!("hello from {}", guest_ip.map(|x| x.to_string()).join("."))), "{body}");
    }
}

#[test]
fn proof8_esp_now_matrix() {
    let src = r#"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_mac.h>
#include <esp_wifi.h>
volatile bool send_done = false, send_ok = false, got_rx = false;
uint8_t rx_src[6]; int rx_len = 0; uint8_t rx_data[32];
void onSend(const wifi_tx_info_t *, esp_now_send_status_t s) { send_ok = (s == ESP_NOW_SEND_SUCCESS); send_done = true; }
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  memcpy(rx_src, info->src_addr, 6); rx_len = len < 32 ? len : 32; memcpy(rx_data, data, rx_len); got_rx = true;
}
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
  esp_now_init();
  esp_now_register_send_cb(onSend);
  esp_now_register_recv_cb(onRecv);
  uint8_t m[6]; esp_read_mac(m, ESP_MAC_WIFI_STA);
  Serial.printf("ready mac=%02x:%02x:%02x:%02x:%02x:%02x\n", m[0], m[1], m[2], m[3], m[4], m[5]);
}
void loop() {
  if (send_done) { send_done = false; Serial.printf("tx ok=%d\n", send_ok ? 1 : 0); }
  if (got_rx) {
    got_rx = false;
    Serial.printf("rx len=%d d0=%u src=%02x:%02x:%02x:%02x:%02x:%02x\n",
      rx_len, rx_data[0], rx_src[0], rx_src[1], rx_src[2], rx_src[3], rx_src[4], rx_src[5]);
  }
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n'); line.trim();
    int b[6];
    if (sscanf(line.c_str(), "U %x:%x:%x:%x:%x:%x", b, b+1, b+2, b+3, b+4, b+5) == 6) {
      uint8_t to[6]; for (int i = 0; i < 6; i++) to[i] = b[i];
      if (!esp_now_is_peer_exist(to)) { esp_now_peer_info_t p = {}; memcpy(p.peer_addr, to, 6); esp_now_add_peer(&p); }
      uint8_t payload[4] = { 0x42, 1, 2, 3 };
      esp_now_send(to, payload, 4);
    }
  }
  delay(1);
}
"#;
    let fws = [
        (ChipKind::Classic, compile_for("classic", CLASSIC_FQBN, src)),
        (ChipKind::S3, compile_for("s3", S3_FQBN, src)),
        (ChipKind::C3, compile_for("c3", C3_FQBN, src)),
    ];
    let get_fw = |k: ChipKind| &fws.iter().find(|x| x.0 == k).unwrap().1;
    let pairs = [
        (ChipKind::S3, ChipKind::S3),
        (ChipKind::C3, ChipKind::C3),
        (ChipKind::S3, ChipKind::C3),
        (ChipKind::S3, ChipKind::Classic),
        (ChipKind::C3, ChipKind::Classic),
    ];
    for (ka, kb) in pairs {
        let mut a = ChipMachine::new(ka, "node-a", get_fw(ka), if ka == ChipKind::S3 { 8 << 20 } else { 0 }, None);
        let mut b = ChipMachine::new(kb, "node-b", get_fw(kb), if kb == ChipKind::S3 { 8 << 20 } else { 0 }, None);
        let (mut au0, mut ausb, mut bu0, mut busb) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let step_pair = |a: &mut ChipMachine, b: &mut ChipMachine, au0: &mut Vec<u8>, ausb: &mut Vec<u8>, bu0: &mut Vec<u8>, busb: &mut Vec<u8>, to_us: u64| {
            a.run_to_us(to_us, au0, ausb);
            b.run_to_us(to_us, bu0, busb);
            for (from_idx, frames) in [(0, a.take_peer_frames()), (1, b.take_peer_frames())] {
                for (queue, frame) in frames {
                    let arrives = to_us + airtime_us(frame.len());
                    let mut acked = frame[4] & 1 != 0;
                    let dst = if from_idx == 0 { &mut *b } else { &mut *a };
                    acked |= (0..2).any(|n| dst.slot_mac(n) == frame[4..10]);
                    dst.push_peer_frame(PeerFrame { at_us: arrives, frame: frame.clone(), channel: 1, rssi: -30 });
                    let over = arrives + 10 + airtime_us(10);
                    let src_m = if from_idx == 0 { &mut *a } else { &mut *b };
                    src_m.end_peer_tx(TxEnd { at_us: over, queue, acked });
                }
            }
        };
        let mut us = 0u64;
        let wait_pair = |a: &mut ChipMachine, b: &mut ChipMachine, au0: &mut Vec<u8>, ausb: &mut Vec<u8>, bu0: &mut Vec<u8>, busb: &mut Vec<u8>, us: &mut u64, on_b: bool, want: &str, max_ms: u64| -> String {
            for _ in 0..max_ms * 5 {
                *us += 200;
                step_pair(a, b, au0, ausb, bu0, busb, *us);
                let text = if on_b { console_for(kb, bu0, busb) } else { console_for(ka, au0, ausb) };
                if let Some(l) = text.split('\n').rev().skip(1).find(|l| l.contains(want)) {
                    return l.trim_end_matches('\r').to_string();
                }
            }
            panic!("{ka:?}<->{kb:?}: never saw {want:?} (on_b={on_b})\nA: {}\nB: {}", console_for(ka, au0, ausb), console_for(kb, bu0, busb));
        };
        let ra = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, false, "ready mac=", 5000);
        let rb = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, true, "ready mac=", 5000);
        let mac_a = ra.split("mac=").nth(1).unwrap().to_string();
        let mac_b = rb.split("mac=").nth(1).unwrap().to_string();

        au0.clear(); ausb.clear(); bu0.clear(); busb.clear();
        a.send_serial(format!("U {mac_b}\n").as_bytes());
        let tx = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, false, "tx ok=", 2000);
        let rx = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, true, "rx len=", 2000);
        println!("[proof8 espnow {ka:?}->{kb:?}] {tx} | {rx}");
        assert_eq!(tx, "tx ok=1", "{ka:?}->{kb:?}");
        assert!(rx.contains("len=4 d0=66") && rx.contains(&mac_a), "{ka:?}->{kb:?}: {rx}");

        // Reverse direction.
        au0.clear(); ausb.clear(); bu0.clear(); busb.clear();
        b.send_serial(format!("U {mac_a}\n").as_bytes());
        let tx2 = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, true, "tx ok=", 2000);
        let rx2 = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, false, "rx len=", 2000);
        println!("[proof8 espnow {kb:?}->{ka:?}] {tx2} | {rx2}");
        assert_eq!(tx2, "tx ok=1", "{kb:?}->{ka:?}");
        assert!(rx2.contains("len=4 d0=66") && rx2.contains(&mac_b), "{kb:?}->{ka:?}: {rx2}");

        // Absent peer must fail ACK.
        au0.clear(); ausb.clear();
        a.send_serial(b"U 02:99:88:77:66:55\n");
        let fail = wait_pair(&mut a, &mut b, &mut au0, &mut ausb, &mut bu0, &mut busb, &mut us, false, "tx ok=", 2000);
        println!("[proof8 espnow {ka:?}->absent] {fail}");
        assert_eq!(fail, "tx ok=0", "{ka:?}->absent");
    }
}

// ---------------------------------------------------------------------------
// Proof 9: MicroPython 1.29 boots, accepts lab::python::Upload, runs Pin/ADC/PWM/I2C/neopixel
// ---------------------------------------------------------------------------
#[test]
fn proof9_micropython_1_29() {
    let cases = [
        (ChipKind::S3, "roms/micropython-1.29.0-esp32s3.bin", 8 << 20, 4, 5, 6, 8, 9, 48, true),
        (ChipKind::C3, "roms/micropython-1.29.0-esp32c3.bin", 0, 2, 3, 6, 4, 5, 3, false),
    ];
    for (kind, bin_path, psram, p_pin, p_adc, p_pwm, p_sda, p_scl, p_neo, is_s3) in cases {
        let app = read(bin_path);
        // MicroPython ESP32-S3/C3 flash images are flashed at offset 0x0.
        let off = if app.first() == Some(&0xe9) { 0x0 } else if app.get(0x1000) == Some(&0xe9) { 0x0 } else { 0x1000 };
        let fw = Firmware { flash: flash_image(kind.flash_size(), &[(off, app)]), elf: None };
        let st = Rc::new(RefCell::new(ProbeState::default()));
        let mut reg = vec![0u8; 256];
        reg[0x0f] = 0x5a;
        let mut m = ChipMachine::new(kind, "p9", &fw, psram, Some((st.clone(), vec![(0, 0x42, (p_sda, p_scl), reg)])));
        st.borrow_mut().analog_pending = vec![(p_adc, 1.50)];
        let script = format!(
            "import machine, neopixel, time\n\
p = machine.Pin({p_pin}, machine.Pin.OUT)\n\
p.value(1)\n\
a = machine.ADC(machine.Pin({p_adc}))\n\
a.atten(machine.ADC.ATTN_11DB)\n\
raw = a.read_u16()\n\
pw = machine.PWM(machine.Pin({p_pwm}), freq=1000, duty_u16=16384)\n\
i2c = machine.I2C(0, sda=machine.Pin({p_sda}), scl=machine.Pin({p_scl}))\n\
scan = i2c.scan()\n\
val = i2c.readfrom_mem(0x42, 0x0f, 1)[0]\n\
np = neopixel.NeoPixel(machine.Pin({p_neo}), 1)\n\
np[0] = (10, 20, 30)\n\
np.write()\n\
print('MP_OK', raw, scan, hex(val))\n"
        );
        let mut up = Upload::new(&script);
        let (mut u0, mut usb) = (Vec::new(), Vec::new());
        let mut last_len = 0usize;
        let mut uploaded = false;
        // Probe which console MicroPython uses (UART0 vs USB).
        let mut use_uart = is_s3;
        let mut decided = false;
        for ms in 1..=12_000u64 {
            m.run_to_us(ms * 1000, &mut u0, &mut usb);
            if !decided {
                if String::from_utf8_lossy(&u0).contains(">>> ") {
                    if !use_uart { last_len = 0; }
                    use_uart = true;
                    decided = true;
                } else if String::from_utf8_lossy(&usb).contains(">>> ") {
                    if use_uart { last_len = 0; }
                    use_uart = false;
                    decided = true;
                }
            }
            let buf = if use_uart { &u0 } else { &usb };
            let slice = if last_len <= buf.len() { &buf[last_len..] } else { &[] };
            last_len = buf.len();
            let (send, prog) = up.step(ms, slice);
            if !send.is_empty() {
                if !decided {
                    m.send_uart0(&send);
                    m.send_usb(&send);
                } else if use_uart {
                    m.send_uart0(&send);
                } else {
                    m.send_usb(&send);
                }
            }
            match prog {
                Progress::Busy => {}
                Progress::Done => { uploaded = true; break; }
                Progress::Failed(e) => panic!("{kind:?} MicroPython upload failed: {e}\nUART0:\n{}\nUSB:\n{}", String::from_utf8_lossy(&u0), String::from_utf8_lossy(&usb)),
            }
        }
        assert!(uploaded, "{kind:?} MicroPython upload timed out\nUART0:\n{}\nUSB:\n{}", String::from_utf8_lossy(&u0), String::from_utf8_lossy(&usb));
        let line = run_until_line(&mut m, &mut u0, &mut usb, "MP_OK", 4000);
        println!("[proof9 {:?}] use_uart={use_uart} {line}", kind);
        assert!(line.contains("[66]") && line.contains("0x5a"), "{line}");
        let pw = m.pwm_output(p_pwm);
        println!("[proof9 {:?}] pwm={pw:?} rmt={:?}", kind, st.borrow().rmt_frames.iter().map(|(p, b)| (*p, b.len())).collect::<Vec<_>>());
        assert!(pw.is_some());
    }
}

// ---------------------------------------------------------------------------
// Proof 10: Speed (delay-based and busy-loop factors vs real time)
// ---------------------------------------------------------------------------
#[test]
fn proof10_speed() {
    let delay_src = r#"
void setup() { Serial.begin(115200); Serial.println("ready"); }
void loop() { delay(100); }
"#;
    let busy_src = r#"
volatile uint32_t sink = 0;
void setup() { Serial.begin(115200); Serial.println("ready"); }
void loop() {
  uint32_t x = sink;
  for (uint32_t i = 0; i < 100000; i++) x = x * 1664525u + 1013904223u;
  sink = x;
}
"#;
    for (kind, psram) in [(ChipKind::S3, 8 << 20), (ChipKind::C3, 0)] {
        for (name, src, sim_ms) in [("delay", delay_src, 1000u64), ("busy", busy_src, 500u64)] {
            let fw = compile_for(kind.tag(), kind.fqbn(), src);
            let mut m = ChipMachine::new(kind, "p10", &fw, psram, None);
            let (mut u0, mut usb) = (Vec::new(), Vec::new());
            run_until_line(&mut m, &mut u0, &mut usb, "ready", 4000);
            let start_us = m.cycles() / (kind.hz() / 1_000_000);
            let t0 = Instant::now();
            m.run_to_us(start_us + sim_ms * 1000, &mut u0, &mut usb);
            let wall_s = t0.elapsed().as_secs_f64();
            let factor = (sim_ms as f64 / 1000.0) / wall_s;
            println!("[proof10 {:?} {name}] sim={sim_ms}ms wall={:.3}s factor={factor:.2}x real-time", kind, wall_s);
            if name == "delay" {
                assert!(factor > 1.0, "{kind:?} delay sketch slower than real time: {factor:.2}x");
            }
        }
    }
}
