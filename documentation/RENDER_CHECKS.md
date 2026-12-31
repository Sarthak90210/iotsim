# Rendering verification

Build the Rust simulator and `desktop/mcp-server.cjs` with `node desktop/build.cjs`. Run graphics checks individually so parallel test windows do not exhaust integrated GPU video memory.

```sh
xvfb-run -a node desktop/test.cjs --context-loss
xvfb-run -a node desktop/render-check.cjs --json=.cache/render-report.json
xvfb-run -a node desktop/cpu-trace.cjs --json=.cache/cpu-trace-report.json
xvfb-run -a node desktop/boards.cjs
xvfb-run -a node desktop/model-contracts.cjs
xvfb-run -a node desktop/schematic.cjs
xvfb-run -a node desktop/test.cjs --wiring
xvfb-run -a node desktop/soak.cjs
```

- `desktop/test.cjs --context-loss` deliberately loses and restores WebGL and samples the resulting image.
- `desktop/render-check.cjs` verifies the GPU path tracer constructor guard rejects shared/software/unsupported GPUs (including Vega 8), checks that CPU ray tracing activates via `stage.setRayTracing(true)` and clears cleanly, decodes all 67 catalog thumbnails, builds geometry in a worker, and tests the GPU path tracer against a mocked discrete renderer (it does not verify real discrete-GPU shader output or frame rates).
- `desktop/cpu-trace.cjs` (optional `--save-pngs`) checks the CPU fallback (`web/cpu-trace.js`, `web/cpu-trace.worker.js`) using one Web Worker and `three-mesh-bvh`: intersection parity, soft shadows, reflections, transmission, room dimming, resumed blink caches, main-thread responsiveness, cancellation, invalidation, worker error fallback, disposal and WebGL context restore.
- `desktop/boards.cjs` checks Uno, Nano, NodeMCU and D1 mini pinouts, rails, breadboard seating and clearance (supports `--thumbs=<list>` and `BOARD_SHOT_DIR`).
- `desktop/model-contracts.cjs` checks all 67 catalog kinds for pin order, finite bounds, hulls, live state transitions, triangle budgets, Pro Mini seating, mounted poses and control hit targets.
- `desktop/schematic.cjs` tests the 2D schematic editor at 1366x768 and 1920x1080 in light and dark modes across multiple circuits, including `window.labSchematic`, undo/redo, persistence and self-contained SVG/PNG export.
- `desktop/soak.cjs` exercises two MicroPython ESP32s, samples telemetry and memory trends, and performs reloads (env overrides: `SOAK_SECONDS`, `SOAK_INTERVAL`, `SOAK_RELOADS`).

## CPU ray tracing caps

On shared GPUs (including Vega 8) and software WebGL, ray tracing falls back to CPU while keeping the GPU guard in `web/raytrace.js`:

- Resolution: `<= 46,080` px (`<= 32,768` px above 40k triangles)
- Samples: `<= 32`
- Cached lighting states: `<= 8` and `<= 16 MB`
- Textures: `<= 24 MB`
- Triangles: `<= 500k`
- Bounces: `<= 3`
- Worker chunk slices: `~18 ms`

Moving the camera or editing parts cancels active work and returns to live WebGL 3D. The fallback notice stays in `stage.rayMessage` and `#rays-note`; `#status` shows `"Preparing ray tracing"` when `rayMessage` starts with `"Preparing"` (`web/app.js`).

## Discrete GPU manual check

Open a copy of a blinking circuit on a compatible discrete GPU, enable ray tracing and let it settle. Check that lit and unlit frames refine over repeated cycles. Move the camera, rotate a part and adjust room lighting separately to confirm each invalidates the previous image. Confirm moving or editing a part stays responsive during shader preparation.
