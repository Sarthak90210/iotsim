const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const RESULTS = [];
let currentSuite = '';
function record(name, ok, detail = '') {
  RESULTS.push({ suite: currentSuite, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${currentSuite}] ${name}${detail ? ' -- ' + detail : ''}`);
}
async function runCase(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : '');
  } catch (err) {
    record(name, false, err?.stack ? err.message : String(err));
  }
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  return port;
}

const r3 = v => Math.round((v || 0) * 100) / 100;
const r2 = v => Math.round((v || 0) * 20) / 20;

async function installHelpers(page) {
  await page.evaluate(() => {
    window.mk = {
      scene(parts, wires = []) {
        const b = lab.bench;
        b.setScene({ parts, wires });
        b.changed();
        b.redraw(4);
      },
      view(cam, target = [0, 0, 0]) {
        const b = lab.bench;
        cancelAnimationFrame(b.gliding);
        b.controls.target.set(...target);
        b.camera.position.set(...cam);
        b.controls.update();
        b.redraw(4);
      },
      // Clear undo history cleanly by reopening current scene? No, inspect via snapshot helpers.
      screen(x, y, z) {
        const b = lab.bench;
        const v = b.camera.position.clone().set(x, y, z).project(b.camera);
        const r = b.renderer.domElement.getBoundingClientRect();
        return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
      },
      handle(id, allowControl = false) {
        const b = lab.bench, p = b.parts.get(id);
        if (!p) return null;
        const s = p.solids;
        const min = [Math.min(...s.map(o => o.x - o.w)), Math.min(...s.map(o => o.bottom)), Math.min(...s.map(o => o.z - o.d))];
        const max = [Math.max(...s.map(o => o.x + o.w)), Math.max(...s.map(o => o.top)), Math.max(...s.map(o => o.z + o.d))];
        const pts = [];
        for (let i = 0; i <= 12; i++) for (let j = 0; j <= 12; j++) for (const k of [1, 0.65, 0.25]) {
          pts.push([min[0] + (max[0] - min[0]) * i / 12, min[1] + (max[1] - min[1]) * k, min[2] + (max[2] - min[2]) * j / 12]);
        }
        const mid = [(min[0] + max[0]) / 2, max[1], (min[2] + max[2]) / 2];
        pts.sort((a, c) => Math.hypot(a[0] - mid[0], a[2] - mid[2]) - Math.hypot(c[0] - mid[0], c[2] - mid[2]));
        const rect = b.renderer.domElement.getBoundingClientRect();
        for (const q of pts) {
          const sc = mk.screen(...q);
          if (sc.x < rect.left + 2 || sc.x > rect.right - 2 || sc.y < rect.top + 2 || sc.y > rect.bottom - 2) continue;
          const h = b.hit({ clientX: sc.x, clientY: sc.y });
          if (h && h.part === id && !h.pin && (allowControl || !h.control) && h.wire === undefined && document.elementFromPoint(sc.x, sc.y) === b.renderer.domElement) {
            return { x: sc.x, y: sc.y, height: h.point.y };
          }
        }
        return null;
      },
      // Find screen point hitting the seated plug of wire index `wi`, end `ei` (0 or 1).
      plugScreen(wi, ei) {
        const b = lab.bench, c = b.cables.find(k => k.index === wi);
        if (!c) return null;
        const e = ei ? c.b : c.a;
        const pts = [0.55, 0.45, 0.65, 0.35, 0.75, 0.25, 0.85, 0.95].map(t => b.toScreen(e.pos.clone().lerp(e.out, t)));
        for (const pt of pts) {
          if (!pt) continue;
          const h = b.hit({ clientX: pt.x, clientY: pt.y });
          if (h && h.wire === wi && h.end === ei && document.elementFromPoint(pt.x, pt.y) === b.renderer.domElement) return pt;
        }
        return null;
      },
      pinScreen(ref) {
        return lab.bench.pinOnScreen(ref);
      },
      holeScreen(boardId, holeName) {
        const b = lab.bench, e = b.end(`${boardId}.${holeName}`);
        return e && b.toScreen(e.pos);
      },
      // Full integrity check of every part, rope, pose, weld, and net.
      audit() {
        const b = lab.bench, issues = [];
        const finite = v => v && [...v].every(Number.isFinite);
        for (const [id, p] of b.parts) {
          const pose = b.phys.pose(id);
          if (!finite(pose.pos)) issues.push(`part ${id} non-finite pos: ${pose.pos}`);
          if (!finite(pose.quat)) issues.push(`part ${id} non-finite quat: ${pose.quat}`);
          const vel = b.phys.velocity(id);
          if (!finite(vel.lin) || !finite(vel.ang)) issues.push(`part ${id} non-finite velocity`);
          const qn = Math.hypot(...pose.quat);
          if (Math.abs(qn - 1) > 0.05) issues.push(`part ${id} non-unit quat: ${qn}`);
          if (p.plugged && !b.phys.parts.has(p.plugged)) issues.push(`part ${id} plugged into missing ${p.plugged}`);
          if (p.plugged && b.phys.parts.get(id)?.carrier !== p.plugged) issues.push(`part ${id} carrier mismatch`);
          const s = p.spec.pose;
          if (![s.x, s.y || 0, s.z, s.r || 0].every(Number.isFinite)) issues.push(`part ${id} saved pose non-finite`);
        }
        const seenWires = new Set();
        for (const c of b.cables) {
          seenWires.add(c.wire);
          if (!finite(c.p) || !finite(c.pos.array)) issues.push(`cable ${c.index} non-finite geometry`);
          for (const key of ['a', 'b']) {
            const ref = c.wire[key], end = c[key];
            const expected = b.end(ref);
            if (!expected || end.on !== expected.on) issues.push(`cable ${c.index} detached from ${ref}`);
            const offset = key === 'a' ? 0 : c.p.length - 3;
            const drift = Math.hypot(...end.out.toArray().map((v, k) => v - c.p[offset + k]));
            if (!Number.isFinite(drift) || drift > 0.001) issues.push(`cable ${c.index} gap at ${ref}`);
            const connector = c.ends[key === 'a' ? 0 : 1];
            if (expected && connector.userData.kind !== 'splice' && connector.position.distanceTo(expected.pos) > 0.2)
              issues.push(`cable ${c.index} connector displaced from ${ref}`);
          }
        }
        if (seenWires.size !== b.scene.wires.length) {
          issues.push(`cable count ${seenWires.size} !== scene.wires ${b.scene.wires.length}`);
        }
        return {
          issues,
          busy: b.phys.busy(),
          unsent: b.unsent,
          hasHand: !!b.phys.hand,
          hasGrip: !!b.phys.grip,
          awakeParts: [...b.parts.keys()].filter(id => b.phys.awake(id)),
          ghosts: [...b.phys.ghosts],
        };
      },
      // Canonical electrical nets: union-find over wires + plugs, mapping board holes to strips.
      nets() {
        const b = lab.bench;
        const norm = ref => {
          if (ref[0] === '@') return ref;
          const idx = ref.indexOf('.'), id = ref.slice(0, idx), n = ref.slice(idx + 1);
          const p = b.parts.get(id);
          if (!p?.board) return ref;
          const m = n.match(/^(.*?)\.?(\d+)$/);
          const row = m[1], col = m[2];
          return `${id}.${'abcde'.includes(row) ? 'L' + col : 'fghij'.includes(row) ? 'R' + col : row}`;
        };
        const parent = new Map();
        const find = x => { if (!parent.has(x)) parent.set(x, x); if (parent.get(x) !== x) parent.set(x, find(parent.get(x))); return parent.get(x); };
        const union = (x, y) => { const a = find(x), c = find(y); if (a !== c) parent.set(a, c); };
        for (const w of b.scene.wires) if (w.a[0] !== '@' && w.b[0] !== '@') union(norm(w.a), norm(w.b));
        for (const p of b.plugs()) union(norm(p.a), norm(p.b));
        const groups = new Map();
        for (const k of parent.keys()) {
          const root = find(k);
          if (!groups.has(root)) groups.set(root, []);
          groups.get(root).push(k);
        }
        return [...groups.values()].map(g => g.sort()).sort((a, c) => a[0].localeCompare(c[0]));
      },
      snapshot() {
        const b = lab.bench;
        const parts = [...b.scene.parts].map(p => ({
          id: p.id,
          kind: p.kind,
          props: p.props || {},
          in: p.pose.in || null,
          x: Math.round(p.pose.x * 2) / 2,
          y: Math.round((p.pose.y || 0) * 2) / 2,
          z: Math.round(p.pose.z * 2) / 2,
          r: Math.round((p.pose.r || 0) * 20) / 20,
          q: p.pose.q ? p.pose.q.map(v => Math.round(v * 20) / 20) : null,
        })).sort((a, c) => a.id.localeCompare(c.id));
        const wires = b.scene.wires.map(w => ({ a: w.a, b: w.b, color: w.color })).sort((u, v) => `${u.a}|${u.b}|${u.color}`.localeCompare(`${v.a}|${v.b}|${v.color}`));
        const plugs = b.plugs().sort((u, v) => `${u.a}|${u.b}`.localeCompare(`${v.a}|${v.b}`));
        return {
          parts,
          wires,
          plugs,
          nets: mk.nets(),
          undoDisabled: document.getElementById('undo').disabled,
          redoDisabled: document.getElementById('redo').disabled,
        };
      },
      // True if two loose refs are within tolerance; exact match for seated pins.
      wireEq(a, b) {
        if (a === b) return true;
        if (a[0] === '@' && b[0] === '@') {
          const pa = a.slice(1).split(','), pb = b.slice(1).split(',');
          if (pa[0] !== pb[0]) return false;
          const dist = Math.hypot(+pa[1] - +pb[1], +pa[2] - +pb[2], +pa[3] - +pb[3]) / 10;
          return dist < 12;
        }
        return false;
      },
    };
  });
}

async function waitRest(page, max = 18000) {
  const t0 = Date.now();
  await page.waitForTimeout(160);
  while (await page.evaluate(() => lab.bench.phys.busy() || lab.bench.unsent)) {
    if (Date.now() - t0 > max) {
      const info = await page.evaluate(() => ({ ...mk.audit(), steps: lab.bench.phys.steps }));
      throw new Error(`Did not reach sleep within ${max}ms: steps=${info.steps} busy=${info.busy} unsent=${info.unsent} hand=${info.hasHand} grip=${info.hasGrip} awakeParts=${JSON.stringify(info.awakeParts)}`);
    }
    await page.waitForTimeout(30);
  }
  return Date.now() - t0;
}

async function assertClean(page, label) {
  const a = await page.evaluate(() => mk.audit());
  assert.deepEqual(a.issues, [], `${label} audit issues: ${a.issues.join('; ')}`);
  assert.equal(a.busy, false, `${label} should be asleep (awakeParts=${JSON.stringify(a.awakeParts)}, hand=${a.hasHand}, grip=${a.hasGrip})`);
  assert.equal(a.unsent, false, `${label} unsent should be false`);
  assert.equal(a.hasHand, false, `${label} hand should be null`);
  assert.equal(a.hasGrip, false, `${label} grip should be null`);
}

async function dragPart(page, id, tx, tz, { steps = 20, wheel = 0 } = {}) {
  const h = await page.evaluate(id => mk.handle(id), id);
  assert.ok(h, `cannot grab part ${id}`);
  const [x0, z0, y] = await page.evaluate(([id, hy]) => {
    const p = lab.bench.parts.get(id);
    return [p.spec.pose.x, p.spec.pose.z, hy];
  }, [id, h.height]);
  const a = await page.evaluate(([x, y, z]) => mk.screen(x, y, z), [x0, y, z0]);
  const b = await page.evaluate(([x, y, z]) => mk.screen(x, y, z), [tx, y, tz]);
  await page.mouse.move(h.x, h.y);
  await page.mouse.down();
  if (wheel) {
    await page.mouse.move(h.x + 6, h.y);
    await page.mouse.wheel(0, -wheel * 10);
    await page.waitForTimeout(200);
  }
  for (let k = 1; k <= steps; k++) {
    await page.mouse.move(h.x + (b.x - a.x) * k / steps, h.y + (b.y - a.y) * k / steps);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(180);
  await page.mouse.up();
}

async function dragPlugToPin(page, wi, ei, targetRef, { steps = 14 } = {}) {
  const from = await page.evaluate(([wi, ei]) => mk.plugScreen(wi, ei), [wi, ei]);
  assert.ok(from, `cannot hit plug wire=${wi} end=${ei}`);
  const to = await page.evaluate(ref => mk.pinScreen(ref), targetRef);
  assert.ok(to, `cannot project target pin ${targetRef}`);
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(40);
  await page.mouse.down();
  for (let k = 1; k <= steps; k++) {
    await page.mouse.move(from.x + (to.x - from.x) * k / steps, from.y + (to.y - from.y) * k / steps);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(100);
  await page.mouse.up();
}

function snapsEqual(a, b, { checkButtons = false, allowLooseDrift = false } = {}) {
  assert.deepEqual(a.parts.map(p => p.id), b.parts.map(p => p.id), 'part IDs differ');
  for (let i = 0; i < a.parts.length; i++) {
    const x = a.parts[i], y = b.parts[i];
    assert.equal(x.kind, y.kind, `part ${x.id} kind`);
    assert.equal(x.in, y.in, `part ${x.id} in (plugged board)`);
    assert.deepEqual(x.props, y.props, `part ${x.id} props`);
    assert.ok(Math.abs(x.x - y.x) <= 2.5, `part ${x.id} x: ${x.x} vs ${y.x}`);
    assert.ok(Math.abs(x.y - y.y) <= 2.5, `part ${x.id} y: ${x.y} vs ${y.y}`);
    assert.ok(Math.abs(x.z - y.z) <= 2.5, `part ${x.id} z: ${x.z} vs ${y.z}`);
    const dr = Math.abs(Math.atan2(Math.sin(x.r - y.r), Math.cos(x.r - y.r)));
    assert.ok(dr <= 0.12, `part ${x.id} r: ${x.r} vs ${y.r}`);
    if (x.q || y.q) {
      assert.ok(x.q && y.q, `part ${x.id} q presence: ${JSON.stringify(x.q)} vs ${JSON.stringify(y.q)}`);
      const d1 = Math.hypot(...x.q.map((v, k) => v - y.q[k]));
      const d2 = Math.hypot(...x.q.map((v, k) => v + y.q[k]));
      assert.ok(Math.min(d1, d2) <= 0.15, `part ${x.id} q: ${JSON.stringify(x.q)} vs ${JSON.stringify(y.q)}`);
    }
  }
  assert.deepEqual(a.plugs, b.plugs, 'plugs differ');
  assert.equal(a.wires.length, b.wires.length, `wire count: ${a.wires.length} vs ${b.wires.length}`);
  if (allowLooseDrift) {
    const matchWire = (u, v) => {
      if (u.color !== v.color) return false;
      const eqEnd = (p, q) => {
        if (p === q) return true;
        if (p[0] === '@' && q[0] === '@') {
          const pa = p.slice(1).split(','), pb = q.slice(1).split(',');
          if (pa[0] !== pb[0]) return false;
          return Math.hypot(+pa[1] - +pb[1], +pa[2] - +pb[2], +pa[3] - +pb[3]) / 10 < 15;
        }
        return false;
      };
      return eqEnd(u.a, v.a) && eqEnd(u.b, v.b);
    };
    const used = new Set();
    for (const u of a.wires) {
      const idx = b.wires.findIndex((v, i) => !used.has(i) && matchWire(u, v));
      assert.ok(idx >= 0, `wire ${JSON.stringify(u)} missing in ${JSON.stringify(b.wires)}`);
      used.add(idx);
    }
  } else {
    assert.deepEqual(a.wires, b.wires, 'wires differ');
  }
  assert.deepEqual(a.nets.map(g => g.filter(r => r[0] !== '@')), b.nets.map(g => g.filter(r => r[0] !== '@')), 'nets differ');
  if (checkButtons) {
    assert.equal(a.undoDisabled, b.undoDisabled, 'undo button disabled state');
    assert.equal(a.redoDisabled, b.redoDisabled, 'redo button disabled state');
  }
}

async function openFreshProject(page, tmp, name, scene = { parts: [], wires: [] }) {
  const file = path.join(tmp, 'projects', name, 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ code: {}, scene, probes: [] }));
  await page.evaluate(name => { location.hash = '#' + name; }, name);
  await page.waitForFunction(name => location.hash === '#' + name && lab.data, name, { timeout: 15000 });
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    // Isolate 3D bench viewport cleanly so HUD never blocks drags during mechanics testing
    if (!document.getElementById('mk-hide')) {
      const st = document.createElement('style');
      st.id = 'mk-hide';
      st.textContent = '#sheet,#inspector,#shelf,#signals,#empty,#tip{display:none!important}';
      document.head.appendChild(st);
    }
    const b = lab.bench;
    cancelAnimationFrame(b.insetting);
    b.setInset({ left: 0, right: 0, top: 0, bottom: 0 }, 0);
    b.stage.size();
    b.redraw(4);
  });
  await waitRest(page, 25000);
}

async function runSuiteRewires(page, tmp) {
  currentSuite = 'rewires';
  const gpioScene = {
    parts: [
      { id: 'b1', kind: 'esp32', props: {}, pose: { x: 0, z: 20, r: 0 } },
      { id: 's1', kind: 'servo', props: {}, pose: { x: -75, z: -40, r: 0 } },
      { id: 's2', kind: 'servo', props: {}, pose: { x: -25, z: -40, r: 0 } },
      { id: 's3', kind: 'servo', props: {}, pose: { x: 25, z: -40, r: 0 } },
      { id: 's4', kind: 'servo', props: {}, pose: { x: 75, z: -40, r: 0 } },
      { id: 'psu', kind: 'supply', props: { volts: 5, amps: 3 }, pose: { x: 145, z: 10, r: 0 } },
    ],
    wires: [
      { a: 's1.SIG', b: 'b1.25', color: '#efbf1f' },
      { a: 's2.SIG', b: 'b1.26', color: '#2c9a55' },
      { a: 's3.SIG', b: 'b1.27', color: '#2a6fd6' },
      { a: 's4.SIG', b: 'b1.14', color: '#ee7a1a' },
      { a: 's1.V+', b: 'psu.+', color: '#c4281f' },
      { a: 's2.V+', b: 'psu.+', color: '#c4281f' },
      { a: 's1.GND', b: 'b1.GND', color: '#1d2022' },
      { a: 's2.GND', b: 'b1.GND', color: '#1d2022' },
    ],
  };
  await openFreshProject(page, tmp, 'mk-gpio', gpioScene);

  // Side view across left header for GPIO 25,26,27,14,12,13,32,33,34,35
  await page.evaluate(() => mk.view([-70, 125, 25], [0, 0, 20]));
  await page.waitForTimeout(300);

  await runCase('12 repeated crowded ESP32 GPIO rewires', async () => {
    const plan = [
      [0, 'b1.25', 'b1.12'],
      [1, 'b1.26', 'b1.13'],
      [2, 'b1.27', 'b1.33'],
      [3, 'b1.14', 'b1.32'],
      [0, 'b1.12', 'b1.35'],
      [1, 'b1.13', 'b1.25'],
      [2, 'b1.33', 'b1.26'],
      [3, 'b1.32', 'b1.27'],
      [0, 'b1.35', 'b1.14'],
      [1, 'b1.25', 'b1.33'],
      [2, 'b1.26', 'b1.32'],
      [3, 'b1.27', 'b1.12'],
    ];
    for (let step = 0; step < plan.length; step++) {
      const [wi, fromPin, toPin] = plan[step];
      const beforeWires = await page.evaluate(() => lab.data.scene.wires.map(w => [w.a, w.b]));
      assert.equal(beforeWires[wi][1], fromPin, `step ${step}: expected wire ${wi} on ${fromPin}, got ${beforeWires[wi][1]}`);
      await dragPlugToPin(page, wi, 1, toPin, { steps: 14 });
      await waitRest(page, 18000);
      const afterWires = await page.evaluate(() => lab.data.scene.wires.map(w => [w.a, w.b]));
      assert.equal(afterWires[wi][1], toPin, `step ${step}: wire ${wi} landed on ${afterWires[wi][1]} instead of ${toPin}`);
      for (let j = 0; j < beforeWires.length; j++) {
        if (j === wi) continue;
        assert.deepEqual(afterWires[j], beforeWires[j], `step ${step}: wire ${j} changed spontaneously`);
      }
      await assertClean(page, `gpio rewire #${step + 1} (${fromPin}->${toPin})`);
      const netOk = await page.evaluate(([wi, toPin]) => {
        const w = lab.data.scene.wires[wi];
        return lab.bench.wiresOf(toPin).has(w) && lab.bench.wiresOf(w.a).has(w);
      }, [wi, toPin]);
      assert.ok(netOk, `step ${step}: net broken for ${toPin}`);
    }
    return `completed ${plan.length} GPIO rewires cleanly`;
  });

  await runCase('small tug (5px) leaves seated GPIO plug attached', async () => {
    const p = await page.evaluate(() => mk.plugScreen(0, 1));
    assert.ok(p, 'plug 0 end 1 hittable');
    const before = await page.evaluate(() => lab.data.scene.wires[0].b);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 5, p.y + 2, { steps: 3 });
    await page.waitForTimeout(80);
    await page.mouse.up();
    await waitRest(page);
    const after = await page.evaluate(() => lab.data.scene.wires[0].b);
    assert.equal(after, before, `small tug detached GPIO wire: ${before} -> ${after}`);
    await assertClean(page, 'after small GPIO tug');
  });

  // Crowded breadboard scene: LEDs + resistor plugged into L10/L11/L15/L16 + crowded jumpers
  const bbScene = {
    parts: [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0 } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: -95, z: 10, r: 0 } },
      { id: 'l1', kind: 'led', props: { color: '#ff3b2f' }, pose: { x: -12.7, y: 8.5, z: 13.97, r: 0, in: 'bb' } },
      { id: 'r1', kind: 'resistor', props: {}, pose: { x: -13.97, y: 8.5, z: 11.43, r: 0, in: 'bb' } },
      { id: 'l2', kind: 'led', props: { color: '#2c9a55' }, pose: { x: 0, y: 8.5, z: 13.97, r: 0, in: 'bb' } },
    ],
    wires: [
      { a: 'esp.4', b: 'bb.c10', color: '#2c9a55' },
      { a: 'esp.16', b: 'bb.d10', color: '#2a6fd6' },
      { a: 'esp.17', b: 'bb.c11', color: '#efbf1f' },
      { a: 'esp.18', b: 'bb.c15', color: '#ee7a1a' },
      { a: 'esp.19', b: 'bb.d15', color: '#7d4fb8' },
      { a: 'esp.GND', b: 'bb.c16', color: '#1d2022' },
    ],
  };
  await openFreshProject(page, tmp, 'mk-bb', bbScene);
  // High near-overhead view angled slightly from +X so adjacent vertical plugs do not hide holes behind them.
  await page.evaluate(() => mk.view([-5, 165, 14], [-6, 0, 8]));
  await page.waitForTimeout(300);

  await runCase('12 repeated crowded breadboard rewires and strip-free routing', async () => {
    assert.equal(await page.evaluate(() => lab.bench.plugs().length), 6, 'all 3 breadboard components should be seated');
    const plan = [
      [0, 'bb.c10', 'bb.e10'],
      [1, 'bb.d10', 'bb.c12'],
      [2, 'bb.c11', 'bb.d11'],
      [3, 'bb.c15', 'bb.e15'],
      [4, 'bb.d15', 'bb.c17'],
      [5, 'bb.c16', 'bb.e16'],
      [0, 'bb.e10', 'bb.d12'],
      [1, 'bb.c12', 'bb.c10'],
      [2, 'bb.d11', 'bb.e11'],
      [3, 'bb.e15', 'bb.c15'],
      [4, 'bb.c17', 'bb.d15'],
      [5, 'bb.e16', 'bb.d16'],
    ];
    for (let step = 0; step < plan.length; step++) {
      const [wi, fromHole, toHole] = plan[step];
      const beforeWires = await page.evaluate(() => lab.data.scene.wires.map(w => [w.a, w.b]));
      assert.equal(beforeWires[wi][1], fromHole, `bb step ${step}: expected ${fromHole}, got ${beforeWires[wi][1]}`);
      await dragPlugToPin(page, wi, 1, toHole, { steps: 14 });
      await waitRest(page, 18000);
      const afterWires = await page.evaluate(() => lab.data.scene.wires.map(w => [w.a, w.b]));
      assert.ok(!afterWires[wi][1].startsWith('@'), `bb step ${step}: wire ${wi} ended up loose (${afterWires[wi][1]})`);
      assert.equal(afterWires[wi][1], toHole, `bb step ${step}: wire ${wi} landed on ${afterWires[wi][1]} instead of ${toHole}`);
      for (let j = 0; j < beforeWires.length; j++) {
        if (j === wi) continue;
        assert.deepEqual(afterWires[j], beforeWires[j], `bb step ${step}: wire ${j} moved spontaneously`);
      }
      await assertClean(page, `bb rewire #${step + 1} (${fromHole}->${toHole})`);
    }
    return `completed ${plan.length} breadboard rewires cleanly`;
  });

  await runCase('small nudge (6px) on breadboard plug hovering its own hole does not unplug it', async () => {
    const p = await page.evaluate(() => mk.plugScreen(0, 1));
    assert.ok(p, 'bb plug 0 end 1 hittable');
    const before = await page.evaluate(() => lab.data.scene.wires[0].b);
    let detachedDuringDrag = false;
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 5, p.y + 3, { steps: 3 });
    await page.waitForTimeout(80);
    detachedDuringDrag = await page.evaluate(() => lab.data.scene.wires[0].b.startsWith('@'));
    await page.mouse.up();
    await waitRest(page);
    const after = await page.evaluate(() => lab.data.scene.wires[0].b);
    assert.equal(detachedDuringDrag, false, `6px nudge on ${before} spontaneously unplugged it during drag!`);
    assert.equal(after, before, `6px nudge moved ${before} -> ${after}`);
    await assertClean(page, 'after small breadboard nudge');
  });

  await runCase('pull plug loose to bench, verify rest, and replug into crowded strip', async () => {
    const p = await page.evaluate(() => mk.plugScreen(0, 1));
    assert.ok(p, 'bb plug 0 end 1 hittable');
    // Keep the drop beyond the breadboard but inside the overhead camera.
    const desk = await page.evaluate(() => mk.screen(-25, 10, 42));
    assert.ok(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)===lab.bench.renderer.domElement,desk), "drop point must be on the visible desk");
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(desk.x, desk.y, { steps: 16 });
    await page.waitForTimeout(100);
    assert.ok(await page.evaluate(() => lab.data.scene.wires[0].b.startsWith('@')), 'pull detached plug');
    await page.mouse.up();
    await waitRest(page);
    const low = await page.evaluate(() => lab.bench.cables[0].b.pos.y);
    assert.ok(low > 0.3 && low < 7, `dropped plug resting height unexpected: ${low}`);
    await assertClean(page, 'loose plug resting');
    // Replug onto bb.d10 (same strip as wire 1 at bb.c10 -> verify net joins!)
    await dragPlugToPin(page, 0, 1, 'bb.d10', { steps: 16 });
    await waitRest(page);
    const got = await page.evaluate(() => lab.data.scene.wires[0].b);
    assert.equal(got, 'bb.d10', `replug landed on ${got}`);
    const joined = await page.evaluate(() => {
      const w0 = lab.data.scene.wires[0], w1 = lab.data.scene.wires[1];
      return lab.bench.wiresOf('esp.4').has(w1) && lab.bench.wiresOf('esp.16').has(w0);
    });
    assert.ok(joined, 'strip net connects esp.4 and esp.16 through bb.d10/bb.c10');
    await assertClean(page, 'after replug');
  });
}

async function runSuiteMechanics(page, tmp) {
  currentSuite = 'mechanics';

  await runCase('drops from 80mm across light, medium, tilted, and heavy parts', async () => {
    const parts = [
      { id: 'res', kind: 'resistor', props: {}, pose: { x: -120, y: 80, z: 0, q: [0, 0, 0, 1] } },
      { id: 'led', kind: 'led', props: {}, pose: { x: -75, y: 80, z: 0, q: [0.3827, 0, 0, 0.9239] } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: -20, y: 80, z: 0, q: [0, 0, 0, 1] } },
      { id: 'srv', kind: 'servo', props: {}, pose: { x: 45, y: 80, z: 0, q: [0, 0, 0.7071, 0.7071] } },
      { id: 'psu', kind: 'supply', props: {}, pose: { x: 130, y: 80, z: 0, q: [0, 0, 0, 1] } },
    ];
    await openFreshProject(page, tmp, 'mk-drops', { parts, wires: [] });
    await page.evaluate(() => {
      for (const p of lab.bench.phys.parts.values()) lab.bench.phys.stirPart(p.id);
      lab.bench.unsent = true;
    });
    await waitRest(page, 18000);
    await assertClean(page, 'drops settled');
    const heights = await page.evaluate(() => Object.fromEntries([...lab.bench.parts.keys()].map(id => [id, +lab.bench.phys.pose(id).pos[1].toFixed(2)])));
    for (const [id, y] of Object.entries(heights)) {
      assert.ok(y >= -0.8 && y < 16, `${id} settled at unexpected height y=${y}`);
    }
    return JSON.stringify(heights);
  });

  await runCase('stacked parts settle cleanly and stay asleep', async () => {
    const parts = [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0 } },
      { id: 'rl', kind: 'relay', props: {}, pose: { x: 0, y: 8.6, z: 0, q: [0, 0, 0, 1] } },
      { id: 'mp', kind: 'mpu', props: {}, pose: { x: 0, y: 34, z: 0, q: [0, 0, 0, 1] } },
      { id: 'o1', kind: 'oled', props: {}, pose: { x: -110, z: 0, r: 0 } },
      { id: 'o2', kind: 'oled', props: {}, pose: { x: -110, y: 12, z: 0, q: [0, 0, 0, 1] } },
      { id: 'o3', kind: 'oled', props: {}, pose: { x: -110, y: 24, z: 0, q: [0, 0, 0, 1] } },
    ];
    await openFreshProject(page, tmp, 'mk-stack', { parts, wires: [] });
    await page.evaluate(() => {
      for (const p of lab.bench.phys.parts.values()) lab.bench.phys.stirPart(p.id);
      lab.bench.unsent = true;
    });
    await waitRest(page, 18000);
    await assertClean(page, 'stack settled');
    const before = await page.evaluate(() => Object.fromEntries([...lab.bench.parts.keys()].map(id => [id, lab.bench.phys.pose(id).pos])));
    await page.waitForTimeout(800);
    const after = await page.evaluate(() => ({
      busy: lab.bench.phys.busy(),
      pos: Object.fromEntries([...lab.bench.parts.keys()].map(id => [id, lab.bench.phys.pose(id).pos])),
    }));
    assert.equal(after.busy, false, 'stack woke up spontaneously');
    for (const id of Object.keys(before)) {
      const drift = Math.hypot(...before[id].map((v, k) => v - after.pos[id][k]));
      assert.ok(drift < 0.05, `${id} drifted ${drift.toFixed(3)}mm at rest`);
    }
    return 'stacks settled with zero drift';
  });

  await runCase('overlapping parts separate without explosion and sleep', async () => {
    const parts = [
      { id: 'a', kind: 'servo', props: {}, pose: { x: 0, z: 0, r: 0 } },
      { id: 'b', kind: 'servo', props: {}, pose: { x: 5, z: 2, r: 0 } },
      { id: 'c', kind: 'relay', props: {}, pose: { x: 3, z: 1, r: 0 } },
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 4, z: 4, r: 0 } },
    ];
    await openFreshProject(page, tmp, 'mk-overlap', { parts, wires: [] });
    await page.evaluate(() => {
      for (const p of lab.bench.phys.parts.values()) lab.bench.phys.stirPart(p.id);
      lab.bench.unsent = true;
    });
    let peak = 0;
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(40);
      peak = Math.max(peak, await page.evaluate(() => Math.max(...[...lab.bench.parts.keys()].map(id => Math.hypot(...lab.bench.phys.velocity(id).lin)))));
    }
    await waitRest(page, 18000);
    await assertClean(page, 'overlap settled');
    assert.ok(peak < 2000, `overlap exploded: peak speed ${peak.toFixed(1)} mm/s`);
    return `peak speed ${peak.toFixed(1)} mm/s`;
  });

  await runCase('direct placement keeps neighboring wired servo fixed', async () => {
    const parts = [
      { id: 's1', kind: 'servo', props: {}, pose: { x: -65, z: 0, r: 0 } },
      { id: 's2', kind: 'servo', props: {}, pose: { x: -5, z: 0, r: 0 } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: 60, z: 0, r: 0 } },
      { id: 'led', kind: 'led', props: {}, pose: { x: 110, z: 0, r: 0 } },
    ];
    const wires = [
      { a: 's2.SIG', b: 'esp.25', color: '#efbf1f' },
      { a: 'esp.4', b: 'led.A', color: '#2c9a55' },
    ];
    await openFreshProject(page, tmp, 'mk-collide', { parts, wires });
    await page.evaluate(() => mk.view([0, 220, 170], [0, 0, 0]));
    await page.waitForTimeout(250);
    const s2Before = await page.evaluate(() => lab.bench.phys.pose('s2').pos[0]);
    await dragPart(page, 's1', 15, 0, { steps: 35 });
    await waitRest(page, 18000);
    const s2After = await page.evaluate(() => lab.bench.phys.pose('s2').pos[0]);
    assert.equal(s2After, s2Before, 'dragging across another part displaced it');
    assert.ok(await page.evaluate(() => lab.bench.phys.pose('s1').pos[0] > 0), 'dragged servo failed to follow pointer');
    await assertClean(page, 'post-collision');
    return `s2 drift ${(s2After - s2Before).toFixed(1)}mm`;
  });

  await runCase('moving wired breadboard with riders keeps plugs and welds intact', async () => {
    const parts = [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: -50, z: 0, r: 0 } },
      { id: 'l1', kind: 'led', props: {}, pose: { x: -62.7, y: 8.5, z: 13.97, r: 0, in: 'bb' } },
      { id: 'r1', kind: 'resistor', props: {}, pose: { x: -63.97, y: 8.5, z: 11.43, r: 0, in: 'bb' } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: 65, z: 0, r: 0 } },
    ];
    const wires = [
      { a: 'esp.4', b: 'bb.c10', color: '#2c9a55' },
      { a: 'esp.GND', b: 'bb.c11', color: '#1d2022' },
      { a: 'esp.18', b: 'bb.c12', color: '#2a6fd6' },
    ];
    await openFreshProject(page, tmp, 'mk-move-bb', { parts, wires });
    await page.evaluate(() => mk.view([0, 220, 170], [0, 0, 0]));
    await page.waitForTimeout(250);
    const before = await page.evaluate(() => ({ plugs: lab.bench.plugs(), nets: mk.nets(), x: lab.bench.phys.pose('bb').pos[0] }));
    await dragPart(page, 'bb', -10, -25, { steps: 25 });
    await waitRest(page, 18000);
    const after = await page.evaluate(() => ({ plugs: lab.bench.plugs(), nets: mk.nets(), x: lab.bench.phys.pose('bb').pos[0] }));
    assert.ok(Math.abs(after.x - before.x) > 25, `breadboard barely moved: ${before.x} -> ${after.x}`);
    assert.deepEqual(after.plugs, before.plugs, 'riders detached from breadboard during move');
    assert.deepEqual(after.nets, before.nets, 'nets changed during breadboard move');
    await assertClean(page, 'moved wired breadboard');
  });

  await runCase('moving wired ESP32 with stacked wires stays stacked and welded', async () => {
    const parts = [
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: -40, z: 25, r: 0 } },
      { id: 's1', kind: 'servo', props: {}, pose: { x: -90, z: -45, r: 0 } },
      { id: 's2', kind: 'servo', props: {}, pose: { x: -35, z: -45, r: 0 } },
      { id: 's3', kind: 'servo', props: {}, pose: { x: 20, z: -45, r: 0 } },
    ];
    const wires = [
      { a: 's1.V+', b: 'esp.VIN', color: '#c4281f' },
      { a: 's2.V+', b: 'esp.VIN', color: '#c4281f' },
      { a: 's3.V+', b: 'esp.VIN', color: '#c4281f' },
      { a: 's1.GND', b: 'esp.GND', color: '#1d2022' },
      { a: 's2.GND', b: 'esp.GND', color: '#1d2022' },
      { a: 's3.GND', b: 'esp.GND', color: '#1d2022' },
    ];
    await openFreshProject(page, tmp, 'mk-stacked-move', { parts, wires });
    await page.evaluate(() => mk.view([0, 220, 175], [-20, 0, -5]));
    await page.waitForTimeout(250);
    await dragPart(page, 'esp', 35, 35, { steps: 25 });
    await waitRest(page, 18000);
    const kinds = await page.evaluate(() => lab.bench.cables.map(c => c.ends[1]?.userData.kind));
    // Slot 0 is 'male', slots 1 & 2 for VIN and GND are 'splice'
    assert.equal(kinds.filter(k => k === 'splice').length, 4, `expected 4 stacked splices, got ${JSON.stringify(kinds)}`);
    await assertClean(page, 'moved stacked esp32');
  });

  await runCase('rebuilding wired part or breadboard at same pose keeps wires physically welded', async () => {
    const parts = [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: -45, z: 0, r: 0 } },
      { id: 'l1', kind: 'led', props: { color: '#ff3b2f' }, pose: { x: -58.97, y: 8.5, z: 13.97, r: 0, in: 'bb' } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: 55, z: 0, r: 0 } },
    ];
    const wires = [
      { a: 'esp.4', b: 'bb.c10', color: '#2c9a55' },
      { a: 'esp.GND', b: 'bb.c11', color: '#1d2022' },
    ];
    await openFreshProject(page, tmp, 'mk-rebuild', { parts, wires });
    await page.evaluate(() => {
      // Simulate inspector edit rebuilding breadboard & esp32 in place
      lab.bench.build(lab.bench.parts.get('bb').spec);
      lab.bench.build(lab.bench.parts.get('esp').spec);
      lab.bench.changed();
    });
    await waitRest(page, 8000);
    await assertClean(page, 'after in-place rebuild');
  });

  await runCase('dragging a wired ESP32 onto a breadboard re-welds wires promptly', async () => {
    const parts = [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 25, z: 0, r: 0 } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: -85, z: 0, r: 0 } },
      { id: 's1', kind: 'servo', props: {}, pose: { x: -130, z: -55, r: 0 } },
    ];
    const wires = [
      { a: 's1.SIG', b: 'esp.25', color: '#efbf1f' },
      { a: 's1.V+', b: 'esp.VIN', color: '#c4281f' },
    ];
    await openFreshProject(page, tmp, 'mk-plug-wired', { parts, wires });
    await page.evaluate(() => mk.view([-10, 230, 175], [-20, 0, 0]));
    await page.waitForTimeout(250);
    await dragPart(page, 'esp', 25, 0, { steps: 30 });
    await page.waitForTimeout(100);
    // Check immediately after dropping onto breadboard (should not stay detached while wires settle!)
    const immediate = await page.evaluate(() => mk.audit());
    await waitRest(page, 18000);
    const settled = await page.evaluate(() => ({ plugs: lab.bench.plugs().length, plugged: lab.bench.parts.get('esp').plugged }));
    assert.equal(settled.plugged, 'bb', 'esp did not seat onto bb');
    assert.equal(settled.plugs, 30, 'esp should have 30 seated pins');
    assert.deepEqual(immediate.issues, [], `wires detached immediately after seating wired esp: ${immediate.issues.join('; ')}`);
    await assertClean(page, 'wired esp plugged onto bb');
  });

  await runCase('large assembly (26 parts, 24 wires) settles, stays welded, and survives drag', async () => {
    const parts = [
      { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: -95, z: -40, r: 0 } },
      { id: 'bb2', kind: 'breadboard', props: {}, pose: { x: 85, z: -40, r: 0 } },
      { id: 'esp1', kind: 'esp32', props: {}, pose: { x: -55, z: 50, r: 0 } },
      { id: 'esp2', kind: 'esp32', props: {}, pose: { x: 55, z: 50, r: 0 } },
      { id: 'psu', kind: 'supply', props: {}, pose: { x: 185, z: 10, r: 0 } },
      { id: 'srv1', kind: 'servo', props: {}, pose: { x: -165, z: -100, r: 0 } },
      { id: 'srv2', kind: 'servo', props: {}, pose: { x: -120, z: -100, r: 0 } },
      { id: 'srv3', kind: 'servo', props: {}, pose: { x: -75, z: -100, r: 0 } },
      { id: 'srv4', kind: 'servo', props: {}, pose: { x: 75, z: -100, r: 0 } },
      { id: 'srv5', kind: 'servo', props: {}, pose: { x: 120, z: -100, r: 0 } },
      { id: 'rl1', kind: 'relay', props: {}, pose: { x: -175, z: 40, r: 0 } },
      { id: 'oled1', kind: 'oled', props: {}, pose: { x: 0, z: -95, r: 0 } },
      { id: 'snr1', kind: 'sonar', props: {}, pose: { x: 15, z: -30, r: 0 } },
      { id: 'mpu1', kind: 'mpu', props: {}, pose: { x: 0, z: 45, r: 0 } },
      { id: 'dht1', kind: 'dht', props: {}, pose: { x: -120, z: 55, r: 0 } },
      { id: 'joy1', kind: 'joystick', props: {}, pose: { x: 125, z: 60, r: 0 } },
      // 10 plugged parts across both breadboards (LEDs span two adjacent columns, resistors span 4)
      { id: 'l1', kind: 'led', props: {}, pose: { x: -107.7, y: 8.5, z: -26.03, r: 0, in: 'bb1' } },
      { id: 'l2', kind: 'led', props: {}, pose: { x: -100.08, y: 8.5, z: -26.03, r: 0, in: 'bb1' } },
      { id: 'l3', kind: 'led', props: {}, pose: { x: -92.46, y: 8.5, z: -26.03, r: 0, in: 'bb1' } },
      { id: 'r1', kind: 'resistor', props: {}, pose: { x: -108.97, y: 8.5, z: -28.57, r: 0, in: 'bb1' } },
      { id: 'r2', kind: 'resistor', props: {}, pose: { x: -96.27, y: 8.5, z: -28.57, r: 0, in: 'bb1' } },
      { id: 'l4', kind: 'led', props: {}, pose: { x: 72.3, y: 8.5, z: -26.03, r: 0, in: 'bb2' } },
      { id: 'l5', kind: 'led', props: {}, pose: { x: 79.92, y: 8.5, z: -26.03, r: 0, in: 'bb2' } },
      { id: 'l6', kind: 'led', props: {}, pose: { x: 87.54, y: 8.5, z: -26.03, r: 0, in: 'bb2' } },
      { id: 'r3', kind: 'resistor', props: {}, pose: { x: 71.03, y: 8.5, z: -28.57, r: 0, in: 'bb2' } },
      { id: 'r4', kind: 'resistor', props: {}, pose: { x: 83.73, y: 8.5, z: -28.57, r: 0, in: 'bb2' } },
    ];
    const wires = [
      { a: 'esp1.4', b: 'bb1.c10', color: '#2c9a55' },
      { a: 'esp1.16', b: 'bb1.c13', color: '#2a6fd6' },
      { a: 'esp1.17', b: 'bb1.c16', color: '#efbf1f' },
      { a: 'esp1.GND', b: 'bb1.l-.1', color: '#1d2022' },
      { a: 'esp1.VIN', b: 'psu.+', color: '#c4281f' },
      { a: 'esp2.4', b: 'bb2.c10', color: '#2c9a55' },
      { a: 'esp2.16', b: 'bb2.c13', color: '#2a6fd6' },
      { a: 'esp2.17', b: 'bb2.c16', color: '#efbf1f' },
      { a: 'esp2.GND', b: 'bb2.l-.1', color: '#1d2022' },
      { a: 'esp2.VIN', b: 'psu.+', color: '#c4281f' },
      { a: 'srv1.SIG', b: 'esp1.25', color: '#efbf1f' },
      { a: 'srv2.SIG', b: 'esp1.26', color: '#2c9a55' },
      { a: 'srv3.SIG', b: 'esp1.27', color: '#2a6fd6' },
      { a: 'srv4.SIG', b: 'esp2.25', color: '#ee7a1a' },
      { a: 'srv5.SIG', b: 'esp2.26', color: '#7d4fb8' },
      { a: 'srv1.V+', b: 'psu.+', color: '#c4281f' },
      { a: 'srv2.V+', b: 'psu.+', color: '#c4281f' },
      { a: 'srv3.V+', b: 'psu.+', color: '#c4281f' },
      { a: 'srv4.V+', b: 'psu.+', color: '#c4281f' },
      { a: 'srv5.V+', b: 'psu.+', color: '#c4281f' },
      { a: 'srv1.GND', b: 'psu.-', color: '#1d2022' },
      { a: 'oled1.SDA', b: 'esp1.21', color: '#2a6fd6' },
      { a: 'oled1.SCL', b: 'esp1.22', color: '#efbf1f' },
      { a: 'mpu1.SDA', b: 'esp2.21', color: '#8b9398' },
    ];
    await openFreshProject(page, tmp, 'mk-large', { parts, wires });
    await page.evaluate(() => mk.view([0, 320, 220], [0, 0, -10]));
    await waitRest(page, 22000);
    await assertClean(page, 'large assembly initial');
    const stepMs = await page.evaluate(() => {
      const b = lab.bench;
      for (const p of b.phys.parts.values()) b.phys.stirPart(p.id);
      const t0 = performance.now();
      for (let i = 0; i < 30; i++) b.phys.step(1000 / 60);
      return (performance.now() - t0) / 30;
    });
    await waitRest(page, 22000);
    await assertClean(page, 'large assembly post-wake');
    await dragPart(page, 'esp1', -30, 65, { steps: 20 });
    await waitRest(page, 22000);
    await assertClean(page, 'large assembly post-drag');
    return `${parts.length} parts, ${wires.length} wires, ${stepMs.toFixed(2)} ms/frame awake`;
  });
}

async function runSuiteHistory(page, tmp) {
  currentSuite = 'history';

  const baseScene = () => ({
    parts: [
      { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 0, z: -15, r: 0 } },
      { id: 'l1', kind: 'led', props: { color: '#ff3b2f' }, pose: { x: -12.7, y: 8.5, z: -1.03, r: 0, in: 'bb' } },
      { id: 'esp', kind: 'esp32', props: {}, pose: { x: -95, z: 25, r: 0 } },
      { id: 's1', kind: 'servo', props: {}, pose: { x: 95, z: 25, r: 0 } },
    ],
    wires: [
      { a: 's1.SIG', b: 'esp.25', color: '#efbf1f' },
      { a: 'esp.4', b: 'bb.c10', color: '#2c9a55' },
    ],
  });

  await runCase('separate keyboard undo/redo: rotate unplugged wired part (R)', async () => {
    await openFreshProject(page, tmp, 'mk-h-rot-u', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    await page.evaluate(() => lab.bench.select('s1'));
    await page.keyboard.press('r');
    await waitRest(page, 18000);
    await page.waitForTimeout(100);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.ok(Math.abs(s1.parts.find(p => p.id === 's1').r - s0.parts.find(p => p.id === 's1').r) > 1.2, 's1 did not rotate');
    await assertClean(page, 'after rotate s1');
    await page.keyboard.press('Control+z');
    await waitRest(page, 18000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after undo rotate s1');
    await page.keyboard.press('Control+y');
    await waitRest(page, 18000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await assertClean(page, 'after redo rotate s1');
  });

  await runCase('separate keyboard undo/redo: rotate plugged-in part (R)', async () => {
    await openFreshProject(page, tmp, 'mk-h-rot-p', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    await page.evaluate(() => lab.bench.select('l1'));
    await page.keyboard.press('r');
    await waitRest(page, 9000);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.notDeepEqual(s1.plugs, s0.plugs, 'l1 rotation should change seated holes');
    await assertClean(page, 'after rotate l1');
    await page.keyboard.press('Control+z');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after undo rotate l1');
    await page.keyboard.press('Control+y');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await assertClean(page, 'after redo rotate l1');
  });

  await runCase('separate keyboard undo/redo: delete wired plugged part (Delete)', async () => {
    await openFreshProject(page, tmp, 'mk-h-del-p', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    await page.evaluate(() => lab.bench.select('l1'));
    await page.keyboard.press('Delete');
    await waitRest(page);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.equal(s1.parts.some(p => p.id === 'l1'), false, 'l1 not deleted');
    await assertClean(page, 'after delete l1');
    await page.keyboard.press('Control+z');
    await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after undo delete l1');
    await page.keyboard.press('Control+y');
    await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await assertClean(page, 'after redo delete l1');
  });

  await runCase('separate keyboard undo/redo: delete breadboard with rider and wires', async () => {
    await openFreshProject(page, tmp, 'mk-h-del-bb', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    await page.evaluate(() => lab.bench.select('bb'));
    await page.keyboard.press('Delete');
    await waitRest(page, 10000);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.equal(s1.parts.some(p => p.id === 'bb'), false, 'bb not deleted');
    assert.equal(s1.parts.find(p => p.id === 'l1').in, null, 'l1 should be unplugged after bb deleted');
    await assertClean(page, 'after delete bb');
    await page.keyboard.press('Control+z');
    await waitRest(page, 10000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after undo delete bb');
    await page.keyboard.press('Control+y');
    await waitRest(page, 10000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await assertClean(page, 'after redo delete bb');
  });

  await runCase('separate keyboard undo/redo: rewire GPIO pin and breadboard hole', async () => {
    await openFreshProject(page, tmp, 'mk-h-rewire', baseScene());
    await page.evaluate(() => mk.view([-165, 125, 30], [-95, 0, 25]));
    await page.waitForTimeout(950);
    const base = await page.evaluate(() => mk.snapshot());
    await dragPlugToPin(page, 0, 1, 'esp.26', { steps: 14 });
    await waitRest(page, 9000);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.equal(s1.wires.find(w => w.a === 's1.SIG').b, 'esp.26', 'rewire failed');
    await assertClean(page, 'after rewire');
    await page.keyboard.press('Control+z');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), base);
    await assertClean(page, 'after undo rewire');
    await page.keyboard.press('Control+y');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await assertClean(page, 'after redo rewire');
  });

  await runCase('separate keyboard undo/redo: pull wire loose then undo/redo', async () => {
    await openFreshProject(page, tmp, 'mk-h-loose', baseScene());
    await page.evaluate(() => mk.view([-165, 125, 30], [-95, 0, 25]));
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    const p = await page.evaluate(() => mk.plugScreen(0, 1));
    assert.ok(p, 'plug 0 end 1 hittable');
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 50, p.y + 110, { steps: 14 });
    await page.mouse.up();
    await waitRest(page, 9000);
    const s1 = await page.evaluate(() => mk.snapshot());
    assert.ok(s1.wires.find(w => w.a === 's1.SIG').b.startsWith('@'), 'wire should be loose');
    await assertClean(page, 'after pull loose');
    await page.keyboard.press('Control+z');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after undo pull loose');
    await page.keyboard.press('Control+y');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1, { allowLooseDrift: true });
    await assertClean(page, 'after redo pull loose');
  });

  await runCase('quick succession: Ctrl+Z during active R rotation hand cancels rotation cleanly', async () => {
    await openFreshProject(page, tmp, 'mk-h-midrot', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    // First make an earlier edit (>800ms ago) so past is non-empty
    await page.evaluate(() => lab.bench.select('l1'));
    await page.keyboard.press('r');
    await waitRest(page);
    await page.waitForTimeout(950);
    const sAfterL1 = await page.evaluate(() => mk.snapshot());
    // Start rotating unplugged s1 and immediately press Ctrl+Z 120ms later (before 450ms hand completes!)
    await page.evaluate(() => lab.bench.select('s1'));
    await page.keyboard.press('r');
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => !!lab.bench.phys.hand), true, 'rotation hand should still be active');
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(700);
    await waitRest(page, 9000);
    const got = await page.evaluate(() => mk.snapshot());
    // Expected: undo went back to s0 cleanly, hand was released, redo button stayed ENABLED, s1 did NOT keep rotating!
    assert.equal(got.redoDisabled, false, 'redo stack was wiped after Ctrl+Z during active rotation!');
    snapsEqual(got, s0);
    await page.keyboard.press('Control+y');
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), sAfterL1);
    await assertClean(page, 'after Ctrl+Z during rotation');
  });

  await runCase('quick succession: double-tap R on unplugged servo advances 180 deg', async () => {
    await openFreshProject(page, tmp, 'mk-h-dblrot', baseScene());
    await page.waitForTimeout(950);
    const r0 = await page.evaluate(() => lab.bench.parts.get('s1').spec.pose.r || 0);
    await page.evaluate(() => lab.bench.select('s1'));
    await page.keyboard.press('r');
    await page.waitForTimeout(120);
    await page.keyboard.press('r');
    await waitRest(page, 9000);
    const r1 = await page.evaluate(() => lab.bench.parts.get('s1').spec.pose.r || 0);
    const diff = Math.abs(Math.atan2(Math.sin(r1 - (r0 + Math.PI)), Math.cos(r1 - (r0 + Math.PI))));
    assert.ok(diff < 0.15, `double-tap R rotated to ${(r1 * 180 / Math.PI).toFixed(1)} deg instead of ${((r0 + Math.PI) * 180 / Math.PI).toFixed(1)} deg`);
    await assertClean(page, 'after double-tap R');
  });

  await runCase('quick succession: rotate, delete, rewire (>800ms apart) then rapid Ctrl+Z x3 / Ctrl+Y x3', async () => {
    await openFreshProject(page, tmp, 'mk-h-seq', baseScene());
    await page.evaluate(() => mk.view([-165, 125, 30], [-95, 0, 25]));
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());

    // Op 1: rotate l1 (plugged)
    await page.evaluate(() => lab.bench.select('l1'));
    await page.keyboard.press('r');
    await waitRest(page);
    const s1 = await page.evaluate(() => mk.snapshot());
    await page.waitForTimeout(900);

    // Op 2: rewire wire 0 from esp.25 to esp.26
    await dragPlugToPin(page, 0, 1, 'esp.26', { steps: 14 });
    await waitRest(page);
    const s2 = await page.evaluate(() => mk.snapshot());
    await page.waitForTimeout(900);

    // Op 3: delete s1 (removes wire 0 too)
    await page.evaluate(() => lab.bench.select('s1'));
    await page.keyboard.press('Delete');
    await waitRest(page);
    const s3 = await page.evaluate(() => mk.snapshot());

    // Rapid Ctrl+Z x3 (50ms apart)
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(50);
    }
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after rapid Ctrl+Z x3');

    // Rapid Ctrl+Y x3 (50ms apart)
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Control+y');
      await page.waitForTimeout(50);
    }
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s3);
    await assertClean(page, 'after rapid Ctrl+Y x3');

    // Step back one at a time and check s2, s1, s0
    await page.keyboard.press('Control+z'); await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s2);
    await page.keyboard.press('Control+z'); await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s1);
    await page.keyboard.press('Control+z'); await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after step-by-step undo');
  });

  await runCase('quick succession (<800ms): discrete rotate then delete preserves separate undo steps', async () => {
    await openFreshProject(page, tmp, 'mk-h-coalesce', baseScene());
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    // Dispatch rotate (plugged, synchronous changed()) and delete strictly within 800ms
    const [t0, t1, s1] = await page.evaluate(() => {
      const a = performance.now();
      lab.bench.select('l1');
      lab.bench.rotateSelected();
      const mid = mk.snapshot();
      lab.bench.select('s1');
      lab.bench.deleteSelected();
      const b = performance.now();
      return [a, b, mid];
    });
    assert.ok(t1 - t0 < 800, `expected <800ms between ops, got ${(t1 - t0).toFixed(1)}ms`);
    await waitRest(page);
    // One Ctrl+Z should restore s1 while keeping l1 rotated (s1), NOT jump straight to s0!
    await page.keyboard.press('Control+z');
    await waitRest(page);
    const afterOneUndo = await page.evaluate(() => mk.snapshot());
    snapsEqual(afterOneUndo, s1);
    await page.keyboard.press('Control+z');
    await waitRest(page);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
  });

  await runCase('quick succession: alternating Z/Y/Z/Y/Z right after rewire', async () => {
    await openFreshProject(page, tmp, 'mk-h-alt', baseScene());
    await page.evaluate(() => mk.view([-165, 125, 30], [-95, 0, 25]));
    await page.waitForTimeout(950);
    const s0 = await page.evaluate(() => mk.snapshot());
    await dragPlugToPin(page, 0, 1, 'esp.26', { steps: 14 });
    await page.waitForTimeout(100);
    for (const k of ['Control+z', 'Control+y', 'Control+z', 'Control+y', 'Control+z']) {
      await page.keyboard.press(k);
      await page.waitForTimeout(60);
    }
    await waitRest(page, 9000);
    snapsEqual(await page.evaluate(() => mk.snapshot()), s0);
    await assertClean(page, 'after alternating Z/Y/Z/Y/Z');
  });
}

async function runPlacement(page, tmp) {
  currentSuite = 'placement';
  await runCase('supply and LED stay level and wires retract after a long drag', async () => {
    const parts = [
      { id: 'psu', kind: 'supply', props: {}, pose: { x: 35, z: -65, r: 0 } },
      { id: 'led', kind: 'led', props: {}, pose: { x: -30, z: 80, r: Math.PI } },
    ];
    const wires = [
      { a: 'psu.+', b: 'led.A', color: '#c4281f' },
      { a: 'psu.-', b: 'led.K', color: '#1d2022' },
    ];
    await openFreshProject(page, tmp, 'mk-placement', { parts, wires });
    await page.evaluate(() => mk.view([30, 300, 260], [0, 0, 0]));
    await page.waitForTimeout(350);
    const lengths = () => page.evaluate(() => lab.bench.cables.map(({ p }) => {
      let length = 0;
      for (let i = 3; i < p.length; i += 3) length += Math.hypot(p[i] - p[i-3], p[i+1] - p[i-2], p[i+2] - p[i-1]);
      return length;
    }));
    const before = await lengths();
    assert.equal(before.length, 2);
    await dragPart(page, 'psu', 135, -80, { steps: 6 });
    await dragPart(page, 'psu', 35, -65, { steps: 6 });
    await waitRest(page);
    const after = await lengths();
    for (const [i, length] of after.entries()) assert.ok(Math.abs(length - before[i]) < 4, 'wire kept excess slack');
    const led = await page.evaluate(() => lab.bench.phys.pose('led'));
    assert.deepEqual(led.pos.map(Math.round), [-30, 0, 80]);
    assert.ok(Math.abs(led.quat[0]) + Math.abs(led.quat[2]) < 0.001);
    await assertClean(page, 'supply and LED');
  });

  await runCase('a manual wire bend survives undo, redo and scene reload', async () => {
    const point = await page.evaluate(() => {
      const cable = lab.bench.cables[0];
      const middle = (cable.p.length - 3) / 2;
      return mk.screen(...cable.p.slice(middle, middle + 3));
    });
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    assert.equal(await page.evaluate(() => lab.bench.drag?.type), 'wire');
    await page.mouse.move(point.x + 68, point.y + 24, { steps: 5 });
    await page.mouse.up();
    const bends = () => page.evaluate(() => lab.bench.scene.wires.map(w => w.bend || null));
    const bent = await bends();
    assert.equal(bent.filter(Boolean).length, 1);
    await page.keyboard.press('Control+z');
    await waitRest(page);
    assert.deepEqual(await bends(), [null, null]);
    await page.keyboard.press('Control+y');
    await waitRest(page);
    assert.deepEqual(await bends(), bent);
    await page.evaluate(() => lab.bench.setScene(structuredClone(lab.bench.scene)));
    assert.deepEqual(await bends(), bent);
    await assertClean(page, 'reloaded bend');
  });
}

async function main() {
  const only = process.argv.find(a => a.startsWith('--only='))?.slice(7)?.split(',');
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-mechanics-'));
  const port = await freePort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  const seedFile = path.join(tmp, 'projects', 'seed', 'project.json');
  fs.mkdirSync(path.dirname(seedFile), { recursive: true });
  fs.writeFileSync(seedFile, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  let instance;
  const pageErrors = [];
  try {
    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'],
    });
    const page = await instance.firstWindow();
    page.setDefaultTimeout(20000);
    page.on('pageerror', e => { pageErrors.push(e.message); console.error('PAGEERROR:', e.message); });
    await page.waitForFunction(() => window.lab?.bench && location.hash === '#seed', null, { timeout: 45000 });
    assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
      const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
    }), [true, true, false]);
    assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
    await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => lab.bench.renderer.getContext().isContextLost()), false);
    console.log('Ready', await page.evaluate(() => lab.bench.stage.gpu), 'port', port);
    await installHelpers(page);

    if (!only || only.includes('placement')) await runPlacement(page, tmp);
    if (!only || only.includes('rewires')) await runSuiteRewires(page, tmp);
    if (!only || only.includes('mechanics')) await runSuiteMechanics(page, tmp);
    if (!only || only.includes('history')) await runSuiteHistory(page, tmp);

    currentSuite = 'runtime';
    record('zero pageerrors', pageErrors.length === 0, pageErrors.join('; '));

    const exited = once(instance.process(), 'exit');
    await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    const timer = AbortSignal.timeout(12000);
    await Promise.race([exited, once(timer, 'abort').then(() => { throw Error('Close timed out'); })]);
    instance = null;
    await delay(150);
    await assert.rejects(fetch('http://127.0.0.1:' + port));
    record('backend shutdown confirmed', true, `port ${port} closed`);
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }

  const passed = RESULTS.filter(r => r.ok).length;
  const failed = RESULTS.filter(r => !r.ok).length;
  console.log(`\nSUMMARY: total=${RESULTS.length} pass=${passed} fail=${failed}`);
  if (failed) {
    console.log('FAILURES:');
    for (const r of RESULTS.filter(x => !x.ok)) console.log(`  - [${r.suite}] ${r.name}: ${r.detail}`);
    process.exitCode = 1;
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
