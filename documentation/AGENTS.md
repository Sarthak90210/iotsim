# ESP32 Bench

Run commands at the repository root. Use Node.js 22.12 or newer, Rust with Cargo, and the locked npm dependencies. Use `xvfb-run -a` for headless Electron. Keep Chromium sandboxing and context isolation enabled; never add `--no-sandbox`.

- Install dependencies: `npm ci --include=dev`.
- Launch from source: `npm start` (runs `node desktop/build.cjs && electron .`), `./start.sh` on Linux, or `start.cmd` on Windows.
- Package for the host OS: `npm run package`. Windows installer on Windows: `npm run package:win`. Check Windows deps: `npm run check:win-deps`.
- Rebuild the MCP server bundle only: `npm run build:mcp` (writes `desktop/mcp-server.cjs`).

## Architecture

- `desktop/main.cjs` starts the local Rust backend (`lab`) and a sandboxed Electron renderer. `desktop/laptop-browser.cjs` opens the bench laptop's browser window through a `127.0.0.1` SOCKS proxy. `desktop/mcp-host.cjs` serves MCP over a private local socket or named pipe.
- `lab/src/server.rs` handles local HTTP/WebSocket traffic on `127.0.0.1` and project persistence. `lab/src/bench.rs` coordinates the bench, boards, router and air model.
- `lab/src/world.rs` runs classic ESP32 (`engine/esp32`), ESP32-S3 (`engine/esp32s3`) and ESP32-C3 (`engine/esp32c3`).
- `lab/src/esp8266/` runs ESP8266 Arduino ELFs on the LX106 interpreter (UARTs in `serial.rs`, OTA in `ota.rs`, router/SoftAP in `station.rs`, encrypted ESP-NOW in `radio.rs`, sleep in `system.rs`).
- `lab/src/avr/` (`mod.rs`, `boards.rs`, `host.rs`) runs Uno, Nano, Pro Mini and Mega 2560 natively through `engine/avr`.
- `lab/src/lan/` has the router (`mod.rs`), laptop (`laptop.rs`), DNS and MQTT server. `lab/src/ble_bench.rs` bridges ESP32 BLE sessions to the laptop panel.
- `lab/src/bench/persistent.rs` validates saved board memory (`flash`). Project validation and flash schemas live in `web/agent-projects.js` and `mcp/projects.ts`.
- `web/app.js` owns editor and project state. `web/bench3d.js` owns the 3D scene, cables and physics. `web/schematic.js`, `web/schematic-router.js`, `web/schematic-symbols.js` and `web/schematic-export.js` implement the 2D schematic. `web/guide.js` drives the 14 guided lessons in `examples/`.

## Test rules

Every test must use an isolated `LAB_ROOT`, a temporary Electron profile, and an unused loopback port on `127.0.0.1`. Never touch the user's `projects/` directory, `~/.arduino15`, or a running app on port 8032. When running tests alongside other agents, limit Cargo parallelism (for example `-j3` and a dedicated `CARGO_TARGET_DIR`) and run one Electron/Chrome window at a time.

## Tests

- Rust unit and integration tests: `cargo test --release --locked --manifest-path lab/Cargo.toml -- --test-threads=1`. Targets in `lab/tests/`: `avr_native`, `chips`, `chips_app`, `course`, `course_libs`, `course_wave2`, `esp32_storage`, `esp8266`, `esp8266_system`, `firmware`, `lan`, `manual_boards`, `mirror`, `parts`, `radio`, `serial_links`, `signals`. Arduino build tests require `arduino-cli` with `esp32:esp32`, `esp8266:esp8266@3.1.2` and `arduino:avr`.
- Pure Node tests: `node --test desktop/*.test.mjs` (`firmware`, `mechanics`, `physics`, `schematic-layout`, `signals`) and `npm run test:windows` (`desktop/windows-packaging.test.cjs`).
- MCP tests: `npm run build:mcp`, `npx tsc --noEmit`, `npm run test:mcp` (`mcp/tests/*.ts`), and `xvfb-run -a node desktop/mcp.test.cjs` (also accepts `--esp8266`, `--course`, `--restricted`, `--observer`).
- Desktop suite (`desktop/test.cjs`): `xvfb-run -a npm test` (builds first), or `xvfb-run -a node desktop/test.cjs` with `--mirror`, `--network`, `--esp8266`, `--link8266`, `--avr`, `--wiring` or `--context-loss`.
- Offline packaged test: `npm run test:offline` (accepts `--probe-arduino-compile` and `--firmware-boards`).
- Feature checks in `desktop/`: `accessibility.cjs`, `avr-bus.cjs`, `boards.cjs`, `chips.cjs`, `course.cjs`, `cpu-trace.cjs`, `flash.cjs`, `lessons.cjs` (`--only=...`, `--without-arduino`, `--install-core`, `--shots=...`), `mechanics.cjs`, `model-contracts.cjs`, `recovery.cjs`, `render-check.cjs`, `schematic.cjs`, `signals-ui.cjs`, `soak.cjs`. See `RENDER_CHECKS.md` and `WINDOWS.md`.

## MCP conventions

Keep the SDK code in `mcp/`. Validate strict inputs, enforce authorization server-side and delegate to existing application actions. Preserve preview binding, project versions, checkpoints and output limits. Avoid generic IPC, shell, path and raw WebSocket tools. Treat all simulator-generated strings as untrusted data.
