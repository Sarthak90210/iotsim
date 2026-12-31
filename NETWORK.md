# Home network

Add a **Wi-Fi router** to a project and every ESP32, ESP32-S3, ESP32-C3, NodeMCU, D1 mini and laptop can join it. Everything runs inside the simulator with each board's own Wi-Fi and TCP/IP stack.

Open **Smart home** (`examples/home-network`) from the Examples gallery to try it. A knob on a NodeMCU dims an LED on an ESP32 through the MQTT server on the laptop. Open **Lamp with its own page** (`examples/lamp-page`) to try a board SoftAP without a router.

## Router

| Setting | Meaning |
| --- | --- |
| Network name, Password | What sketches pass to `WiFi.begin()`. Wrong name or password is refused. Defaults: `lab` and `password1`. |
| Channel | 1 to 13. ESP-NOW peers must share a channel. |
| Internet | Off keeps traffic inside the simulator as a private intranet. Devices still reach each other. |

- Addresses handed out by the router (`10.0.2.2`): ESP32 boards from `10.0.2.15`, ESP8266 boards from `10.0.2.100`, laptops from `10.0.2.200`.
- Router settings page: `http://router/` or `http://10.0.2.2/` (no login). Lists joined devices and changes apply back to the router part.
- Name lookup: boards are reachable by hostname or `<name>.lan` (after `WiFi.hostname("sensor")` on ESP8266, or `WiFi.setHostname("sensor")` before `WiFi.mode()`/`WiFi.begin()` on ESP32). `.local` names come from `ESPmDNS` or `ESP8266mDNS`.
- Other ports on `10.0.2.2` reach `127.0.0.1` on this computer (for example a local Node-RED server), except the simulator's own port (`app_port`). Broadcast, multicast and other `10.0.2.x` addresses are blocked on the uplink.
- When **Internet** is off, external IP addresses and external DNS queries are refused, turning the bench into a private intranet.

## Access point mode (`WiFi.softAP` and `WIFI_AP_STA`)

- ESP32 and ESP8266 boards can host their own Wi-Fi access point with `WiFi.softAP("name", "password")` (open or WPA2-PSK), running their own DHCP server (`192.168.4.1` by default) and web server.
- Other ESP32 boards, ESP8266 boards and bench laptops hear beacons and probe responses over the shared bench air, see the AP in scans, and join it with `WiFi.begin(...)` or **Networks in range** on the laptop.
- Wrong passwords are refused, `softAPgetStationNum()` and station join/leave/IP events track live clients, `WIFI_AP_STA` works alongside the router, and powering off an AP drops its clients.
- Board SoftAP networks stay entirely inside the simulator.

## Laptop

Select the laptop part to use it.

- **Open** launches a separate browser window (`desktop/laptop-browser.cjs`). All traffic passes through the simulated Wi-Fi via a SOCKS proxy bound to `127.0.0.1` on an ephemeral port (`0`), so `http://sensor.local/` and `http://router/` work there. The window keeps no cookies or files.
- **Ping** sends four ICMP echo packets.
- **MQTT server** listens on port `1883` (`laptop` or `laptop.local`). Supports MQTT 3.1 and 3.1.1, retained messages, last wills, wildcards and QoS 0 or 1. Accepts any username and password. **Publish** sends a message; the log shows traffic.
- **Networks in range** lists the router and any board SoftAPs heard over the air (security, channel, RSSI) with a **Join** button that updates **Network to join**.
- **Bluetooth LE** (shown when an ESP32 runs BLE firmware) exposes each board's local `ble::peer::Session` (`lab/src/ble_bench.rs`): **Connect**/**Disconnect**, **Discover**, handle **Read**/**Write**, and drained notifications in the network log. A board connected to another board is reported as busy and refuses laptop BLE commands until disconnected.

## Loopback ports

Every host-side listener binds to `127.0.0.1` only:

- Simulator HTTP/WebSocket server: `127.0.0.1:<LAB_PORT>` (default `8032`).
- Board web ports (shown in the board panel): ESP32 boards try `8081+n`; ESP8266 boards try `8181+` (`8081+host` for `host` in `100..200`). Busy ports fall back to an ephemeral port (`0`) on `127.0.0.1`.
- Laptop browser SOCKS proxy: `127.0.0.1:0` (ephemeral port chosen by the OS).

## Sleep and wake (ESP32 family)

- Classic ESP32 (`engine/esp32/src/sleep.rs`) supports deep sleep and light sleep with timer, `EXT0`, `EXT1`, touch and GPIO wake sources. Light sleep keeps CPU, SRAM and interrupt enables and returns without reset.
- Bench touch pads do not yet call `set_touch_input` from `lab/src/`, so capacitive touch wake is tested in the engine, not from 3D touch interactions.
- ESP32-S3 and ESP32-C3 track deep sleep in `lab/src/world.rs`; light sleep is not tracked separately on S3 and C3, so their supply current does not fall in it.

## Limits

- One router per project; extra routers are ignored.
- IPv4 only.
- Distance changes RSSI, not speed or range. Packets on the router's network are not lost.
- Bluetooth LE between ESP32/ESP32-S3/ESP32-C3 boards uses a shared VHCI-level air (`engine/esp-soc/src/ble/air.rs`, bridged by `lab/src/ble_bench.rs`) with real addresses, active/passive scanning, distance/loss RSSI, ACL fragmentation and credit flow control, connection-interval timing, supervision timeouts, multi-connection support, and HCI encryption handshakes (LTK equality check without air-layer AES-CCM framing).
- A ping to an internet address is answered by the simulator, not by that remote host.
- The router settings page has no login.
- A sketch whose `loop()` never waits keeps the simulated chip busy and slows the bench. Add `delay(10)` to idle loops.
- Not compared against physical boards.

## Code and tests

`lab/src/lan/` has the router (`mod.rs`), laptop (`laptop.rs`), DNS (`dns.rs`) and MQTT server (`mqtt.rs`). `lab/src/ble_bench.rs` bridges ESP32 BLE sessions to the laptop panel. `desktop/laptop-browser.cjs` implements the laptop browser window.

```bash
cargo test --release --locked --manifest-path lab/Cargo.toml --test lan --test radio -- --test-threads=1
xvfb-run -a node desktop/test.cjs --network
```
