//! Turns source code into a flash image with the toolchains on this computer.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

/// One build at a time: a build already uses every core, and all of them share one build folder,
/// so that the ESP32 core and the libraries are only compiled once.
static BUILDING: Mutex<()> = Mutex::new(());
const ESP_TARGETS: &[(&str, &str)] = &[
    ("esp32", "esp32:esp32:esp32"),
    ("esp32s3", "esp32:esp32:esp32s3:FlashMode=qio,FlashSize=8M,PartitionScheme=default_8MB,PSRAM=opi,CDCOnBoot=default"),
    ("esp32c3", "esp32:esp32:esp32c3:FlashSize=4M,CDCOnBoot=cdc"),
];

pub fn safe_name(s: &str) -> bool { !s.is_empty() && s.len() < 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') }

/// What to do about a computer without Arduino CLI.
const NO_CLI: &str = "This needs Arduino CLI, which is not on this computer. Get it from arduino.github.io/arduino-cli, start this app again, then install the board's core from the project menu under Examples.";

pub fn arduino_cli() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("ARDUINO_CLI") { return Some(PathBuf::from(p)).filter(|p| p.is_file()); }
    let file = if cfg!(windows) { "arduino-cli.exe" } else { "arduino-cli" };
    if let Some(path) = std::env::var_os("PATH") {
        if let Some(cli) = std::env::split_paths(&path).filter(|dir| dir.is_absolute()).map(|dir| dir.join(file)).find(|p| p.is_file()) {
            return Some(cli);
        }
    }
    if !cfg!(windows) { return None; }
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("Programs");
    let bundled = "resources/app/lib/backend/resources/arduino-cli.exe";
    [local.join("Arduino IDE").join(bundled), local.join("arduino-ide").join(bundled), PathBuf::from("C:/Program Files/Arduino IDE").join(bundled)].into_iter().find(|p| p.exists())
}

/// What a board runs: its whole flash chip, and the program with its function names if there is one.
#[derive(Clone, Debug, Default)]
pub struct Firmware { pub flash: Vec<u8>, pub elf: Option<Vec<u8>> }

/// Builds an Arduino sketch for the classic ESP32. `line` gets the compiler's output.
pub fn arduino(root: &Path, source: &str, line: &mut dyn FnMut(&str)) -> Result<Firmware, String> {
    arduino_for(root, "esp32", source, line)
}

/// Builds an Arduino sketch for `kind` (`esp32`, `esp32s3`, or `esp32c3`). `line` gets the compiler's output.
pub fn arduino_for(root: &Path, kind: &str, source: &str, line: &mut dyn FnMut(&str)) -> Result<Firmware, String> {
    let fqbn = lookup_fqbn(ESP_TARGETS, kind).ok_or_else(|| format!("Unsupported ESP32 board kind: {kind}"))?;
    let cli = arduino_cli().ok_or(NO_CLI)?;
    let io = |e: std::io::Error| e.to_string();
    let root = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let user_dir = root.join("arduino");
    let libraries = user_dir.join("libraries");
    let libs_digest = libraries_digest(&libraries).map_err(io)?;
    let libs_hex = hex(&libs_digest);
    let key = cache_key_for(fqbn, source, &libs_digest);
    let image = root.join(".cache/images").join(format!("{}.bin", hex(&key)));
    let cached = || {
        let flash = std::fs::read(&image).ok()?;
        // what is used stays longest
        let _ = std::fs::File::options().append(true).open(&image).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        Some(Firmware { flash, elf: std::fs::read(image.with_extension("elf")).ok() })
    };
    if let Some(done) = cached() { line("Unchanged since an earlier build."); return Ok(done); }

    let _one = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(done) = cached() { return Ok(done); }
    let build_root = if kind == "esp32" { root.join(".cache/build") } else { root.join(".cache/build").join(kind) };
    let (sketch, out) = (build_root.join("sketch"), build_root.join("out"));
    for dir in [&sketch, &out, image.parent().unwrap()] { std::fs::create_dir_all(dir).map_err(io)?; }
    // another lab on this computer may be building in the same folder
    let lock = std::fs::File::create(build_root.join("lock")).map_err(io)?;
    lock.lock().map_err(io)?;
    // If library contents changed (even with identical mtime), drop cached sketch and library
    // objects so arduino-cli recompiles them while keeping the ESP32 core warm.
    let libs_stamp = build_root.join("libraries.sha256");
    if std::fs::read_to_string(&libs_stamp).ok().as_deref() != Some(libs_hex.as_str()) {
        for dir in [out.join("sketch"), out.join("libraries")] {
            if let Err(e) = std::fs::remove_dir_all(&dir) { if e.kind() != std::io::ErrorKind::NotFound { return Err(io(e)); } }
        }
    }
    for old in [out.join("sketch.ino.elf"), out.join("sketch.ino.merged.bin")] {
        if let Err(e) = std::fs::remove_file(&old) { if e.kind() != std::io::ErrorKind::NotFound { return Err(io(e)); } }
    }
    std::fs::write(sketch.join("sketch.ino"), source).map_err(io)?;
    if !out.join("core").exists() { line("The first build also compiles the ESP32 core. Later builds are much faster."); }
    let mut child = Command::new(cli)
        .args(["compile", "--no-color", "-b", fqbn, "--build-path"]).arg(&out).arg(&sketch)
        .env("ARDUINO_DIRECTORIES_USER", &user_dir)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(io)?;
    // stdout only carries the summary; the compiler's messages come on stderr
    let stdout = child.stdout.take().unwrap();
    let summary = std::thread::spawn(move || BufReader::new(stdout).lines().map_while(Result::ok).collect::<Vec<_>>());
    let folder = format!("{}/", sketch.display()).replace('/', std::path::MAIN_SEPARATOR_STR);
    for l in BufReader::new(child.stderr.take().unwrap()).lines().map_while(Result::ok) { line(&l.replace(&folder, "")); }
    let ok = child.wait().map_err(io)?.success();
    for l in summary.join().unwrap_or_default().iter().filter(|l| l.contains("bytes")) { line(l); }
    if !ok { return Err("The build failed. The messages above say where.".into()); }
    std::fs::copy(out.join("sketch.ino.elf"), image.with_extension("elf")).map_err(io)?;
    std::fs::copy(out.join("sketch.ino.merged.bin"), &image).map_err(|e| format!("No flash image after the build: {e}"))?;
    std::fs::write(&libs_stamp, &libs_hex).map_err(io)?;
    prune_images(image.parent().unwrap(), image_cache_bytes());
    cached().ok_or("The flash image could not be read.".into())
}

#[cfg(test)]
fn cache_key(source: &str, libs_digest: &[u8; 32]) -> [u8; 32] {
    cache_key_for("esp32:esp32:esp32", source, libs_digest)
}

fn cache_key_for(fqbn: &str, source: &str, libs_digest: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"esp32-lab-arduino-v1\0");
    update_bytes(&mut h, fqbn.as_bytes());
    update_bytes(&mut h, source.as_bytes());
    h.update(libs_digest);
    h.finish()
}

/// Deterministically hashes a libraries folder tree (relative paths, entry kinds, file contents,
/// additions, and removals) without depending on mtimes, root path, or traversal order.
/// Tracks active canonical directories to break symlink cycles and memoizes self-contained subtrees.
fn libraries_digest(libraries: &Path) -> std::io::Result<[u8; 32]> {
    match std::fs::metadata(libraries) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{} is not a directory.", libraries.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Sha256::digest(b"D")),
        Err(e) => return Err(e),
    }
    let mut active = Vec::new();
    let mut memo = HashMap::new();
    Ok(hash_dir(libraries, &mut active, &mut memo)?.0)
}

fn hash_dir(dir: &Path, active: &mut Vec<PathBuf>, memo: &mut HashMap<PathBuf, [u8; 32]>) -> std::io::Result<([u8; 32], Option<usize>)> {
    let canon = std::fs::canonicalize(dir)?;
    if let Some(pos) = active.iter().position(|p| p == &canon) {
        let mut h = Sha256::new();
        h.update(b"C");
        h.update(&(active.len() - pos).to_le_bytes());
        return Ok((h.finish(), Some(pos)));
    }
    if let Some(&digest) = memo.get(&canon) { return Ok((digest, None)); }

    let my_pos = active.len();
    active.push(canon.clone());
    let result = (|| -> std::io::Result<([u8; 32], Option<usize>)> {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            entries.push((entry.file_name().as_encoded_bytes().to_vec(), entry.path()));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        let mut h = Sha256::new();
        h.update(b"D");
        let mut min_cycle: Option<usize> = None;
        for (name, path) in entries {
            update_bytes(&mut h, &name);
            let sym_meta = std::fs::symlink_metadata(&path)?;
            let is_symlink = sym_meta.file_type().is_symlink();
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_dir() => {
                    h.update(b"d");
                    let (sub, cycle) = hash_dir(&path, active, memo)?;
                    h.update(&sub);
                    if let Some(pos) = cycle { min_cycle = Some(min_cycle.map_or(pos, |m| m.min(pos))); }
                }
                Ok(meta) if meta.is_file() => {
                    h.update(b"f");
                    h.update(&hash_file(&path)?);
                }
                Ok(_) => {
                    h.update(b"x");
                    update_bytes(&mut h, format!("{:?}", sym_meta.file_type()).as_bytes());
                }
                Err(_) if is_symlink => {
                    h.update(b"l");
                    let target = std::fs::read_link(&path).map(|p| p.as_os_str().as_encoded_bytes().to_vec()).unwrap_or_default();
                    update_bytes(&mut h, &target);
                }
                Err(e) => return Err(e),
            }
        }
        Ok((h.finish(), min_cycle))
    })();
    active.pop();
    let (digest, min_cycle) = result?;
    if min_cycle.is_none_or(|pos| pos >= my_pos) { memo.insert(canon, digest); }
    Ok((digest, min_cycle.filter(|&pos| pos < my_pos)))
}

fn hash_file(path: &Path) -> std::io::Result<[u8; 32]> {
    let mut file = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut len = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 { break; }
        len += n as u64;
        h.update(&buf[..n]);
    }
    let content = h.finish();
    let mut out = Sha256::new();
    out.update(&len.to_le_bytes());
    out.update(&content);
    Ok(out.finish())
}

fn update_bytes(h: &mut Sha256, bytes: &[u8]) {
    h.update(&(bytes.len() as u64).to_le_bytes());
    h.update(bytes);
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes { s.push(HEX[(b >> 4) as usize] as char); s.push(HEX[(b & 0x0f) as usize] as char); }
    s
}

/// Minimal FIPS 180-4 SHA-256 so cache keys are deterministic across runs, hosts, and Rust versions.
struct Sha256 { state: [u32; 8], buf: [u8; 64], buf_len: usize, total_len: u64 }
impl Sha256 {
    fn new() -> Sha256 {
        Sha256 {
            state: [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
            buf: [0; 64], buf_len: 0, total_len: 0,
        }
    }
    fn digest(data: &[u8]) -> [u8; 32] { let mut h = Sha256::new(); h.update(data); h.finish() }
    fn update(&mut self, mut data: &[u8]) {
        self.total_len += data.len() as u64;
        while !data.is_empty() {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 { let block = self.buf; self.compress(&block); self.buf_len = 0; }
        }
    }
    fn finish(mut self) -> [u8; 32] {
        let bits = self.total_len * 8;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bits.to_be_bytes());
        let block = self.buf;
        self.compress(&block);
        let mut out = [0u8; 32];
        for (chunk, word) in out.chunks_exact_mut(4).zip(self.state) { chunk.copy_from_slice(&word.to_be_bytes()); }
        out
    }
    fn compress(&mut self, block: &[u8; 64]) {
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
        let mut w = [0u32; 64];
        for (i, c) in block.chunks_exact(4).enumerate() { w[i] = u32::from_be_bytes(c.try_into().unwrap()); }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g; g = f; f = e; e = d.wrapping_add(t1); d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        for (dst, add) in self.state.iter_mut().zip([a, b, c, d, e, f, g, h]) { *dst = dst.wrapping_add(add); }
    }
}

/// The official MicroPython firmware for classic ESP32, on an otherwise empty flash chip.
pub fn micropython(root: &Path) -> Result<Firmware, String> {
    micropython_for(root, "esp32")
}

/// The official MicroPython firmware for `kind` (`esp32`, `esp32s3`, or `esp32c3`).
pub fn micropython_for(root: &Path, kind: &str) -> Result<Firmware, String> {
    let (file_name, size, offset) = match kind {
        "esp32" => ("roms/micropython-1.29.0-esp32.bin", 4 << 20, 0x1000),
        "esp32s3" => ("roms/micropython-1.29.0-esp32s3.bin", 8 << 20, 0x0),
        "esp32c3" => ("roms/micropython-1.29.0-esp32c3.bin", 4 << 20, 0x0),
        _ => return Err(format!("MicroPython is not available for {kind}.")),
    };
    let file = root.join(file_name);
    let app = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(Firmware { flash: flash_sized(size, &[(offset, app)])?, elf: None })
}

/// Lays files out on a flash chip of `size` bytes.
fn flash_sized(size: usize, files: &[(usize, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut chip = vec![0xff; size];
    let mb = size / (1 << 20);
    for (at, bytes) in files {
        chip.get_mut(*at..at + bytes.len())
            .ok_or_else(|| format!("The firmware does not fit on a {mb} MB flash chip."))?
            .copy_from_slice(bytes);
    }
    Ok(chip)
}

/// Loads what any other toolchain made for the classic ESP32.
pub fn load(path: &Path) -> Result<Firmware, String> {
    load_for(path, "esp32")
}

/// Loads what any other toolchain made for `kind`: a merged .bin, an ESP-IDF `build` folder, or a PlatformIO
/// `.pio/build/<board>` folder.
pub fn load_for(path: &Path, kind: &str) -> Result<Firmware, String> {
    if !path.exists() { return Err(format!("{} was not found.", path.display())); }
    let (size, boot_off) = match kind {
        "esp32s3" => (8 << 20, 0x0),
        "esp32c3" => (4 << 20, 0x0),
        _ => (4 << 20, 0x1000),
    };
    let read = |p: &Path| std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()));
    let elf_in = |dir: &Path| std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "elf")).and_then(|p| std::fs::read(p).ok());
    if path.is_file() {
        let bytes = read(path)?;
        return if bytes.get(boot_off) == Some(&0xe9) { Ok(Firmware { flash: bytes, elf: None }) } else { Err("This is not a full flash image. Give a merged .bin that starts at address 0, or the build folder.".into()) };
    }
    if let Ok(args) = std::fs::read(path.join("flasher_args.json")) {
        let args: serde_json::Value = serde_json::from_slice(&args).map_err(|e| format!("flasher_args.json: {e}"))?;
        let files = args["flash_files"].as_object().ok_or("flasher_args.json names no files.")?;
        let files = files.iter().map(|(at, name)| {
            let at = usize::from_str_radix(at.trim_start_matches("0x"), 16).map_err(|_| format!("flasher_args.json: bad address {at}"))?;
            Ok((at, read(&path.join(name.as_str().unwrap_or("")))?))
        }).collect::<Result<Vec<_>, String>>()?;
        return Ok(Firmware { flash: flash_sized(size, &files)?, elf: elf_in(path) });
    }
    if path.join("firmware.bin").exists() {
        let files = [(boot_off, "bootloader.bin"), (0x8000, "partitions.bin"), (0x10000, "firmware.bin")].map(|(at, n)| read(&path.join(n)).map(|b| (at, b)));
        return Ok(Firmware { flash: flash_sized(size, &files.into_iter().collect::<Result<Vec<_>, _>>()?)?, elf: elf_in(path) });
    }
    Err(format!("{} holds no firmware. Give a merged .bin, an ESP-IDF build folder, or a PlatformIO .pio/build/<board> folder.", path.display()))
}
/// When a file or folder that `load` takes was last built.
pub fn built_at(path: &Path) -> Option<std::time::SystemTime> {
    if path.is_file() { return path.metadata().ok()?.modified().ok(); }
    std::fs::read_dir(path).ok()?.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "bin")).filter_map(|e| e.metadata().ok()?.modified().ok()).max()
}

/// Asks the Arduino library index, or adds one of its libraries to this lab's own folder.
fn library(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let cli = arduino_cli().ok_or(NO_CLI)?;
    let out = Command::new(cli).arg("lib").args(args).env("ARDUINO_DIRECTORIES_USER", root.join("arduino")).stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(out.stdout) } else { Err(String::from_utf8_lossy(&out.stderr).trim().into()) }
}
/// The Arduino cores behind the programmable boards, the versions that were tested here, and the index that
/// lists a core that is not Arduino's own.
const CORES: [(&str, &str, Option<&str>); 3] = [
    ("arduino:avr", "1.8.8", None),
    ("esp32:esp32", "3.3.5", Some("https://espressif.github.io/arduino-esp32/package_esp32_index.json")),
    ("esp8266:esp8266", "3.1.2", Some("https://arduino.esp8266.com/stable/package_esp8266com_index.json")),
];
/// Installs one of those cores with Arduino CLI, which can take minutes. `say` hears each step.
pub fn install_core(id: &str, mut say: impl FnMut(&str)) -> Result<(), String> {
    let (_, version, index) = CORES.iter().find(|c| c.0 == id).ok_or("This app has no board that needs that core.")?;
    let package = format!("{id}@{version}");
    let cli = arduino_cli().ok_or(NO_CLI)?;
    let _one = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    for step in [&["core", "update-index"][..], &["core", "install", &package, "--skip-post-install"][..]] {
        let mut child = Command::new(&cli).args(step).arg("--no-color").args(index.iter().flat_map(|url| ["--additional-urls", url]))
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
        let mut errors = child.stderr.take().unwrap();
        let errors = std::thread::spawn(move || { let mut text = String::new(); let _ = errors.read_to_string(&mut text); text });
        for line in BufReader::new(child.stdout.take().unwrap()).split(b'\n').map_while(Result::ok) {
            let line = String::from_utf8_lossy(&line); let line = line.rsplit('\r').next().unwrap_or("").trim(); if !line.is_empty() { say(line); }
        }
        let status = child.wait().map_err(|e| e.to_string())?; let errors = errors.join().unwrap_or_default();
        if !status.success() { return Err(errors.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("Arduino CLI stopped.").into()); }
    }
    Ok(())
}
pub fn install(root: &Path, name: &str) -> Result<(), String> {
    if name.starts_with('-') { return Err("Bad library name.".into()); }
    let _one = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    library(root, &["install", name]).map(|_| ())
}
pub fn search(root: &Path, text: &str) -> Result<serde_json::Value, String> {
    if text.starts_with('-') { return Err("Bad search text.".into()); }
    let all: serde_json::Value = serde_json::from_slice(&library(root, &["search", text, "--json", "--omit-releases-details"])?).map_err(|e| e.to_string())?;
    let found = all["libraries"].as_array().map(Vec::as_slice).unwrap_or_default().iter().take(40);
    Ok(found.map(|l| serde_json::json!({ "name": l["name"], "about": l["latest"]["sentence"], "by": l["latest"]["author"], "version": l["latest"]["version"] })).collect())
}

/// The libraries in a folder, by name.
pub fn installed(libraries: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(libraries).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    static SEQ: AtomicUsize = AtomicUsize::new(0);
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let seq = SEQ.fetch_add(1, Ordering::Relaxed);
            let p = std::env::temp_dir().join(format!("esp32-lab-builder-{tag}-{}-{nanos}-{seq}", std::process::id()));
            std::fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
    }
    impl Drop for TempDir { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(hex(&Sha256::digest(b"")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(hex(&Sha256::digest(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        // Cross 56-byte padding boundary and multi-block compression.
        assert_eq!(hex(&Sha256::digest(&[b'a'; 56])), "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a");
        assert_eq!(hex(&Sha256::digest(&[b'a'; 128])), "6836cf13bac400e9105071cd6af47084dfacad4e5e302c94bfed24e013afb73e");
    }

    #[test]
    fn libraries_digest_tracks_content_paths_additions_removals_without_churn() {
        let a = TempDir::new("a");
        let b = TempDir::new("b");
        let libs_a = a.0.join("arduino/libraries");
        let libs_b = b.0.join("arduino/libraries");

        // Missing and empty libraries folders yield the same deterministic digest.
        let empty = libraries_digest(&libs_a).unwrap();
        std::fs::create_dir_all(&libs_a).unwrap();
        assert_eq!(libraries_digest(&libs_a).unwrap(), empty);

        // Same content under different workspace roots produces identical digest.
        for root in [&libs_a, &libs_b] {
            std::fs::create_dir_all(root.join("Lib/src")).unwrap();
            std::fs::write(root.join("Lib/library.properties"), "name=Lib\nversion=1.0.0\n").unwrap();
            std::fs::write(root.join("Lib/src/Lib.h"), "#define V 111\n").unwrap();
        }
        let v1 = libraries_digest(&libs_a).unwrap();
        assert_eq!(libraries_digest(&libs_b).unwrap(), v1);

        // Touching mtime with identical contents causes no cache churn.
        let header = libs_a.join("Lib/src/Lib.h");
        let f = std::fs::OpenOptions::new().write(true).open(&header).unwrap();
        f.set_modified(SystemTime::now() + Duration::from_secs(60)).unwrap();
        drop(f);
        assert_eq!(libraries_digest(&libs_a).unwrap(), v1);

        // Same filename, same byte length, same version, same mtime: content change invalidates.
        let mtime = std::fs::metadata(&header).unwrap().modified().unwrap();
        std::fs::write(&header, "#define V 222\n").unwrap();
        std::fs::OpenOptions::new().write(true).open(&header).unwrap().set_modified(mtime).unwrap();
        let v2 = libraries_digest(&libs_a).unwrap();
        assert_ne!(v2, v1);

        // Relative path rename changes digest even with identical contents.
        std::fs::write(&header, "#define V 111\n").unwrap();
        assert_eq!(libraries_digest(&libs_a).unwrap(), v1);
        std::fs::rename(&header, libs_a.join("Lib/src/Other.h")).unwrap();
        assert_ne!(libraries_digest(&libs_a).unwrap(), v1);
        std::fs::rename(libs_a.join("Lib/src/Other.h"), &header).unwrap();
        assert_eq!(libraries_digest(&libs_a).unwrap(), v1);

        // File addition/removal and empty dir addition/removal change digest and restore cleanly.
        let extra = libs_a.join("Lib/src/Extra.h");
        std::fs::write(&extra, "").unwrap();
        let with_extra = libraries_digest(&libs_a).unwrap();
        assert_ne!(with_extra, v1);
        std::fs::remove_file(&extra).unwrap();
        assert_eq!(libraries_digest(&libs_a).unwrap(), v1);

        let empty_dir = libs_a.join("Lib/empty");
        std::fs::create_dir(&empty_dir).unwrap();
        let with_dir = libraries_digest(&libs_a).unwrap();
        assert_ne!(with_dir, v1);
        assert_ne!(with_dir, with_extra);
        std::fs::remove_dir(&empty_dir).unwrap();
        assert_eq!(libraries_digest(&libs_a).unwrap(), v1);

        // Source length-prefix separation ensures distinct sketch keys.
        assert_ne!(cache_key("a", &v1), cache_key("b", &v1));
        assert_ne!(cache_key("a", &v1), cache_key("a", &v2));
    }

    #[cfg(unix)]
    #[test]
    fn libraries_digest_handles_symlink_cycles_dags_and_targets() {
        use std::os::unix::fs::symlink;

        let t = TempDir::new("sym");
        let libs = t.0.join("libraries");
        let ext = t.0.join("external");
        std::fs::create_dir_all(libs.join("A/sub")).unwrap();
        std::fs::create_dir_all(&ext).unwrap();
        std::fs::write(ext.join("Shared.h"), "#define S 1\n").unwrap();

        // Direct self-cycle vs parent cycle both terminate and produce distinct digests.
        symlink(".", libs.join("A/self")).unwrap();
        let with_self = libraries_digest(&libs).unwrap();
        assert_eq!(libraries_digest(&libs).unwrap(), with_self);
        std::fs::remove_file(libs.join("A/self")).unwrap();
        symlink("..", libs.join("A/parent")).unwrap();
        let with_parent = libraries_digest(&libs).unwrap();
        assert_ne!(with_parent, with_self);

        // Deeper cycle escaping an intermediate directory still terminates and stays deterministic.
        symlink("../..", libs.join("A/sub/root_loop")).unwrap();
        let with_deep = libraries_digest(&libs).unwrap();
        assert_ne!(with_deep, with_parent);
        // Symlink DAG referencing A from B must not blow up or reuse an invalid ancestor-cycle memo.
        symlink(&libs.join("A"), libs.join("B")).unwrap();
        let with_dag = libraries_digest(&libs).unwrap();
        assert_ne!(with_dag, with_deep);
        assert_eq!(libraries_digest(&libs).unwrap(), with_dag);

        // External symlink target edits invalidate the digest.
        symlink(&ext, libs.join("Ext")).unwrap();
        let ext_v1 = libraries_digest(&libs).unwrap();
        std::fs::write(ext.join("Shared.h"), "#define S 2\n").unwrap();
        let ext_v2 = libraries_digest(&libs).unwrap();
        assert_ne!(ext_v2, ext_v1);

        // Dangling symlink and symlink-to-symlink file loop terminate cleanly.
        symlink(t.0.join("does-not-exist"), libs.join("Dangling")).unwrap();
        let with_dangling = libraries_digest(&libs).unwrap();
        assert_ne!(with_dangling, ext_v2);
        symlink(libs.join("LoopB"), libs.join("LoopA")).unwrap();
        symlink(libs.join("LoopA"), libs.join("LoopB")).unwrap();
        let with_file_loop = libraries_digest(&libs).unwrap();
        assert_ne!(with_file_loop, with_dangling);
        assert_eq!(libraries_digest(&libs).unwrap(), with_file_loop);
    }

    #[test]
    fn only_the_images_used_last_are_kept() {
        let t = TempDir::new("images");
        let dir = t.0.join("images");
        std::fs::create_dir_all(&dir).unwrap();
        for (i, n) in ["old", "used", "new"].iter().enumerate() {
            for (kind, len) in [("bin", 1000), ("elf", 3000)] { std::fs::write(dir.join(format!("{n}.{kind}")), vec![0; len]).unwrap(); }
            let at = std::time::SystemTime::now() - Duration::from_secs([300, 100, 200][i]);
            std::fs::File::options().append(true).open(dir.join(format!("{n}.bin"))).unwrap().set_modified(at).unwrap();
        }
        let left = || { let mut v: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect(); v.sort(); v };
        prune_images(&dir, 12000);
        assert_eq!(left().len(), 6);
        prune_images(&dir, 11999);
        assert_eq!(left(), ["new.bin", "new.elf", "used.bin", "used.elf"]);
        prune_images(&dir, 8000);
        assert_eq!(left(), ["new.bin", "new.elf", "used.bin", "used.elf"]);
        prune_images(&dir, 0);
        assert_eq!(left(), ["used.bin", "used.elf"], "the newest always stays");
    }

    #[test]
    fn sketch_cache_validates_roundtrips_rejects_corruption_and_prunes() {
        let t = TempDir::new("sketch-cache");
        let dir = t.0.join("images");
        let good_hex = b":020000040000FA\n:0400000001020304F2\n:00000001FF\n";
        let mut good_elf = vec![0u8; 96];
        good_elf[0..4].copy_from_slice(b"\x7fELF");
        good_elf[4] = 1; good_elf[5] = 1;
        good_elf[18..20].copy_from_slice(&0x5eu16.to_le_bytes());
        good_elf[28..32].copy_from_slice(&52u32.to_le_bytes());
        good_elf[42..44].copy_from_slice(&32u16.to_le_bytes());
        good_elf[44..46].copy_from_slice(&1u16.to_le_bytes());
        good_elf[52..56].copy_from_slice(&1u32.to_le_bytes()); // PT_LOAD
        good_elf[56..60].copy_from_slice(&84u32.to_le_bytes()); // p_offset
        good_elf[68..72].copy_from_slice(&12u32.to_le_bytes()); // p_filesz

        assert!(validate_ihex(good_hex));
        assert!(!validate_ihex(b":040000000102030400\n:00000001FF\n"));
        assert!(!validate_ihex(b":0400000001020304F2\n"));
        assert!(validate_xtensa_elf(&good_elf));
        let mut bad_arch = good_elf.clone();
        bad_arch[18] = 0;
        assert!(!validate_xtensa_elf(&bad_arch));

        let p_hex = dir.join("hex.cache");
        write_cached_sketch(&dir, &p_hex, good_hex, PayloadKind::IntelHex).unwrap();
        assert_eq!(read_cached_sketch(&p_hex, PayloadKind::IntelHex).as_deref(), Some(&good_hex[..]));
        // Bit flip invalidates and removes the corrupt file.
        let mut corrupt = std::fs::read(&p_hex).unwrap();
        *corrupt.last_mut().unwrap() ^= 1;
        std::fs::write(&p_hex, &corrupt).unwrap();
        assert_eq!(read_cached_sketch(&p_hex, PayloadKind::IntelHex), None);
        assert!(!p_hex.exists());

        let p_elf = dir.join("elf.cache");
        write_cached_sketch(&dir, &p_elf, &good_elf, PayloadKind::XtensaElf).unwrap();
        assert_eq!(read_cached_sketch(&p_elf, PayloadKind::XtensaElf).as_deref(), Some(&good_elf[..]));

        // Cache key changes with source, FQBN, core identity, and library digest.
        let core1 = Sha256::digest(b"core-1");
        let core2 = Sha256::digest(b"core-2");
        let lib1 = Sha256::digest(b"lib-1");
        let lib2 = Sha256::digest(b"lib-2");
        let k_uno = sketch_cache_key("avr", "uno", "arduino:avr:uno", "void setup(){}", &core1, &lib1);
        assert_ne!(k_uno, sketch_cache_key("avr", "promini", "arduino:avr:pro:cpu=16MHzatmega328", "void setup(){}", &core1, &lib1));
        assert_ne!(k_uno, sketch_cache_key("avr", "uno", "arduino:avr:uno", "void setup(){ }", &core1, &lib1));
        assert_ne!(k_uno, sketch_cache_key("avr", "uno", "arduino:avr:uno", "void setup(){}", &core2, &lib1));
        assert_ne!(k_uno, sketch_cache_key("avr", "uno", "arduino:avr:uno", "void setup(){}", &core1, &lib2));

        // Core identity detects platform.txt changes and missing dirs.
        let core_dir = t.0.join("hw/1.8.8");
        let tools_dir = t.0.join("tools/avr-gcc/7.3.0");
        std::fs::create_dir_all(&core_dir).unwrap();
        std::fs::create_dir_all(&tools_dir).unwrap();
        std::fs::write(core_dir.join("platform.txt"), "version=1.8.8\n").unwrap();
        let id1 = core_identity_from_dir(b"1.2.2", t.0.join("hw").as_path(), t.0.join("tools").as_path()).unwrap();
        std::fs::write(core_dir.join("platform.txt"), "version=1.8.9\n").unwrap();
        let id2 = core_identity_from_dir(b"1.2.2", t.0.join("hw").as_path(), t.0.join("tools").as_path()).unwrap();
        assert_ne!(id1, id2);
        assert_eq!(core_identity_from_dir(b"1.2.2", t.0.join("missing").as_path(), t.0.join("tools").as_path()), None);

        // Pruning bounds cache file count.
        for i in 0..5u8 {
            let p = dir.join(format!("item-{i}.cache"));
            write_cached_sketch(&dir, &p, good_hex, PayloadKind::IntelHex).unwrap();
        }
        prune_sketch_cache(&dir, 2, u64::MAX);
        let left = std::fs::read_dir(&dir).unwrap().filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "cache")).count();
        assert_eq!(left, 2);
        assert_eq!(lookup_fqbn(AVR_TARGETS, "promini"), Some("arduino:avr:pro:cpu=16MHzatmega328"));
        assert_eq!(lookup_fqbn(AVR_TARGETS, "mega"), Some("arduino:avr:mega:cpu=atmega2560"));
        assert_eq!(lookup_fqbn(AVR_TARGETS, "unknown"), None);
    }
}

/// Tables mapping catalog board kinds to Arduino FQBNs.
const AVR_TARGETS: &[(&str, &str)] = &[
    ("uno", "arduino:avr:uno"),
    ("nano", "arduino:avr:nano:cpu=atmega328"),
    ("promini", "arduino:avr:pro:cpu=16MHzatmega328"),
    ("mega", "arduino:avr:mega:cpu=atmega2560"),
];
const ESP8266_TARGETS: &[(&str, &str)] = &[
    ("nodemcu", "esp8266:esp8266:nodemcuv2"),
    ("d1mini", "esp8266:esp8266:d1_mini"),
];
const SKETCH_CACHE_MAGIC: &[u8; 5] = b"BLDC\x01";
const SKETCH_CACHE_MAX_FILES: usize = 64;
const SKETCH_CACHE_MAX_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Copy)]
enum PayloadKind { IntelHex, XtensaElf, EspImage }

fn lookup_fqbn<'a>(table: &[(&str, &'a str)], kind: &str) -> Option<&'a str> {
    table.iter().find_map(|(k, fqbn)| (*k == kind).then_some(*fqbn))
}

/// Compile for the AVR targets supported by the native AVR engine.
pub fn avr(root: &Path, kind: &str, source: &str) -> Result<String, String> {
    let fqbn = lookup_fqbn(AVR_TARGETS, kind).ok_or("Unsupported AVR board")?;
    let [hex] = compile_sketch(root, "avr", kind, fqbn, source, [("sketch.ino.hex", PayloadKind::IntelHex)])?;
    String::from_utf8(hex).map_err(|_| "Invalid AVR hex encoding".into())
}

/// The LX106 executes the loadable segments of the Arduino core's unstripped ELF.
/// Only allow catalog boards here. A page cannot supply flags, paths or a toolchain.
pub fn esp8266(root: &Path, kind: &str, source: &str) -> Result<Vec<u8>, String> {
    Ok(esp8266_image(root, kind, source)?.0)
}

/// Both the unstripped ELF, which runs and has the symbols, and the `.bin` for the flash, as an update sends it.
pub fn esp8266_image(root: &Path, kind: &str, source: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    let fqbn = lookup_fqbn(ESP8266_TARGETS, kind)
        .ok_or("Unsupported ESP8266 board. Select NodeMCU or D1 mini.")?;
    let [elf, bin] = compile_sketch(root, "esp8266", kind, fqbn, source, [("sketch.ino.elf", PayloadKind::XtensaElf), ("sketch.ino.bin", PayloadKind::EspImage)])?;
    Ok((elf, bin))
}

fn compile_sketch<const N: usize>(root: &Path, arch: &str, kind: &str, fqbn: &str, source: &str, files: [(&str, PayloadKind); N]) -> Result<[Vec<u8>; N], String> {
    let cli = arduino_cli().ok_or(NO_CLI)?;
    if source.len() > 1_048_576 { return Err("Sketch exceeds the 1 MiB limit.".into()); }
    let root = std::path::absolute(root).map_err(|e| e.to_string())?;
    let user_dir = root.join("arduino");
    let libs_digest = libraries_digest(&user_dir.join("libraries")).map_err(|e| e.to_string())?;
    let libs_hex = hex(&libs_digest);
    // Compute toolchain/core identity up front. If unavailable, skip the cache cleanly rather
    // than serving a potentially stale image.
    let cache_dir = root.join(".cache").join(arch).join("images");
    let cache_entry = core_identity(&cli, &user_dir, fqbn).map(|core_id| {
        let key = hex(&sketch_cache_key(arch, kind, fqbn, source, &core_id, &libs_digest));
        std::array::from_fn::<_, N, _>(|n| cache_dir.join(if n == 0 { format!("{key}.cache") } else { format!("{key}-{n}.cache") }))
    });
    let cached = || {
        let paths = cache_entry.as_ref()?;
        let found: Vec<_> = paths.iter().zip(files).map_while(|(path, (_, payload))| read_cached_sketch(path, payload)).collect();
        <[Vec<u8>; N]>::try_from(found).ok()
    };
    if let Some(found) = cached() { return Ok(found); }

    let _lock = BUILDING.lock().map_err(|_| "Build service unavailable")?;
    if let Some(found) = cached() { return Ok(found); }
    let dir = root.join(".cache").join(arch).join(kind);
    let sketch = dir.join("sketch");
    let out = dir.join("out");
    let io = |e: std::io::Error| e.to_string();
    std::fs::create_dir_all(&sketch).map_err(io)?;
    std::fs::create_dir_all(&out).map_err(io)?;
    let lock = std::fs::File::create(dir.join("lock")).map_err(io)?;
    lock.lock().map_err(io)?;
    // Recheck under the cross-process lock in case another lab finished compiling this key.
    if let Some(found) = cached() { return Ok(found); }
    let libs_stamp = dir.join("libraries.sha256");
    if std::fs::read_to_string(&libs_stamp).ok().as_deref() != Some(libs_hex.as_str()) {
        for sub in [out.join("sketch"), out.join("libraries")] {
            if let Err(e) = std::fs::remove_dir_all(&sub) { if e.kind() != std::io::ErrorKind::NotFound { return Err(io(e)); } }
        }
    }
    std::fs::write(sketch.join("sketch.ino"), source).map_err(io)?;
    let result = Command::new(&cli)
        .env("ARDUINO_DIRECTORIES_USER", &user_dir)
        .args(["compile", "--no-color", "-j", "2", "-b", fqbn, "--build-path"])
        .arg(&out).arg(&sketch).output().map_err(io)?;
    if !result.status.success() {
        let err = String::from_utf8_lossy(&result.stderr).replace(&format!("{}/", sketch.display()), "");
        if arch == "esp8266" && (err.contains("not installed") || err.contains("not found: esp8266")) {
            return Err("Install the ESP8266 Arduino core first. Run arduino-cli core install esp8266:esp8266@3.1.2 --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json".into());
        }
        if arch == "avr" && (err.contains("not installed") || err.contains("not found: arduino:avr")) {
            return Err("Install the Arduino AVR core first. Run arduino-cli core install arduino:avr".into());
        }
        return Err(err.chars().take(8192).collect());
    }
    let mut built = std::array::from_fn::<_, N, _>(|_| Vec::new());
    for (n, (file, _)) in files.iter().enumerate() { built[n] = std::fs::read(out.join(file)).map_err(|e| format!("Cannot read the {kind} build. {e}"))?; }
    let _ = std::fs::write(&libs_stamp, &libs_hex);
    if let Some(paths) = cache_entry.as_ref().filter(|_| built.iter().zip(files).all(|(bytes, (_, payload))| validate_payload(bytes, payload))) {
        for (n, (_, payload)) in files.iter().enumerate() { let _ = write_cached_sketch(&cache_dir, &paths[n], &built[n], *payload); }
    }
    Ok(built)
}

fn sketch_cache_key(arch: &str, kind: &str, fqbn: &str, source: &str, core_id: &[u8; 32], libs_digest: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"esp32-lab-sketch-cache-v1\0");
    update_bytes(&mut h, arch.as_bytes());
    update_bytes(&mut h, kind.as_bytes());
    update_bytes(&mut h, fqbn.as_bytes());
    update_bytes(&mut h, source.as_bytes());
    h.update(core_id);
    h.update(libs_digest);
    h.finish()
}

fn arduino_data_dir(cli: &Path, user_dir: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("ARDUINO_DIRECTORIES_DATA").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    if let Ok(out) = Command::new(cli)
        .args(["config", "dump", "--json"])
        .env("ARDUINO_DIRECTORIES_USER", user_dir)
        .stdin(Stdio::null()).output()
    {
        if out.status.success() {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                if let Some(data) = v["config"]["directories"]["data"].as_str().filter(|s| !s.is_empty()) {
                    return Some(PathBuf::from(data));
                }
            }
        }
    }
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Arduino15"))
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Library/Arduino15"))
    } else {
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".arduino15"))
    }
}

/// Identifies the Arduino CLI, installed core version/manifests and toolchain directories.
/// Returns `None` if any piece cannot be determined reliably so callers bypass the cache.
fn core_identity(cli: &Path, user_dir: &Path, fqbn: &str) -> Option<[u8; 32]> {
    let mut parts = fqbn.split(':');
    let pkg = parts.next()?;
    let arch = parts.next()?;
    if pkg.is_empty() || arch.is_empty() { return None; }
    let ver = Command::new(cli)
        .args(["version", "--json"])
        .env("ARDUINO_DIRECTORIES_USER", user_dir)
        .stdin(Stdio::null()).output().ok()?;
    if !ver.status.success() { return None; }
    let data = arduino_data_dir(cli, user_dir)?;
    let core_root = data.join("packages").join(pkg).join("hardware").join(arch);
    core_identity_from_dir(&ver.stdout, &core_root, &data.join("packages").join(pkg).join("tools"))
}

fn core_identity_from_dir(cli_version_json: &[u8], core_root: &Path, tools_root: &Path) -> Option<[u8; 32]> {
    let mut versions: Vec<_> = std::fs::read_dir(core_root).ok()?.filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir() || t.is_symlink()))
        .map(|e| (e.file_name().as_encoded_bytes().to_vec(), e.path()))
        .collect();
    if versions.is_empty() { return None; }
    versions.sort_by(|a, b| a.0.cmp(&b.0));

    let mut h = Sha256::new();
    h.update(b"core-id-v1\0");
    update_bytes(&mut h, cli_version_json);
    for (name, dir) in versions {
        update_bytes(&mut h, &name);
        for manifest in ["platform.txt", "boards.txt", "programmers.txt", "installed.json"] {
            let p = dir.join(manifest);
            update_bytes(&mut h, manifest.as_bytes());
            match hash_file(&p) {
                Ok(d) => { h.update(b"f"); h.update(&d); }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => { h.update(b"-"); }
                Err(_) => return None,
            }
        }
    }
    let mut tools: Vec<_> = std::fs::read_dir(tools_root).ok()?.filter_map(Result::ok)
        .map(|e| (e.file_name().as_encoded_bytes().to_vec(), e.path()))
        .collect();
    tools.sort_by(|a, b| a.0.cmp(&b.0));
    for (tool_name, tool_dir) in tools {
        update_bytes(&mut h, &tool_name);
        let mut tool_vers: Vec<_> = std::fs::read_dir(&tool_dir).into_iter().flatten().filter_map(Result::ok)
            .map(|e| e.file_name().as_encoded_bytes().to_vec())
            .collect();
        tool_vers.sort();
        h.update(&(tool_vers.len() as u64).to_le_bytes());
        for tv in tool_vers { update_bytes(&mut h, &tv); }
    }
    Some(h.finish())
}

fn validate_payload(bytes: &[u8], kind: PayloadKind) -> bool {
    match kind {
        PayloadKind::IntelHex => validate_ihex(bytes),
        PayloadKind::XtensaElf => validate_xtensa_elf(bytes),
        PayloadKind::EspImage => crate::esp8266::verify_image(bytes),
    }
}

fn hex_byte(pair: &[u8]) -> Option<u8> {
    let hi = (pair[0] as char).to_digit(16)?;
    let lo = (pair[1] as char).to_digit(16)?;
    Some(((hi << 4) | lo) as u8)
}

fn validate_ihex(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else { return false };
    let mut saw_eof = false;
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() { continue; }
        if saw_eof { return false; }
        let b = line.as_bytes();
        if b.first() != Some(&b':') || b.len() < 11 || (b.len() - 1) % 2 != 0 { return false; }
        let mut sum = 0u8;
        let mut decoded = Vec::with_capacity((b.len() - 1) / 2);
        for chunk in b[1..].chunks_exact(2) {
            let Some(v) = hex_byte(chunk) else { return false };
            sum = sum.wrapping_add(v);
            decoded.push(v);
        }
        if sum != 0 || usize::from(decoded[0]) + 5 != decoded.len() { return false; }
        if decoded[3] == 1 {
            if decoded[0] != 0 || decoded[1] != 0 || decoded[2] != 0 { return false; }
            saw_eof = true;
        }
    }
    saw_eof
}

fn validate_xtensa_elf(bytes: &[u8]) -> bool {
    if bytes.len() < 52 || &bytes[0..4] != b"\x7fELF" || bytes[4] != 1 || bytes[5] != 1 { return false; }
    let machine = u16::from_le_bytes([bytes[18], bytes[19]]);
    if machine != 0x5e { return false; }
    let phoff = u32::from_le_bytes(bytes[28..32].try_into().unwrap()) as usize;
    let phentsize = u16::from_le_bytes(bytes[42..44].try_into().unwrap()) as usize;
    let phnum = u16::from_le_bytes(bytes[44..46].try_into().unwrap()) as usize;
    if phentsize < 32 { return false; }
    let Some(table_end) = phnum.checked_mul(phentsize).and_then(|n| phoff.checked_add(n)) else { return false };
    if table_end > bytes.len() { return false; }
    let mut has_load = false;
    for i in 0..phnum {
        let off = phoff + i * phentsize;
        let p_type = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
        let p_offset = u32::from_le_bytes(bytes[off + 4..off + 8].try_into().unwrap()) as usize;
        let p_filesz = u32::from_le_bytes(bytes[off + 16..off + 20].try_into().unwrap()) as usize;
        if p_type == 1 {
            let Some(end) = p_offset.checked_add(p_filesz) else { return false };
            if end > bytes.len() { return false; }
            has_load = true;
        }
    }
    has_load
}

fn read_cached_sketch(path: &Path, payload: PayloadKind) -> Option<Vec<u8>> {
    let raw = std::fs::read(path).ok()?;
    let header_len = SKETCH_CACHE_MAGIC.len() + 32 + 8;
    if raw.len() < header_len || &raw[..5] != SKETCH_CACHE_MAGIC {
        let _ = std::fs::remove_file(path);
        return None;
    }
    let expected_digest = &raw[5..37];
    let len = u64::from_le_bytes(raw[37..45].try_into().ok()?) as usize;
    if len == 0 || raw.len() != header_len + len {
        let _ = std::fs::remove_file(path);
        return None;
    }
    let data = &raw[header_len..];
    if Sha256::digest(data) != expected_digest || !validate_payload(data, payload) {
        let _ = std::fs::remove_file(path);
        return None;
    }
    Some(data.to_vec())
}

fn write_cached_sketch(cache_dir: &Path, path: &Path, bytes: &[u8], payload: PayloadKind) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if !validate_payload(bytes, payload) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid build artifact"));
    }
    std::fs::create_dir_all(cache_dir)?;
    let lock = std::fs::File::create(cache_dir.join("lock"))?;
    lock.lock()?;
    let digest = Sha256::digest(bytes);
    let tmp = cache_dir.join(format!(".tmp.{}.{}", std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed)));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(SKETCH_CACHE_MAGIC)?;
        f.write_all(&digest)?;
        f.write_all(&(bytes.len() as u64).to_le_bytes())?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return write_res;
    }
    prune_sketch_cache(cache_dir, SKETCH_CACHE_MAX_FILES, SKETCH_CACHE_MAX_BYTES);
    Ok(())
}

/// How much room the images of ESP32 sketches may take: 1 GB, about 60 sketches, or `BENCH_CACHE_MB`.
fn image_cache_bytes() -> u64 {
    std::env::var("BENCH_CACHE_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(1024).saturating_mul(1 << 20)
}
/// Removes the images that were not used for the longest time, each with its symbols. The newest stays.
fn prune_images(dir: &Path, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut images: Vec<_> = entries.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "bin")).filter_map(|p| {
        let meta = p.metadata().ok()?;
        let elf = p.with_extension("elf").metadata().map_or(0, |m| m.len());
        Some((meta.modified().ok()?, meta.len() + elf, p))
    }).collect();
    images.sort_by_key(|i| i.0);
    let mut total = images.iter().map(|i| i.1).sum::<u64>();
    images.pop();
    for (_, len, p) in images {
        if total <= max_bytes { break; }
        let _ = std::fs::remove_file(p.with_extension("elf"));
        if std::fs::remove_file(&p).is_ok() { total -= len; }
    }
}

fn prune_sketch_cache(cache_dir: &Path, max_files: usize, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else { return };
    let mut files: Vec<_> = entries.filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "cache"))
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            Some((meta.modified().ok().unwrap_or(std::time::UNIX_EPOCH), meta.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, len, _)| *len).sum();
    if files.len() <= max_files && total <= max_bytes { return; }
    files.sort_by_key(|(mtime, _, _)| *mtime);
    let mut count = files.len();
    for (_, len, path) in files {
        if count <= max_files && total <= max_bytes { break; }
        if std::fs::remove_file(&path).is_ok() {
            count -= 1;
            total = total.saturating_sub(len);
        }
    }
}
