//! One emulated board, and the air between boards.
use crate::builder::Firmware;
use esp_soc::board::BoardModel;
use esp_soc::nat::Nat;
use esp_soc::wifi::{ApConfig, StationLink};
use esp_soc::{SocBus, Stop};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EspKind {
    Classic,
    S3,
    C3,
}

impl EspKind {
    pub fn from_kind(kind: &str) -> Option<Self> {
        match kind {
            "esp32" => Some(Self::Classic),
            "esp32s3" => Some(Self::S3),
            "esp32c3" => Some(Self::C3),
            _ => None,
        }
    }
    pub fn kind_str(self) -> &'static str {
        match self {
            Self::Classic => "esp32",
            Self::S3 => "esp32s3",
            Self::C3 => "esp32c3",
        }
    }
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Classic => "ESP32",
            Self::S3 => "ESP32-S3",
            Self::C3 => "ESP32-C3",
        }
    }
    pub fn hz(self) -> u64 {
        match self {
            Self::Classic | Self::S3 => 240_000_000,
            Self::C3 => 160_000_000,
        }
    }
    /// Exact rational conversion between 240 MHz bench time and chip time (`chip = bench * num / den`).
    pub fn scale(self) -> (u64, u64) {
        match self {
            Self::Classic | Self::S3 => (1, 1),
            Self::C3 => (2, 3),
        }
    }
    pub fn flash_size(self) -> usize {
        match self {
            Self::Classic | Self::C3 => 4 << 20,
            Self::S3 => 8 << 20,
        }
    }
    pub fn boot_offset(self) -> usize {
        match self {
            Self::Classic => 0x1000,
            Self::S3 | Self::C3 => 0x0,
        }
    }
    pub fn rom_file(self) -> &'static str {
        match self {
            Self::Classic => "roms/esp32_rev300_rom.elf",
            Self::S3 => "roms/esp32s3_rev0_rom.elf",
            Self::C3 => "roms/esp32c3_rev3_rom.elf",
        }
    }
    pub fn micropython_file(self) -> &'static str {
        match self {
            Self::Classic => "roms/micropython-1.29.0-esp32.bin",
            Self::S3 => "roms/micropython-1.29.0-esp32s3.bin",
            Self::C3 => "roms/micropython-1.29.0-esp32c3.bin",
        }
    }
    pub fn mac_prefix(self) -> [u8; 3] {
        match self {
            Self::Classic => [0x24, 0x6f, 0x28],
            Self::S3 => [0x34, 0x85, 0x18],
            Self::C3 => [0x60, 0x55, 0xf9],
        }
    }
}

/// Decodes the 2.4 GHz channel stored in `I2C_MST + 0xc4` (shared layout across classic, S3, and C3).
fn decode_channel(i2c_mst_0xc4: u32) -> Option<u8> {
    let mhz = i2c_mst_0xc4 & 0xff;
    (14..=144).contains(&mhz).then(|| if mhz / 2 == 84 { 14 } else { ((mhz / 2 - 7) / 5) as u8 })
}

pub enum ChipMachine {
    Classic(esp32::Machine),
    S3(esp32s3::Machine),
    C3(esp32c3::Machine),
}

impl ChipMachine {
    pub fn kind(&self) -> EspKind {
        match self {
            Self::Classic(_) => EspKind::Classic,
            Self::S3(_) => EspKind::S3,
            Self::C3(_) => EspKind::C3,
        }
    }
    pub fn cycles(&self) -> u64 {
        match self {
            Self::Classic(m) => m.bus.cycles(),
            Self::S3(m) => m.bus.cycles(),
            Self::C3(m) => m.bus.cycles(),
        }
    }
    pub fn insns(&self) -> u64 {
        match self {
            Self::Classic(m) => m.insns(),
            Self::S3(m) => m.insns(),
            Self::C3(m) => m.insns(),
        }
    }
    pub fn read_flash(&self, offset: usize, len: usize) -> Option<&[u8]> {
        match self {
            Self::Classic(m) => m.read_flash(offset, len),
            Self::S3(m) => m.read_flash(offset, len),
            Self::C3(m) => m.read_flash(offset, len),
        }
    }
    pub fn write_flash(&mut self, offset: usize, data: &[u8]) -> Result<(), String> {
        match self {
            Self::Classic(m) => m.write_flash(offset, data),
            Self::S3(m) => m.write_flash(offset, data),
            Self::C3(m) => m.write_flash(offset, data),
        }
    }
    pub fn set_board(&mut self, board: Box<dyn BoardModel>) {
        match self {
            Self::Classic(m) => m.bus.board = board,
            Self::S3(m) => m.bus.board = board,
            Self::C3(m) => m.bus.board = board,
        }
    }
    pub fn clear_i2c(&mut self) {
        match self {
            Self::Classic(m) => { for bus in &mut m.bus.periph.i2c { bus.clear_devices(); } }
            Self::S3(m) => { for bus in &mut m.bus.periph.i2c { bus.clear_devices(); } }
            Self::C3(m) => { m.bus.periph.i2c.clear_devices(); }
        }
    }
    pub fn set_adc_noise(&mut self, volts: f32) {
        if let Self::Classic(m) = self { m.bus.periph.adc.noise_volts = volts; }
    }
    pub fn attach_board_devices(&mut self) {
        match self {
            Self::Classic(m) => m.bus.attach_board_devices(),
            Self::S3(m) => m.bus.attach_board_devices(),
            Self::C3(m) => m.bus.attach_board_devices(),
        }
    }
    pub fn set_strap(&mut self, v: u32) {
        match self {
            Self::Classic(m) => m.bus.set_strap(v),
            Self::S3(m) => m.bus.set_strap(v),
            Self::C3(m) => m.bus.set_strap(v),
        }
    }
    pub fn attach_wifi(&mut self, cfg: ApConfig, nat: Option<Nat>) -> Result<(), String> {
        match self {
            Self::Classic(m) => m.bus.attach_wifi(cfg, nat),
            Self::S3(m) => m.bus.attach_wifi(cfg, nat),
            Self::C3(m) => m.bus.attach_wifi(cfg, nat),
        }
    }
    pub fn attach_nat(&mut self, nat: Option<Nat>, local_ntp: bool) -> Result<(), String> {
        match self {
            Self::Classic(m) => m.bus.attach_nat(nat, local_ntp),
            Self::S3(m) => m.bus.attach_nat(nat, local_ntp),
            Self::C3(m) => m.bus.attach_nat(nat, local_ntp),
        }
    }
    pub fn wifi_link(&self) -> &StationLink {
        match self {
            Self::Classic(m) => &m.bus.periph.wifi.link,
            Self::S3(m) => &m.bus.periph.wifi.link,
            Self::C3(m) => &m.bus.periph.wifi.link,
        }
    }
    pub fn wifi_link_mut(&mut self) -> &mut StationLink {
        match self {
            Self::Classic(m) => &mut m.bus.periph.wifi.link,
            Self::S3(m) => &mut m.bus.periph.wifi.link,
            Self::C3(m) => &mut m.bus.periph.wifi.link,
        }
    }
    pub fn slot_mac(&self, n: u32) -> [u8; 6] {
        match self {
            Self::Classic(m) => m.bus.periph.wifi.slot_mac(n),
            Self::S3(m) => m.bus.periph.wifi.slot_mac(n),
            Self::C3(m) => m.bus.periph.wifi.slot_mac(n),
        }
    }
    pub fn refresh_air(&mut self) {
        match self {
            Self::Classic(_) => {}
            Self::S3(m) => m.bus.refresh_tick_budget(),
            Self::C3(m) => m.bus.periph.refresh_work(),
        }
    }
    pub fn pwm_output(&self, pin: u8) -> Option<(f64, u32)> {
        match self {
            Self::Classic(m) => m.bus.pwm_output(pin),
            Self::S3(m) => m.bus.pwm_output(pin),
            Self::C3(m) => m.bus.pwm_output(pin),
        }
    }
    pub fn uart_route(&self, port: usize) -> Option<esp_soc::uart::UartRoute> {
        match self {
            Self::Classic(m) => (port < 3).then(|| m.bus.periph.uart_route(port)),
            Self::S3(m) => (port < 3).then(|| m.bus.periph.uart_route(port)),
            Self::C3(m) => (port < 2).then(|| m.bus.periph.uart_route(port)),
        }
    }
    /// 0 awake, 1 light sleep, 2 deep sleep.
    pub fn sleep(&self) -> u8 {
        match self {
            Self::Classic(m) => if m.bus.deep_sleep { 2 } else { m.bus.light_sleep as u8 },
            Self::S3(m) => 2 * m.bus.periph.rtc.deep_sleep as u8,
            Self::C3(m) => 2 * m.bus.periph.rtc.deep_sleep as u8,
        }
    }
    pub fn ble(&self) -> &esp_soc::ble::vhci::Ble {
        match self {
            Self::Classic(m) => &m.bus.ble,
            Self::S3(m) => &m.bus.ble,
            Self::C3(m) => &m.bus.ble,
        }
    }
    pub fn ble_mut(&mut self) -> &mut esp_soc::ble::vhci::Ble {
        match self {
            Self::Classic(m) => &mut m.bus.ble,
            Self::S3(m) => &mut m.bus.ble,
            Self::C3(m) => &mut m.bus.ble,
        }
    }
    fn enable_ble(&mut self, id: &str, elf: Option<&[u8]>) {
        let Some(parsed) = elf.and_then(|e| esp_soc::elf::parse(e).ok()).filter(|p| p.by_name.contains_key("esp_bt_controller_init")) else { return };
        let on = match self {
            Self::Classic(m) => m.bus.enable_ble(&parsed),
            Self::S3(m) => m.bus.enable_ble(&parsed),
            Self::C3(m) => m.bus.enable_ble(&parsed),
        };
        match on {
            Ok(()) => self.ble_mut().lines.keep(),
            Err(e) => eprintln!("Bluetooth is unavailable on {id}: {e}"),
        }
    }
    pub fn serial_input(&mut self, data: &[u8]) {
        match self {
            Self::Classic(m) => m.bus.serial_input(data),
            Self::S3(m) => m.bus.serial_input(data),
            Self::C3(m) => m.bus.serial_input(data),
        }
    }
    pub fn uart_input(&mut self, n: usize, data: &[u8]) {
        match self {
            Self::Classic(m) => m.bus.uart_input(n, data),
            Self::S3(m) => m.bus.uart_input(n, data),
            Self::C3(m) => m.bus.uart_input(n, data),
        }
    }
    pub fn core_waiting(&self, i: usize) -> bool {
        match self {
            Self::Classic(m) => m.cores.get(i).is_some_and(|c| c.waiting),
            Self::S3(m) => m.cores.get(i).is_some_and(|c| c.waiting),
            Self::C3(m) => m.cores.get(i).is_some_and(|c| c.waiting),
        }
    }
    pub fn sym(&self, address: u32) -> String {
        match self {
            Self::Classic(m) => m.sym(address),
            Self::S3(m) => m.sym(address),
            Self::C3(m) => m.sym(address),
        }
    }
}

pub struct Board {
    pub id: String,
    pub kind: EspKind,
    pub m: ChipMachine,
    /// console output not yet taken by the host (UART0, or USB CDC on Arduino C3)
    pub serial: Vec<u8>,
    /// why the board stopped for good, if it did
    pub fault: Option<String>,
    /// the port on this computer that leads to the board's web server
    pub web: Option<u16>,
    /// true when firmware uses USB Serial/JTAG for its console (Arduino C3 with CDCOnBoot=cdc)
    usb_console: bool,
    /// instructions and cycles at the last look, for the rate
    measured: (u64, u64),
}

pub(crate) fn board_mac(id: &str, prefix: [u8; 3]) -> [u8; 6] {
    let h = id.bytes().fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193)).to_be_bytes();
    [prefix[0], prefix[1], prefix[2], h[0] ^ h[3], h[1], h[2] & 0xfc]
}

impl Board {
    /// A classic ESP32 fresh out of power-on, holding `firmware`.
    pub fn new(id: &str, rom: &[u8], firmware: &Firmware) -> Result<Board, String> {
        Self::new_kind(id, EspKind::Classic, rom, firmware)
    }

    /// A board of `kind` fresh out of power-on, holding `firmware`. Its MAC
    /// address comes from its name, so it stays the same from one run to the next.
    pub fn new_kind(id: &str, kind: EspKind, rom: &[u8], firmware: &Firmware) -> Result<Board, String> {
        let mac = board_mac(id, kind.mac_prefix());
        let flash_size = kind.flash_size();
        // Arduino C3 uses USB Serial/JTAG (CDCOnBoot=cdc); MicroPython 1.29.0 on C3 uses UART0.
        let usb_console = kind == EspKind::C3 && !crate::bench::persistent::is_micropython_image(&firmware.flash);
        let mut machine = match kind {
            EspKind::Classic => {
                let mut m = esp32::machine(mac, flash_size);
                m.console.mask = 0;
                m.load_rom(rom)?;
                m.write_flash(0, &firmware.flash)?;
                if let Some(elf) = &firmware.elf { m.add_symbols(elf)?; }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::Classic(m)
            }
            EspKind::S3 => {
                let mut m = esp32s3::machine(mac);
                m.bus.set_flash_size(flash_size);
                m.bus.set_psram_size(8 << 20)?;
                m.console.mask = 0;
                m.load_rom(rom)?;
                m.write_flash(0, &firmware.flash)?;
                if let Some(elf) = &firmware.elf { m.add_symbols(elf)?; }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::S3(m)
            }
            EspKind::C3 => {
                let mut m = esp32c3::machine(mac, flash_size);
                m.console.mask = 0;
                m.load_rom(rom)?;
                m.write_flash(0, &firmware.flash)?;
                if let Some(elf) = &firmware.elf { m.add_symbols(elf)?; }
                m.bus.periph.wifi.link.attach_peers();
                m.boot_rom();
                ChipMachine::C3(m)
            }
        };
        machine.enable_ble(id, firmware.elf.as_deref());
        Ok(Board { id: id.into(), kind, m: machine, serial: Vec::new(), fault: None, web: None, usb_console, measured: (0, 0) })
    }

    /// Raw chip cycles.
    pub fn cycles(&self) -> u64 { self.m.cycles() }

    /// Elapsed chip time scaled to the bench's 240 MHz clock.
    pub fn bench_cycles(&self) -> u64 {
        let (num, den) = self.kind.scale();
        self.cycles().saturating_mul(den) / num
    }

    /// Microseconds on the chip's own clock, which its Wi-Fi hardware counts in too.
    pub fn chip_us(&self) -> u64 { self.bench_cycles() / crate::parts::US }

    /// Sends host bytes to whichever console port the running firmware listens on.
    pub fn send_serial(&mut self, bytes: &[u8]) {
        match self.kind {
            EspKind::Classic => self.m.serial_input(bytes),
            EspKind::S3 => self.m.uart_input(0, bytes),
            EspKind::C3 if self.usb_console => self.m.serial_input(bytes),
            EspKind::C3 => self.m.uart_input(0, bytes),
        }
    }

    /// Runs the board until `bench_cycle` (240 MHz ticks since this board started).
    pub fn run_to(&mut self, bench_cycle: u64) {
        let (num, den) = self.kind.scale();
        let cycle = bench_cycle.saturating_mul(num) / den;
        let usb = self.usb_console;
        macro_rules! step {
            ($m:expr) => {{
                while self.fault.is_none() && $m.bus.cycles() < cycle {
                    $m.max_cycles = cycle;
                    match $m.run(u64::MAX) {
                        Stop::Halted => break,
                        Stop::SwReset => { $m.reboot(); }
                        other => self.fault = Some(format!("{other:?}")),
                    }
                }
                $m.drain_console();
                if usb { self.serial.append(&mut $m.console.usb); } else { self.serial.append(&mut $m.console.uart0); }
            }};
        }
        match &mut self.m {
            ChipMachine::Classic(m) => step!(m),
            ChipMachine::S3(m) => step!(m),
            ChipMachine::C3(m) => step!(m),
        }
    }

    /// Runs a single instruction on each core.
    pub fn step(&mut self) {
        macro_rules! one {
            ($m:expr) => {{
                let quantum = std::mem::replace(&mut $m.quantum, 1);
                $m.max_cycles = u64::MAX;
                if self.fault.is_none() { $m.run(1); }
                $m.quantum = quantum;
            }};
        }
        match &mut self.m {
            ChipMachine::Classic(m) => one!(m),
            ChipMachine::S3(m) => one!(m),
            ChipMachine::C3(m) => one!(m),
        }
    }

    /// The function at `address` in the running program, as `name + offset`.
    pub fn function(&self, address: u32) -> String {
        let s = self.m.sym(address);
        let (name, offset) = s.split_once('+').unwrap_or((&s, ""));
        let plain = cpp_demangle::Symbol::new(name).ok().and_then(|d| d.demangle(&Default::default()).ok()).unwrap_or(name.into());
        if offset.is_empty() { plain } else { format!("{plain} + {offset}") }
    }

    /// What the processor core(s) are doing right now, for the page.
    pub fn look(&mut self) -> Value {
        let disasm_lines = |text: String| -> Vec<Value> {
            text.lines().filter_map(|l| {
                let (at, rest) = l.split_once(": ")?;
                Some(json!([at, rest.get(..30).unwrap_or(rest).trim()]))
            }).collect()
        };
        let (arch, hz, cores, n, t) = match &mut self.m {
            ChipMachine::Classic(m) => {
                let pcs: Vec<(u32, u32, [u32; 16], u32, bool)> = (0..m.cores.len()).map(|i| {
                    let c = &m.cores[i];
                    let a = std::array::from_fn(|r| c.get_ar(r as u8));
                    (c.pc, (c.get_ar(0) & 0x3fff_ffff | 0x4000_0000).wrapping_sub(3), a, c.ps, c.waiting)
                }).collect();
                let mut out = Vec::with_capacity(pcs.len());
                for (pc, ra, a, ps, waiting) in pcs {
                    let code = disasm_lines(m.disasm(pc, 9));
                    let name = m.sym(pc);
                    let from_sym = m.sym(ra);
                    out.push(json!({ "pc": format!("{pc:08x}"), "in": demangle_sym(&name), "from": demangle_sym(&from_sym),
                        "a": a.iter().map(|v| format!("{v:08x}")).collect::<Vec<_>>(), "ps": format!("{ps:08x}"), "waiting": waiting, "code": code }));
                }
                ("Xtensa LX6", 240, out, m.insns(), m.bus.cycles())
            }
            ChipMachine::S3(m) => {
                let pcs: Vec<(u32, u32, [u32; 16], u32, bool)> = (0..m.cores.len()).map(|i| {
                    let c = &m.cores[i];
                    let a = std::array::from_fn(|r| c.get_ar(r as u8));
                    (c.pc, (c.get_ar(0) & 0x3fff_ffff | 0x4000_0000).wrapping_sub(3), a, c.ps, c.waiting)
                }).collect();
                let mut out = Vec::with_capacity(pcs.len());
                for (pc, ra, a, ps, waiting) in pcs {
                    let code = disasm_lines(m.disasm(pc, 9));
                    let name = m.sym(pc);
                    let from_sym = m.sym(ra);
                    out.push(json!({ "pc": format!("{pc:08x}"), "in": demangle_sym(&name), "from": demangle_sym(&from_sym),
                        "a": a.iter().map(|v| format!("{v:08x}")).collect::<Vec<_>>(), "ps": format!("{ps:08x}"), "waiting": waiting, "code": code }));
                }
                ("Xtensa LX7", 240, out, m.insns(), m.bus.cycles())
            }
            ChipMachine::C3(m) => {
                let c = &m.cores[0];
                let (pc, x, mstatus, waiting) = (c.pc, c.x, c.mstatus, c.waiting);
                let code = disasm_lines(m.disasm(pc, 9));
                let name = m.sym(pc);
                let from_sym = m.sym(x[1]);
                let out = vec![json!({
                    "pc": format!("{pc:08x}"), "in": demangle_sym(&name), "from": demangle_sym(&from_sym),
                    "x": x.iter().map(|v| format!("{v:08x}")).collect::<Vec<_>>(),
                    "mstatus": format!("{mstatus:08x}"), "waiting": waiting, "code": code
                })];
                ("RV32IMC", 160, out, m.insns(), m.bus.cycles())
            }
        };
        let seconds = t.saturating_sub(self.measured.1) as f64 / self.kind.hz() as f64;
        let mips = if seconds > 0.0 { n.saturating_sub(self.measured.0) as f64 / seconds / 1e6 } else { 0.0 };
        self.measured = (n, t);
        json!({ "cores": cores, "arch": arch, "hz": hz, "mips": (mips * 10.0).round() / 10.0, "cycles": t })
    }

    /// Its address on the router's network, once it has joined.
    pub fn address(&self) -> Option<String> {
        let link = self.m.wifi_link();
        let joined = link.ap().is_some_and(|a| a.state == esp_soc::wifi::StaState::Associated);
        let net = link.net().filter(|n| joined && n.dhcp_acks > 0)?;
        Some(net.sta_ip.map(|b| b.to_string()).join("."))
    }

    /// The channel its radio is tuned to, once the radio is on.
    pub fn channel(&self) -> Option<u8> {
        if !self.radio() { return None; }
        let tuned = match &self.m {
            ChipMachine::Classic(m) => m.bus.periph.analog.channel(),
            ChipMachine::S3(m) => decode_channel(m.bus.periph.i2c_mst.ram.read(0xc4)),
            ChipMachine::C3(m) => decode_channel(m.bus.periph.i2c_mst.ram.read(0xc4)),
        };
        self.m.wifi_link().ap_channel(self.chip_us(), tuned).or(tuned)
    }
    pub fn radio(&self) -> bool {
        match &self.m {
            ChipMachine::Classic(m) => m.bus.periph.wifi.clock_enabled,
            ChipMachine::S3(m) => decode_channel(m.bus.periph.i2c_mst.ram.read(0xc4)).is_some(),
            ChipMachine::C3(m) => decode_channel(m.bus.periph.i2c_mst.ram.read(0xc4)).is_some(),
        }
    }
}

fn demangle_sym(s: &str) -> String {
    let (name, offset) = s.split_once('+').unwrap_or((s, ""));
    let plain = cpp_demangle::Symbol::new(name).ok().and_then(|d| d.demangle(&Default::default()).ok()).unwrap_or(name.into());
    if offset.is_empty() { plain } else { format!("{plain} + {offset}") }
}

/// Airtime of an 802.11b frame at 1 Mbit/s, the rate ESP-NOW uses: long preamble, then 8 us a byte.
pub fn airtime_us(len: usize) -> u64 { 192 + 8 * (len as u64 + 4) }

/// Received signal in dBm between two boards on the table: free space at 2.4 GHz, less what the
/// two small antennas lose.
pub fn signal(a: &Value, b: &Value, tx_dbm: f64, antenna_loss_db: f64) -> f64 {
    let d = |key: &str| a[key].as_f64().unwrap_or(0.0) - b[key].as_f64().unwrap_or(0.0);
    let metres = ((d("x").powi(2) + d("y").powi(2) + d("z").powi(2)).sqrt() / 1000.0).max(0.03);
    tx_dbm - 2.0 * antenna_loss_db - 40.05 - 20.0 * metres.log10()
}

/// An action frame in flight. Both processor families share the same radio
/// clock, receiver sensitivity, distance model and packet-loss settings.
pub(crate) struct Transmission {
    pub source: String,
    pub port: Option<(usize, u8)>,
    /// Every board on the channel hears it, not only the ones it is addressed to.
    pub air: bool,
    pub channel: Option<u8>,
    pub ht_center: Option<u8>,
    pub pose: Value,
    pub power: f64,
    pub loss: f64,
    pub frame: Vec<u8>,
    pub arrives: u64,
}
impl Transmission {
    pub fn heard(&self, pose: &Value, sensitivity: f64, loss: f64, noise: &mut crate::parts::Noise) -> Option<i8> {
        let dbm = signal(&self.pose, pose, self.power, self.loss);
        let lost = noise.uniform() * 100.0 < loss;
        (dbm >= sensitivity && !lost).then(|| dbm.round().clamp(-127.0, 20.0) as i8)
    }
}
