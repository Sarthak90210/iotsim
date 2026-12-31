# AVR engine

Arduino Uno R3, Nano, Pro Mini and Mega 2560 run Arduino C++ firmware natively in Rust through `engine/avr` and `lab/src/avr/`. Each board starts in manual pin mode; enable **Run Arduino firmware** in the inspector to run compiled sketches or upload an Intel `.hex` file.

## Supported boards

Table values come from `lab/src/avr/boards.rs` and `lab/src/builder.rs`.

| Kind | MCU (16 MHz) | Flash (page) | EEPROM | USARTs | I2C (`SDA`/`SCL`) | SPI (`SCK`/`MOSI`/`MISO`/`SS`) | Regulator (`pin`) | FQBN |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `uno` | ATmega328P | 32 KB (128 B) | 1024 B | 1 (`D0`/`D1`) | `A4`/`A5` (aliases `SDA`/`SCL`) | `D13`/`D11`/`D12`/`D10` | NCP1117 (`VIN`) | `arduino:avr:uno` |
| `nano` | ATmega328P | 32 KB (128 B) | 1024 B | 1 (`D0`/`D1`) | `A4`/`A5` | `D13`/`D11`/`D12`/`D10` | 78M05 (`VIN`) | `arduino:avr:nano:cpu=atmega328` |
| `promini` | ATmega328P | 32 KB (128 B) | 1024 B | 1 (`D0`/`D1`) | `A4`/`A5` | `D13`/`D11`/`D12`/`D10` | MIC5205 (`RAW`) | `arduino:avr:pro:cpu=16MHzatmega328` |
| `mega` | ATmega2560 | 256 KB (256 B) | 4096 B | 4 (`D0`/`D1`, `D19`/`D18`, `D17`/`D16`, `D15`/`D14`) | `D20`/`D21` (aliases `SDA`/`SCL`) | `D52`/`D51`/`D50`/`D53` | NCP1117 (`VIN`) | `arduino:avr:mega:cpu=atmega2560` |

Uno, Nano and Mega provide `3V3` (50 mA max). Pro Mini has no `3V3` regulator and uses `RAW` for external supply. Nano and Pro Mini expose analog-only `A6` and `A7`; Mega exposes `A0` through `A15`.

## Architecture

- `engine/avr/src/` implements the AVR core, instruction decoder, timers, USARTs, TWI/SPI bus state, watchdog timer, sleep modes, EEPROM, self-programming flash (`SPM`) and Intel HEX parsing.
- `lab/src/avr/mod.rs` wraps each board as a bench `Part`, manages power, reset, serial I/O, WS2812 pulse decoding, chip inspection/disassembly and persistent EEPROM/flash snapshots.
- `lab/src/avr/host.rs` connects `avr::Host` synchronously to `Fabric` so AVR boards share the same I2C devices, SPI chains, UART wires, circuit solves and oscilloscope probes as ESP boards.
- The 240 MHz bench clock divided by 16 MHz is exact (`SCALE = 15`), so every AVR cycle aligns directly to a bench timestamp.

## What runs

- **GPIO and analog:** Push-pull outputs (25 Ω, warning above 40.5 mA), high-Z inputs, 30 kΩ internal pull-ups, and 10-bit ADC sampling live node voltages.
- **Timers and PWM:** 3 hardware timers on ATmega328P and 6 on ATmega2560 drive `analogWrite`, `tone`, `Servo`, and edge-accurate oscilloscope traces.
- **Connected-pin breaks:** `refresh_avr_links()` marks every wired or probed pin in `watch_pins` so outputs and bidirectional sensors (`DHT22`, `DS18B20`, `HC-SR04`, `TM1637`) re-solve with the circuit at the transition cycle.
- **Wire / TWI:** Hardware master transfers to simulated I2C parts and AVR-to-AVR slave transfers across shared breadboard nets (checking common ground, live supply and idle pull-ups above 1.5 V).
- **SPI:** Full-duplex hardware transfers, daisy-chained slaves (such as `74HC595` and `MAX7219`), `ILI9341` TFT, and AVR-to-AVR slave transfers when `SS` is low.
- **UARTs:** USART0 connects to the serial monitor. All hardware USARTs send and receive over real wires to scope probes and to other AVR, ESP8266 and ESP32 boards sharing a ground.
- **Watchdog, sleep and memory:** Hardware watchdog reset, sleep modes (`idle`, `adc`, `power-down`, `power-save`, `standby`, `ext-standby`), `EEPROM` and `SPM`-modified flash pages.
- **WS2812 / NeoPixel:** Decodes pulse trains directly from AVR GPIO edges on pins wired to a `ring` part (directly or through a resistor up to 5 kΩ).
- **Chip view and reset:** Supports pause, single stepping, registers, timers, USARTs, sleep mode, reset cause and disassembly. The 3D `RESET` button and wired `RESET` pin hold or restart the CPU.
- **Multi-board links:** AVR boards that share a signal wire with another AVR or ESP8266 board step in 2 µs turns (`TURN = 2 * US`) so each sees the other's edges.
- **Custom HEX upload:** Choose **Another toolchain** in the code panel, then a `.hex` file once, or a path that is loaded again each time the file changes. `POST /api/firmware/:id` accepts Intel HEX files up to 256 KB.

## Persistent memory

Projects store AVR state in `project.json` under `flash.<id>`:

```json
{ "kind": "uno", "eeprom": "<base64>", "flash": { "12": "<base64>" }, "image": "<sha256>" }
```

`eeprom` stores trailing-`0xFF`-trimmed EEPROM bytes (up to 1024 B on 328P, 4096 B on Mega). `flash` is optional and stores modified flash pages (128 B per page on 328P, 256 B per page on Mega). `image` names the program that wrote those pages: they come back with the same program and are dropped when another one is uploaded. See `web/agent-projects.js` and `lab/src/bench/persistent.rs`.

## Limits

- Results have not been compared against physical AVR boards.
- Pin drivers use a fixed 25 Ω model and clamp high voltage to the live 5 V rail (max 5.5 V).
- `MAX_BREAKS_PER_SLICE = 4096` bounds per-slice circuit breaks during tight bit-banging.
- MicroPython is not available on AVR boards.

## Tests

```bash
cargo test --release --locked --manifest-path lab/Cargo.toml --test avr_native --test serial_links -- --test-threads=1
xvfb-run -a node desktop/test.cjs --avr
xvfb-run -a node desktop/avr-bus.cjs
```

These tests require `arduino-cli` with `arduino:avr`.
