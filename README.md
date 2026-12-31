# ESP32 Bench

ESP32 Bench is a local Electron desktop simulator for microcontrollers and circuits. It executes real ESP32, ESP32-S3, ESP32-C3, ESP8266 and AVR machine code against a solved electrical circuit in a 3D workbench and a 2D schematic. There are no accounts and no cloud services.

## Start the app

Install Node.js 22.12 or newer, npm, and Rust with Cargo.

- Linux: run `./start.sh` (or `./start.sh 8040` for another port, `./start.sh --no-browser` for the server only).
- Windows: run `start.cmd`.
- Direct: run `npm ci --include=dev && npm start`.

The app listens on `127.0.0.1:8032` by default (override with `LAB_PORT`). Bundled MicroPython 1.29.0 runs offline for ESP32, ESP32-S3 and ESP32-C3. To compile Arduino C++ sketches, install Arduino CLI and the cores you need: `esp32:esp32`, `esp8266:esp8266@3.1.2`, and `arduino:avr`.

## Make a first circuit

1. On the empty bench, click **Blink an LED** to open a working circuit, or **See the examples** to browse all 14 guided lessons in `examples/`.
2. To build from scratch, click **Add an ESP32**. Press `/` to search for parts and drop them onto the bench.
3. Click two pins to connect a wire. Press `W` for the 2D schematic editor, where you can place symbols, name nets, add power flags, run **Auto-layout**, and export SVG or PNG.
4. Select a programmable board, press `Ctrl+E` to open its code editor, and press `Ctrl+Enter` to build and upload. (Uno, Nano, Pro Mini, Mega 2560, NodeMCU and D1 mini start in manual pin mode; enable firmware in the inspector.)
5. Press `S` for the oscilloscope, serial plotter and CPU inspector. Press `F` to fit the view, `H` to hide panels, `Space` to run or pause, and `?` for the key list.

## Boards and parts

`web/catalog.json` defines 67 kinds in 7 groups.

- **Boards (12):** 9 programmable boards: ESP32 DevKit V1 (`esp32`), ESP32-S3 DevKitC-1 (`esp32s3`), ESP32-C3 SuperMini (`esp32c3`), Arduino Uno R3 (`uno`), Nano (`nano`), Pro Mini (`promini`), Mega 2560 (`mega`), NodeMCU (`nodemcu`) and D1 mini (`d1mini`). Also breadboard, Wi-Fi router and laptop.
- **Power (5):** power supply, 9 V battery, 4 x AA batteries, multimeter, function generator.
- **Basics (12):** resistor, push button, slide switch, potentiometer, joystick, 4 x 4 keypad, capacitor, diode, NPN transistor, MOSFET, shift register, rotary encoder.
- **Sensors (21):** LDR, TMP36, DHT22, distance sensor, PIR motion, MPU motion tracker, DS18B20, BME280, gas, soil moisture, water level, flame, sound, Hall, tilt, touch button, IR receiver, IR remote, RTC clock module, load cell, RFID reader.
- **Displays (6):** OLED, 16 x 2 LCD, 7-segment digit, 4-digit display, color TFT, LED matrix.
- **Lights and sound (4):** LED, RGB LED, NeoPixel ring, buzzer.
- **Motion (7):** feedback servo, servo, DC motor, relay module, L298N motor driver, stepper motor, PCA9685 servo driver.

## Known limits

- Nothing has been compared against physical boards or lab instruments.
- Bluetooth LE joins ESP32, S3 and C3 boards with each other and with the laptop part. Classic Bluetooth and extended advertising are not simulated.
- Light sleep does not lower the supply current of an ESP32-S3 or C3.
- ESP8266 OTA can only start builds made in the current session.

## Documentation

| Document | Contents |
| --- | --- |
| [LINUX.md](LINUX.md) | Linux setup, lessons, board workflows, packaging and tests |
| [WINDOWS.md](WINDOWS.md) | Windows setup, installer packaging, Wine checks and offline matrix |
| [NETWORK.md](NETWORK.md) | Wi-Fi router, intranet, SoftAP, laptop browser, MQTT and BLE |
| [ESP8266.md](ESP8266.md) | NodeMCU and D1 mini LX106 engine, UARTs, flash, sleep, OTA and limits |
| [AVR_TIMING.md](AVR_TIMING.md) | Native Rust AVR engine for Uno, Nano, Pro Mini and Mega 2560 |
| [MCP_README.md](MCP_README.md) | Local MCP server, 12 tools, resources, prompts and flash formats |
| [HARDWARE.md](HARDWARE.md) | Evidence boundary, hardware comparison steps and part controls |
| [RENDER_CHECKS.md](RENDER_CHECKS.md) | Graphics, CPU ray tracing, model contract and schematic checks |
| [AGENTS.md](AGENTS.md) | Maintainer architecture notes, test commands and isolation rules |
| [PRODUCT.md](PRODUCT.md) | Product scope, principles and constraints |
