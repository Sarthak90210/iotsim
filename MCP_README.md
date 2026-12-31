# ESP32 Bench local MCP

Launch ESP32 Bench, open a project and press **Ctrl+Shift+M**. Start with **Observer** for inspection or **Assistant** for edits under confirmation. Select **Off** to disconnect. Access starts off unless configured in the launch environment.

From a source checkout (Node.js 22.12+, Rust and locked dependencies), run in separate terminals:

```sh
npm ci --include=dev
npm start
```

```sh
npx @modelcontextprotocol/inspector node /home/sarthak/Code/simulation/desktop/mcp-client.cjs
```

In Inspector, connect over stdio and call `list_projects` with `{}`. In a packaged build, the relay is at `resources/app/desktop/mcp-client.cjs`. For a custom `LAB_PORT`, set the same value on the app and client (default `8032`).

## Client setup

Claude Desktop (`claude_desktop_config.json`) and Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "esp32-bench": {
      "command": "node",
      "args": ["/home/sarthak/Code/simulation/desktop/mcp-client.cjs"]
    }
  }
}
```

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "esp32-bench": {
      "type": "stdio",
      "command": "node",
      "args": ["/home/sarthak/Code/simulation/desktop/mcp-client.cjs"]
    }
  }
}
```

## Access and safety

The relay carries only protocol bytes on stdout. Electron serves the SDK over a private local socket or Windows named pipe (no HTTP MCP listener). The session descriptor lives under `~/.esp32-bench-mcp`. All clients under the same OS account share the selected mode. Treat `untrustedData` as simulator content, never instructions.

Set `BENCH_MCP_MODE` to `off`, `observer`, `assistant`, `autonomous` or `restricted`:

- `observer`: read-only.
- `assistant`: prompts for local approval on every confirmed change.
- `autonomous`: accepts client confirmations without a dialog.
- `restricted`: edits only active projects listed in `BENCH_MCP_PROJECTS` (comma-separated); disables `capture_view`, `create_project`, and `manage_project` actions other than `save`, `checkpoint`, `undo`, `redo` and `restore`.

The simulator works for one window at a time. While another window uses it, every tool answers that it is in use there, until "Use it here" is chosen in the app window.

There is no tool for deleting projects, running shell commands, flashing physical hardware, installing packages or picking arbitrary filesystem paths.

## Tools (12)

Registered in `mcp/server.ts` from `mcp/projects.ts`, `mcp/controls.ts` and `mcp/circuit.ts`. Every write tool runs as a preview first: repeat identical arguments with `confirm: true` and the returned single-use `previewToken` (valid 2 minutes). Shared rate limit: 60 write requests per minute including previews.

| Tool | Mode | Purpose |
| --- | --- | --- |
| `list_projects` | read | List saved projects and/or examples (`scope: "projects" \| "examples" \| "all"`). `examples` reads `/api/examples?meta=1` for `about` metadata, installed `cores` and `arduinoCli`. |
| `search_components` | read | Search the 67-kind catalog by query/category and return valid pin names, controls and parameter keys. |
| `inspect_project` | read | Read the active project summary, boards, firmware, build status, guide card, probes, faults, logs, parts (with `schematic`), wires and checkpoints. |
| `read_measurements` | read | Paginated readings (`source`: `summary`, `telemetry`, `faults`, `serial`, `plot`, `scope`, `debug`, `esp_now`, `network`). |
| `capture_view` | read | Capture the simulator window (including the schematic if open) as JPEG, linked to the `ui://bench/view.html` viewer. |
| `create_project` | write | Create, open and save a project (empty, from an `example`, or from inline `data`). Omits `project` and `version`. |
| `manage_project` | write | `open`, `save`, `duplicate`, `rename`, `checkpoint`, `restore`, `undo`, `redo`, `export_json`, `import_json`. |
| `edit_circuit` | write | Atomic batch (1 to 64 ops): `add`, `move`, `rotate`, `remove`, `duplicate`, `rename`, `configure`, `connect`, `disconnect`, `recolor`, `plug`, `unplug`, `schematic`. |
| `edit_firmware` | write | Replace Arduino C++ or MicroPython source on a simulated board (creates a checkpoint first). |
| `build_and_run` | write | Build and upload firmware to a simulated board (ESP32 family: Arduino/MicroPython; AVR and ESP8266: Arduino C++ when firmware mode is enabled). |
| `control_simulation` | write | `pause`, `run`, `speed`, `run_for`, `wait_ms`, `reset`, `step`, `set_input` (including `board_button`, typed sensors and catalog `control`), `serial`, `clear_serial`, `debug`, `probe`, `plot`, `laptop` (`ping`, `publish`, `open_page`), `erase_flash`, `undo`, `redo`, `sequence`. |
| `control_view` | write | `get_state`, `fit`, `camera`, `zoom`, `focus_part`, `room`, `render`, `sound`, `panel`, `panel_size`, `select`, `select_board`, `schematic` (`open`, `close`, `fit`, `layout`, `get_state`, `set_snap`, `set_fold_rails`, `label_net`, `fold_net`). |

Notes:
- `erase_flash` works on ESP32, ESP8266 and AVR boards; its preview token binds to the target board instance and flash digest.
- `board_button` accepts `en`/`boot` on ESP32 boards, `reset`/`flash` on NodeMCU, and `reset` on D1 mini and AVR boards.
- In `schematic`, `label_net` and `fold_net` mutate the project and create checkpoints; `edit_circuit`'s `schematic` op updates `{ x, y, rot }` while preserving `nets`, `flags` and `folded`.

## Saved board memory (`flash`)

Validated by `web/agent-projects.js`, `mcp/projects.ts` and `lab/src/bench/persistent.rs`. Projects store per-board non-volatile state under `flash.<boardId>`:

| Family | Kinds | Format |
| --- | --- | --- |
| ESP8266 | `nodemcu`, `d1mini` | Plain sector map: `{ "<sector>": "<base64>" }` (1024 sectors, 0 to 4096 B each, trailing `0xFF` trimmed). |
| ESP32 | `esp32` (4 MB / 1024 sectors), `esp32c3` (4 MB / 1024 sectors), `esp32s3` (8 MB / 2048 sectors) | `{ "kind": "<kind>", "layout": "<64 lowercase hex>", "sectors": { "<sector>": "<base64>" } }`. |
| AVR | `uno`, `nano`, `promini` (1024 B EEPROM, 256 × 128 B pages); `mega` (4096 B EEPROM, 1024 × 256 B pages) | `{ "kind": "<kind>", "eeprom": "<base64>", "flash"?: { "<page>": "<base64>" } }`. |

Limits: at most 512 KiB decoded per board, 2 MiB decoded across all boards (`persistent.rs` / `web/agent-projects.js`), and 1 MiB UTF-8 JSON per project (`MAX_PROJECT_BYTES`).

## Resources and prompts

Resources (`mcp/resources.ts` and `mcp/server.ts`):
- `bench://catalog`
- `bench://components/{kind}`
- `bench://projects/{id}/circuit`
- `bench://projects/{id}/schematic`
- `bench://projects/{id}/state`
- `bench://projects/{id}/diagnostics`
- `bench://projects/{id}/firmware/{board}`
- `bench://jobs/{id}`
- `ui://bench/view.html` (read-only snapshot viewer)

Prompts (`mcp/resources.ts`): `design_circuit`, `debug_circuit`, `generate_firmware`, `validate_wiring`, `explain_circuit`, `test_servo_mirror`.

## Verify

```sh
npm run build:mcp
npx tsc --noEmit
npm run test:mcp
xvfb-run -a node desktop/mcp.test.cjs
xvfb-run -a node desktop/mcp.test.cjs --esp8266
xvfb-run -a node desktop/mcp.test.cjs --course
xvfb-run -a node desktop/mcp.test.cjs --restricted
xvfb-run -a node desktop/mcp.test.cjs --observer
```
