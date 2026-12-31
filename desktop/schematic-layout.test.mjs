// Pure Node tests for schematic symbols, pin banks, deterministic layout, routing invariants,
// new part contracts (PLAN.md D + DECISIONS.md), quality ratchets, and SVG export security.
// Run: node --test desktop/schematic-layout.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  GRID, PIN_ALIASES, getLocalSymbol, placeSymbol, assignDesignators, disambiguateNames,
  partValueLabel, pinRole,
} from '../web/schematic-symbols.js';
import {
  extractNets, routeNets, computeAutoLayout, measureLayoutMetrics,
} from '../web/schematic-router.js';
import {
  escapeXml, buildFrameAndTitleBlock, validateExportSvg,
} from '../web/schematic-export.js';

const ROOT = process.cwd();
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/catalog.json'), 'utf8'));
const stripHole = pin => {
  const m = /^(.*?)\.?(\d+)$/.exec(pin);
  if (!m) return pin;
  const [, row, col] = m;
  return 'abcde'.includes(row) ? `L${col}` : 'fghij'.includes(row) ? `R${col}` : row;
};

// Real bench.plugs() snapshots from the unmodified breadboard lessons.
const LESSON_FIXTURES = [
  {
    name: 'first-light',
    boards: ['bb'],
    plugs: [
      { a: 'r.1', b: 'bb.c8' },
      { a: 'r.2', b: 'bb.c12' },
      { a: 'light.A', b: 'bb.d12' },
      { a: 'light.K', b: 'bb.d13' },
    ],
  },
  {
    name: 'weather-station',
    boards: ['bb'],
    plugs: [
      { a: 'sensor.V+', b: 'bb.c9' },
      { a: 'sensor.GND', b: 'bb.c8' },
      { a: 'sensor.SCL', b: 'bb.c7' },
      { a: 'sensor.SDA', b: 'bb.c6' },
    ],
  },
  {
    name: 'uno-screen',
    boards: ['bb'],
    plugs: [
      { a: 'knob.1', b: 'bb.c14' },
      { a: 'knob.W', b: 'bb.c15' },
      { a: 'knob.2', b: 'bb.c16' },
    ],
  },
  {
    name: 'reaction-game',
    boards: ['bb'],
    plugs: [
      { a: 'r.1', b: 'bb.c4' },
      { a: 'r.2', b: 'bb.c8' },
      { a: 'light.A', b: 'bb.d8' },
      { a: 'light.K', b: 'bb.d9' },
      { a: 'press.1', b: 'bb.f15' },
      { a: 'press.2', b: 'bb.f17' },
      { a: 'press.1b', b: 'bb.i15' },
      { a: 'press.2b', b: 'bb.i17' },
      { a: 'beep.+', b: 'bb.c24' },
      { a: 'beep.-', b: 'bb.c27' },
    ],
  },
  {
    name: 'night-light',
    boards: ['bb'],
    plugs: [
      { a: 'r.1', b: 'bb.c8' },
      { a: 'r.2', b: 'bb.c12' },
      { a: 'light.A', b: 'bb.d12' },
      { a: 'light.K', b: 'bb.d13' },
      { a: 'eye.1', b: 'bb.h20' },
      { a: 'eye.2', b: 'bb.h21' },
      { a: 'down.1', b: 'bb.c21' },
      { a: 'down.2', b: 'bb.c25' },
    ],
  },
  {
    name: 'parking-sensor',
    boards: ['bb'],
    plugs: [
      { a: 'board.D12', b: 'bb.c1' }, { a: 'board.D11', b: 'bb.c2' }, { a: 'board.D10', b: 'bb.c3' },
      { a: 'board.D9', b: 'bb.c4' }, { a: 'board.D8', b: 'bb.c5' }, { a: 'board.D7', b: 'bb.c6' },
      { a: 'board.D6', b: 'bb.c7' }, { a: 'board.D5', b: 'bb.c8' }, { a: 'board.D4', b: 'bb.c9' },
      { a: 'board.D3', b: 'bb.c10' }, { a: 'board.D2', b: 'bb.c11' }, { a: 'board.GND2', b: 'bb.c12' },
      { a: 'board.RESET2', b: 'bb.c13' }, { a: 'board.D0', b: 'bb.c14' }, { a: 'board.D1', b: 'bb.c15' },
      { a: 'board.D13', b: 'bb.g1' }, { a: 'board.3V3', b: 'bb.g2' }, { a: 'board.AREF', b: 'bb.g3' },
      { a: 'board.A0', b: 'bb.g4' }, { a: 'board.A1', b: 'bb.g5' }, { a: 'board.A2', b: 'bb.g6' },
      { a: 'board.A3', b: 'bb.g7' }, { a: 'board.A4', b: 'bb.g8' }, { a: 'board.A5', b: 'bb.g9' },
      { a: 'board.A6', b: 'bb.g10' }, { a: 'board.A7', b: 'bb.g11' }, { a: 'board.5V', b: 'bb.g12' },
      { a: 'board.RESET', b: 'bb.g13' }, { a: 'board.GND', b: 'bb.g14' }, { a: 'board.VIN', b: 'bb.g15' },
      { a: 'r1.1', b: 'bb.b18' }, { a: 'r1.2', b: 'bb.b22' }, { a: 'r2.1', b: 'bb.i18' },
      { a: 'r2.2', b: 'bb.i22' }, { a: 'near.A', b: 'bb.c22' }, { a: 'near.K', b: 'bb.c23' },
      { a: 'far.A', b: 'bb.h22' }, { a: 'far.K', b: 'bb.h23' }, { a: 'beep.+', b: 'bb.c27' },
      { a: 'beep.-', b: 'bb.c30' },
    ],
  },
  {
    name: 'door-lock',
    boards: ['bb'],
    plugs: [],
  },
];

// Independent BFS netlist reference derived from lab/src/fabric.rs, avr/boards.rs,
// parts/power.rs, parts/matrix.rs, parts/pca9685.rs, parts/displays.rs, and parts/basic.rs.
function independentNets(scene, plugs, boardIds) {
  const kinds = new Map((scene.parts || []).map(p => [p.id, p.kind]));
  const solverAlias = (kind, pin) => {
    if (kind === 'esp32') return pin === 'GND2' ? 'GND' : pin;
    if (kind === 'esp32s3') return ['GND2', 'GND3', 'GND4'].includes(pin) ? 'GND' : pin === '3V3_2' ? '3V3' : pin;
    if (kind === 'uno') return ({ GND2: 'GND', GND3: 'GND', IOREF: '5V', SDA: 'A4', SCL: 'A5' })[pin] || pin;
    if (kind === 'nano' || kind === 'promini') return ({ GND2: 'GND', RESET2: 'RESET' })[pin] || pin;
    if (kind === 'mega') return ({ GND2: 'GND', GND3: 'GND', GND4: 'GND', GND5: 'GND', '5V2': '5V', '5V3': '5V', IOREF: '5V', SDA: 'D20', SCL: 'D21' })[pin] || pin;
    if (kind === 'nodemcu') return ({ GND2: 'GND', GND3: 'GND', GND4: 'GND', '3V3_2': '3V3', '3V3_3': '3V3' })[pin] || pin;
    if (kind === 'matrix') return ({ 'V+2': 'V+', GND2: 'GND', CS2: 'CS', CLK2: 'CLK' })[pin] || pin;
    if (kind === 'pca9685') {
      if (pin === 'VT' || /^P(?:[0-9]|1[0-5])$/.test(pin)) return 'V+';
      if (pin === 'GT' || /^G(?:[0-9]|1[0-5])$/.test(pin)) return 'GND';
      return pin;
    }
    if (kind === 'digit') return pin === 'K2' ? 'K1' : pin;
    if (kind === 'button') return ({ '1b': '1', '2b': '2' })[pin] || pin;
    return pin;
  };
  const key = ref => {
    const i = ref.indexOf('.');
    const id = ref.slice(0, i), pin = ref.slice(i + 1);
    return boardIds.has(id) ? `${id}.${stripHole(pin)}` : `${id}.${solverAlias(kinds.get(id), pin)}`;
  };
  const adj = new Map();
  const refsByKey = new Map();
  const wireKeys = new Set();
  const addNode = (k, ref) => {
    if (!adj.has(k)) adj.set(k, new Set());
    if (!refsByKey.has(k)) refsByKey.set(k, new Set());
    if (ref) refsByKey.get(k).add(ref);
  };
  const link = (a, b, isWire) => {
    const ka = key(a), kb = key(b);
    addNode(ka, a); addNode(kb, b);
    adj.get(ka).add(kb); adj.get(kb).add(ka);
    if (isWire) { wireKeys.add(ka); wireKeys.add(kb); }
  };
  for (const w of scene.wires || []) if (w.a[0] !== '@' && w.b[0] !== '@') link(w.a, w.b, true);
  for (const p of plugs || []) link(p.a, p.b, false);
  const seen = new Set();
  const out = [];
  for (const start of adj.keys()) {
    if (seen.has(start)) continue;
    const comp = [], stack = [start];
    seen.add(start);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const n of adj.get(cur)) if (!seen.has(n)) { seen.add(n); stack.push(n); }
    }
    const hasWire = comp.some(k => wireKeys.has(k));
    const nonBoardKeys = comp.filter(k => !boardIds.has(k.slice(0, k.indexOf('.'))));
    if (!hasWire && nonBoardKeys.length < 2) continue;
    const pins = [...new Set(comp.flatMap(k => [...refsByKey.get(k)]))].sort();
    out.push({ pins, plugOnly: !hasWire });
  }
  return out.sort((a, b) => a.pins.join(',').localeCompare(b.pins.join(',')));
}

// Frozen contracts for the 17 new kinds from PLAN.md section D and DECISIONS.md.
const NEW_PARTS = {
  promini: {
    pins: ['D1', 'D0', 'RESET', 'GND', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9',
           'RAW', 'GND2', 'RESET2', '5V', 'A3', 'A2', 'A1', 'A0', 'D13', 'D12', 'D11', 'D10',
           'A4', 'A5', 'A6', 'A7'],
  },
  soil: { pins: ['GND', 'V+', 'AO'] },
  waterlevel: { pins: ['AO', 'V+', 'GND'] },
  flame: { pins: ['V+', 'GND', 'DO', 'AO'] },
  sound: { pins: ['AO', 'GND', 'V+', 'DO'] },
  hall: { pins: ['SIG', 'V+', 'GND'] },
  tilt: { pins: ['DO', 'V+', 'GND'] },
  touchpad: { pins: ['GND', 'SIG', 'V+'] },
  irrx: { pins: ['OUT', 'GND', 'V+'] },
  remote: { pins: [] },
  rtc: { pins: ['GND', 'V+', 'SDA', 'SCL', 'SQW', '32K'] },
  matrix: { pins: ['V+', 'GND', 'DIN', 'CS', 'CLK', 'V+2', 'GND2', 'DOUT', 'CS2', 'CLK2'] },
  pca9685: {
    pins: [
      'GND', 'OE', 'SCL', 'SDA', 'VCC', 'V+', 'VT', 'GT',
      ...Array.from({ length: 16 }, (_, i) => `PWM${i}`),
      ...Array.from({ length: 16 }, (_, i) => `G${i}`),
      ...Array.from({ length: 16 }, (_, i) => `P${i}`),
    ],
  },
  loadcell: { pins: ['GND', 'DT', 'SCK', 'V+'] },
  rfid: { pins: ['SDA', 'SCK', 'MOSI', 'MISO', 'IRQ', 'GND', 'RST', '3V3'] },
  meter: { pins: ['COM', 'V', 'A'] },
  funcgen: { pins: ['OUT', 'GND'] },
};

const FULL_CATALOG = { ...NEW_PARTS, ...CATALOG };

function layoutAndRoute(scene, catalog = FULL_CATALOG, { foldRails = false, boardIds = new Set(), plugs = [], holesMap = null } = {}) {
  const { nets, looseWires } = extractNets(scene, plugs, boardIds, stripHole);
  const holes = holesMap || new Map();
  if (!holesMap) {
    const seen = new Map();
    const push = ref => {
      const i = ref.indexOf('.');
      if (i < 0) return;
      const id = ref.slice(0, i), pin = ref.slice(i + 1);
      if (!boardIds.has(id)) return;
      if (!seen.has(id)) { seen.set(id, new Set()); holes.set(id, []); }
      if (!seen.get(id).has(pin)) { seen.get(id).add(pin); holes.get(id).push(pin); }
    };
    for (const n of nets) for (const ref of n.pins) push(ref);
    for (const lw of looseWires) { push(lw.wire.a); push(lw.wire.b); }
  }
  const connectedPlugs = nets.flatMap(n => n.plugs || []);
  const placements = computeAutoLayout(scene, catalog, holes, scene.wires || [], { plugs: connectedPlugs });
  const placed = new Map();
  for (const spec of scene.parts) {
    const pos = placements.get(spec.id);
    assert.ok(pos, `missing placement for ${spec.id}`);
    assert.equal(pos.x % GRID || 0, 0, `${spec.id}.x not on GRID`);
    assert.equal(pos.y % GRID || 0, 0, `${spec.id}.y not on GRID`);
    placed.set(spec.id, placeSymbol(spec, catalog[spec.kind], pos.x, pos.y, pos.rot, holes.get(spec.id) || []));
  }
  const routed = routeNets(placed, nets, { foldRails });
  const metrics = measureLayoutMetrics(placed, routed, 1366, 768);
  return { placements, placed, nets, looseWires, routed, metrics };
}

function assertPinGeometry(kind, entry) {
  const sym = getLocalSymbol(kind, entry, []);
  const got = sym.pins.map(p => p.name);
  const expected = entry.pins || [];
  assert.deepEqual([...got].sort(), [...expected].sort(), `${kind}: pin set mismatch`);
  const seenPos = new Set();
  for (const p of sym.pins) {
    assert.equal(p.lx % GRID || 0, 0, `${kind}.${p.name} lx not on grid: ${p.lx}`);
    assert.equal(p.ly % GRID || 0, 0, `${kind}.${p.name} ly not on grid: ${p.ly}`);
    const key = `${p.lx},${p.ly}`;
    assert.equal(seenPos.has(key), false, `${kind}: colliding pin coordinate ${key}`);
    seenPos.add(key);
  }
  // Check pairwise distance >= 20px
  for (let i = 0; i < sym.pins.length; i++) {
    for (let j = i + 1; j < sym.pins.length; j++) {
      const a = sym.pins[i], b = sym.pins[j];
      const d = Math.hypot(a.lx - b.lx, a.ly - b.ly);
      assert.ok(d >= 20, `${kind}: pins ${a.name} and ${b.name} too close (${d}px)`);
    }
  }
  return sym;
}

test('every catalog kind have valid grid-snapped non-colliding pins and custom symbols', () => {
  for (const [kind, entry] of Object.entries(FULL_CATALOG)) {
    if (kind === 'breadboard') continue;
    const sym = assertPinGeometry(kind, entry);
    if (kind === 'router' || kind === 'laptop' || kind === 'remote') {
      assert.equal(sym.type, kind, `${kind} should use bespoke graphic symbol type`);
    }
    const refs = assignDesignators([{ id: `${kind}1`, kind }]);
    assert.match(refs.get(`${kind}1`), /^[A-Z]+\d+$/);
    if (kind in NEW_PARTS) {
      assert.ok(partValueLabel(kind, {}, null).length > 0, `${kind} should have a value label`);
    }
  }
  // Power pins sit at top (dir=[0,-1]), ground pins at bottom (dir=[0,1]) for MCUs & modules
  for (const kind of ['esp32', 'uno', 'nano', 'promini', 'nodemcu', 'd1mini', 'servo', 'fbservo', 'soil', 'waterlevel', 'flame', 'sound', 'hall', 'tilt', 'touchpad', 'irrx', 'rtc', 'matrix', 'pca9685', 'loadcell', 'rfid']) {
    const sym = getLocalSymbol(kind, FULL_CATALOG[kind], []);
    for (const p of sym.pins) {
      if (pinRole(p.name) === 'pwr') assert.deepEqual(p.dir, [0, -1], `${kind}.${p.name} power pin should face UP`);
      if (pinRole(p.name) === 'gnd') assert.deepEqual(p.dir, [0, 1], `${kind}.${p.name} ground pin should face DOWN`);
    }
  }
  // Verify pca9685 has all 56 pins cleanly placed
  assert.equal(getLocalSymbol('pca9685', FULL_CATALOG.pca9685, []).pins.length, 56);
});

test('servo-mirror: deterministic, distinct grounds & signals, clean metrics ratchet at 1366x768', () => {
  const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/servo-mirror/project.json'), 'utf8'));
  const a = layoutAndRoute(mirror.scene, FULL_CATALOG, { foldRails: false });
  const b = layoutAndRoute(mirror.scene, FULL_CATALOG, { foldRails: false });
  assert.deepEqual([...a.placements.entries()], [...b.placements.entries()], 'auto-layout must be deterministic');
  assert.deepEqual(a.routed.crossings, b.routed.crossings, 'crossings must be deterministic');

  // Separate grounds (leader return vs supply/follower return) must NEVER share a label!
  const gndLabels = a.nets.filter(n => n.kind === 'gnd').map(n => n.label);
  assert.equal(gndLabels.length, 2, 'servo-mirror has 2 isolated grounds');
  assert.equal(new Set(gndLabels).size, 2, `isolated grounds must be distinct: ${gndLabels}`);

  // Repeated FB / SIG nets must be disambiguated (FB1..3, SIG1..3)
  const sigLabels = a.nets.filter(n => n.kind === 'sig').map(n => n.label);
  assert.equal(sigLabels.length, 6);
  assert.equal(new Set(sigLabels).size, 6, `signal nets must be distinct: ${sigLabels}`);

  // Folded-rail mode keeps both grounds distinct and eliminates long rail runs
  const folded = layoutAndRoute(mirror.scene, FULL_CATALOG, { foldRails: true });
  const foldedGnd = folded.nets.filter(n => n.kind === 'gnd').map(n => n.label);
  assert.equal(new Set(foldedGnd).size, 2);
  assert.equal(folded.metrics.crossingCount, 0, 'folded mirror should have 0 crossings');

  // Strict regression ratchets
  console.log('METRICS servo-mirror wired:', JSON.stringify(a.metrics));
  console.log('METRICS servo-mirror rails:', JSON.stringify(folded.metrics));
  assert.equal(a.metrics.symbolOverlapCount, 0);
  assert.equal(a.metrics.wireBodyOverlapCount, 0);
  assert.equal(a.metrics.pinClearanceViolations, 0);
  assert.equal(a.metrics.wireOverlapCount, 0);
  assert.equal(a.metrics.nonOrthogonalCount, 0);
  assert.ok(a.metrics.crossingCount <= 4, `crossing ratchet exceeded: ${a.metrics.crossingCount}`);
  assert.ok(a.metrics.totalWireLength <= 6000, `wire length ratchet exceeded: ${a.metrics.totalWireLength}`);
  assert.ok(a.metrics.minPinFontPx >= 8.5, `pin font too small at Fit on 1366x768: ${a.metrics.minPinFontPx}px`);
});

test('home-network: clean left-to-right groups, vertical pot divider, pinless router & laptop', () => {
  const proj = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/home-network/project.json'), 'utf8'));
  const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails: false });
  console.log('METRICS home-network:', JSON.stringify(res.metrics));
  assert.equal(res.placements.get('knob').rot, 90, 'potentiometer divider should auto-rotate 90 deg (2 up, 1 down, W right)');
  assert.equal(res.metrics.symbolOverlapCount, 0);
  assert.equal(res.metrics.wireBodyOverlapCount, 0);
  assert.equal(res.metrics.pinClearanceViolations, 0);
  assert.equal(res.metrics.wireOverlapCount, 0);
  assert.equal(res.metrics.nonOrthogonalCount, 0);
  assert.equal(res.metrics.crossingCount, 0);
  assert.ok(res.metrics.minPinFontPx >= 9.0, `home-network pin font too small: ${res.metrics.minPinFontPx}px`);
});

test('esp8266-servo-link: clean isolated groups and distinct grounds', () => {
  const proj = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/esp8266-servo-link/project.json'), 'utf8'));
  const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails: false });
  console.log('METRICS esp8266-servo-link:', JSON.stringify(res.metrics));
  assert.equal(res.metrics.symbolOverlapCount, 0);
  assert.equal(res.metrics.wireBodyOverlapCount, 0);
  assert.equal(res.metrics.pinClearanceViolations, 0);
  assert.equal(res.metrics.nonOrthogonalCount, 0);
  assert.equal(new Set(res.nets.filter(n => n.kind === 'gnd').map(n => n.label)).size, 2);
});

test('small LED circuit and breadboard strip circuit route cleanly', () => {
  const ledScene = {
    parts: [
      { id: 'supply1', kind: 'supply', props: { volts: 5 } },
      { id: 'resistor1', kind: 'resistor', props: { ohms: 220 } },
      { id: 'led1', kind: 'led', props: { vf: 1.8 } },
      { id: 'cap1', kind: 'cap', props: { uf: 100 } },
    ],
    wires: [
      { a: 'supply1.+', b: 'resistor1.1', color: '#c4281f' },
      { a: 'resistor1.2', b: 'led1.A', color: '#18845b' },
      { a: 'led1.K', b: 'supply1.-', color: '#1d2022' },
      { a: 'cap1.+', b: 'supply1.+', color: '#c4281f' },
      { a: 'cap1.-', b: 'supply1.-', color: '#1d2022' },
    ],
  };
  const ledRes = layoutAndRoute(ledScene);
  assert.equal(ledRes.placements.get('cap1').rot, 90, 'decoupling cap across rails should stand vertical');
  assert.equal(ledRes.metrics.symbolOverlapCount, 0);
  assert.equal(ledRes.metrics.wireBodyOverlapCount, 0);
  assert.equal(ledRes.metrics.crossingCount, 0);

  const bbScene = {
    parts: [
      { id: 'uno1', kind: 'uno', props: {} },
      { id: 'breadboard1', kind: 'breadboard', props: {} },
      { id: 'resistor1', kind: 'resistor', props: { ohms: 330 } },
      { id: 'led1', kind: 'led', props: {} },
      { id: 'button1', kind: 'button', props: {} },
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
  };
  const bbRes = layoutAndRoute(bbScene, FULL_CATALOG, { boardIds: new Set(['breadboard1']) });
  console.log('METRICS breadboard:', JSON.stringify(bbRes.metrics));
  assert.equal(bbRes.metrics.symbolOverlapCount, 0);
  assert.equal(bbRes.metrics.nonOrthogonalCount, 0);
  // breadboard1.a1 and breadboard1.b1 share strip top_1 -> uno1.D13 & resistor1.1 belong to one net!
  const joinedNet = bbRes.nets.find(n => n.pins.includes('uno1.D13'));
  assert.ok(joinedNet?.pins.includes('resistor1.1'), 'breadboard strip must merge a1 and b1 into one net');
});

test('matching net label text on disconnected nets NEVER joins them electrically', () => {
  const scene = {
    parts: [
      { id: 'u1', kind: 'esp32', schematic: { x: 100, y: 100, rot: 0, nets: { '25': 'SAME_NAME' } } },
      { id: 'r1', kind: 'resistor', schematic: { x: 300, y: 100, rot: 0 } },
      { id: 'u2', kind: 'esp32', schematic: { x: 100, y: 400, rot: 0, nets: { '25': 'SAME_NAME' } } },
      { id: 'r2', kind: 'resistor', schematic: { x: 300, y: 400, rot: 0 } },
    ],
    wires: [
      { a: 'u1.25', b: 'r1.1', color: '#2a6fd6' },
      { a: 'u2.25', b: 'r2.1', color: '#18845b' },
    ],
  };
  const { nets } = extractNets(scene);
  assert.equal(nets.length, 2, 'two disconnected nets with identical custom labels must stay separate');
  assert.deepEqual(nets.map(n => n.label), ['SAME_NAME', 'SAME_NAME']);
});

test('rotation invariance (0/90/180/270) and repeated user name disambiguation', () => {
  for (const rot of [0, 90, 180, 270]) {
    for (const kind of ['resistor', 'cap', 'led', 'pot', 'npn', 'mosfet', 'esp32', 'servo', 'fbservo', 'promini', 'soil', 'rtc']) {
      const p = placeSymbol({ id: 'x1', kind }, FULL_CATALOG[kind], 200, 200, rot, []);
      assert.equal(p.rot, rot);
      for (const pin of p.pins) {
        assert.equal(pin.x % GRID || 0, 0, `${kind} rot=${rot} ${pin.name}.x off grid`);
        assert.equal(pin.y % GRID || 0, 0, `${kind} rot=${rot} ${pin.name}.y off grid`);
      }
    }
  }
  const names = disambiguateNames(
    [
      { id: 'a', kind: 'servo' },
      { id: 'b', kind: 'servo' },
      { id: 'c', kind: 'resistor' },
    ],
    id => (id === 'c' ? 'VeryLongResistorLabelThatMustNotBreak' : 'Servo'),
  );
  assert.equal(names.get('a'), 'Servo (1)');
  assert.equal(names.get('b'), 'Servo (2)');
  assert.equal(names.get('c'), 'VeryLongResistorLabelThatMustNotBreak');
});

test('largest circuit from the full catalog lays out cleanly and quickly', () => {
  const parts = Object.keys(FULL_CATALOG).map((kind, i) => ({
    id: `${kind}1`,
    kind,
    props: {},
    name: kind === 'router' ? 'Router' : kind === 'laptop' ? 'Laptop' : undefined,
  }));
  const wires = [
    { a: 'supply1.+', b: 'pca96851.V+', color: '#c4281f' },
    { a: 'supply1.-', b: 'pca96851.GND', color: '#1d2022' },
    { a: 'esp321.22', b: 'rtc1.SCL', color: '#2a6fd6' },
    { a: 'esp321.21', b: 'rtc1.SDA', color: '#18845b' },
    { a: 'esp321.22', b: 'oled1.SCL', color: '#2a6fd6' },
    { a: 'esp321.21', b: 'oled1.SDA', color: '#18845b' },
    { a: 'esp321.22', b: 'pca96851.SCL', color: '#2a6fd6' },
    { a: 'esp321.21', b: 'pca96851.SDA', color: '#18845b' },
    { a: 'esp321.18', b: 'rfid1.SCK', color: '#efbf1f' },
    { a: 'esp321.23', b: 'rfid1.MOSI', color: '#2c9a55' },
    { a: 'esp321.19', b: 'rfid1.MISO', color: '#8a56d6' },
    { a: 'esp321.5', b: 'rfid1.SDA', color: '#d45d2a' },
    { a: 'esp321.32', b: 'soil1.AO', color: '#efbf1f' },
    { a: 'esp321.33', b: 'waterlevel1.AO', color: '#2a6fd6' },
    { a: 'esp321.34', b: 'flame1.AO', color: '#c4281f' },
    { a: 'esp321.35', b: 'sound1.AO', color: '#18845b' },
    { a: 'esp321.36', b: 'hall1.SIG', color: '#8a56d6' },
    { a: 'esp321.39', b: 'tilt1.DO', color: '#d45d2a' },
    { a: 'uno1.D13', b: 'matrix1.CLK', color: '#2a6fd6' },
    { a: 'uno1.D11', b: 'matrix1.DIN', color: '#18845b' },
    { a: 'uno1.D10', b: 'matrix1.CS', color: '#efbf1f' },
    { a: 'promini1.D2', b: 'irrx1.OUT', color: '#2a6fd6' },
    { a: 'promini1.D3', b: 'touchpad1.SIG', color: '#18845b' },
    { a: 'nano1.D4', b: 'loadcell1.DT', color: '#2a6fd6' },
    { a: 'nano1.D5', b: 'loadcell1.SCK', color: '#efbf1f' },
    { a: 'pca96851.PWM0', b: 'servo1.SIG', color: '#efbf1f' },
    { a: 'pca96851.PWM1', b: 'fbservo1.SIG', color: '#18845b' },
    { a: 'funcgen1.OUT', b: 'meter1.V', color: '#c4281f' },
    { a: 'funcgen1.GND', b: 'meter1.COM', color: '#1d2022' },
    { a: 'esp321.GND', b: 'soil1.GND', color: '#1d2022' },
    { a: 'esp321.3V3', b: 'soil1.V+', color: '#c4281f' },
    { a: 'esp321.GND', b: 'waterlevel1.GND', color: '#1d2022' },
    { a: 'esp321.3V3', b: 'waterlevel1.V+', color: '#c4281f' },
  ];
  const t0 = performance.now();
  const res = layoutAndRoute({ parts, wires }, FULL_CATALOG, { foldRails: true, boardIds: new Set(['breadboard1']) });
  const ms = Math.round(performance.now() - t0);
  console.log(`METRICS largest-64 (${ms}ms):`, JSON.stringify(res.metrics));
  assert.equal(res.metrics.partCount, Object.keys(FULL_CATALOG).length);
  assert.equal(res.metrics.symbolOverlapCount, 0, 'no two symbols may overlap in full-catalog layout');
  assert.equal(res.metrics.nonOrthogonalCount, 0);
  assert.ok(ms < 4000, `largest layout too slow: ${ms}ms`);
});

test('export title block escapes XML and SVG validator catches scripts and external refs', () => {
  assert.equal(escapeXml('<a&"b\'>'), '&lt;a&amp;&quot;b&apos;&gt;');
  const frame = buildFrameAndTitleBlock(0, 0, 900, 600, {
    project: 'Lab <1> & "Mirror"',
    date: '2026-12-29',
    sheet: '1 / 1',
    parts: 9,
    wires: 19,
    nets: 10,
    foldRails: true,
  });
  assert.ok(frame.includes('Lab &lt;1&gt; &amp; &quot;Mirror&quot;'));
  assert.ok(frame.includes('2026-12-29'));
  assert.ok(frame.includes('Sheet: 1 / 1'));
  const cleanSvg = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">${frame}</svg>`;
  assert.deepEqual(validateExportSvg(cleanSvg), []);
  assert.ok(validateExportSvg('<svg><script>alert(1)</script></svg>').length > 0);
  assert.ok(validateExportSvg('<svg><image href="http://evil/x"/></svg>').length > 0);
  assert.ok(validateExportSvg('<svg><g onclick="x()"/></svg>').length > 0);
  assert.ok(validateExportSvg('<svg><foreignObject/></svg>').length > 0);
});

test('real breadboard lessons include seated legs and plug-only nets matching independent calculation', () => {
  for (const fx of LESSON_FIXTURES) {
    const proj = JSON.parse(fs.readFileSync(path.join(ROOT, `examples/${fx.name}/project.json`), 'utf8'));
    const boardIds = new Set(fx.boards);
    const expected = independentNets(proj.scene, fx.plugs, boardIds);
    for (const foldRails of [false, true]) {
      const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails, boardIds, plugs: fx.plugs });
      const actual = res.nets
        .map(n => ({ pins: [...n.pins].sort(), plugOnly: !!n.plugOnly }))
        .sort((a, b) => a.pins.join(',').localeCompare(b.pins.join(',')));
      assert.deepEqual(actual, expected, `${fx.name} (foldRails=${foldRails}): displayed netlist mismatch`);
      assert.equal(res.metrics.symbolOverlapCount, 0, `${fx.name} (foldRails=${foldRails}): symbol overlap`);
      assert.equal(res.metrics.wireOverlapCount, 0, `${fx.name} (foldRails=${foldRails}): collinear wire overlap`);
      assert.equal(res.metrics.nonOrthogonalCount, 0, `${fx.name} (foldRails=${foldRails}): non-orthogonal wire`);
    }
    if (fx.name === 'first-light') {
      const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails: false, boardIds, plugs: fx.plugs });
      const n1 = res.nets.find(n => n.pins.includes('board.18'));
      const n2 = res.nets.find(n => n.pins.includes('r.2'));
      const gnd = res.nets.find(n => n.pins.includes('board.GND'));
      assert.ok(n1?.pins.includes('r.1'), 'first-light: r.1 must join board.18');
      assert.ok(n2?.pins.includes('light.A'), 'first-light: r.2 must join light.A');
      assert.equal(n2?.plugOnly, true, 'first-light: r.2 <-> light.A is plug-only');
      assert.deepEqual(n2?.wireIndices, [], 'first-light: plug-only net has no jumper wire index');
      assert.ok(gnd?.pins.includes('light.K'), 'first-light: light.K must join board.GND');
    }
    if (fx.name === 'door-lock') {
      const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails: false, boardIds, plugs: fx.plugs });
      const gnds = res.nets.filter(n => n.kind === 'gnd');
      assert.equal(gnds.length, 1, 'door-lock: board.GND and board.GND2 must join into one GND net');
      assert.ok(gnds[0].pins.includes('bolt.GND') && gnds[0].pins.includes('board.GND') && gnds[0].pins.includes('board.GND2'));
    }
    if (fx.name === 'parking-sensor') {
      const res = layoutAndRoute(proj.scene, FULL_CATALOG, { foldRails: false, boardIds, plugs: fx.plugs });
      const allPins = new Set(res.nets.flatMap(n => n.pins));
      // Unconnected seated legs on the Nano must remain unconnected.
      assert.equal(allPins.has('board.D13'), false, 'parking-sensor: unused seated leg D13 must stay unconnected');
      assert.equal(allPins.has('board.A0'), false, 'parking-sensor: unused seated leg A0 must stay unconnected');
      // Nano GND and GND2 share the GND net because other wires/parts connect to strips c12 and g14.
      const gnd = res.nets.find(n => n.pins.includes('board.GND'));
      assert.ok(gnd?.pins.includes('board.GND2'), 'parking-sensor: Nano GND and GND2 must join');
      // RESET and RESET2 are the same internal pin seated alone on strips c13/g13 -> stays unconnected.
      assert.equal(allPins.has('board.RESET'), false, 'parking-sensor: isolated RESET/RESET2 must stay unconnected');
      assert.equal(allPins.has('board.RESET2'), false, 'parking-sensor: isolated RESET/RESET2 must stay unconnected');
    }
  }
});

test('isolated seated legs sharing no strip with another pin stay unconnected', () => {
  const scene = {
    parts: [
      { id: 'bb', kind: 'breadboard', props: {} },
      { id: 'r', kind: 'resistor', props: { ohms: 220 } },
      { id: 'sw', kind: 'button', props: {} },
    ],
    wires: [],
  };
  const plugs = [
    { a: 'r.1', b: 'bb.c2' },
    { a: 'r.2', b: 'bb.c6' },
    // Same-lead pins 1 and 1b of a button sitting alone share no other component pin.
    { a: 'sw.1', b: 'bb.f10' },
    { a: 'sw.1b', b: 'bb.i10' },
  ];
  const { nets } = extractNets(scene, plugs, new Set(['bb']), stripHole);
  assert.deepEqual(nets, [], 'isolated seated legs must produce no displayed nets');
});

test('intra-part pin aliases match solver definitions and keep separate grounds/rails distinct', () => {
  // Every declared alias and target must exist in catalog.json.
  for (const [kind, table] of Object.entries(PIN_ALIASES)) {
    const pins = new Set(FULL_CATALOG[kind].pins);
    for (const [alias, target] of Object.entries(table)) {
      assert.ok(pins.has(alias), `${kind}: unknown alias pin ${alias}`);
      assert.ok(pins.has(target), `${kind}: unknown target pin ${target}`);
    }
  }

  const checkJoined = (parts, wires, a, b, label) => {
    const { nets } = extractNets({ parts, wires }, [], new Set(), stripHole);
    const na = nets.find(n => n.pins.includes(a));
    assert.ok(na?.pins.includes(b), `${label}: expected ${a} and ${b} in one net, got ${JSON.stringify(nets.map(n => ({ label: n.label, pins: n.pins })))}`);
    return nets;
  };
  const checkSeparate = (parts, wires, a, b, label) => {
    const { nets } = extractNets({ parts, wires }, [], new Set(), stripHole);
    const na = nets.find(n => n.pins.includes(a));
    assert.equal(na?.pins.includes(b) || false, false, `${label}: expected ${a} and ${b} to stay separate`);
    return nets;
  };

  // ESP32: GND == GND2, separate from VIN/3V3, and two ESP32 boards keep separate grounds.
  const twoEsp = [
    { id: 'u1', kind: 'esp32' }, { id: 'u2', kind: 'esp32' },
    { id: 'r1', kind: 'resistor' }, { id: 'd1', kind: 'led' }, { id: 'r2', kind: 'resistor' },
  ];
  const espNets = checkJoined(twoEsp, [
    { a: 'u1.GND', b: 'r1.1' }, { a: 'u1.GND2', b: 'd1.K' },
    { a: 'u2.GND', b: 'r2.1' }, { a: 'u1.VIN', b: 'r1.2' }, { a: 'u1.3V3', b: 'd1.A' },
  ], 'u1.GND', 'u1.GND2', 'esp32 GND');
  assert.deepEqual(espNets.filter(n => n.kind === 'gnd').map(n => n.label).sort(), ['GND_1', 'GND_2']);
  assert.equal(espNets.find(n => n.pins.includes('u1.VIN'))?.pins.includes('u1.3V3'), false);

  // ESP32-S3: GND..GND4 and 3V3/3V3_2; 5V stays separate.
  const s3Parts = [{ id: 's3', kind: 'esp32s3' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }, { id: 'r3', kind: 'resistor' }, { id: 'r4', kind: 'resistor' }, { id: 'r5', kind: 'resistor' }];
  const s3Wires = [
    { a: 's3.GND', b: 'r1.1' }, { a: 's3.GND2', b: 'r2.1' }, { a: 's3.GND3', b: 'r3.1' }, { a: 's3.GND4', b: 'r4.1' },
    { a: 's3.3V3', b: 'r1.2' }, { a: 's3.3V3_2', b: 'r2.2' }, { a: 's3.5V', b: 'r5.1' },
  ];
  const s3Nets = checkJoined(s3Parts, s3Wires, 's3.GND', 's3.GND4', 'esp32s3 GND');
  assert.equal(s3Nets.filter(n => n.kind === 'gnd').length, 1);
  assert.ok(s3Nets.find(n => n.pins.includes('s3.3V3'))?.pins.includes('s3.3V3_2'));
  assert.equal(s3Nets.find(n => n.pins.includes('s3.3V3'))?.pins.includes('s3.5V'), false);

  // Uno: GND..GND3, IOREF==5V, SDA==A4, SCL==A5; 3V3 separate from 5V.
  const unoParts = [{ id: 'u', kind: 'uno' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }, { id: 'r3', kind: 'resistor' }, { id: 'd', kind: 'led' }];
  const unoWires = [
    { a: 'u.GND', b: 'r1.1' }, { a: 'u.GND3', b: 'r2.1' },
    { a: 'u.5V', b: 'r1.2' }, { a: 'u.IOREF', b: 'r2.2' },
    { a: 'u.SDA', b: 'r3.1' }, { a: 'u.A4', b: 'd.A' },
    { a: 'u.SCL', b: 'r3.2' }, { a: 'u.A5', b: 'd.K' },
    { a: 'u.3V3', b: 'u.VIN' },
  ];
  const unoNets = checkJoined(unoParts, unoWires, 'u.GND', 'u.GND3', 'uno GND');
  assert.ok(unoNets.find(n => n.pins.includes('u.5V'))?.pins.includes('u.IOREF'));
  assert.ok(unoNets.find(n => n.pins.includes('u.SDA'))?.pins.includes('u.A4'));
  assert.ok(unoNets.find(n => n.pins.includes('u.SCL'))?.pins.includes('u.A5'));
  assert.equal(unoNets.find(n => n.pins.includes('u.5V'))?.pins.includes('u.3V3'), false);

  // Mega: GND..GND5, 5V/5V2/5V3/IOREF, SDA==D20, SCL==D21; 5V2 alone classifies as +5V power.
  const megaParts = [{ id: 'm', kind: 'mega' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }, { id: 'r3', kind: 'resistor' }];
  const megaNets = checkJoined(megaParts, [
    { a: 'm.GND', b: 'r1.1' }, { a: 'm.GND5', b: 'r2.1' },
    { a: 'm.5V', b: 'r1.2' }, { a: 'm.5V2', b: 'r2.2' }, { a: 'm.5V3', b: 'r3.1' }, { a: 'm.IOREF', b: 'r3.2' },
    { a: 'm.SDA', b: 'm.D20' }, { a: 'm.SCL', b: 'm.D21' },
  ], 'm.GND', 'm.GND5', 'mega GND');
  assert.ok(megaNets.find(n => n.pins.includes('m.5V'))?.pins.includes('m.5V3'));
  assert.ok(megaNets.find(n => n.pins.includes('m.5V'))?.pins.includes('m.IOREF'));
  assert.equal(pinRole('5V2'), 'pwr');
  assert.equal(extractNets({ parts: [{ id: 'm', kind: 'mega' }, { id: 'r', kind: 'resistor' }], wires: [{ a: 'm.5V2', b: 'r.1' }] }).nets[0].label, '+5V');

  // Nano & Pro Mini: GND==GND2, RESET==RESET2, RESET != GND.
  for (const kind of ['nano', 'promini']) {
    const parts = [{ id: 'b', kind }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }];
    const wires = [{ a: 'b.GND', b: 'r1.1' }, { a: 'b.GND2', b: 'r2.1' }, { a: 'b.RESET', b: 'r1.2' }, { a: 'b.RESET2', b: 'r2.2' }];
    checkJoined(parts, wires, 'b.GND', 'b.GND2', `${kind} GND`);
    checkJoined(parts, wires, 'b.RESET', 'b.RESET2', `${kind} RESET`);
    checkSeparate(parts, wires, 'b.GND', 'b.RESET', `${kind} GND vs RESET`);
  }

  // NodeMCU: GND..GND4, 3V3..3V3_3; EN != RST; RSV1 != RSV2.
  const nmParts = [{ id: 'n', kind: 'nodemcu' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }, { id: 'r3', kind: 'resistor' }];
  const nmWires = [
    { a: 'n.GND', b: 'r1.1' }, { a: 'n.GND4', b: 'r2.1' },
    { a: 'n.3V3', b: 'r1.2' }, { a: 'n.3V3_3', b: 'r2.2' },
    { a: 'n.EN', b: 'r3.1' }, { a: 'n.RST', b: 'r3.2' },
  ];
  checkJoined(nmParts, nmWires, 'n.GND', 'n.GND4', 'nodemcu GND');
  checkJoined(nmParts, nmWires, 'n.3V3', 'n.3V3_3', 'nodemcu 3V3');
  checkSeparate(nmParts, nmWires, 'n.EN', 'n.RST', 'nodemcu EN vs RST');

  // ESP32-C3 and D1 mini: separate grounds on two boards stay separate.
  for (const kind of ['esp32c3', 'd1mini']) {
    const nets = checkSeparate([{ id: 'a', kind }, { id: 'b', kind }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }],
      [{ a: 'a.GND', b: 'r1.1' }, { a: 'b.GND', b: 'r2.1' }], 'a.GND', 'b.GND', `${kind} separate grounds`);
    assert.deepEqual(nets.filter(n => n.kind === 'gnd').map(n => n.label).sort(), ['GND_1', 'GND_2']);
  }

  // Matrix: V+==V+2, GND==GND2, CS==CS2, CLK==CLK2; DIN != DOUT.
  const mxParts = [{ id: 'mx', kind: 'matrix' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }];
  const mxClean = [
    { a: 'mx.V+', b: 'r1.1' }, { a: 'mx.V+2', b: 'r1.2' },
    { a: 'mx.GND', b: 'mx.GND2' }, { a: 'mx.CS', b: 'mx.CS2' }, { a: 'mx.CLK', b: 'mx.CLK2' },
    { a: 'mx.DIN', b: 'r2.1' }, { a: 'mx.DOUT', b: 'r2.2' },
  ];
  checkJoined(mxParts, mxClean, 'mx.V+', 'mx.V+2', 'matrix V+');
  checkJoined(mxParts, mxClean, 'mx.GND', 'mx.GND2', 'matrix GND');
  checkJoined(mxParts, mxClean, 'mx.CS', 'mx.CS2', 'matrix CS');
  checkJoined(mxParts, mxClean, 'mx.CLK', 'mx.CLK2', 'matrix CLK');
  checkSeparate(mxParts, mxClean, 'mx.DIN', 'mx.DOUT', 'matrix DIN vs DOUT');

  // PCA9685: V+==VT==P0..P15, GND==GT==G0..G15; VCC stays separate from V+.
  const pcaParts = [{ id: 'p', kind: 'pca9685' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }, { id: 'r3', kind: 'resistor' }];
  const pcaWires = [
    { a: 'p.V+', b: 'r1.1' }, { a: 'p.VT', b: 'r2.1' }, { a: 'p.P15', b: 'r3.1' },
    { a: 'p.GND', b: 'r1.2' }, { a: 'p.GT', b: 'r2.2' }, { a: 'p.G15', b: 'r3.2' },
    { a: 'p.VCC', b: 'p.SDA' },
  ];
  checkJoined(pcaParts, pcaWires, 'p.V+', 'p.P15', 'pca9685 V+');
  checkJoined(pcaParts, pcaWires, 'p.V+', 'p.VT', 'pca9685 VT');
  checkJoined(pcaParts, pcaWires, 'p.GND', 'p.G15', 'pca9685 GND');
  checkJoined(pcaParts, pcaWires, 'p.GND', 'p.GT', 'pca9685 GT');
  checkSeparate(pcaParts, pcaWires, 'p.VCC', 'p.V+', 'pca9685 VCC vs V+');

  // Digit: K1 == K2. Button: 1 == 1b, 2 == 2b, 1 != 2.
  checkJoined([{ id: 'dig', kind: 'digit' }, { id: 'r', kind: 'resistor' }], [{ a: 'dig.K1', b: 'r.1' }, { a: 'dig.K2', b: 'r.2' }], 'dig.K1', 'dig.K2', 'digit K1/K2');
  const btnNets = checkJoined([{ id: 'sw', kind: 'button' }, { id: 'r1', kind: 'resistor' }, { id: 'r2', kind: 'resistor' }],
    [{ a: 'sw.1', b: 'r1.1' }, { a: 'sw.1b', b: 'r2.1' }, { a: 'sw.2', b: 'r1.2' }, { a: 'sw.2b', b: 'r2.2' }], 'sw.1', 'sw.1b', 'button 1/1b');
  assert.ok(btnNets.find(n => n.pins.includes('sw.2'))?.pins.includes('sw.2b'));
  assert.equal(btnNets.find(n => n.pins.includes('sw.1'))?.pins.includes('sw.2'), false);
});
