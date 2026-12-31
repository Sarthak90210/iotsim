// Sandboxed Electron end-to-end test for the electrical schematic editor (P5).
// Tests at 1366x768 and 1920x1080, light and dark, across servo-mirror, home-network,
// small LED, breadboard strip circuit, and largest catalog circuit.
// Verifies collapsible wire list, focus (>= 11 CSS px pin font), semantic window.labSchematic API,
// single-undo edits, persistence, and self-contained SVG + PNG export.
// Usage: xvfb-run -a node desktop/schematic.cjs [--shots-dir /abs/path]

const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

function getShotsDir() {
  const idx = process.argv.indexOf('--shots-dir');
  if (idx >= 0 && process.argv[idx + 1]) return path.resolve(process.argv[idx + 1]);
  return path.resolve(process.env.SCHEMATIC_SHOTS_DIR || path.join(process.cwd(), '.cache', 'complete', 'schematic'));
}

async function freePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = srv.address().port;
  srv.close();
  return port;
}

function listDescendantPids(rootPid) {
  if (!rootPid || !fs.existsSync('/proc')) return [];
  const childrenMap = new Map();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      if (rp < 0) continue;
      const ppid = Number(stat.slice(rp + 2).split(' ')[1]);
      const pid = Number(entry);
      if (!childrenMap.has(ppid)) childrenMap.set(ppid, []);
      childrenMap.get(ppid).push(pid);
    } catch {}
  }
  const out = [];
  const stack = [rootPid];
  while (stack.length) {
    const cur = stack.pop();
    for (const child of childrenMap.get(cur) || []) {
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

function killTree(proc) {
  if (!proc?.pid) return;
  const pids = listDescendantPids(proc.pid).reverse();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  try { process.kill(proc.pid, 'SIGKILL'); } catch {}
}

async function assertCleanClearance(page, label, minPinDist = 19) {
  const report = await page.evaluate(minDist => {
    const st = window.labSchematic.getState();
    const distToSeg = (px, py, sg) => {
      const dx = sg.x2 - sg.x1, dy = sg.y2 - sg.y1;
      const lenSq = dx * dx + dy * dy;
      if (!lenSq) return Math.hypot(px - sg.x1, py - sg.y1);
      const t = Math.max(0, Math.min(1, ((px - sg.x1) * dx + (py - sg.y1) * dy) / lenSq));
      return Math.hypot(px - (sg.x1 + t * dx), py - (sg.y1 + t * dy));
    };
    const segHitsBox = (sg, b) => {
      const x1 = Math.min(sg.x1, sg.x2), x2 = Math.max(sg.x1, sg.x2);
      const y1 = Math.min(sg.y1, sg.y2), y2 = Math.max(sg.y1, sg.y2);
      if (sg.y1 === sg.y2) return sg.y1 > b.y1 && sg.y1 < b.y2 && x2 > b.x1 && x1 < b.x2;
      return sg.x1 > b.x1 && sg.x1 < b.x2 && y2 > b.y1 && y1 < b.y2;
    };

    const pinViolations = [];
    const bodyViolations = [];
    const labelViolations = [];
    const allPins = st.parts.flatMap(p => p.pins.map(pin => ({ ...pin, partId: p.id })));

    for (const net of st.nets) {
      const netPins = new Set(net.pins);
      for (const pin of allPins) {
        if (netPins.has(pin.ref)) continue;
        for (const sg of net.segments) {
          const d = distToSeg(pin.x, pin.y, sg);
          if (d < minDist) pinViolations.push({ net: net.label, pin: pin.ref, d: Number(d.toFixed(1)), sg });
        }
      }
      for (const p of st.parts) {
        const hitRect = document.querySelector(`.sch-part[data-part-id="${CSS.escape(p.id)}"] .sch-body rect.sch-ic-body, .sch-part[data-part-id="${CSS.escape(p.id)}"] .sch-body rect.sch-bb-body`);
        const bb = hitRect ? {
          x1: p.x + Number(hitRect.getAttribute('x')) + 1,
          y1: p.y + Number(hitRect.getAttribute('y')) + 1,
          x2: p.x + Number(hitRect.getAttribute('x')) + Number(hitRect.getAttribute('width')) - 1,
          y2: p.y + Number(hitRect.getAttribute('y')) + Number(hitRect.getAttribute('height')) - 1,
        } : { x1: p.x - p.w / 2 + 1, y1: p.y - p.h / 2 + 1, x2: p.x + p.w / 2 - 1, y2: p.y + p.h / 2 - 1 };
        for (const sg of net.segments) {
          if (segHitsBox(sg, bb)) bodyViolations.push({ net: net.label, part: p.id, sg });
        }
      }
    }

    const textEls = [...document.querySelectorAll('.sch-part text.sch-ref, .sch-part text.sch-val, .sch-part text.sch-user')];
    for (const el of textEls) {
      let bb;
      try { bb = el.getBBox(); } catch { continue; }
      if (!bb || !bb.width || !bb.height) continue;
      const box = { x1: bb.x + 1, y1: bb.y + 1, x2: bb.x + bb.width - 1, y2: bb.y + bb.height - 1 };
      const partId = el.closest('.sch-part')?.getAttribute('data-part-id');
      for (const net of st.nets) {
        for (const sg of net.segments) {
          if (segHitsBox(sg, box)) labelViolations.push({ net: net.label, part: partId, text: el.textContent, box, sg });
        }
      }
    }
    return { pinViolations, bodyViolations, labelViolations };
  }, minPinDist);

  assert.deepEqual(report.pinViolations, [], `${label}: wire too close to unused pin(s): ${JSON.stringify(report.pinViolations.slice(0, 6))}`);
  assert.deepEqual(report.bodyViolations, [], `${label}: wire crosses part body box: ${JSON.stringify(report.bodyViolations.slice(0, 6))}`);
  assert.deepEqual(report.labelViolations, [], `${label}: wire crosses text label(s): ${JSON.stringify(report.labelViolations.slice(0, 6))}`);
}

function assertOrthogonalAndJunctions(state, label) {
  for (const n of state.nets) {
    for (const sg of n.segments) {
      assert.ok(sg.x1 === sg.x2 || sg.y1 === sg.y2, `${label}: non-orthogonal segment in ${n.label}: ${JSON.stringify(sg)}`);
    }
    for (const j of n.junctions) {
      assert.ok(j.degree >= 3, `${label}: junction dot with degree < 3 in ${n.label}: ${JSON.stringify(j)}`);
    }
  }
  assert.equal(state.symbolOverlapCount, 0, `${label}: symbol overlap detected`);
  assert.equal(state.wireOverlapCount, 0, `${label}: distinct-net collinear wire overlap detected`);
}

function validateSvgText(xml, expectedProject) {
  assert.ok(xml.startsWith('<?xml') || xml.startsWith('<svg'));
  assert.equal(/<script\b/i.test(xml), false, 'SVG must not contain scripts');
  assert.equal(/<foreignObject\b/i.test(xml), false, 'SVG must not contain foreignObject');
  assert.equal(/\b(?:xlink:)?href\s*=/i.test(xml), false, 'SVG must not contain external href');
  assert.equal(/\burl\s*\(/i.test(xml), false, 'SVG must not contain url(...)');
  assert.equal(/\son[a-z]+\s*=/i.test(xml), false, 'SVG must not contain inline event handlers');
  assert.ok(xml.includes(expectedProject), `SVG title block missing project name "${expectedProject}"`);
  assert.ok(xml.includes('Sheet: 1 / 1'), 'SVG title block missing sheet');
}

async function run() {
  const shotsDir = getShotsDir();
  fs.mkdirSync(shotsDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-schematic-'));
  const port = await freePort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }

  const seed = (name, data) => {
    const file = path.join(tmp, 'projects', name, 'project.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };

  const projectFile = seed('check', { scene: { parts: [], wires: [] }, code: {} });
  seed('zdense', JSON.parse(fs.readFileSync(path.resolve('examples/servo-mirror/project.json'), 'utf8')));
  seed('zhomenet', JSON.parse(fs.readFileSync(path.resolve('examples/home-network/project.json'), 'utf8')));
  seed('zfirstlight', JSON.parse(fs.readFileSync(path.resolve('examples/first-light/project.json'), 'utf8')));
  seed('zweather', JSON.parse(fs.readFileSync(path.resolve('examples/weather-station/project.json'), 'utf8')));
  seed('zunoscreen', JSON.parse(fs.readFileSync(path.resolve('examples/uno-screen/project.json'), 'utf8')));
  seed('zdoorlock', JSON.parse(fs.readFileSync(path.resolve('examples/door-lock/project.json'), 'utf8')));
  seed('ztwognd', {
    scene: {
      parts: [
        { id: 'board', kind: 'esp32', props: {}, pose: { x: -48, z: 0, r: 0 } },
        { id: 'd1', kind: 'led', props: {}, pose: { x: 20, z: 0, r: 0 } },
        { id: 'r1', kind: 'resistor', props: { ohms: 220 }, pose: { x: 60, z: 0, r: 0 } },
      ],
      wires: [
        { a: 'board.3V3', b: 'r1.2', color: '#c4281f' },
        { a: 'board.3V3', b: 'd1.A', color: '#c4281f' },
        { a: 'r1.1', b: 'board.GND', color: '#1d2022' },
        { a: 'd1.K', b: 'board.GND2', color: '#1d2022' },
      ],
    },
    code: {},
  });

  const catalog = JSON.parse(fs.readFileSync(path.resolve('web/catalog.json'), 'utf8'));
  seed('zbb', {
    scene: {
      parts: [
        { id: 'uno1', kind: 'uno', props: {}, pose: { x: -80, z: 0, r: 0 } },
        { id: 'breadboard1', kind: 'breadboard', props: {}, pose: { x: 40, z: 0, r: 0 } },
        { id: 'resistor1', kind: 'resistor', props: { ohms: 330 }, pose: { x: 40, z: 40, r: 0 } },
        { id: 'led1', kind: 'led', props: {}, pose: { x: 80, z: 40, r: 0 } },
        { id: 'button1', kind: 'button', props: {}, pose: { x: 0, z: 60, r: 0 } },
      ],
      wires: [
        { a: 'uno1.D13', b: 'breadboard1.a1', color: '#18845b' },
        { a: 'breadboard1.b1', b: 'resistor1.1', color: '#18845b' },
        { a: 'resistor1.2', b: 'led1.A', color: '#2a6fd6' },
        { a: 'led1.K', b: 'breadboard1.l-.1', color: '#1d2022' },
        { a: 'uno1.GND', b: 'breadboard1.l-.2', color: '#1d2022' },
        { a: 'uno1.D2', b: 'button1.1', color: '#efbf1f' },
        { a: 'button1.2', b: 'uno1.GND2', color: '#1d2022' },
      ],
    },
    code: {},
  });

  // Largest circuit built from every kind in the live catalog
  const allKinds = Object.keys(catalog);
  seed('zlargest', {
    scene: {
      parts: allKinds.map((kind, i) => ({
        id: `${kind}1`,
        kind,
        props: {},
        pose: { x: ((i % 10) - 5) * 65, z: (Math.floor(i / 10) - 2) * 65, r: 0 },
      })),
      wires: [
        { a: 'esp321.22', b: 'oled1.SCL', color: '#2a6fd6' },
        { a: 'esp321.21', b: 'oled1.SDA', color: '#18845b' },
        { a: 'esp321.22', b: 'lcd1.SCL', color: '#2a6fd6' },
        { a: 'esp321.21', b: 'lcd1.SDA', color: '#18845b' },
        { a: 'esp321.22', b: 'bme2801.SCL', color: '#2a6fd6' },
        { a: 'esp321.21', b: 'bme2801.SDA', color: '#18845b' },
        { a: 'esp321.22', b: 'mpu1.SCL', color: '#2a6fd6' },
        { a: 'esp321.21', b: 'mpu1.SDA', color: '#18845b' },
        { a: 'esp321.25', b: 'servo1.SIG', color: '#efbf1f' },
        { a: 'esp321.26', b: 'fbservo1.SIG', color: '#2c9a55' },
        { a: 'esp321.32', b: 'fbservo1.FB', color: '#d45d2a' },
        { a: 'supply1.+', b: 'resistor1.1', color: '#c4281f' },
        { a: 'resistor1.2', b: 'led1.A', color: '#18845b' },
        { a: 'led1.K', b: 'supply1.-', color: '#1d2022' },
        { a: 'uno1.D13', b: 'relay1.IN', color: '#efbf1f' },
        { a: 'nano1.D2', b: 'button1.1', color: '#2a6fd6' },
        { a: 'button1.2', b: 'nano1.GND', color: '#1d2022' },
      ],
    },
    code: {},
  });

  const screenshots = [];
  let instance;

  const launch = async (hash = '#check', width = 1366, height = 768) => {
    const inst = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'],
    });
    const page = await inst.firstWindow();
    await page.setViewportSize({ width, height });
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error('PAGEERROR:', e.message); });
    page.on('console', m => { if (m.type() === 'error') console.error('CONSOLE:', m.text()); });
    await page.waitForFunction(h => window.lab?.bench && window.labSchematic && location.hash === h, hash, { timeout: 45000 });
    assert.deepEqual(await inst.evaluate(({ BrowserWindow }) => {
      const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
    }), [true, true, false]);
    assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
    await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 30000 });
    return { inst, page, errors };
  };

  const closeClean = async inst => {
    const exited = once(inst.process(), 'exit');
    await inst.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    const timer = AbortSignal.timeout(12000);
    await Promise.race([exited, once(timer, 'abort').then(() => { throw Error('Close timed out'); })]);
  };

  try {
    // ---- Launch 1 (1366x768): interactive editing, collapsible wire list, semantic API, undo/redo, persistence
    let { inst, page, errors } = await launch('#check', 1366, 768);
    instance = inst;
    const count = n => page.waitForFunction(n => lab.data.scene.wires.length === n && lab.bench.cables.length === n, n, { timeout: 6000 });

    await page.evaluate(() => {
      const b = lab.bench;
      for (const kind of ['esp32', 'resistor', 'cap', 'led', 'supply', 'npn', 'mosfet']) b.add(kind);
      b.select(null);
    });
    await page.waitForFunction(() => lab.state.supply1?.volts >= 4.9, null, { timeout: 8000 });

    await page.locator('#wire-open').click();
    await page.waitForSelector('#wiring[open]');

    // Verify read-only state & wire list collapsed by default for max diagram width
    const initialState = await page.evaluate(() => {
      const st = window.labSchematic.getState();
      let frozenRejected = false;
      try { 'use strict'; st.snap = false; } catch { frozenRejected = true; }
      const roundtrip = JSON.parse(JSON.stringify(st));
      return {
        st,
        frozen: Object.isFrozen(st),
        frozenRejected,
        ok: JSON.stringify(st) === JSON.stringify(roundtrip),
      };
    });
    assert.equal(initialState.ok, true, 'getState must be cleanly JSON-serializable');
    assert.equal(initialState.frozen, true, 'getState must be read-only (frozen)');
    assert.equal(initialState.st.wireListOpen, false, 'wire list should start collapsed at 1366x768');
    assert.equal(await page.locator('#sch-side').isVisible(), false);

    // Verify toolbar fits cleanly on one line at 1366x768
    const barHeight = await page.locator('.sch-bar').evaluate(el => el.getBoundingClientRect().height);
    assert.ok(barHeight <= 46, `toolbar wrapped awkwardly at 1366x768 (height=${barHeight}px)`);

    // Wire simple circuit by clicking pins
    const clickPin = ref => page.locator(`[data-pin-ref="${ref}"]`).click({ timeout: 5000 });
    await clickPin('supply1.+'); await clickPin('resistor1.1'); await count(1);
    await clickPin('supply1.+'); await clickPin('resistor1.1');
    assert.match(await page.textContent('#wire-message'), /already/i);
    await clickPin('resistor1.2'); await clickPin('led1.A'); await count(2);
    await clickPin('led1.K'); await clickPin('supply1.-'); await count(3);
    await clickPin('cap1.+'); await clickPin('supply1.+'); await count(4);
    await clickPin('cap1.-'); await clickPin('supply1.-'); await count(5);
    await clickPin('board1.GND'); await clickPin('supply1.-'); await count(6);
    await clickPin('board1.25'); await clickPin('npn1.B'); await count(7);

    await page.waitForFunction(() => lab.state.led1?.ma > 0, null, { timeout: 6000 });
    const ledMaBefore = await page.evaluate(() => lab.state.led1.ma);
    await page.evaluate(() => window.labSchematic.layout());
    await page.waitForTimeout(200);
    const ledMaAfter = await page.evaluate(() => lab.state.led1.ma);
    assert.ok(Math.abs(ledMaAfter - ledMaBefore) < 0.05, 'auto-layout must not change LED current');
    console.log('LED current before/after layout:', ledMaBefore.toFixed(2), ledMaAfter.toFixed(2));

    const laidOut = await page.evaluate(() => ({
      st: window.labSchematic.getState(),
      raw: lab.data.scene.parts.map(p => ({
        id: p.id,
        hasSchematic: !!p.schematic,
        propsHasSchematic: !!(p.props && ('schematic' in p.props || 'diagram' in p.props)),
        poseHasSchematic: !!(p.pose && ('schematic' in p.pose || 'diagram' in p.pose)),
      })),
    }));
    assertOrthogonalAndJunctions(laidOut.st, 'simple');
    await assertCleanClearance(page, 'simple');
    assert.ok(laidOut.st.junctionCount >= 1, `expected >= 1 junction, got ${laidOut.st.junctionCount}`);
    for (const r of laidOut.raw) {
      assert.equal(r.hasSchematic, true);
      assert.equal(r.propsHasSchematic, false);
      assert.equal(r.poseHasSchematic, false);
    }

    const simpleShot = path.join(shotsDir, 'simple-led-1366-day.png');
    await page.screenshot({ path: simpleShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(simpleShot);

    // Semantic API: setSnap, setFoldRails, labelNet (1 undo!), foldNet (explicit bool, 1 undo!)
    const snapOff = await page.evaluate(() => window.labSchematic.setSnap(false));
    assert.equal(snapOff.snap, false);
    const snapOn = await page.evaluate(() => window.labSchematic.setSnap(true));
    assert.equal(snapOn.snap, true);

    const labeled = await page.evaluate(() => window.labSchematic.labelNet('resistor1.2', 'LED_DRIVE', ''));
    assert.ok(labeled.nets.some(n => n.label === 'LED_DRIVE' && n.customLabel));
    // Verify invalid endpoint throws
    const badRes = await page.evaluate(() => {
      try { window.labSchematic.labelNet('nope.X', 'BAD', ''); return false; } catch (e) { return e.message; }
    });
    assert.match(String(badRes), /No routed net/i);

    // Single undo removes LED_DRIVE, redo restores it!
    await page.locator('#sch-undo').click();
    assert.equal(await page.evaluate(() => window.labSchematic.getState().nets.some(n => n.label === 'LED_DRIVE')), false);
    await page.locator('#sch-redo').click();
    assert.equal(await page.evaluate(() => window.labSchematic.getState().nets.some(n => n.label === 'LED_DRIVE')), true);

    // foldNet explicit true twice is idempotent, false restores wire routing
    await page.evaluate(() => window.labSchematic.foldNet('supply1.-', true));
    assert.equal(await page.evaluate(() => window.labSchematic.getState().nets.find(n => n.kind === 'gnd').folded), true);
    await page.evaluate(() => window.labSchematic.foldNet('supply1.-', false));
    assert.equal(await page.evaluate(() => window.labSchematic.getState().nets.find(n => n.kind === 'gnd').folded), false);

    // Focus button reveals >= 11 CSS px pin text on board1 in one action
    const focusSt = await page.evaluate(() => window.labSchematic.focus('board1'));
    assert.ok(focusSt.minPinFontPx >= 11, `Focus pin font must be >= 11 CSS px, got ${focusSt.minPinFontPx}`);
    await page.evaluate(() => window.labSchematic.fit());

    // Keyboard activation (Enter & Space) on focusable SVG pins with focus restoration.
    const pin23 = page.locator('[data-pin-ref="board1.23"]');
    const pin22 = page.locator('[data-pin-ref="board1.22"]');
    await pin23.focus();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board1.23');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.labSchematic.getState().pendingPin), 'board1.23', 'Enter must select pending pin');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board1.23', 'Enter must restore focus to same pin');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-pressed')), 'true');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.labSchematic.getState().pendingPin), null, 'second Enter must cancel pending pin');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board1.23');
    await page.keyboard.press('Space');
    assert.equal(await page.evaluate(() => window.labSchematic.getState().pendingPin), 'board1.23', 'Space must select pending pin');
    assert.equal(await page.evaluate(() => document.getElementById('sch-stage').classList.contains('is-space')), false, 'Space on a focused pin must not enter pan mode');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board1.23', 'Space must restore focus to same pin');
    await pin22.focus();
    await page.keyboard.press('Space');
    await count(8);
    assert.equal(await page.evaluate(() => window.labSchematic.getState().pendingPin), null, 'Space on second pin must finish wire');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board1.22', 'focus must stay on second pin after wiring');
    await page.locator('#sch-undo').click();
    await count(7);

    // Drag & snap resistor1 + undo/redo
    const rBefore = await page.evaluate(() => window.labSchematic.getState().parts.find(p => p.id === 'resistor1'));
    const rBox = await page.locator('.sch-part[data-part-id="resistor1"] .sch-hit').boundingBox();
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(rBox.x + rBox.width / 2 + 80, rBox.y + rBox.height / 2 + 60, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(120);
    const rMoved = await page.evaluate(() => window.labSchematic.getState().parts.find(p => p.id === 'resistor1'));
    assert.notDeepEqual([rMoved.x, rMoved.y], [rBefore.x, rBefore.y]);
    assert.equal(rMoved.x % 20, 0);
    assert.equal(rMoved.y % 20, 0);
    await page.locator('#sch-undo').click();
    const rUndone = await page.evaluate(() => window.labSchematic.getState().parts.find(p => p.id === 'resistor1'));
    assert.deepEqual([rUndone.x, rUndone.y], [rBefore.x, rBefore.y]);
    await page.locator('#sch-redo').click();

    // Rotate + undo/redo
    await page.locator('.sch-part[data-part-id="resistor1"] .sch-hit').click({ force: true });
    await page.locator('#sch-rotate').click();
    assert.equal(await page.evaluate(() => window.labSchematic.getState().parts.find(p => p.id === 'resistor1').rot), 90);
    await page.locator('#sch-undo').click();
    assert.equal(await page.evaluate(() => window.labSchematic.getState().parts.find(p => p.id === 'resistor1').rot), 0);
    await page.locator('#sch-redo').click();

    // Expand collapsible wire list and verify item delete + undo/redo
    await page.locator('#sch-wires-toggle').click();
    assert.equal(await page.locator('#sch-side').isVisible(), true);
    const wBefore = await page.evaluate(() => lab.data.scene.wires.length);
    await page.locator('#sch-wire-list li').last().locator('.icon').click();
    await count(wBefore - 1);
    await page.keyboard.press('Control+z');
    await count(wBefore);
    await page.locator('#sch-wires-toggle').click();
    assert.equal(await page.locator('#sch-side').isVisible(), false);

    // Pin pairs roundtrip
    await page.locator('#wire-mode-pairs').click();
    assert.equal(await page.locator('#wire-pairs-view').isVisible(), true);
    await page.locator('#wire-mode-schematic').click();
    assert.equal(await page.locator('#wire-schematic-view').isVisible(), true);

    const beforeClose = await page.evaluate(() => ({
      resistor: lab.data.scene.parts.find(p => p.id === 'resistor1').schematic,
      ledNet: window.labSchematic.getState().nets.find(n => n.label === 'LED_DRIVE')?.label,
    }));
    await page.evaluate(() => window.labSchematic.close());
    await closeClean(inst);
    instance = null;

    const saved = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    assert.equal(saved.scene.wires.length, 7);
    assert.deepEqual(saved.scene.parts.find(p => p.id === 'resistor1').schematic, beforeClose.resistor);

    // ---- Launch 2 (1366x768 & 1920x1080): persistence, servo-mirror, home-network, breadboard, largest, SVG/PNG export
    ({ inst, page, errors } = await launch('#check', 1366, 768));
    instance = inst;
    await count(7);
    await page.evaluate(() => window.labSchematic.open());
    await page.waitForTimeout(200);
    const reopened = await page.evaluate(() => window.labSchematic.getState());
    assert.equal(reopened.nets.some(n => n.label === 'LED_DRIVE' && n.customLabel), true);

    // --- 1. SERVO-MIRROR at 1366x768 (wired day, rails day, rails night, focus on leader) + SVG export
    await page.evaluate(() => { location.hash = '#zdense'; });
    await page.waitForFunction(() => lab.data.scene.parts.length === 9 && lab.data.scene.wires.length === 19, null, { timeout: 15000 });
    await page.evaluate(() => { window.labSchematic.open(); window.labSchematic.layout(); });
    await page.waitForTimeout(250);
    const mirrorWired = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(mirrorWired, 'servo-mirror-wired');
    await assertCleanClearance(page, 'servo-mirror-wired');
    assert.ok(mirrorWired.junctionCount >= 2);
    assert.equal(new Set(mirrorWired.nets.filter(n => n.kind === 'gnd').map(n => n.label)).size, 2, 'separate grounds must stay distinct');
    console.log('SERVO-MIRROR 1366 wired:', { zoom: mirrorWired.zoom, minPinFontPx: mirrorWired.minPinFontPx, crossings: mirrorWired.crossingCount, junctions: mirrorWired.junctionCount, wireLen: mirrorWired.totalWireLength });
    const mirror1366Day = path.join(shotsDir, 'servo-mirror-1366-wired-day.png');
    await page.screenshot({ path: mirror1366Day, timeout: 60000, animations: 'disabled' });
    screenshots.push(mirror1366Day);

    // Folded rails (light) + export SVG of servo-mirror!
    await page.evaluate(() => window.labSchematic.setFoldRails(true));
    await page.evaluate(() => window.labSchematic.fit());
    await page.waitForTimeout(200);
    const mirrorRails = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(mirrorRails, 'servo-mirror-rails');
    assert.equal(mirrorRails.crossingCount, 0, 'folded servo-mirror should have 0 crossings');
    assert.equal(new Set(mirrorRails.nets.filter(n => n.kind === 'gnd').map(n => n.label)).size, 2);
    console.log('SERVO-MIRROR 1366 rails:', { zoom: mirrorRails.zoom, minPinFontPx: mirrorRails.minPinFontPx, crossings: mirrorRails.crossingCount });
    const mirror1366RailsDay = path.join(shotsDir, 'servo-mirror-1366-rails-day.png');
    await page.screenshot({ path: mirror1366RailsDay, timeout: 60000, animations: 'disabled' });
    screenshots.push(mirror1366RailsDay);

    // Export self-contained SVG of servo-mirror (rails mode) and save to disk + verify XML & rasterize PNG
    const mirrorSvg = await page.evaluate(() => window.labSchematic.exportSvg());
    validateSvgText(mirrorSvg, 'zdense');
    const svgValidNow = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
      const err = doc.querySelector('parsererror');
      return err ? err.textContent : 'OK';
    }, mirrorSvg);
    assert.equal(svgValidNow, 'OK', `exported SVG failed DOMParser XML validation: ${svgValidNow}`);
    const svgPath = path.join(shotsDir, 'servo-mirror-schematic.svg');
    fs.writeFileSync(svgPath, mirrorSvg, 'utf8');

    // Rasterize exported SVG to PNG inside the page to prove offline rendering & PNG export work
    const svgPngBase64 = await page.evaluate(async xml => {
      const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('SVG img load failed')); img.src = url; });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || 1332;
        canvas.height = img.naturalHeight || 762;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        return canvas.toDataURL('image/png').split(',')[1];
      } finally {
        URL.revokeObjectURL(url);
      }
    }, mirrorSvg);
    const svgPngPath = path.join(shotsDir, 'servo-mirror-exported-svg.png');
    fs.writeFileSync(svgPngPath, Buffer.from(svgPngBase64, 'base64'));
    screenshots.push(svgPngPath);

    // Focus on leader board -> >= 11 CSS px pin font in one action
    const mirrorFocus = await page.evaluate(() => window.labSchematic.focus('leader'));
    assert.ok(mirrorFocus.minPinFontPx >= 11, `Focus leader font too small: ${mirrorFocus.minPinFontPx}`);
    const mirrorFocusShot = path.join(shotsDir, 'servo-mirror-1366-focus-leader.png');
    await page.screenshot({ path: mirrorFocusShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(mirrorFocusShot);

    // Dark mode rails at 1366x768 + verify dark-mode SVG export still uses crisp white print paper
    await page.evaluate(() => { document.documentElement.dataset.room = 'night'; window.labSchematic.fit(); });
    await page.waitForTimeout(200);
    const darkSvg = await page.evaluate(() => window.labSchematic.exportSvg());
    validateSvgText(darkSvg, 'zdense');
    assert.ok(darkSvg.includes('fill="#ffffff"'), 'print SVG export from night mode must use light white paper');
    const mirror1366Night = path.join(shotsDir, 'servo-mirror-1366-rails-night.png');
    await page.screenshot({ path: mirror1366Night, timeout: 60000, animations: 'disabled' });
    screenshots.push(mirror1366Night);

    // 1920x1080 wired day
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => { document.documentElement.dataset.room = 'day'; window.labSchematic.setFoldRails(false); window.labSchematic.fit(); });
    await page.waitForTimeout(200);
    const mirror1920Day = path.join(shotsDir, 'servo-mirror-1920-wired-day.png');
    await page.screenshot({ path: mirror1920Day, timeout: 60000, animations: 'disabled' });
    screenshots.push(mirror1920Day);

    // --- 2. HOME-NETWORK (1366x768 light & dark, 1920x1080 light)
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.evaluate(() => { location.hash = '#zhomenet'; });
    await page.waitForFunction(() => lab.data.scene.parts.length === 7 && lab.data.scene.wires.length === 6, null, { timeout: 15000 });
    await page.evaluate(() => { document.documentElement.dataset.room = 'day'; window.labSchematic.open(); window.labSchematic.setFoldRails(false); window.labSchematic.layout(); });
    await page.waitForTimeout(250);
    const homeSt = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(homeSt, 'home-network');
    await assertCleanClearance(page, 'home-network');
    assert.equal(homeSt.crossingCount, 0);
    console.log('HOME-NETWORK 1366:', { zoom: homeSt.zoom, minPinFontPx: homeSt.minPinFontPx, crossings: homeSt.crossingCount });
    const homeDay = path.join(shotsDir, 'home-network-1366-day.png');
    await page.screenshot({ path: homeDay, timeout: 60000, animations: 'disabled' });
    screenshots.push(homeDay);

    await page.evaluate(() => { document.documentElement.dataset.room = 'night'; });
    await page.waitForTimeout(150);
    const homeNight = path.join(shotsDir, 'home-network-1366-night.png');
    await page.screenshot({ path: homeNight, timeout: 60000, animations: 'disabled' });
    screenshots.push(homeNight);

    // --- 3. BREADBOARD CIRCUIT
    await page.evaluate(() => { location.hash = '#zbb'; });
    await page.waitForFunction(() => lab.data.scene.parts.length === 5 && lab.data.scene.wires.length === 7, null, { timeout: 15000 });
    await page.evaluate(() => { document.documentElement.dataset.room = 'day'; window.labSchematic.open(); window.labSchematic.layout(); });
    await page.waitForTimeout(200);
    const bbSt = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(bbSt, 'breadboard');
    const bbShot = path.join(shotsDir, 'breadboard-1366-day.png');
    await page.screenshot({ path: bbShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(bbShot);

    // --- 3b. FIRST-LIGHT, WEATHER-STATION, UNO-SCREEN, DOOR-LOCK (1366x768, BOTH rail modes)
    const verifyExportHasNetPins = async (modeLabel, expectedNetCheck) => {
      const xml = await page.evaluate(() => window.labSchematic.exportSvg());
      validateSvgText(xml, 'zfirstlight');
      const parsed = await page.evaluate(({ svgXml, checks }) => {
        const doc = new DOMParser().parseFromString(svgXml, 'image/svg+xml');
        if (doc.querySelector('parsererror')) return { ok: false, error: doc.querySelector('parsererror').textContent };
        const lines = [...doc.querySelectorAll('line')].map(el => ({
          x1: Number(el.getAttribute('x1')),
          y1: Number(el.getAttribute('y1')),
          x2: Number(el.getAttribute('x2')),
          y2: Number(el.getAttribute('y2')),
          cls: el.getAttribute('stroke-width'),
        }));
        const st = window.labSchematic.getState();
        const pinPos = ref => {
          for (const p of st.parts) for (const pin of p.pins) if (pin.ref === ref) return pin;
          return null;
        };
        const touchesPin = (x, y) => lines.some(l => {
          if (l.cls !== '2.2') return false;
          const minX = Math.min(l.x1, l.x2), maxX = Math.max(l.x1, l.x2);
          const minY = Math.min(l.y1, l.y2), maxY = Math.max(l.y1, l.y2);
          return x >= minX - 1 && x <= maxX + 1 && y >= minY - 1 && y <= maxY + 1 && ((l.x1 === l.x2 && Math.abs(x - l.x1) <= 1) || (l.y1 === l.y2 && Math.abs(y - l.y1) <= 1));
        });
        const missing = [];
        for (const ref of checks) {
          const pp = pinPos(ref);
          if (!pp || !touchesPin(pp.x, pp.y)) missing.push(ref);
        }
        return { ok: true, missing };
      }, { svgXml: xml, checks: expectedNetCheck });
      assert.equal(parsed.ok, true, `${modeLabel}: SVG parse error ${parsed.error}`);
      assert.deepEqual(parsed.missing, [], `${modeLabel}: exported SVG missing wire segment touching pins ${JSON.stringify(parsed.missing)}`);
      return xml;
    };

    await page.setViewportSize({ width: 1366, height: 768 });
    await page.evaluate(() => { location.hash = '#zfirstlight'; });
    await page.waitForFunction(() => location.hash === '#zfirstlight' && lab.data.scene.parts.length === 4 && lab.bench.plugs().length === 4, null, { timeout: 20000 });
    await page.evaluate(() => { document.documentElement.dataset.room = 'day'; window.labSchematic.open(); window.labSchematic.setFoldRails(false); window.labSchematic.layout(); });
    await page.waitForTimeout(250);
    const flWired = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(flWired, 'first-light-wired');
    await assertCleanClearance(page, 'first-light-wired');
    assert.equal(flWired.plugCount, 4);
    assert.equal(flWired.plugOnlyNetCount, 1);
    const flN1 = flWired.nets.find(n => n.pins.includes('board.18'));
    const flN2 = flWired.nets.find(n => n.pins.includes('r.2'));
    const flGnd = flWired.nets.find(n => n.pins.includes('board.GND'));
    assert.ok(flN1?.pins.includes('r.1'), 'first-light: r.1 must connect to board.18');
    assert.ok(flN2?.pins.includes('light.A') && flN2.plugOnly && flN2.wireIndices.length === 0, 'first-light: r.2 <-> light.A must be plug-only');
    assert.ok(flGnd?.pins.includes('light.K'), 'first-light: light.K must connect to board.GND');
    const flWiredSvg = await verifyExportHasNetPins('first-light-wired', ['r.1', 'r.2', 'light.A', 'light.K', 'board.18', 'board.GND']);
    assert.ok(flWiredSvg.includes('4 legs'), 'first-light SVG title block should include breadboard legs count');
    fs.writeFileSync(path.join(shotsDir, 'first-light-wired.svg'), flWiredSvg, 'utf8');
    const flWiredShot = path.join(shotsDir, 'first-light-1366-wired-day.png');
    await page.screenshot({ path: flWiredShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(flWiredShot);

    // Click the plug-only net in SVG and verify Delete is disabled and deletes nothing.
    const plugNetHit = page.locator(`.sch-net[data-plug-only="true"] .sch-wire-hit`).first();
    await plugNetHit.click({ force: true });
    assert.equal(await page.evaluate(() => window.labSchematic.getState().selectedWire), null, 'clicking plug-only net must not select a jumper wire index');
    assert.equal(await page.locator('#sch-delete').isDisabled(), true, 'Delete button must stay disabled for plug-only net');
    await page.keyboard.press('Delete');
    assert.equal(await page.evaluate(() => lab.data.scene.wires.length), 3, 'Delete on plug-only net must not delete any jumper wire');

    // Expand wire list and verify breadboard legs are listed without delete buttons.
    await page.locator('#sch-wires-toggle').click();
    assert.equal(await page.locator('#sch-wire-list li.sch-plug-item').count(), 4);
    assert.equal(await page.locator('#sch-wire-list li.sch-plug-item .icon').count(), 0, 'breadboard rows must not offer delete button');
    await page.locator('#sch-wire-list li.sch-plug-item button').first().click();
    assert.equal(await page.locator('#sch-delete').isDisabled(), true);
    await page.locator('#sch-wires-toggle').click();

    // First-light Rails mode (GND folded, N1 & N2 still routed) + export SVG check.
    await page.evaluate(() => { window.labSchematic.setFoldRails(true); window.labSchematic.fit(); });
    await page.waitForTimeout(200);
    const flRails = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(flRails, 'first-light-rails');
    await assertCleanClearance(page, 'first-light-rails');
    assert.equal(flRails.nets.find(n => n.pins.includes('light.K'))?.kind, 'gnd');
    assert.equal(flRails.nets.find(n => n.pins.includes('r.2'))?.plugOnly, true);
    const flRailsSvg = await verifyExportHasNetPins('first-light-rails', ['r.1', 'r.2', 'light.A', 'board.18']);
    fs.writeFileSync(path.join(shotsDir, 'first-light-rails.svg'), flRailsSvg, 'utf8');
    const flRailsShot = path.join(shotsDir, 'first-light-1366-rails-day.png');
    await page.screenshot({ path: flRailsShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(flRailsShot);

    // Keyboard activation screenshot on first-light (pin selected via Enter with focus ring).
    await page.locator('[data-pin-ref="board.23"]').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.labSchematic.getState().pendingPin), 'board.23');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-ref')), 'board.23');
    const keyShot = path.join(shotsDir, 'first-light-key-pin.png');
    await page.screenshot({ path: keyShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(keyShot);
    await page.keyboard.press('Enter');

    // Two-grounds ESP32 fixture (GND and GND2 joined into one GND net in both modes).
    await page.evaluate(() => { location.hash = '#ztwognd'; });
    await page.waitForFunction(() => location.hash === '#ztwognd' && lab.data.scene.parts.length === 3 && lab.data.scene.wires.length === 4, null, { timeout: 15000 });
    await page.evaluate(() => { window.labSchematic.open(); window.labSchematic.setFoldRails(true); window.labSchematic.layout(); });
    await page.waitForTimeout(200);
    const tgRails = await page.evaluate(() => window.labSchematic.getState());
    assert.equal(tgRails.nets.filter(n => n.kind === 'gnd').length, 1, 'ESP32 GND and GND2 must share one GND net');
    assert.equal(tgRails.nets.find(n => n.kind === 'gnd').label, 'GND', 'single joined GND net must be named GND');
    const tgShot = path.join(shotsDir, 'two-grounds-1366-rails-day.png');
    await page.screenshot({ path: tgShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(tgShot);

    // Weather-station, Uno-screen, Door-lock at 1366x768 in both rail modes.
    for (const lesson of [
      { hash: '#zweather', name: 'weather-station', parts: 4, wires: 10 },
      { hash: '#zunoscreen', name: 'uno-screen', parts: 4, wires: 9 },
      { hash: '#zdoorlock', name: 'door-lock', parts: 5, wires: 16 },
    ]) {
      await page.evaluate(h => { location.hash = h; }, lesson.hash);
      await page.waitForFunction(({ h, p, w }) => location.hash === h && lab.data.scene.parts.length === p && lab.data.scene.wires.length === w, { h: lesson.hash, p: lesson.parts, w: lesson.wires }, { timeout: 20000 });
      for (const fold of [false, true]) {
        const mode = fold ? 'rails' : 'wired';
        await page.evaluate(f => {
          document.documentElement.dataset.room = 'day';
          window.labSchematic.open();
          window.labSchematic.setFoldRails(f);
          window.labSchematic.layout();
        }, fold);
        await page.waitForTimeout(250);
        const st = await page.evaluate(() => window.labSchematic.getState());
        assertOrthogonalAndJunctions(st, `${lesson.name}-${mode}`);
        if (lesson.name === 'door-lock') {
          assert.equal(st.nets.filter(n => n.kind === 'gnd').length, 1, 'door-lock must join board.GND and board.GND2 into one GND net');
        }
        const shot = path.join(shotsDir, `${lesson.name}-1366-${mode}-day.png`);
        await page.screenshot({ path: shot, timeout: 60000, animations: 'disabled' });
        screenshots.push(shot);
        console.log(`${lesson.name.toUpperCase()} 1366 ${mode}:`, { zoom: st.zoom, nets: st.nets.length, plugs: st.plugCount, crossings: st.crossingCount, wireBody: st.wireBodyOverlapCount, pinClear: st.pinClearanceViolations });
      }
    }

    // --- 4. LARGEST CATALOG CIRCUIT (give software WebGL time to load all 3D models)
    await page.evaluate(() => { location.hash = '#zlargest'; });
    await page.waitForFunction(n => lab.data.scene.parts.length === n, allKinds.length, { timeout: 90000 });
    await page.evaluate(() => { window.labSchematic.open(); window.labSchematic.setFoldRails(true); window.labSchematic.layout(); });
    await page.waitForTimeout(300);
    const bigSt = await page.evaluate(() => window.labSchematic.getState());
    assertOrthogonalAndJunctions(bigSt, 'largest-catalog');
    console.log('LARGEST CATALOG:', { parts: bigSt.parts.length, zoom: bigSt.zoom, crossings: bigSt.crossingCount, overlaps: bigSt.symbolOverlapCount });
    const bigShot = path.join(shotsDir, 'largest-catalog-1366-day.png');
    await page.screenshot({ path: bigShot, timeout: 60000, animations: 'disabled' });
    screenshots.push(bigShot);

    // a contact sheet of the module symbols
    {
      const sharedCat = JSON.parse(fs.readFileSync(path.join(__dirname, '../web/catalog.json'), 'utf8'));
      const newKinds = ['promini', 'soil', 'waterlevel', 'flame', 'sound', 'hall', 'tilt', 'touchpad', 'irrx', 'remote', 'rtc', 'matrix', 'pca9685', 'loadcell', 'rfid', 'meter', 'funcgen', 'router', 'laptop'].filter(kind => sharedCat[kind]);
      const sheetPngB64 = await page.evaluate(async ({ cat, kinds }) => {
        const mod = await import('./schematic-symbols.js');
        const exp = await import('./schematic-export.js');
        const NS = 'http://www.w3.org/2000/svg';
        const g = document.createElementNS(NS, 'g');
        let col = 0, rowTop = 60, rowH = 0, x = 80, maxW = 0;
        const perRow = 4;
        for (const kind of kinds) {
          const spec = { id: `${kind}1`, kind, props: {} };
          const sym = mod.getLocalSymbol(kind, cat[kind], []);
          const w = Math.max(180, sym.box.w + 90);
          const h = Math.max(150, sym.box.h + 110);
          if (col === 0 && x > 80) x = 80;
          const cx = mod.snap(x + w / 2);
          const cy = mod.snap(rowTop + h / 2);
          const placed = mod.placeSymbol(spec, cat[kind], cx, cy, 0, []);
          mod.renderSymbol(g, placed, spec, kind, cat[kind], null, {
            refDes: mod.assignDesignators([spec]).get(spec.id),
            userName: kind,
            exportMode: true,
          });
          x += w + 40;
          maxW = Math.max(maxW, x);
          rowH = Math.max(rowH, h);
          if (++col >= perRow) { col = 0; x = 80; rowTop += rowH + 40; rowH = 0; }
        }
        const totalH = rowTop + rowH + 40;
        const xml = exp.exportSchematicSvg({
          layers: {},
          bounds: { minX: 20, minY: 10, maxX: maxW + 20, maxY: totalH },
          meta: { project: 'New Symbols (Wave 1 + 2)', date: new Date().toISOString().slice(0, 10), sheet: '1 / 1', parts: kinds.length, wires: 0, nets: 0, foldRails: true },
          renderExportContent(container) { container.appendChild(g); },
        }).xml;
        const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        try {
          const img = new Image();
          await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('sheet img load failed')); img.src = url; });
          const canvas = document.createElement('canvas');
          canvas.width = Math.min(2400, img.naturalWidth || 1600);
          canvas.height = Math.round((canvas.width / (img.naturalWidth || 1600)) * (img.naturalHeight || 1200));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          return { b64: canvas.toDataURL('image/png').split(',')[1], xml };
        } finally {
          URL.revokeObjectURL(url);
        }
      }, { cat: sharedCat, kinds: newKinds });
      fs.writeFileSync(path.join(shotsDir, 'new-symbols-sheet.svg'), sheetPngB64.xml, 'utf8');
      const sheetPngPath = path.join(shotsDir, 'new-symbols-sheet.png');
      fs.writeFileSync(sheetPngPath, Buffer.from(sheetPngB64.b64, 'base64'));
      screenshots.push(sheetPngPath);
    }

    assert.deepEqual(errors, [], `unexpected pageerrors: ${errors.join('; ')}`);
    await closeClean(inst);
    instance = null;
    await delay(100);
    await assert.rejects(fetch('http://127.0.0.1:' + port));

    console.log('PASS P5 schematic E2E (1366x768 & 1920x1080, light & dark, SVG export, API, persistence)');
    console.log('Exported SVG:', svgPath);
    console.log('Screenshots:', JSON.stringify(screenshots, null, 2));
  } finally {
    if (instance) {
      const proc = instance.process();
      const children = proc?.pid ? listDescendantPids(proc.pid) : [];
      await Promise.race([instance.close().catch(() => {}), delay(4000)]).catch(() => {});
      if (proc && proc.exitCode === null) killTree(proc);
      for (const cpid of children) {
        try { process.kill(cpid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
