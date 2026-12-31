# Hardware Comparison Procedure and Evidence Boundary

## Current status

No physical ESP32, ESP32-S3, ESP32-C3, ESP8266 or AVR boards were attached during verification, and no physical multimeter, oscilloscope, logic analyzer or RF measurements were collected. **Do not treat any simulator output or analytical formula below as physical hardware measurement.**

## Inventory of existing repository traces

| Path | Kind | Scope | Covers classic ESP32 analog/PWM/ESP-NOW waveforms? |
| --- | --- | --- | --- |
| `engine/hw/c3-hello-world-real.txt` | Physical hardware serial capture | ESP32-C3 boot/console log (208 lines) | No (boot console only; negative fixture for plotter parsing) |
| `engine/hw/c6-hello-world-real.txt` | Physical hardware serial capture | Waveshare ESP32-C6-LCD-1.47 boot/console log (203 lines) | No (boot console only; negative fixture for plotter parsing) |
| `engine/hw/atech/hw-trace.txt`, `efuse*.txt`, `reset-regs.txt`, `jtag-regs.txt` | Physical hardware JTAG capture | ESP32-S3 reset path, 3000 single-step register trace | No (reset trace only) |
| `engine/docs/evidence/adc-host-2026-10-02/serial.txt` | Emulator/host test output | S3/C3/C6 ADC raw-to-mV conversion check | No (emulator output; fixture for `numbers()`) |
| `engine/docs/evidence/pwm-arduino-2026-10-02/` | Emulator/host test output | S3/C3/C6 Arduino LEDC/tone validation | No (emulator output) |
| `engine/docs/evidence/routed-gpio-waveform/` | Generated register/waveform fixture | Routed software GPIO observation | No (generated fixture) |

No physical oscilloscope, logic analyzer, voltage divider, servo PWM or ESP-NOW RF traces for any supported bench board are checked in.

## Analytical checks vs physical hardware evidence

| Check | Simulator-internal check | Physical hardware evidence |
| --- | --- | --- |
| Voltage divider (5 V, 10 kΩ / 20 kΩ; loaded 20 kΩ; 3V3 / 2) | Nodal solver and scope probe match `V_out = V_in * R_bot / (R_src + R_top + R_bot)` (`3.333 V`, `2.500 V`, `1.65 V`) in `lab/tests/signals.rs` and `desktop/signals-ui.cjs` | Not measured on physical hardware |
| PWM timing (5 kHz / 25% GPIO 18, 50 Hz / 7.5% GPIO 25) | LEDC output, `Fabric::watch()`, servo angle (`90°`) and `pulseIn()` (`1500 us`) in `lab/tests/signals.rs` | Not captured on physical scope or logic analyzer |
| Scope digital and UART edges (GPIO 17 20 ms pulse, UART0 TX `0x55` at 115200 8N1) | `Bench::seen()` emits `0 -> 3.3 -> 0` edges (~20 ms) and 10 alternating bit levels spaced by `8.68 us` in `lab/tests/signals.rs` | Not captured on physical logic analyzer |
| ESP-NOW broadcast, latency, RSSI, loss, channel mismatch, recovery | Multi-board `Bench::air()` using `world::airtime_us` and free-space `world::signal` in `lab/tests/signals.rs` | Not measured over real 2.4 GHz RF |
| Processor debugging (`Board::look()` / `step_instruction()`) | Register format, ELF symbol lookup, disassembly and cycle advance in `lab/tests/signals.rs` and `desktop/signals.test.mjs` | Not lock-stepped over OpenOCD/JTAG |
| Serial plotter parsing, graph and scope UI | Tested on repo fixtures in `desktop/signals.test.mjs` and Electron UI in `desktop/signals-ui.cjs` | Physical serial capture pending |
| Part geometry, pinouts, seating and control targets | All 67 catalog kinds checked in `desktop/model-contracts.cjs` and `desktop/boards.cjs` | Not calibrated against matching product photographs |

## Required hardware and instruments

- 3 to 4 classic ESP32 DevKit V1 boards (ESP32-WROOM-32, rev 3.0 silicon to match `esp32_rev300_rom.elf`), USB data cables, GND jumpers.
- Calibrated 5.0 V bench power supply (0.5 A limit for divider checks, 3 A for servos).
- Measured 1% resistors: 10 kΩ × 3, 20 kΩ × 2, 100 kΩ × 1.
- Standard hobby servo (SG90, 500 to 2500 us for 0 to 180°).
- 4½-digit DMM, oscilloscope (≥50 MHz, 10× probes, 10 MΩ), logic analyzer (≥10 MS/s).
- Optional: FTDI/ESP-Prog JTAG adapter (GPIO 12 TDI, 13 TCK, 14 TMS, 15 TDO, GND) and OpenOCD.

## Comparison procedure and tolerances

### 1. Voltage divider (DC)

1. Measure each resistor out of circuit with the DMM.
2. Wire `5.0 V (+) -> R1 (10 kΩ) -> M -> R2 (20 kΩ) -> (-)`. Measure `V_supply` and `V_M`.
3. Compare against `V_M = V_supply * R2 / (R_supply + R1 + R2)`.
4. Add `R3 (20 kΩ)` from `M` to `(-)` and compare against `V_supply * (R2 || R3) / (R_supply + R1 + (R2 || R3))`.
5. Wire `ESP32 3V3 -> Ra (10 kΩ) -> A -> Rb (10 kΩ) -> GND`, connect `A` to `GPIO 34` (ADC1), measure `V_3V3` and `V_A`, and trigger `A` over serial for `analogReadMilliVolts(34)`.

Tolerances: divider **±0.5% or ±10 mV** with measured resistors (±1.5% nominal 1%, ±6% nominal 5%); `3V3` rail **3.20 to 3.40 V**; `analogReadMilliVolts(34)` **±50 mV** in 150 to 2450 mV averaging ≥64 samples (emulator default `adc_noise_mv` is 4 mV).

### 2. PWM pulse timing and divider-fed PWM

1. Flash `SIGNALS_SKETCH` from `lab/tests/signals.rs` to one ESP32 DevKit V1.
2. Wire `GPIO 18 -> R1 (10 kΩ) -> M -> R2 (20 kΩ) -> GND`, `GPIO 25 -> servo SIG` (external 5 V, shared GND), and loopback `GPIO 25 -> GPIO 19`.
3. Probe `GPIO 18`, `M` and `GPIO 25`. Send `M` for `pulseIn(19, HIGH, 60000)`, then `Z` to verify `GPIO 18` drops below `0.1 V`.

Tolerances: `GPIO 18` **5000 Hz ± 1 Hz**, pulse **50.0 us ± 0.5 us** (duty **25.0% ± 0.25%**); midpoint `M` within **±2%** (`pin_ohms = 30 Ω` linear model); `GPIO 25` **50.00 Hz ± 0.05 Hz**, pulse **1500 us ± 5 us** (`pulseIn()` **1500 us ± 25 us**); servo horn **90° ± 5°**.

### 3. Scope digital edges and UART0 bit stream

1. Attach logic analyzer (≥10 MS/s, common GND) to `GPIO 17` (10 kΩ pull-down) and `GPIO 1` (UART0 TX, 115200 8N1).
2. Send `P` for the `GPIO 17` pulse (`delay(20)`: **20 ms ± 1.5 ms**, high `V_3V3 - 0.1 V` to `V_3V3`).
3. Send `U` for `0x55` (`8.68 us ± 0.20 us` per bit; `86.8 us ± 1.0 us` total).
4. Compare edge deltas from exported CSV against `Bench::seen()`.

### 4. ESP-NOW broadcast, latency, RSSI, loss and recovery

1. Flash `ESP_NOW_SKETCH` from `lab/tests/signals.rs` to 3 to 4 boards (`tx`, `rx1`, `rx2`, `rx3`).
2. Place receivers at measured distances (e.g. 0.1 m, 1.0 m, 10.0 m) and run 50+ broadcasts (`B\n`) and unicasts (`U <mac>\n`). Compare inter-packet deltas (`rx_us[k+1] - rx_us[k]` vs `tx_us[k+1] - tx_us[k]`).
3. Test power-down and recovery of `rx1`, channel mismatch (`C 6\n` then `C 1\n`) and attenuation.

Tolerances: broadcast delivery **≥ 95%** at 1 m clean RF; unicast TX latency **0.5 to 10 ms**; inter-packet skew **±5 ms**; RSSI vs Friis **±10 to 15 dB** indoors (**±5 dB** outdoors line-of-sight).

### 5. Processor debugging

1. Connect JTAG to a classic ESP32 DevKit V1 and run OpenOCD with `esp32.cfg`.
2. Halt at reset or breakpoint, compare `pc`, `ps`, `a0..a15` and single-step behavior using `engine/hw/compare.py` conventions.

### 6. Serial plotter and scope UI

1. Feed raw DevKit V1 serial captures (with boot headers intact) into `numbers()` and `Plot.feed()`. Confirm no bogus series appear.
2. Convert scope/logic-analyzer CSV captures to `[probe, us, volts]` rows and compare timing readouts.

## Workbench part controls and seating

- Drag a single-row breakout over a breadboard terminal row to stand it up. The preview shows which pins enter the board. Wire a free hole on each strip. Press `R` to turn a seated module halfway around.
- On the relay module, input pins seat while all three load terminals remain exposed. On the LED matrix, the cascade output row stays accessible.
- The 4-digit display stands on its short connector edge. The load cell stays flat with its attached HX711 amplifier.
- The Arduino Pro Mini plugs in with 24 legs and leaves `A4` through `A7` accessible on top.
- The ESP32-S3 DevKitC-1 has a programmable WS2812 RGB LED on GPIO 48 and two USB-C sockets.
- The ESP32-C3 SuperMini has an active-low blue LED on GPIO 8 and uses USB CDC for `Serial`.
- On ESP32, ESP32-S3 and ESP32-C3 boards, press `BOOT` or `RST` directly.
- On the IR remote, press and hold a key to send, then release. Press the RFID card to present it.
- Drag the Hall sensor magnet or the load on the weighing pan to change the reading. Drag or scroll a multimeter or function generator knob to adjust it.

## Known simulator limitations

- **Shared PWM period model:** `Fabric::refresh()` evaluates phase cuts on one normalized `[0, 1]` period. Two different PWM frequencies mixed onto the same analog node cannot be represented accurately by one table.
- **Unwired GPIO pins cannot be probed:** `Fabric::find_probes()` requires a wired net (except `GND`, `VIN`, `3V3`, `EN`, `0`, `2`).
- **ESP-NOW simplifications:** No CSMA/CA backoff, airtime collisions, multipath fading, hidden-node interference or auto-retry jitter.
- **Bluetooth LE:** Bridged between an ESP32 and the laptop panel only; no BLE between two ESP32 boards.
- **ESP32-C3 Arduino-ESP32 quirks:** ADC2 GPIO 5 reads `0` (disabled in stock Arduino-ESP32), and `ESP32Servo` must attach before `ledcAttach` because C3 has no MCPWM and shares LEDC channel 0.
- **ESP32 touch wake:** `engine/esp32/src/sleep.rs` supports touch wake, but bench touch pads do not yet call `set_touch_input` from `lab/src/`.
- **ESP8266 OTA:** Only boots builds registered in the current session. See [ESP8266.md](ESP8266.md).
- **ADC and analog parts:** Default `adc_noise_mv` is synthetic 4 mV noise. Resistor tolerance, temperature drift, parasitic capacitance and breadboard contact resistance are not modeled.
- **Serial plotter boot filter:** `Plot.feed()` suppresses classic ESP32 `ets ...` through `entry 0x...` headers, caps at 6 series and trims history from 20,000 to 10,000 points.
- **Single-probe ground fallback:** Multiple isolated ESP32-less circuits on one bench share one fallback ground reference.
- **Physical evidence gap:** None of ESP32, ESP32-S3, ESP32-C3, ESP8266 or AVR has been compared against physical boards.
