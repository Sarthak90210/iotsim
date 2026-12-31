// Repeatable Electron performance & leak soak test against source Electron.
// Usage: xvfb-run -a node desktop/soak.cjs
// Env overrides:
//   SOAK_SECONDS=210      (sampling duration in seconds; default 210, min 180 recommended)
//   SOAK_INTERVAL=10      (seconds between samples/cycles; default 10)
//   SOAK_RELOADS=2        (post-soak full page reload checks; default 2)
//   SOAK_REPORT=<path>    (JSON report output path; default desktop/soak-report.json)
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const repo = path.resolve(__dirname, '..');
const SOAK_SECONDS = Math.max(10, Number(process.env.SOAK_SECONDS || 210));
const SOAK_INTERVAL = Math.max(2, Number(process.env.SOAK_INTERVAL || 10));
const SOAK_RELOADS = Math.max(0, Number(process.env.SOAK_RELOADS ?? 2));
const SOAK_REPORT = path.resolve(process.env.SOAK_REPORT || path.join(repo, 'desktop', 'soak-report.json'));

const PYTHON_BOARD_1 = `from machine import Pin
import time

led = Pin(2, Pin.OUT)
ext = Pin(12, Pin.OUT)
n = 0
while True:
    led.value(n & 1)
    ext.value((n >> 1) & 1)
    print("b1:", n, "ms:", time.ticks_ms())
    n += 1
    time.sleep_ms(400)
`;

const PYTHON_BOARD_2 = `from machine import Pin, PWM
import time

led = Pin(2, Pin.OUT)
ext = Pin(14, Pin.OUT)
pwm = PWM(Pin(25), freq=50, duty=77)
n = 0
while True:
    led.value(n & 1)
    ext.value((n >> 1) & 1)
    pwm.duty(52 + (n % 5) * 12)
    print("b2:", n, "ms:", time.ticks_ms())
    n += 1
    time.sleep_ms(450)
`;

function buildLargeProject() {
  const parts = [
    { id: 'board1', kind: 'esp32', props: {}, pose: { x: -240, z: 160, r: 0 } },
    { id: 'board2', kind: 'esp32', props: {}, pose: { x: -120, z: 160, r: 0 } },
    { id: 'breadboard1', kind: 'breadboard', props: {}, pose: { x: 80, z: 160, r: 0 } },
    { id: 'breadboard2', kind: 'breadboard', props: {}, pose: { x: 320, z: 160, r: 0 } },
    { id: 'supply1', kind: 'supply', props: { amps: 3, volts: 5 }, pose: { x: 470, z: 20, r: 0 } },
  ];
  const fillerKinds = [
    'servo', 'fbservo', 'led', 'rgb', 'resistor', 'button', 'slide', 'pot', 'ldr', 'tmp36',
    'buzzer', 'diode', 'motor', 'relay', 'sonar', 'dht', 'mpu', 'pir', 'ds18b20', 'bme280',
    'gas', 'oled', 'lcd', 'ring', 'digit', 'clock4', 'tft', 'joystick', 'keypad', 'encoder',
    'cap', 'npn', 'mosfet', 'l298n', 'stepper',
  ];
  const cols = 7;
  fillerKinds.forEach((kind, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    parts.push({
      id: `${kind}${i + 1}`,
      kind,
      props: {},
      pose: { x: -460 + col * 140, z: -300 + row * 85, r: 0 },
    });
  });
  const wires = [
    { a: 'board1.12', b: 'led3.A', color: '#efbf1f' },
    { a: 'led3.K', b: 'resistor5.1', color: '#2c9a55' },
    { a: 'resistor5.2', b: 'board1.GND', color: '#1d2022' },
    { a: 'board2.25', b: 'servo1.SIG', color: '#2a6fd6' },
    { a: 'servo1.V+', b: 'supply1.+', color: '#c4281f' },
    { a: 'servo1.GND', b: 'supply1.-', color: '#1d2022' },
    { a: 'supply1.-', b: 'board2.GND', color: '#1d2022' },
    { a: 'board2.14', b: 'buzzer11.+', color: '#ee7a1a' },
    { a: 'buzzer11.-', b: 'board2.GND', color: '#1d2022' },
    { a: 'board1.3V3', b: 'pot8.1', color: '#c4281f' },
    { a: 'pot8.2', b: 'board1.GND', color: '#1d2022' },
    { a: 'pot8.W', b: 'board1.34', color: '#7d4fb8' },
  ];
  return {
    scene: { parts, wires },
    code: {
      board1: { lang: 'python', python: PYTHON_BOARD_1 },
      board2: { lang: 'python', python: PYTHON_BOARD_2 },
    },
    probes: ['board1.12', 'board2.25'],
  };
}

const CYCLE_BATCHES = [
  ['led', 'resistor', 'servo'],
  ['sonar', 'oled', 'button'],
  ['fbservo', 'dht', 'buzzer'],
  ['rgb', 'pot', 'motor'],
  ['lcd', 'relay', 'pir'],
];

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

function readRssMB(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? +(Number(m[1]) / 1024).toFixed(2) : null;
  } catch {
    return null;
  }
}

function findLabChildPid(electronPid) {
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const status = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const ppidMatch = status.match(/^PPid:\s+(\d+)/m);
        if (!ppidMatch || Number(ppidMatch[1]) !== electronPid) continue;
        const comm = fs.readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
        if (comm === 'lab') return Number(entry);
      } catch {
        // process exited during scan
      }
    }
  } catch {
    // non-linux fallback
  }
  return null;
}

function linearRegression(points) {
  const n = points.length;
  if (n < 3) return { slope: 0, r2: 0, start: points[0]?.[1] ?? 0, end: points.at(-1)?.[1] ?? 0, delta: 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (const [x, y] of points) { sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; }
  const mx = sx / n, my = sy / n;
  const num = sxy - n * mx * my;
  const denX = sxx - n * mx * mx;
  const denY = syy - n * my * my;
  const slope = denX > 0 ? num / denX : 0;
  const r2 = denX > 0 && denY > 0 ? (num * num) / (denX * denY) : 0;
  const start = points[0][1], end = points.at(-1)[1];
  return {
    slopePerMin: +(slope * 60).toFixed(3),
    r2: +r2.toFixed(3),
    start: +start.toFixed(2),
    end: +end.toFixed(2),
    delta: +(end - start).toFixed(2),
  };
}

function countObjects(obj) {
  let n = 0;
  obj.traverse(() => { n++; });
  return n;
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-bench-soak-'));
  const port = await freePort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.join(repo, folder), path.join(tmp, folder), 'junction');
  }
  const project = buildLargeProject();
  const projectFile = path.join(tmp, 'projects', 'soak', 'project.json');
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify(project));

  const pageErrors = [];
  const consoleErrors = [];
  const samples = [];
  const reloads = [];
  let instance, cdp, labPid = null;

  try {
    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), repo],
    });
    const electronPid = instance.process().pid;
    const page = await instance.firstWindow();
    page.on('pageerror', e => pageErrors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });

    // Passive WebSocket telemetry tap (never alters app behavior or messages).
    await page.addInitScript(() => {
      const OrigWS = window.WebSocket;
      const stats = window.__soak = {
        simMs: 0, stateFrames: 0, rate: 0, wsOpens: 0, wsCloses: 0,
        serialCount: {}, serialSample: {}, faults: [],
      };
      window.WebSocket = function (...args) {
        const ws = new OrigWS(...args);
        ws.addEventListener('open', () => { stats.wsOpens++; });
        ws.addEventListener('close', () => { stats.wsCloses++; });
        ws.addEventListener('message', ev => {
          try {
            const m = JSON.parse(ev.data);
            if (m.t === 'state') {
              stats.stateFrames++;
              stats.simMs = Math.max(stats.simMs, m.ms || 0);
              stats.rate = m.rate ?? stats.rate;
              for (const [id, p] of Object.entries(m.parts || {})) {
                if (p.fault) stats.faults.push(`${id}: ${p.fault}`);
              }
            } else if (m.t === 'serial' && m.id && !m.note) {
              stats.serialCount[m.id] = (stats.serialCount[m.id] || 0) + 1;
              stats.serialSample[m.id] = ((stats.serialSample[m.id] || '') + m.text).slice(-160);
            }
          } catch {
            // ignore non-json
          }
        });
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      Object.assign(window.WebSocket, OrigWS);
    });

    // Reload once after init script so the WebSocket tap attaches from initial connect.
    await page.waitForFunction(() => window.lab?.bench && location.hash === '#soak', null, { timeout: 45000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.lab?.bench && location.hash === '#soak', null, { timeout: 45000 });
    await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 30000 });

    const sandbox = await instance.evaluate(({ BrowserWindow }) => {
      const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return [p.sandbox, p.contextIsolation, p.nodeIntegration];
    });
    assert.deepEqual(sandbox, [true, true, false]);
    assert.equal(await page.evaluate(() => typeof window.process), 'undefined');

    cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');

    labPid = findLabChildPid(electronPid);
    const gpu = await page.evaluate(() => lab.bench.stage.gpu);
    console.log(`Ready: gpu="${gpu}", parts=${project.scene.parts.length}, wires=${project.scene.wires.length}, labPid=${labPid}, duration=${SOAK_SECONDS}s, interval=${SOAK_INTERVAL}s`);

    // Wait for BOTH ESP32 MicroPython runtimes to print serial telemetry.
    await page.waitForFunction(() => {
      const s = window.__soak;
      return s && (s.serialCount.board1 || 0) >= 2 && (s.serialCount.board2 || 0) >= 2 && s.simMs > 0;
    }, null, { timeout: 60000 });
    console.log('Both ESP32 boards booted and emitting serial telemetry');

    const getMetrics = async () => {
      const list = (await cdp.send('Performance.getMetrics')).metrics;
      const m = Object.fromEntries(list.map(x => [x.name, x.value]));
      return m;
    };

    const collectSample = async (label, tSec, cycle) => {
      const evalStart = performance.now();
      await page.evaluate(() => 1);
      const evalLatencyMs = +(performance.now() - evalStart).toFixed(2);

      const preMetrics = await getMetrics();
      await cdp.send('HeapProfiler.collectGarbage');
      await delay(100);
      const postMetrics = await getMetrics();

      const appStats = await page.evaluate(async () => {
        const b = window.lab.bench;
        const r = b.renderer;
        let worldObjects = 0;
        b.world.traverse(() => { worldObjects++; });
        const scopeEvents = window.lab.scope.channels.reduce((acc, c) => acc + c.events.length, 0);
        // Sample 8 animation frames for responsiveness
        const deltas = [];
        let last = performance.now();
        for (let i = 0; i < 8; i++) {
          const now = await new Promise(res => requestAnimationFrame(res));
          deltas.push(now - last);
          last = now;
        }
        const rafAvgMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
        const rafMaxMs = Math.max(...deltas);
        return {
          simMs: window.__soak?.simMs || 0,
          stateFrames: window.__soak?.stateFrames || 0,
          rate: +(window.__soak?.rate || 0).toFixed(3),
          wsCloses: window.__soak?.wsCloses || 0,
          b1Serial: window.__soak?.serialCount?.board1 || 0,
          b2Serial: window.__soak?.serialCount?.board2 || 0,
          faultCount: window.__soak?.faults?.length || 0,
          contextLost: r.getContext().isContextLost(),
          geometries: r.info.memory.geometries,
          textures: r.info.memory.textures,
          programs: r.info.programs?.length || 0,
          drawCalls: r.info.render.calls,
          triangles: r.info.render.triangles,
          worldObjects,
          partsCount: b.parts.size,
          cablesCount: b.cables.length,
          scopeEvents,
          seenKeys: Object.keys(b.seen || {}).length,
          sensedSize: b.sensed?.size || 0,
          rafAvgMs: +rafAvgMs.toFixed(1),
          rafMaxMs: +rafMaxMs.toFixed(1),
        };
      });

      const appMetrics = await instance.evaluate(({ app }) => app.getAppMetrics().map(p => ({ type: p.type, rssMB: +(p.memory.workingSetSize / 1024).toFixed(2) })));
      const electronRssMB = +appMetrics.reduce((s, p) => s + p.rssMB, 0).toFixed(2);
      const labServerRssMB = readRssMB(labPid);

      const sample = {
        label,
        tSec: +tSec.toFixed(1),
        cycle,
        jsHeapPreGCMB: +(preMetrics.JSHeapUsedSize / (1024 * 1024)).toFixed(2),
        jsHeapUsedMB: +(postMetrics.JSHeapUsedSize / (1024 * 1024)).toFixed(2),
        jsHeapTotalMB: +(postMetrics.JSHeapTotalSize / (1024 * 1024)).toFixed(2),
        domNodes: postMetrics.Nodes,
        jsEventListeners: postMetrics.JSEventListeners,
        layoutObjects: postMetrics.LayoutObjects,
        electronRssMB,
        labServerRssMB,
        evalLatencyMs,
        ...appStats,
      };
      samples.push(sample);
      console.log(
        `[t=${String(sample.tSec).padStart(5)}s c=${String(cycle).padStart(2)}] ` +
        `heap=${sample.jsHeapUsedMB.toFixed(2)}MB (pre=${sample.jsHeapPreGCMB.toFixed(2)}) ` +
        `geom=${sample.geometries} tex=${sample.textures} prog=${sample.programs} ` +
        `dom=${sample.domNodes} ev=${sample.jsEventListeners} ` +
        `eRSS=${sample.electronRssMB}MB labRSS=${sample.labServerRssMB}MB ` +
        `sim=${(sample.simMs / 1000).toFixed(1)}s rate=${sample.rate} b1=${sample.b1Serial} b2=${sample.b2Serial} ` +
        `raf=${sample.rafAvgMs}/${sample.rafMaxMs}ms eval=${sample.evalLatencyMs}ms`
      );
      return sample;
    };

    // Warm-up cycle so initial shader compilation and lazy imports settle before baseline sample #0.
    await page.evaluate(() => {
      const added = ['led', 'resistor', 'servo'].map(k => window.lab.bench.add(k).id);
      for (const id of added) window.lab.bench.remove(id);
    });
    await delay(1000);

    const t0 = performance.now();
    await collectSample('baseline', 0, 0);

    let cycle = 0;
    while ((performance.now() - t0) / 1000 < SOAK_SECONDS) {
      cycle++;
      const batch = CYCLE_BATCHES[(cycle - 1) % CYCLE_BATCHES.length];
      const addedIds = await page.evaluate(kinds => kinds.map(k => window.lab.bench.add(k).id), batch);
      // Every 3rd cycle also add a wire to exercise Cable creation & disposal.
      let addedWire = false;
      if (cycle % 3 === 0) {
        const ledId = await page.evaluate(() => {
          const spec = window.lab.bench.add('led');
          window.lab.bench.connect('board1.13', `${spec.id}.A`);
          return spec.id;
        });
        addedIds.push(ledId);
        addedWire = true;
      }
      // Every 5th cycle open/close library and project menu to exercise DOM/popover lifecycle.
      if (cycle % 5 === 0) {
        await page.evaluate(() => document.getElementById('bench').focus());
        await page.keyboard.press('/');
        await page.waitForFunction(() => document.getElementById('library').open);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('library').open);
        await page.evaluate(() => document.getElementById('project').focus());
        await page.keyboard.press('ArrowDown');
        // waitForSelector returns a handle, which would keep each closed menu and its listeners alive.
        await page.waitForFunction(() => !!document.querySelector('[role="menu"]'));
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
      }
      await delay(2000);
      await page.evaluate(ids => {
        for (const id of ids) window.lab.bench.remove(id);
        window.lab.bench.select(null);
      }, addedIds);

      const waitLeft = (cycle * SOAK_INTERVAL * 1000) - (performance.now() - t0);
      if (waitLeft > 0) await delay(waitLeft);
      await collectSample(`cycle-${cycle}${addedWire ? '+wire' : ''}`, (performance.now() - t0) / 1000, cycle);
    }

    // Optional post-soak full page reload checks (verifies clean reload & telemetry recovery).
    for (let r = 1; r <= SOAK_RELOADS; r++) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.lab?.bench && location.hash === '#soak', null, { timeout: 45000 });
      await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 30000 });
      await page.waitForFunction(() => {
        const s = window.__soak;
        return s && (s.serialCount.board1 || 0) >= 1 && (s.serialCount.board2 || 0) >= 1 && s.simMs > 0;
      }, null, { timeout: 60000 });
      const snap = await collectSample(`reload-${r}`, (performance.now() - t0) / 1000, cycle + r);
      reloads.push({ reload: r, simMs: snap.simMs, geometries: snap.geometries, jsHeapUsedMB: snap.jsHeapUsedMB, partsCount: snap.partsCount, cablesCount: snap.cablesCount });
    }

    // Regression analysis strictly on continuous soak samples (excluding post-soak reloads).
    const continuous = samples.filter(s => !s.label.startsWith('reload-'));
    const steady = continuous.slice(1); // skip baseline warm-up if any
    const reg = key => linearRegression(steady.filter(s => typeof s[key] === 'number').map(s => [s.tSec, s[key]]));
    const trends = {
      jsHeapUsedMB: reg('jsHeapUsedMB'),
      jsHeapTotalMB: reg('jsHeapTotalMB'),
      geometries: reg('geometries'),
      textures: reg('textures'),
      programs: reg('programs'),
      domNodes: reg('domNodes'),
      jsEventListeners: reg('jsEventListeners'),
      electronRssMB: reg('electronRssMB'),
      labServerRssMB: reg('labServerRssMB'),
      worldObjects: reg('worldObjects'),
      seenKeys: reg('seenKeys'),
      sensedSize: reg('sensedSize'),
      evalLatencyMs: reg('evalLatencyMs'),
      rafAvgMs: reg('rafAvgMs'),
    };

    const issues = [];
    const warnings = [];
    if (trends.geometries.delta >= 5 && trends.geometries.r2 >= 0.7) {
      issues.push(`Unbounded geometry growth: ${trends.geometries.start} -> ${trends.geometries.end} (+${trends.geometries.delta}, slope=${trends.geometries.slopePerMin}/min, R²=${trends.geometries.r2})`);
    }
    if (trends.textures.delta >= 3 && trends.textures.r2 >= 0.7) {
      issues.push(`Unbounded texture growth: ${trends.textures.start} -> ${trends.textures.end} (+${trends.textures.delta}, R²=${trends.textures.r2})`);
    }
    if (trends.programs.delta >= 2 && trends.programs.r2 >= 0.7) {
      issues.push(`Unbounded shader program growth: ${trends.programs.start} -> ${trends.programs.end} (+${trends.programs.delta}, R²=${trends.programs.r2})`);
    }
    if (trends.jsHeapUsedMB.delta > 8 && trends.jsHeapUsedMB.delta > trends.jsHeapUsedMB.start * 0.15 && trends.jsHeapUsedMB.r2 >= 0.65) {
      issues.push(`Unbounded post-GC JS heap growth: ${trends.jsHeapUsedMB.start} -> ${trends.jsHeapUsedMB.end} MB (+${trends.jsHeapUsedMB.delta} MB, slope=${trends.jsHeapUsedMB.slopePerMin} MB/min, R²=${trends.jsHeapUsedMB.r2})`);
    } else if (trends.jsHeapUsedMB.delta > 4 && trends.jsHeapUsedMB.r2 >= 0.6) {
      warnings.push(`Moderate post-GC JS heap upward trend: ${trends.jsHeapUsedMB.start} -> ${trends.jsHeapUsedMB.end} MB (+${trends.jsHeapUsedMB.delta} MB, R²=${trends.jsHeapUsedMB.r2})`);
    }
    if (trends.domNodes.delta > 40 && trends.domNodes.r2 >= 0.7) {
      issues.push(`Unbounded DOM node growth: ${trends.domNodes.start} -> ${trends.domNodes.end} (+${trends.domNodes.delta}, R²=${trends.domNodes.r2})`);
    }
    if (trends.jsEventListeners.delta > 40 && trends.jsEventListeners.r2 >= 0.7) {
      issues.push(`Unbounded JS event listener growth: ${trends.jsEventListeners.start} -> ${trends.jsEventListeners.end} (+${trends.jsEventListeners.delta}, R²=${trends.jsEventListeners.r2})`);
    }
    if (trends.electronRssMB.delta > 60 && trends.electronRssMB.delta > trends.electronRssMB.start * 0.25 && trends.electronRssMB.r2 >= 0.7) {
      issues.push(`Unbounded Electron RSS growth: ${trends.electronRssMB.start} -> ${trends.electronRssMB.end} MB (+${trends.electronRssMB.delta} MB, R²=${trends.electronRssMB.r2})`);
    }
    if (trends.labServerRssMB.delta > 40 && trends.labServerRssMB.delta > trends.labServerRssMB.start * 0.25 && trends.labServerRssMB.r2 >= 0.7) {
      issues.push(`Unbounded lab server RSS growth: ${trends.labServerRssMB.start} -> ${trends.labServerRssMB.end} MB (+${trends.labServerRssMB.delta} MB, R²=${trends.labServerRssMB.r2})`);
    }
    // A steady climb is a leak even when a short run has not reached the ceiling above.
    if (trends.labServerRssMB.slopePerMin > 3 && trends.labServerRssMB.r2 >= 0.9) {
      issues.push(`Steady lab server RSS growth: ${trends.labServerRssMB.slopePerMin} MB/min, R²=${trends.labServerRssMB.r2}`);
    }
    if (trends.seenKeys.delta >= 5 && trends.seenKeys.r2 >= 0.7) {
      warnings.push(`bench.seen retains deleted part keys: ${trends.seenKeys.start} -> ${trends.seenKeys.end} (+${trends.seenKeys.delta}, R²=${trends.seenKeys.r2})`);
    }

    const firstCont = continuous[0], lastCont = continuous.at(-1);
    const simAdvanced = lastCont.simMs > firstCont.simMs;
    const b1Advanced = lastCont.b1Serial > firstCont.b1Serial;
    const b2Advanced = lastCont.b2Serial > firstCont.b2Serial;
    if (!simAdvanced) issues.push(`Simulation clock stalled: ${firstCont.simMs} -> ${lastCont.simMs} ms`);
    // The page must show the present, not work through a backlog of old updates.
    const shown = (lastCont.simMs - firstCont.simMs) / (lastCont.tSec - firstCont.tSec) / 1000;
    const served = continuous.reduce((sum, c) => sum + c.rate, 0) / continuous.length;
    if (shown < served * 0.85) issues.push(`Page falls behind the bench: it shows ${shown.toFixed(2)}x while the bench runs at ${served.toFixed(2)}x`);
    if (!b1Advanced) issues.push(`board1 serial did not advance: ${firstCont.b1Serial} -> ${lastCont.b1Serial}`);
    if (!b2Advanced) issues.push(`board2 serial did not advance: ${firstCont.b2Serial} -> ${lastCont.b2Serial}`);
    if (continuous.some(s => s.contextLost)) issues.push('WebGL context lost during soak');
    if (continuous.some(s => s.wsCloses > 0)) issues.push(`WebSocket disconnected during soak (${lastCont.wsCloses} closes)`);
    if (pageErrors.length) issues.push(`pageerror count: ${pageErrors.length}`);
    if (consoleErrors.length) issues.push(`console.error count: ${consoleErrors.length}`);
    if (lastCont.partsCount !== firstCont.partsCount) issues.push(`partsCount drifted: ${firstCont.partsCount} -> ${lastCont.partsCount}`);
    if (lastCont.cablesCount !== firstCont.cablesCount) issues.push(`cablesCount drifted: ${firstCont.cablesCount} -> ${lastCont.cablesCount}`);
    if (continuous.some(s => s.rafMaxMs > 2000)) warnings.push(`High rAF spike observed: max=${Math.max(...continuous.map(s => s.rafMaxMs))}ms`);
    if (continuous.some(s => s.faultCount > 0)) issues.push(`Simulated part fault count > 0 (${lastCont.faultCount})`);

    const report = {
      timestamp: new Date().toISOString(),
      gpu,
      config: { soakSeconds: SOAK_SECONDS, intervalSeconds: SOAK_INTERVAL, reloadChecks: SOAK_RELOADS, baseParts: project.scene.parts.length, baseWires: project.scene.wires.length },
      sandbox,
      durationSampledSec: +lastCont.tSec.toFixed(1),
      cyclesCompleted: cycle,
      simProgress: { shownRate: +shown.toFixed(3), servedRate: +served.toFixed(3), startMs: firstCont.simMs, endMs: lastCont.simMs, b1Serial: [firstCont.b1Serial, lastCont.b1Serial], b2Serial: [firstCont.b2Serial, lastCont.b2Serial] },
      trends,
      reloads,
      pageErrors,
      consoleErrors,
      warnings,
      issues,
      samples,
    };
    fs.writeFileSync(SOAK_REPORT, JSON.stringify(report, null, 2));

    console.log('\n--- SOAK TRENDS (steady-state OLS regression) ---');
    for (const [k, t] of Object.entries(trends)) {
      console.log(`  ${k.padEnd(18)} ${String(t.start).padStart(7)} -> ${String(t.end).padStart(7)}  delta=${String(t.delta).padStart(7)}  slope=${String(t.slopePerMin).padStart(7)}/min  R²=${t.r2}`);
    }
    console.log(`\nReport written to ${SOAK_REPORT}`);
    if (warnings.length) {
      console.log('WARNINGS:');
      for (const w of warnings) console.log(`  WARN  ${w}`);
    }
    if (issues.length) {
      console.log('ISSUES (FAIL):');
      for (const i of issues) console.log(`  FAIL  ${i}`);
      process.exitCode = 1;
    } else {
      console.log('PASS soak test: no unbounded growth, errors, or simulation stalls detected');
    }

    const exited = once(instance.process(), 'exit');
    await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await Promise.race([exited, once(AbortSignal.timeout(12000), 'abort').then(() => { throw Error('Close timed out'); })]);
    instance = null;
    await delay(150);
    await assert.rejects(fetch(`http://127.0.0.1:${port}`));
    console.log(`Server on port ${port} confirmed shut down`);
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
