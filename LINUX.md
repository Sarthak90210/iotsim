# ESP32 Bench on Linux

Launch **ESP32 Bench** from the applications menu after installing, or start it from source with `./start.sh`. The desktop app runs Electron with the local Rust simulator (`lab`).

## Guided lessons and first circuits

On an empty bench, click **Blink an LED** to start immediately or **See the examples** to open the Examples gallery. All 14 guided lessons live in `examples/<name>/about.json` and `project.json` and open as independent copies:

- **No Arduino core needed:** `first-light`, `night-light`, `reaction-game` (bundled MicroPython or direct circuits).
- **`esp32:esp32`:** `door-lock`, `lamp-page`, `servo-mirror`, `weather-station`.
- **`esp8266:esp8266`:** `esp8266-servo-link`.
- **`arduino:avr`:** `desk-clock`, `parking-sensor`, `plant-watering`, `remote-lamp`, `uno-screen`.
- **`esp32:esp32` + `esp8266:esp8266`:** `home-network`.

When Arduino CLI is installed, the Examples gallery reports missing cores and offers a button to install them.

- **Three-axis servo mirror (`examples/servo-mirror`):** Wait for both ESP32 sketches to build, then drag the white horns of the three transparent servos on the left. The blue servos on the right follow over simulated ESP-NOW. The embedded sketches match `examples/leader/leader.ino` and `examples/follower/follower.ino`.
- **Wireless servo (`examples/esp8266-servo-link`):** Drag the transparent servo horn. The NodeMCU reads feedback on A0 and broadcasts the angle; the D1 mini drives its servo on D2 and lights its blue LED while packets arrive. Unplug the sender's USB power in the inspector and the LED goes out after 250 ms of simulated time.

Press `H` to hide or restore panels and `F` to fit the circuit in view.

## Wire in two dimensions

Press `W` to open the 2D schematic editor (`web/schematic*.js`). It shares the same project as the 3D bench.

- Add parts from the toolbar, drag symbols to place them by hand, and click two pins to wire them.
- Press `R` to rotate a symbol, `Ctrl+D` to duplicate, `Delete`/`Backspace` to remove, `F` to fit, `+`/`-` to zoom, and `L` to name a selected net and assign a power (`pwr`) or ground (`gnd`) flag. Hold `Space` and drag to pan.
- Click **Auto-layout** to arrange symbols and route wires orthogonally, **Rails** to fold power and ground rails into symbols, and **Pin pairs** to wire crowded boards by search.
- Click **SVG** or **PNG** to export a self-contained diagram with a border and title block.
- Undo (`Ctrl+Z`) and redo (`Ctrl+Y`) work across both views.

## Programmable boards and saved memory

9 programmable boards are in `web/catalog.json`:

- **ESP32 family (Arduino C++ or bundled MicroPython 1.29.0):** ESP32 DevKit V1 (`esp32`), ESP32-S3 DevKitC-1 (`esp32s3`, 8 MB flash, 8 MB PSRAM, WS2812 on GPIO 48, two USB-C sockets), and ESP32-C3 SuperMini (`esp32c3`, 4 MB flash, active-low blue LED on GPIO 8, USB CDC serial). On ESP32-C3, ADC2 GPIO 5 reads `0` in stock Arduino-ESP32 and `ESP32Servo` must attach before `ledcAttach` (C3 has no MCPWM, so both share LEDC channel 0).
- **AVR family (native Rust `engine/avr`, Arduino C++ or manual I/O):** Uno R3 (`uno`), Nano (`nano`), Pro Mini (`promini`) and Mega 2560 (`mega`). Turn on **Run Arduino firmware** in the inspector. See [AVR_TIMING.md](AVR_TIMING.md).
- **ESP8266 family (LX106, Arduino C++ or manual I/O):** NodeMCU (`nodemcu`) and D1 mini (`d1mini`). Turn on **Run ESP8266 firmware** in the inspector. See [ESP8266.md](ESP8266.md).

Press `Ctrl+E` to open the code editor and `Ctrl+Enter` to compile and upload. Press `S` to open the oscilloscope, serial plotter and CPU inspector. ESP32, ESP32-S3, ESP32-C3, ESP8266 and AVR boards keep saved flash or EEPROM in `project.json` under `flash` (see `web/agent-projects.js` and [MCP_README.md](MCP_README.md)).

### Install Arduino cores (optional)

MicroPython 1.29.0 for ESP32, ESP32-S3 and ESP32-C3 ships in `roms/`. To compile Arduino C++ sketches, install `arduino-cli` and the cores you need while online:

```bash
arduino-cli core update-index --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli core install esp32:esp32
arduino-cli core update-index --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install esp8266:esp8266@3.1.2 --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install arduino:avr
```

Set `ARDUINO_CLI` if `arduino-cli` is not on `PATH`.

## Connect a local AI client

Press `Ctrl+Shift+M` and choose **Observer** for inspection or **Assistant** for confirmation before changes. Access starts off by default. See [MCP_README.md](MCP_README.md).

## Run from source

Install Node.js 22.12 or newer, npm, and Rust with Cargo.

```bash
./start.sh
./start.sh 8040
./start.sh --no-browser 8040
```

The first desktop launch installs locked npm dependencies and downloads Electron. `--no-browser` builds and runs only the Rust server.

The server binds to `127.0.0.1` on port `8032` by default (override with `LAB_PORT`). Closing the window waits for pending saves before stopping its own server.

Use `LAB_VULKAN=0 ./start.sh` to try Electron's default graphics backend on Linux. On shared GPUs (including Vega 8) and software WebGL, ray tracing falls back to a bounded CPU worker while regular 3D rendering stays GPU accelerated. See [RENDER_CHECKS.md](RENDER_CHECKS.md).

## Build and install

```bash
npm ci --include=dev
npm run package
./desktop/install-linux.sh
```

Packaging builds for the host OS and architecture under `dist/`. Keep the entire directory together. It bundles Electron, `lab`, `web/`, `roms/`, `examples/` and `arduino/` (27 bundled libraries). Personal projects stay outside the package.

The Linux menu shortcut sets `LAB_ROOT` to this checkout; rerun `./desktop/install-linux.sh` if you move it. Launching the packaged binary without `LAB_ROOT` creates a workspace at `~/.config/ESP32 Bench/workspace`. In source mode, an alternate `LAB_ROOT` must contain `web`, `roms`, `examples` and `arduino`.

## Tests

Always use an isolated `LAB_ROOT`, a temporary profile and an unused loopback port, never `projects/`. Omit `xvfb-run -a` on a workstation with a display.

```bash
cargo test --release --locked --manifest-path lab/Cargo.toml -- --test-threads=1
node --test desktop/*.test.mjs
npm run test:windows
xvfb-run -a npm test
BENCH_EXECUTABLE="$PWD/dist/esp32-bench-linux-x64/esp32-bench" xvfb-run -a node desktop/test.cjs
BENCH_EXECUTABLE="$PWD/dist/esp32-bench-linux-x64/esp32-bench" xvfb-run -a node desktop/test.cjs --mirror
xvfb-run -a node desktop/test.cjs --network
xvfb-run -a node desktop/test.cjs --esp8266
xvfb-run -a node desktop/test.cjs --link8266
xvfb-run -a node desktop/test.cjs --avr
xvfb-run -a node desktop/test.cjs --wiring
xvfb-run -a node desktop/test.cjs --context-loss
xvfb-run -a node desktop/last-writes.cjs
npm run build:mcp
npx tsc --noEmit
npm run test:mcp
xvfb-run -a node desktop/mcp.test.cjs
xvfb-run -a node desktop/mcp.test.cjs --esp8266
xvfb-run -a node desktop/mcp.test.cjs --course
xvfb-run -a node desktop/mcp.test.cjs --saved
xvfb-run -a node desktop/mcp.test.cjs --kinds
xvfb-run -a node desktop/mcp.test.cjs --restricted
xvfb-run -a node desktop/mcp.test.cjs --observer
npm run test:offline
npm run test:offline -- --firmware-boards
```

Additional Electron checks live in `desktop/`: `accessibility.cjs`, `avr-bus.cjs`, `boards.cjs`, `chips.cjs`, `course.cjs`, `cpu-trace.cjs`, `flash.cjs`, `lessons.cjs` (`--only=...`, `--without-arduino`, `--install-core`, `--shots=...`), `mechanics.cjs`, `model-contracts.cjs`, `recovery.cjs`, `render-check.cjs`, `schematic.cjs`, `signals-ui.cjs` and `soak.cjs`.
