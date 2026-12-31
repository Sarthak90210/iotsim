# Product

<!-- impeccable:product-schema 1 -->

## Platform

Desktop app (Electron with a local web UI served from `127.0.0.1`).

## Users
Primary: a college student in an IoT course who has to build and prove microcontroller projects, starting with two ESP32 boards that mirror three servos by radio, before or instead of having the hardware on the desk. They work on a laptop for long sessions, switching between moving parts, wiring, code and measurements.
Secondary: anyone learning or prototyping electronics who would otherwise use Tinkercad or Wokwi.

## Product Purpose
A simulator that runs real microcontroller machine code against a solved circuit and shows it as a 3D workbench and a 2D schematic. Users place parts, wire them, write code in Arduino C++ or MicroPython (or load prebuilt firmware), and inspect voltages, waveforms, serial logs and CPU registers.

## Positioning
The actual instructions run, the circuit is solved electrically, and every glowing LED, turning horn and voltage reading comes from firmware and the circuit solver. Nothing is faked.

## Operating Context
Runs locally on Linux or Windows: a Rust backend on `127.0.0.1` and a sandboxed Electron window sized for laptop screens (1366 to 1920 px wide), mouse and keyboard.

## Capabilities and Constraints
- 67 kinds of parts in 7 groups (`web/catalog.json`), with settings, live readings and pins that carry live voltages.
- 9 programmable boards: ESP32 DevKit V1, ESP32-S3 DevKitC-1, ESP32-C3 SuperMini, Arduino Uno R3, Nano, Pro Mini, Mega 2560, NodeMCU and D1 mini.
- Several boards at once, joined by wires (including real UART wires), ESP-NOW radio, Bluetooth LE, board SoftAPs and a Wi-Fi router. A laptop part on the same network opens their pages, runs an MQTT server and connects to ESP32 BLE.
- 2D schematic editor (`W`) with hand placement, net labels, power flags, rail folding, auto-layout and SVG/PNG export. Legs in breadboard holes show as connections too, and pins that a board joins inside share one net.
- 14 guided lessons in `examples/`, opened from the welcome screen's Examples gallery.
- Editor per board, Arduino builds, bundled MicroPython 1.29.0 (ESP32, S3, C3), `.bin` upload for ESP32 boards and `.hex` for AVR boards, Arduino library search and install. Compiled sketches are kept in `.cache`, so opening a project again does not compile it again: ESP32 images up to 1 GB (`BENCH_CACHE_MB` sets another limit), and for each of AVR and ESP8266 the last 64 sketches up to 128 MiB.
- Serial monitor, plotter, 4-channel oscilloscope with edge timestamps, and a live CPU register/disassembly view.
- Pause, run, speeds from 0.01x to 2x, undo/redo, persistent board memory (`flash`) saved in projects. The last value a sketch stored is kept when its board is deleted and restored with undo, when the page loses its connection to a running simulator, and when projects are switched. If the simulator does not answer, the app says so before it switches or closes.
- One window at a time works with the simulator. If the same server is opened in a second window, the first one keeps its project and offers "Use it here". While a project is switched or the app closes, the bench stands still for a moment, so nothing a sketch stores then is lost.
- GPU path tracing on compatible discrete GPUs, bounded CPU ray tracing on shared GPUs, room daylight and lamp controls, piezo buzzer sound.
- No accounts and no cloud. All fonts, icons, editors and scripts are served locally for offline use.

## Brand Commitments
- Name: ESP32 Bench.
- Keep the workbench clean and direct: controls stay close to the parts instead of cluttering the screen with admin panels.

## Evidence on Hand
Rendered thumbnails in `web/thumbs/` (67 part thumbnails plus `web/thumbs/examples/`), the 14 guided lessons in `examples/`, and the servo mirror project in `projects/servo-mirror/`.

## Product Principles
1. The bench is the product. Everything else serves it and gets out of its way.
2. Never fake a state. If the screen shows it, the simulation did it.
3. Put controls where the thing is: act on the part, not on a form about the part.
4. Show the one thing needed now, and keep everything else one move away.
5. A beginner can wire an LED in a minute; an expert can inspect a single clock edge.

## Accessibility & Inclusion
Every action reachable by keyboard; text contrast at least 4.5:1; honors reduced motion and reduced transparency; meaning never carried by color alone.
