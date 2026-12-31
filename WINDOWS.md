# ESP32 Bench on Windows

This guide covers building, installing, upgrading, uninstalling and verifying ESP32 Bench on Windows 10/11 (x64), and what works offline.

> **Verification status:** Packaging scripts, dependency detection and `desktop/windows-installer.nsi` were compile-tested on Linux (`makensis v3.10-2`, `-V3 -WX`). An unsigned Windows x64 package (`ESP32 Bench.exe` from Electron `45.8.2` win32-x64 and `lab.exe` cross-compiled via `x86_64-pc-windows-gnu`) and LZMA NSIS installer can be built under `.cache/winverify/` with `desktop/cross-windows.cjs`. In isolated, network-disabled Wine 10.0 WoW64 prefixes, the NSIS installer/uninstaller passed 12 of 12 checks (`desktop/cross-windows-wine-test.cjs`) and packaged `lab.exe` passed `desktop/windows-sim-wine-test.cjs` (serves `/` and `/catalog.json`, refuses foreign origins, runs MicroPython on the ESP32 and drives GPIO2 to 3.28 V at about 0.5x real time, saves and keeps a project across restart). **`ESP32 Bench.exe` (the Electron window) and `start.cmd` have not been run on Windows or Wine, no clean Windows 10/11 PC has been tested, and all binaries are unsigned.**

## 1. Prerequisites and dependency detection

```cmd
npm run check:win-deps
```

`desktop/windows-deps.cjs` also accepts `--build-only`, `--runtime-only`, `--json` and `--require-build`.

| Dependency | Needed for | Detection | Setup command |
| --- | --- | --- | --- |
| Node.js `>= 22.12.0` | Running from source, packaging | `node` on `PATH` | `winget install OpenJS.NodeJS.LTS` |
| npm | Installing locked dependencies | `npm.cmd` / `npm` on `PATH` | Included with Node.js LTS |
| Rust / Cargo + MSVC Build Tools | Building `lab.exe` | `cargo.exe` on `PATH` or `%CARGO_HOME%\bin` / `%USERPROFILE%\.cargo\bin` | `winget install Rustlang.Rustup` and VS Build Tools ("Desktop development with C++") |
| NSIS 3.x (`makensis`) | Building the installer `.exe` | `MAKENSIS`, `PATH`, `%ProgramFiles%\NSIS\makensis.exe`, `%ProgramFiles(x86)%\NSIS\makensis.exe` | `winget install NSIS.NSIS` |
| VC++ 2015-2022 Redistributable (x64) | MSVC-built `lab.exe` on a clean Windows PC | `%SystemRoot%\System32\vcruntime140.dll`, `vcruntime140_1.dll`, `ucrtbase.dll` (`$WINDIR\Sysnative\` in 32-bit NSIS) | `winget install Microsoft.VCRedist.2015+.x64` |
| Arduino CLI (optional) | Arduino C++ compilation and libraries | `ARDUINO_CLI`, `PATH`, standard Arduino IDE 2 locations | `winget install ArduinoSA.CLI` |
| `esp32:esp32` core (optional) | ESP32, ESP32-S3, ESP32-C3 Arduino sketches | `arduino-cli core list --format json` | See below |
| `esp8266:esp8266@3.1.2` (optional) | NodeMCU and D1 mini sketches | Arduino CLI core list | See below |
| `arduino:avr` (optional) | Uno, Nano, Pro Mini and Mega 2560 sketches | Arduino CLI core list | `arduino-cli core install arduino:avr` |

Optional core installs (requires internet):

```cmd
arduino-cli config init
arduino-cli config add board_manager.additional_urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli core update-index
arduino-cli core install esp32:esp32
arduino-cli core update-index --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install esp8266:esp8266@3.1.2 --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install arduino:avr
```

Set `ARDUINO_CLI` if `arduino-cli.exe` is in a custom location.

## 2. Run from source on Windows

```cmd
start.cmd
```

`start.cmd` checks Node.js (`>= 22.12.0`), npm and Cargo/Rust, prints optional runtime dependency status, runs `npm ci --include=dev` if Electron is missing, and runs `npm start` (`node desktop/build.cjs && electron .`).

## 3. Build the package and installer (on Windows x64)

```cmd
npm run check:win-deps
npm ci --include=dev
npm run package:win
```

Outputs:

- Portable directory: `dist\esp32-bench-win32-x64\` containing `ESP32 Bench.exe`, `WINDOWS.md`, `.esp32-bench-package.json`, the Electron runtime, `resources\app\` (`package.json`, `MCP_README.md`, `desktop\main.cjs`, `desktop\windows-deps.cjs`, `desktop\mcp-{preload,host,client,server}.cjs`, `desktop\laptop-browser.{cjs,html}`, `desktop\laptop-browser-preload.cjs`, `desktop\laptop-browser-page.js`), and `resources\bench\` (`lab.exe`, `windows-icon.ico`, `web`, `arduino`, `roms`, `examples`).
- Per-user installer: `dist\ESP32-Bench-Setup-1.0.0-x64.exe`.

`node desktop/build.cjs` flags:

- `--out <dir>`: stage into a custom directory (refuses symlinks, roots, home/checkout ancestors, paths inside the checkout outside direct children of `dist\`, and non-empty directories without a valid `.esp32-bench-package.json` marker containing zero untracked entries).
- `--installer-out <file>`: custom installer `.exe` path (refuses symlinks, directories, `projects\`, checkout ancestors and checkout paths outside `dist\`).
- `--compressor <lzma|zlib>`: defaults to `lzma`.
- `--arch <x64|arm64>`: defaults to host arch.
- `--installer-only --stage-dir <dir>`: compile `desktop/windows-installer.nsi` from an existing staging directory without Cargo or re-staging.

`verifyStage` checks `ESP32 Bench.exe`, `lab.exe`, `web/index.html`, `web/catalog.json`, `desktop/laptop-browser.cjs`, and all three ROM/MicroPython pairs (`esp32`, `esp32s3`, `esp32c3`).

### Cross-building an unsigned package and installer from Linux

`desktop/cross-windows.cjs` builds an unsigned Windows x64 staging tree and LZMA NSIS installer under `.cache/winverify/` without touching `dist/`, `projects/`, `~/.cargo`, `~/.rustup` or system packages:

```bash
node desktop/cross-windows.cjs
# Rebuild desktop/mcp-server.cjs first if mcp/ changed:
node desktop/cross-windows.cjs --bundle
# Fast zlib test compile reusing an existing lab.exe:
node desktop/cross-windows.cjs --skip-cargo --compressor zlib --installer-out .cache/winverify/out/ESP32-Bench-Setup-test-zlib.exe
```

It downloads official `electron-v45.8.2-win32-x64.zip` (SHA256-checked against `node_modules/electron/checksums.json`), uses system or isolated `x86_64-pc-windows-gnu` Rust and MinGW-w64 toolchains, verifies `PE32+ 0x8664` for `lab.exe` and `ESP32 Bench.exe` and `PE32 0x014c` for the installer, rejects disallowed DLL imports (`libgcc*`, `libwinpthread*`, `libstdc++*`, `vcruntime*`, `msvcp*`), stages the same files as `desktop/build.cjs`, rejects symlinks, and writes `.cache/winverify/out/build-report.json`.

### Isolated Wine smoke tests (Linux only)

```bash
node desktop/cross-windows-wine-test.cjs
node desktop/windows-sim-wine-test.cjs
```

Both run inside network-disabled Wine 10.0 WoW64 prefixes with no external network (`unshare --user --map-root-user --mount --net`). `cross-windows-wine-test.cjs` checks only the NSIS installer/uninstaller (refusals, `/S`, unquoted `/D=<path>` via a temp `.bat` file, upgrade abort on missing `Uninstall.exe`, sentinel preservation on upgrade and uninstall). `windows-sim-wine-test.cjs` runs packaged `lab.exe` on loopback port `8461` (`LAB_ROOT` and `LAB_ASSETS` via `Z:\`). Neither launches `ESP32 Bench.exe` or replaces a real Windows test.

### Compile-test the NSIS script on Linux (fixture only)

```bash
node desktop/build.cjs --installer-only --stage-dir /path/to/fixture --installer-out /path/to/test-setup.exe --compressor zlib
```

`desktop/build.cjs` escapes `$` and `"` in NSIS paths, invokes `makensis -V3 -WX`, generates mandatory `INSTALL_FILES_NSH` and `UNINSTALL_FILES_NSH` manifests, rejects symlinks and checks required staged files.

## 4. Installer behavior

- **Per-user, no admin:** `RequestExecutionLevel user`, default `$LOCALAPPDATA\Programs\ESP32 Bench`, `SetShellVarContext current`.
- **Shortcuts:** Optional Start Menu folder and Desktop shortcut using `resources\bench\windows-icon.ico`.
- **User data separation:** Without `LAB_ROOT`, packaged runs store projects and user Arduino libraries in `%APPDATA%\ESP32 Bench\workspace`. Upgrades and uninstalls leave it untouched.
- **Populated-folder guard:** Refuses drive roots, shared OS/user roots, `$APPDATA\ESP32 Bench`, and any populated folder not proven to belong to this installer (matching `.esp32-bench-install.ini` `AppId=ESP32Bench` and `HKCU\...\Uninstall\ESP32Bench` `InstallLocation`). Unrelated populated folders exit with code `3` (secondary `Uninstall.exe` guard: code `4`). Uninstalling from an unmarked folder exits with code `3`.
- **Upgrades:** Checks if `ESP32 Bench.exe` is running (prompts interactively; exits `2` under `/S`). Uses `InstallDirRegKey` so explicit `/D=<path>` overrides work. Verified in-place upgrades run `"$INSTDIR\Uninstall.exe" /S _?=$INSTDIR`; if missing or failing, upgrade aborts with exit code `5` without writing files or registry keys.
- **Safe uninstall:** Per-file manifests only (no `File /r`, no `RMDir /r`, no wildcard `Delete`). Leaves unrelated files in `$INSTDIR` and all projects under `%APPDATA%\ESP32 Bench\workspace` intact.
- **Silent mode:** `/S` and `/D=<path>` (must be last argument and unquoted).
- **Runtime warnings:** Warns (non-blocking) if `vcruntime140.dll` / `vcruntime140_1.dll` are missing (via `$WINDIR\Sysnative\`). If `lab.exe` exits with `0xC0000135` (`3221225781` / `-1073741515`), `desktop/main.cjs` reports the VC++ Redistributable install command.

## 5. Tests and offline matrix

```bash
npm run test:windows
npm run test:offline
npm run test:offline -- --probe-arduino-compile
npm run test:offline -- --firmware-boards
```

`desktop/offline-test.cjs` runs inside Linux `unshare --net` (loopback `127.0.0.1` only, Chromium sandbox enabled).

| Category | Features |
| --- | --- |
| **Offline, bundled** | UI, 67-kind catalog, 2D schematic editor, `icons.svg`, local Mona Sans / Barlow / JetBrains Mono fonts, Monaco, Three.js, Rapier, 14 guided lessons in `examples/`, project save/reopen, circuit simulation, native AVR engine, bundled MicroPython 1.29.0 for ESP32, ESP32-S3 and ESP32-C3, local `.bin` and `.hex` upload. |
| **Offline with prior download** | Arduino C++ compilation (`arduino-cli` + preinstalled `esp32:esp32`, `esp8266:esp8266@3.1.2` or `arduino:avr`; 27 bundled libraries ship in `arduino/libraries`). Library search works only if `library_index.json` is cached. |
| **Requires network** | Installing `arduino-cli`, first-time core/toolchain downloads, installing new libraries (`arduino-cli lib install`), updating board or library indexes. |

## 6. Clean-machine Windows checklist

Run on a clean Windows 10/11 x64 VM as a standard non-admin user:

1. **Fresh install without admin:** Run `ESP32-Bench-Setup-1.0.0-x64.exe`. Confirm no UAC prompt, files land in `%LOCALAPPDATA%\Programs\ESP32 Bench`, shortcuts appear with the icon, and `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\ESP32Bench` appears in **Settings > Apps**.
2. **VC++ Runtime:** Without the redistributable, confirm the installer warns about `vcruntime140.dll` / `vcruntime140_1.dll` and launching an MSVC build shows the `0xC0000135` hint. Install `winget install Microsoft.VCRedist.2015+.x64` and confirm `lab.exe` starts.
3. **Offline runtime:** Disconnect networking, launch from the shortcut, create a project, add an ESP32 and resistor, run MicroPython driving GPIO 2 HIGH, confirm serial output and clock progress, close, confirm `lab.exe` exits, reopen and verify persistence under `%APPDATA%\ESP32 Bench\workspace\projects\`.
4. **Arduino CLI detection:** Confirm MicroPython works without Arduino CLI. Install `arduino-cli` on `PATH` and `esp32:esp32`, restart, and verify `servo-mirror` compiles. Also test Arduino IDE 2's bundled CLI and `ARDUINO_CLI`.
5. **Populated-folder refusal and upgrade:** Confirm unrelated populated folders (and folders with an unrelated `Uninstall.exe`) exit with code `3` intact. Confirm running-app guard prompts (or exits `2` under `/S`). Confirm missing/failed `Uninstall.exe` aborts with code `5` without writing files. Upgrade normally and confirm custom files in `$INSTDIR` and projects in `%APPDATA%\ESP32 Bench\workspace\projects\` survive.
6. **Custom directory:** Install with `/S /D=%LOCALAPPDATA%\CustomBench` (unquoted, last arg). Verify upgrade default and clean uninstall.
7. **Uninstall:** Remove via **Settings > Apps**. Confirm shortcuts, registry keys and owned files are gone while `%APPDATA%\ESP32 Bench\workspace\projects\` remains.
8. **Close during build:** Start an Arduino build and close the window. Confirm no orphan `arduino-cli.exe` remains (`taskkill /PID <pid> /T /F`).
9. **Security:** Confirm `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` and `typeof window.process === 'undefined'`.

## 7. Known limitations

- **Clean Windows validation pending:** `ESP32 Bench.exe` and `start.cmd` have not been tested on Windows or Wine.
- **Unsigned installer and binaries:** SmartScreen shows an "Unknown publisher" warning until Authenticode-signed.
- **Embedded PE icon:** Shortcuts, installer and `BrowserWindow` use `desktop/windows-icon.ico`, while copied `ESP32 Bench.exe` keeps Electron's default PE icon unless patched (for example with `rcedit`).
- **MSVC vs GNU `lab.exe` CRT:** MSVC builds link `vcruntime140.dll` / `vcruntime140_1.dll`. Cross-built GNU `lab.exe` imports only built-in Windows DLLs, though the NSIS script still logs a non-blocking VC++ warning when those DLLs are absent.
- **`lab/src/builder.rs` Windows `PATH` gap:** On Windows, `lab.exe` standalone only checks `ARDUINO_CLI` and Arduino IDE locations. `desktop/main.cjs` bridges `PATH` lookup by passing `ARDUINO_CLI`.
- **Arduino cores not bundled:** Compiling C++ requires downloading `esp32:esp32`, `esp8266:esp8266@3.1.2` or `arduino:avr`.
- **32-bit x86 NSIS binary:** Checks 64-bit `System32` via `$WINDIR\Sysnative\` and uses `SetRegView 64`.
- **Offline test scope:** `desktop/offline-test.cjs` uses Linux `unshare --net` and does not cover Windows firewall rules.
