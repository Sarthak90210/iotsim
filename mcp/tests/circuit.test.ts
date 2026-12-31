import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { circuitInput, circuitOutput, circuitDescription, CIRCUIT_LIMITS } from '../circuit.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const realCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'web/catalog.json'), 'utf8'));

// Pure breadboard math mirroring web/parts/breadboard.js and web/bench3d.js.
const HOLE = 2.54;
const BOARD_TOP = 8.5;
const MAT_W = 1240;
const MAT_D = 840;
const LEVEL = 0.05;
const ROWS: Record<string, number> = {
  a: 13.97,
  b: 11.43,
  c: 8.89,
  d: 6.35,
  e: 3.81,
  f: -3.81,
  g: -6.35,
  h: -8.89,
  i: -11.43,
  j: -13.97,
  'l+': 20.6,
  'l-': 23.14,
  'u+': -23.14,
  'u-': -20.6,
};
const RAIL_SLOTS = Array.from({ length: 25 }, (_, i) => i + Math.floor(i / 5));
const railX = (col: number) => (RAIL_SLOTS[col - 1] - 14) * HOLE;
const termX = (col: number) => (col - 15.5) * HOLE;
const isRail = (row: string) => row.length > 1;
const holeName = (row: string, col: number) => (isRail(row) ? `${row}.${col}` : `${row}${col}`);

function holeAt(name: string): [number, number] | null {
  const m = String(name ?? '').match(/^(.*?)\.?(\d+)$/);
  if (!m) return null;
  const row = m[1];
  const col = Number(m[2]);
  if (ROWS[row] === undefined || !Number.isInteger(col) || col < 1) return null;
  if (isRail(row)) return col <= 25 ? [railX(col), ROWS[row]] : null;
  return col <= 30 ? [termX(col), ROWS[row]] : null;
}

function nearestHole(x: number, z: number) {
  let best: { d: number; name: string; x: number; z: number } | null = null;
  for (const [row, rz] of Object.entries(ROWS)) {
    if (Math.abs(z - rz) > 6) continue;
    const count = isRail(row) ? 25 : 30;
    for (let c = 1; c <= count; c++) {
      const px = isRail(row) ? railX(c) : termX(c);
      const d = Math.hypot(x - px, z - rz);
      if (!best || d < best.d) best = { d, name: holeName(row, c), x: px, z: rz };
    }
  }
  return best;
}

const WIRES: Record<string, string> = {
  black: '#1d2022',
  brown: '#7a4a2b',
  red: '#c4281f',
  orange: '#ee7a1a',
  yellow: '#efbf1f',
  green: '#2c9a55',
  blue: '#2a6fd6',
  violet: '#7d4fb8',
  grey: '#8b9398',
  white: '#eceeea',
};
const WIRE_COLORS = ['yellow', 'green', 'blue', 'orange', 'violet', 'white', 'brown', 'grey'].map((c) => WIRES[c]);
const isLoose = (ref: string) => ref[0] === '@';
const split = (ref: string): [string, string] => {
  const i = ref.indexOf('.');
  return [ref.slice(0, i), ref.slice(i + 1)];
};
const strip = (hole: string) => {
  const m = hole.match(/^(.*?)\.?(\d+)$/);
  if (!m) return hole;
  const row = m[1];
  const col = m[2];
  return 'abcde'.includes(row) ? `L${col}` : 'fghij'.includes(row) ? `R${col}` : row;
};

type PinDef = { name: string; at: [number, number, number] };
type PartLayout = { board?: boolean; legs?: boolean; pins: PinDef[]; hull: number[][] };

function layoutForKind(kind: string): PartLayout {
  if (kind === 'breadboard') {
    return { board: true, legs: false, pins: [], hull: [[82, BOARD_TOP, 54, 0, BOARD_TOP / 2, 0]] };
  }
  if (kind === 'led') {
    return {
      legs: true,
      pins: [
        { name: 'A', at: [-1.27, 0.5, 0] },
        { name: 'K', at: [1.27, 0.5, 0] },
      ],
      hull: [[6, 11, 6, 0, 5.5, 0]],
    };
  }
  if (kind === 'resistor') {
    return {
      legs: true,
      pins: [
        { name: '1', at: [-5.08, 0.5, 0] },
        { name: '2', at: [5.08, 0.5, 0] },
      ],
      hull: [[11, 3, 3, 0, 1.8, 0]],
    };
  }
  if (kind === 'esp32') {
    const names = realCatalog.esp32.pins as string[];
    const pins: PinDef[] = names.map((name, i) => {
      const left = i < 15;
      const j = left ? i : i - 15;
      return {
        name,
        at: [left ? -12.7 : 12.7, 3, (j - 7) * 2.54],
      };
    });
    return { legs: true, pins, hull: [[28, 5, 52, 0, 3.5, 0]] };
  }
  if (kind === 'supply') {
    return {
      legs: false,
      pins: [
        { name: '+', at: [-10, 10, 10] },
        { name: '-', at: [10, 10, 10] },
      ],
      hull: [[60, 40, 80, 0, 20, 0]],
    };
  }
  if (kind === 'router') {
    return { legs: false, pins: [], hull: [[120, 28, 85, 0, 14, 0]] };
  }
  if (kind === 'uno') {
    return {
      legs: false,
      pins: (realCatalog.uno.pins as string[]).map((name, i) => ({ name, at: [i * 2.54, 10, 0] })),
      hull: [[53.4, 12, 68.6, 0, 6, 0]],
    };
  }
  return {
    legs: false,
    pins: (realCatalog[kind]?.pins || []).map((name: string, i: number) => ({ name, at: [i * 2.54, 2, 0] })),
    hull: [[20, 10, 20, 0, 5, 0]],
  };
}

// Register lightweight ESM hooks so we can import the real web/agent-circuit.js inside Node.
const stubModules: Record<string, string> = {
  'virtual:three': `
    export class Vector3 {
      constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    }
    export class Group {
      constructor() { this.children = []; this.userData = {}; }
      traverse(fn) { fn(this); for (const c of this.children) c.traverse?.(fn); }
    }
  `,
  'virtual:bench3d': `
    export const WIRES = ${JSON.stringify(WIRES)};
    export const isLoose = ref => ref[0] === '@';
    export const split = ref => { const i = ref.indexOf('.'); return [ref.slice(0, i), ref.slice(i + 1)]; };
    export const strip = hole => { const [, row, col] = hole.match(/^(.*?)\\.?(\\d+)$/); return 'abcde'.includes(row) ? 'L' + col : 'fghij'.includes(row) ? 'R' + col : row; };
  `,
  'virtual:parts': `
    const HOLE = ${HOLE};
    const ROWS = ${JSON.stringify(ROWS)};
    const RAIL_SLOTS = Array.from({ length: 25 }, (_, i) => i + Math.floor(i / 5));
    const railX = col => (RAIL_SLOTS[col - 1] - 14) * HOLE;
    const termX = col => (col - 15.5) * HOLE;
    const isRail = row => row.length > 1;
    const nameOf = (row, c) => (isRail(row) ? row + '.' + c : row + c);
    export const BOARD_TOP = ${BOARD_TOP};
    export const CATALOG = ${JSON.stringify(realCatalog)};
    export const KINDS = CATALOG;
    export const propsOf = spec => ({ ...Object.fromEntries(Object.entries(CATALOG[spec.kind].params).map(([k, p]) => [k, p.default])), ...spec.props });
    export function holeAt(name) {
      const m = String(name ?? '').match(/^(.*?)\\.?(\\d+)$/);
      if (!m) return null;
      const row = m[1], col = +m[2];
      if (ROWS[row] === undefined || !Number.isInteger(col) || col < 1) return null;
      if (isRail(row)) return col <= 25 ? [railX(col), ROWS[row]] : null;
      return col <= 30 ? [termX(col), ROWS[row]] : null;
    }
    export function nearestHole(x, z) {
      let best = null;
      for (const [row, rz] of Object.entries(ROWS)) {
        if (Math.abs(z - rz) > 6) continue;
        const count = isRail(row) ? 25 : 30;
        for (let c = 1; c <= count; c++) {
          const px = isRail(row) ? railX(c) : termX(c), d = Math.hypot(x - px, z - rz);
          if (!best || d < best.d) best = { d, name: nameOf(row, c), x: px, z: rz };
        }
      }
      return best;
    }
    export const make = (kind) => globalThis.__testLayoutForKind(kind);
  `,
  'virtual:stage': `
    export const MAT_W = ${MAT_W};
    export const MAT_D = ${MAT_D};
  `,
};

(globalThis as any).__testLayoutForKind = layoutForKind;

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/web/agent-circuit.js')) {
      if (specifier === 'three') return { url: 'virtual:three', shortCircuit: true };
      if (specifier === './bench3d.js') return { url: 'virtual:bench3d', shortCircuit: true };
      if (specifier === './parts/index.js') return { url: 'virtual:parts', shortCircuit: true };
      if (specifier === './stage.js') return { url: 'virtual:stage', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url in stubModules) {
      return { format: 'module', source: stubModules[url], shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

let cachedEditCircuit: ((ctx: any, input: any, preview?: boolean) => Promise<any>) | null = null;
async function editCircuit(ctx: any, input: any, preview = false) {
  if (!cachedEditCircuit) {
    const mod = await import('../../web/agent-circuit.js');
    cachedEditCircuit = mod.editCircuit;
  }
  return cachedEditCircuit(ctx, input, preview);
}

// Mirror Bench3D's routing/fit/color/travel + app.js's single-entry undo/redo history.
function createFakeHarness(initialScene: { parts: any[]; wires: any[] } = { parts: [], wires: [] }) {
  const past: string[] = [];
  const future: string[] = [];
  let current = JSON.stringify({ parts: initialScene.parts, wires: initialScene.wires });
  let restoring = false;
  let changeCalls = 0;

  const data: any = { scene: structuredClone(initialScene), code: {} };

  const buildGroup = (pose: any) => {
    const r = pose.r || 0;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const y = pose.y || 0;
    const q = pose.q || [0, Math.sin(r / 2), 0, Math.cos(r / 2)];
    return {
      position: { x: pose.x, y, z: pose.z },
      quaternion: { x: q[0], y: q[1], z: q[2], w: q[3] },
      localToWorld: (v: { x: number; y: number; z: number }) => ({
        x: pose.x + v.x * c + v.z * s,
        y: y + v.y,
        z: pose.z - v.x * s + v.z * c,
      }),
      worldToLocal: (v: { x: number; y: number; z: number }) => {
        const dx = v.x - pose.x;
        const dz = v.z - pose.z;
        return { x: dx * c - dz * s, y: v.y - y, z: dx * s + dz * c };
      },
    };
  };

  const bench: any = {
    scene: structuredClone(initialScene),
    parts: new Map<string, any>(),
    controls: { target: { x: 0, z: 0 } },
    drag: null,
    rebuildParts() {
      this.parts.clear();
      for (const spec of this.scene.parts) {
        const layout = layoutForKind(spec.kind);
        const plugged = spec.pose?.in && this.scene.parts.some((p: any) => p.id === spec.pose.in && p.kind === 'breadboard')
          ? spec.pose.in
          : null;
        this.parts.set(spec.id, {
          spec,
          board: !!layout.board,
          legs: !!layout.legs,
          pins: layout.pins.map((p) => ({ name: p.name, at: [...p.at] })),
          hull: layout.hull.map((h) => [...h]),
          plugged: layout.legs ? plugged : null,
          group: buildGroup(spec.pose),
        });
      }
    },
    colorOf(ref: string) {
      const key = (r: string) => {
        const [id, n] = split(r);
        return this.parts.get(id)?.board ? `${id}.${strip(n)}` : r;
      };
      const seen = new Set<string>();
      const queue = [key(ref)];
      const joins = [
        ...this.scene.wires.map((w: any) => [key(w.a), key(w.b), w.color] as const),
        ...this.plugs().map((p: any) => [key(p.a), key(p.b), null] as const),
      ];
      while (queue.length) {
        const at = queue.shift()!;
        if (seen.has(at)) continue;
        seen.add(at);
        for (const [a, b, color] of joins) {
          if (a === at || b === at) {
            if (color) return color;
            queue.push(a === at ? b : a);
          }
        }
      }
      return null;
    },
    wiresOf(ref: string) {
      const key = (r: string) => {
        const [id, n] = split(r);
        return this.parts.get(id)?.board ? `${id}.${strip(n)}` : r;
      };
      const seen = new Set<string>();
      const queue = [key(ref)];
      const out = new Set<any>();
      const plugs = this.plugs();
      while (queue.length) {
        const at = queue.shift()!;
        if (seen.has(at)) continue;
        seen.add(at);
        for (const w of this.scene.wires) {
          const a = key(w.a);
          const b = key(w.b);
          if (a === at || b === at) {
            out.add(w);
            queue.push(a, b);
          }
        }
        for (const p of plugs) {
          const a = key(p.a);
          const b = key(p.b);
          if (a === at || b === at) queue.push(a, b);
        }
      }
      return out;
    },
    plugs() {
      const out: Array<{ a: string; b: string }> = [];
      for (const p of this.parts.values()) {
        const b = p.plugged && this.parts.get(p.plugged);
        if (!b) continue;
        for (const pin of p.pins) {
          const worldPt = p.group.localToWorld({ x: pin.at[0], y: pin.at[1], z: pin.at[2] });
          const localPt = b.group.worldToLocal(worldPt);
          const h = nearestHole(localPt.x, localPt.z);
          if (h && h.d < 1) out.push({ a: `${p.spec.id}.${pin.name}`, b: `${b.spec.id}.${h.name}` });
        }
      }
      return out;
    },
    free(ref: string) {
      const source = this.parts.get(split(ref)[0]);
      if (!source?.plugged && !source?.board) return ref;
      const plugs = this.plugs();
      const into = plugs.find((p: any) => p.a === ref)?.b ?? ref;
      const [id, hole] = split(into);
      const b = this.parts.get(id);
      if (!b?.board) return ref;
      const taken = new Set([...plugs.map((p: any) => p.b), ...this.scene.wires.flatMap((w: any) => [w.a, w.b])]);
      if (!taken.has(into)) return into;
      const from = holeAt(hole);
      if (!from) return ref;
      let best: { n: string; d: number } | null = null;
      for (let c = 1; c <= 30; c++) {
        for (const row of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'l+.', 'l-.', 'u+.', 'u-.']) {
          const n = row + c;
          if (strip(n) !== strip(hole) || taken.has(`${id}.${n}`)) continue;
          const at = holeAt(n);
          if (!at) continue;
          const d = Math.hypot(at[0] - from[0], at[1] - from[1]);
          if (!best || d < best.d) best = { n, d };
        }
      }
      return best ? `${id}.${best.n}` : ref;
    },
    nextWire(...ends: string[]) {
      const names = ends.map((p) => split(p)[1]);
      const any = (r: RegExp) => names.some((n) => r.test(n));
      if (any(/^GND|^-$|^[ul]-/)) return WIRES.black;
      if (any(/^V\+$|^VIN$|^3V3(?:_\d)?$|^5V$|^\+$|^[ul]\+/)) return WIRES.red;
      const same = ends.map((e) => this.colorOf(e)).find(Boolean);
      if (same) return same;
      const used = (c: string) => this.scene.wires.filter((w: any) => w.color === c).length;
      return WIRE_COLORS.reduce((a, c) => (used(c) < used(a) ? c : a));
    },
    findFit(p: any, x: number, z: number, r: number, turnable = true) {
      if (!p.legs) return null;
      const tiltOf = (q: { x: number; y: number; z: number; w: number }) =>
        Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (q.x * q.x + q.z * q.z))));
      for (const b of this.parts.values()) {
        if (!b.board || b === p || tiltOf(b.group.quaternion) >= LEVEL) continue;
        for (const extra of turnable ? [0, 1, 3, 2] : [0]) {
          const a = r + (extra * Math.PI) / 2;
          const c = Math.cos(a);
          const s = Math.sin(a);
          const spots = p.pins.map((pin: PinDef) => [x + pin.at[0] * c + pin.at[2] * s, z - pin.at[0] * s + pin.at[2] * c]);
          const local = spots.map(([u, v]: number[]) => {
            const l = b.group.worldToLocal({ x: u, y: 0, z: v });
            return [l.x, l.z];
          });
          const first = nearestHole(local[0][0], local[0][1]);
          if (!first || first.d > 4) continue;
          const dx = first.x - local[0][0];
          const dz = first.z - local[0][1];
          if (local.every(([u, v]: number[]) => { const h = nearestHole(u + dx, v + dz); return h && h.d < 0.75; })) {
            const to = b.group.localToWorld({ x: first.x, y: 0, z: first.z });
            return { x: x + to.x - spots[0][0], z: z + to.z - spots[0][1], y: b.group.position.y + BOARD_TOP, r: a, board: b.spec.id };
          }
        }
      }
      return null;
    },
    changed() {
      changeCalls++;
      data.scene = { parts: this.scene.parts, wires: this.scene.wires, plugs: this.plugs() };
      const s = JSON.stringify({ parts: data.scene.parts, wires: data.scene.wires });
      if (s === current) return;
      if (!restoring) {
        past.push(current);
        future.length = 0;
      }
      current = s;
    },
    // Mirrors Bench3D.travel() including copying schematic.
    travel(scene: any) {
      const near = (a = 0, b = 0) => Math.abs(a - b) < 0.05;
      const close = (a = 0, b = 0) => Math.abs(a - b) < 0.01;
      const was = new Map<string, any>(this.scene.parts.map((s: any) => [s.id, s]));
      const wires = new Map<string, any>(this.scene.wires.map((w: any) => [`${w.a} ${w.b} ${w.color}`, w]));
      const model = (a: any, b: any) =>
        a.kind === b.kind && JSON.stringify(a.props || {}) === JSON.stringify(b.props || {}) && a.pose.in === b.pose.in;
      const place = (a: any, b: any) =>
        near(a.x, b.x) &&
        near(a.y, b.y) &&
        near(a.z, b.z) &&
        close(a.r, b.r) &&
        (a.q || b.q ? [0, 1, 2, 3].every((k) => close(a.q?.[k], b.q?.[k])) : true);
      this.scene = {
        parts: scene.parts.map((s: any) => {
          const o = was.get(s.id);
          if (!o || !model(o, s)) return s;
          if (s.name) o.name = s.name;
          else delete o.name;
          if (s.schematic !== undefined) o.schematic = structuredClone(s.schematic);
          else delete o.schematic;
          if (!place(o.pose, s.pose)) o.pose = s.pose;
          return o;
        }),
        wires: scene.wires.map((w: any) => wires.get(`${w.a} ${w.b} ${w.color}`) || w),
      };
      this.rebuildParts();
      this.changed();
    },
  };

  bench.rebuildParts();
  data.scene = { parts: bench.scene.parts, wires: bench.scene.wires, plugs: bench.plugs() };

  const undo = () => {
    if (!past.length) return false;
    future.push(current);
    restoring = true;
    bench.travel(JSON.parse(past.pop()!));
    restoring = false;
    return true;
  };
  const redo = () => {
    if (!future.length) return false;
    past.push(current);
    restoring = true;
    bench.travel(JSON.parse(future.pop()!));
    restoring = false;
    return true;
  };

  return {
    ctx: {
      bench,
      get data() {
        return data;
      },
    },
    past,
    future,
    undo,
    redo,
    getChangeCalls: () => changeCalls,
    resetChangeCalls: () => {
      changeCalls = 0;
    },
  };
}

test('schema exports are strict Zod v4 objects with JSON Schema support', () => {
  assert.equal(typeof circuitDescription, 'string');
  assert.ok(circuitDescription.length > 50);

  const valid = circuitInput.parse({
    operations: [
      { op: 'add', id: 'led1', kind: 'led', props: { color: '#2f6bff', vf: 2.8 } },
      { op: 'connect', a: 'esp1.2', b: 'led1.A' },
    ],
  });
  assert.equal(valid.operations.length, 2);

  // Reject extra envelope fields.
  assert.equal(circuitInput.safeParse({ operations: [{ op: 'remove', id: 'led1' }], confirm: true }).success, false);
  assert.equal(circuitInput.safeParse({ operations: [{ op: 'remove', id: 'led1' }], preview: true }).success, false);
  assert.equal(circuitInput.safeParse({ operations: [{ op: 'remove', id: 'led1' }], version: '1' }).success, false);
  assert.equal(circuitInput.safeParse({ operations: [] }).success, false);

  // Reject oversized operation arrays.
  const tooMany = Array.from({ length: CIRCUIT_LIMITS.maxOperations + 1 }, (_, i) => ({
    op: 'remove',
    id: `p${i}`,
  }));
  assert.equal(circuitInput.safeParse({ operations: tooMany }).success, false);

  // Reject unsafe IDs, prototype keys, unknown ops, file/firmware/URL/library fields.
  for (const bad of [
    { op: 'add', id: '__proto__', kind: 'led' },
    { op: 'add', id: 'constructor', kind: 'led' },
    { op: 'add', id: '1bad', kind: 'led' },
    { op: 'add', id: '../etc/passwd', kind: 'led' },
    { op: 'add', id: 'ok1', kind: 'led', firmware: 'x.bin' },
    { op: 'add', id: 'ok1', kind: 'led', url: 'https://example.com' },
    { op: 'add', id: 'ok1', kind: 'led', x: 10 }, // missing z
    { op: 'add', id: 'ok1', kind: 'led', x: 9999, z: 0 },
    { op: 'rotate', id: 'ok1', r: 1, delta: 1 },
    { op: 'rotate', id: 'ok1' },
    { op: 'configure', id: 'ok1', props: {} },
    { op: 'configure', id: 'ok1', props: { constructor: 1 } },
    { op: 'connect', a: '@hole,0,0,0,0,1,0', b: 'esp1.2' },
    { op: 'connect', a: 'esp1.2', b: 'led1.A', color: 'javascript:alert(1)' },
    { op: 'plug', id: 'led1', hole: 'e5' }, // missing board
    { op: 'plug', id: 'led1', board: 'bb1', pin: 'A' }, // pin requires hole
    { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', x: 0, z: 0 },
    { op: 'schematic', id: 'led1', x: 10001, y: 0, rot: 0 },
    { op: 'schematic', id: 'led1', x: 0, y: 0, r: 0 },
    { op: 'schematic', id: 'led1', x: 0, y: 0, rot: 45 },
    { op: 'schematic', id: 'led1', x: 0, y: 0, rot: 360 },
    { op: 'schematic', id: 'led1', x: 0, y: 0, rot: -90 },
    { op: 'schematic', id: 'led1', x: 0, y: 0, rot: 1.571 },
    { op: 'add', id: 'ok1', kind: 'led', schematic: { x: 0, y: 0, r: 0 } },
    { op: 'add', id: 'ok1', kind: 'led', schematic: { x: 0, y: 0, rot: 45 } },
    { op: 'install', library: 'WiFi' },
  ]) {
    assert.equal(circuitInput.safeParse({ operations: [bad] }).success, false, `expected reject: ${JSON.stringify(bad)}`);
  }

  // Output rejects extra fields too.
  const jsonSchema = z.toJSONSchema(circuitInput);
  assert.equal(jsonSchema.type, 'object');
  assert.equal(jsonSchema.additionalProperties, false);
  const outSchema = z.toJSONSchema(circuitOutput);
  assert.equal(outSchema.type, 'object');
  assert.equal(outSchema.additionalProperties, false);
});

test('preview validates completely and never mutates bench or history', async () => {
  const h = createFakeHarness();
  const beforeScene = structuredClone(h.ctx.bench.scene);
  const beforeData = structuredClone(h.ctx.data);

  const ops = [
    { op: 'add', id: 'bb1', kind: 'breadboard', x: 0, z: 0 },
    { op: 'add', id: 'esp1', kind: 'esp32', x: -120, z: 0 },
    { op: 'add', id: 'led1', kind: 'led', name: 'Status LED', props: { color: '#2fd15a', vf: 2.0 } },
    { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A' },
    { op: 'connect', a: 'esp1.2', b: 'led1.A' },
    { op: 'connect', a: 'led1.K', b: 'esp1.GND' },
    { op: 'schematic', id: 'led1', x: 120, y: 40, rot: 90 },
  ];

  const raw = await editCircuit(h.ctx, circuitInput.parse({ operations: ops }), true);
  const res = circuitOutput.parse(raw);
  assert.equal(res.ok, true);
  assert.equal(res.preview, true);
  assert.equal(res.committed, false);
  assert.equal(res.operationsApplied, ops.length);
  assert.equal(res.counts.parts, 3);
  assert.equal(res.counts.wires, 2);
  assert.equal(res.counts.plugs, 2);
  assert.deepEqual(res.scene.wires[0].a, 'esp1.2');
  assert.match(res.scene.wires[0].b, /^bb1\.[a-e]5$/);
  assert.notEqual(res.scene.wires[0].b, 'bb1.e5'); // auto-routed to free hole on L5 strip
  assert.equal(res.scene.wires[1].color, WIRES.black); // GND auto-colored black

  // Original bench, data, and history must be untouched.
  assert.deepEqual(h.ctx.bench.scene, beforeScene);
  assert.deepEqual(h.ctx.data, beforeData);
  assert.equal(h.past.length, 0);
  assert.equal(h.future.length, 0);
  assert.equal(h.getChangeCalls(), 0);
});

test('multi-op transaction commits atomically as one undoable history step', async () => {
  const h = createFakeHarness();
  const initialJson = JSON.stringify(h.ctx.bench.scene);

  const raw = await editCircuit(
    h.ctx,
    circuitInput.parse({
      operations: [
        { op: 'add', id: 'bb1', kind: 'breadboard', x: 0, z: 0 },
        { op: 'add', id: 'esp1', kind: 'esp32', x: -120, z: 0 },
        { op: 'add', id: 'led1', kind: 'led', name: 'Status LED' },
        { op: 'configure', id: 'led1', props: { color: '#2F6BFF', vf: 2.8 } },
        { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A', r: 0 },
        { op: 'connect', a: 'esp1.2', b: 'led1.A' },
        { op: 'connect', a: 'esp1.GND', b: 'led1.K' },
        { op: 'connect', a: 'esp1.3V3', b: 'bb1.u+.1' },
        { op: 'recolor', a: 'esp1.2', b: 'bb1.d5', color: 'violet' },
        { op: 'schematic', id: 'led1', x: 100, y: 200, rot: 270 },
        { op: 'duplicate', id: 'led1', newId: 'led2', name: 'Aux LED', x: 140, z: 20 },
        { op: 'rename', id: 'led2', name: 'Aux LED 2' },
        { op: 'rotate', id: 'led2', delta: Math.PI / 2 },
        { op: 'move', id: 'bb1', x: 20, z: 10 },
      ],
    }),
    false,
  );
  const res = circuitOutput.parse(raw);
  assert.equal(res.preview, false);
  assert.equal(res.committed, true);
  assert.equal(res.counts.parts, 4);
  assert.equal(res.counts.wires, 3);
  assert.equal(res.counts.plugs, 2);
  assert.equal(h.getChangeCalls(), 1);
  assert.equal(h.past.length, 1);
  assert.equal(h.future.length, 0);

  // Verify lowercased hex colors and auto-color rules.
  const led1 = res.scene.parts.find((p) => p.id === 'led1')!;
  assert.equal(led1.props.color, '#2f6bff');
  assert.equal(led1.props.vf, 2.8);
  assert.deepEqual(led1.schematic, { x: 100, y: 200, rot: 270 });
  assert.equal(led1.pose.in, 'bb1');

  const sigWire = res.scene.wires.find((w) => w.a === 'esp1.2')!;
  assert.equal(sigWire.color, WIRES.violet);
  const pwrWire = res.scene.wires.find((w) => w.a === 'esp1.3V3')!;
  assert.equal(pwrWire.color, WIRES.red);

  // Verify breadboard move carried rider led1 rigidly.
  const bb1 = res.scene.parts.find((p) => p.id === 'bb1')!;
  assert.equal(bb1.pose.x, 20);
  assert.equal(bb1.pose.z, 10);
  const led1Plugs = res.scene.plugs.filter((p) => p.a.startsWith('led1.'));
  assert.deepEqual(led1Plugs, [
    { a: 'led1.A', b: 'bb1.e5' },
    { a: 'led1.K', b: 'bb1.e6' },
  ]);

  // Verify returned object is detached plain JSON.
  res.scene.parts[0].id = 'mutated';
  assert.notEqual(h.ctx.bench.scene.parts[0].id, 'mutated');

  // Single undo reverts entire transaction!
  assert.equal(h.undo(), true);
  assert.equal(JSON.stringify(h.ctx.bench.scene), initialJson);
  assert.equal(h.ctx.bench.parts.size, 0);

  // Single redo restores entire transaction!
  assert.equal(h.redo(), true);
  assert.equal(h.ctx.bench.parts.size, 4);
  assert.equal(h.ctx.bench.scene.wires.length, 3);
  assert.equal(h.ctx.bench.plugs().length, 2);
});

test('move/rotate/remove breadboard updates or unplugs riders; disconnect and unplug work', async () => {
  const h = createFakeHarness();
  await editCircuit(
    h.ctx,
    {
      operations: [
        { op: 'add', id: 'bb1', kind: 'breadboard', x: 0, z: 0 },
        { op: 'add', id: 'r1', kind: 'resistor' },
        { op: 'plug', id: 'r1', board: 'bb1', hole: 'c10', pin: '1', r: 0 },
        { op: 'add', id: 'esp1', kind: 'esp32', x: -120, z: 0 },
        { op: 'connect', a: 'esp1.2', b: 'r1.1', color: '#112233' },
      ],
    },
    false,
  );
  h.resetChangeCalls();

  // Rotate breadboard 90 degrees: resistor stays plugged into c10 and c14.
  const rotRes = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'rotate', id: 'bb1', delta: Math.PI / 2 }] }, false),
  );
  assert.deepEqual(
    rotRes.scene.plugs.sort((a, b) => a.a.localeCompare(b.a)),
    [
      { a: 'r1.1', b: 'bb1.c10' },
      { a: 'r1.2', b: 'bb1.c14' },
    ],
  );

  // Disconnect using swapped endpoint order and unplug resistor.
  const wire = rotRes.scene.wires[0];
  const discRes = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'disconnect', a: wire.b, b: wire.a },
          { op: 'unplug', id: 'r1', x: 100, z: 50 },
        ],
      },
      false,
    ),
  );
  assert.equal(discRes.counts.wires, 0);
  assert.equal(discRes.counts.plugs, 0);
  assert.equal(discRes.scene.parts.find((p) => p.id === 'r1')!.pose.in, undefined);
  assert.equal(discRes.scene.parts.find((p) => p.id === 'r1')!.pose.y, undefined);

  // Plug back in and remove breadboard -> rider unplugged with warning.
  const remRes = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'plug', id: 'r1', board: 'bb1', hole: 'b5', pin: '1' },
          { op: 'remove', id: 'bb1' },
        ],
      },
      false,
    ),
  );
  assert.equal(remRes.counts.parts, 2);
  assert.equal(remRes.counts.plugs, 0);
  assert.deepEqual(remRes.results[1].unplugged, ['r1']);
  assert.ok(remRes.warnings.length >= 1);
});

test('moving a plugged part off breadboard unplugs it cleanly; re-seating keeps it plugged', async () => {
  const h = createFakeHarness();
  await editCircuit(
    h.ctx,
    {
      operations: [
        { op: 'add', id: 'bb1', kind: 'breadboard', x: 0, z: 0 },
        { op: 'add', id: 'led1', kind: 'led' },
        { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A', r: 0 },
      ],
    },
    false,
  );

  // Move right onto another hole column -> stays plugged.
  const e10 = holeAt('e10')!;
  const stayRes = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'move', id: 'led1', x: e10[0] + 1.27, z: e10[1] }] }, false),
  );
  assert.equal(stayRes.counts.plugs, 2);
  assert.equal(stayRes.scene.parts.find((p) => p.id === 'led1')!.pose.in, 'bb1');

  // Move far away -> unplugs with warning.
  const offRes = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'move', id: 'led1', x: 200, z: 120 }] }, false),
  );
  assert.equal(offRes.counts.plugs, 0);
  assert.equal(offRes.scene.parts.find((p) => p.id === 'led1')!.pose.in, undefined);
  assert.deepEqual(offRes.results[0].unplugged, ['led1']);
  assert.ok(offRes.warnings.length === 1);
});

test('rejects invalid ops, duplicate/same-strip/full-strip pins, unsupported props, conflicting names, and prototype writes without partial commit', async () => {
  const h = createFakeHarness({
    parts: [
      { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0 } },
      { id: 'esp1', kind: 'esp32', props: {}, pose: { x: -120, z: 0, r: 0 } },
      { id: 'led1', kind: 'led', name: 'Status LED', props: {}, pose: { x: 100, z: 0, r: 0 } },
    ],
    wires: [],
  });
  const before = JSON.stringify(h.ctx.bench.scene);

  const expectFail = async (input: any, pattern: RegExp, preview = false) => {
    await assert.rejects(() => editCircuit(h.ctx, input, preview), pattern);
    assert.equal(JSON.stringify(h.ctx.bench.scene), before);
    assert.equal(h.past.length, 0);
  };

  // Atomic rollback: first op valid, second invalid.
  await expectFail(
    { operations: [{ op: 'add', id: 'r1', kind: 'resistor' }, { op: 'add', id: 'r2', kind: 'nonexistent' }] },
    /unsupported part kind/i,
  );
  // Conflicting id and name (case-insensitive).
  await expectFail({ operations: [{ op: 'add', id: 'led1', kind: 'led' }] }, /conflicts/i);
  await expectFail({ operations: [{ op: 'add', id: 'led2', kind: 'led', name: 'status led' }] }, /conflicts/i);
  await expectFail({ operations: [{ op: 'rename', id: 'esp1', name: 'STATUS LED' }] }, /conflicts/i);
  await expectFail({ operations: [{ op: 'add', id: 'led2', kind: 'led' }, { op: 'rename', id: 'led2', name: 'led1' }] }, /conflicts/i);

  // Unsupported / mistyped / out-of-range / prototype props (direct JSON.parse __proto__).
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { firmware: 'bad' } }] }, /unsupported property/i);
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { vf: '1.8' } }] }, /finite number/i);
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { vf: 99 } }] }, /<= 5/);
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { color: 'red' } }] }, /#rrggbb/i);
  await expectFail(
    { operations: [JSON.parse('{"op":"configure","id":"led1","props":{"__proto__":{"polluted":true}}}')] },
    /unsafe property key/i,
  );
  assert.equal(({} as any).polluted, undefined);
  await expectFail(
    { operations: [JSON.parse('{"op":"add","id":"bad1","kind":"led","props":{"constructor":1}}')] },
    /unsafe property key/i,
  );
  await expectFail({ operations: [{ op: 'add', id: 'u1', kind: 'uno', props: { level: 'Floating' } }] }, /must be one of/i);
  await expectFail({ operations: [{ op: 'add', id: 'esp2', kind: 'esp32', props: { usb: 'yes' } }] }, /boolean/i);

  // Invalid pins, self-connection, duplicate connection, same breadboard strip, loose wire create.
  await expectFail({ operations: [{ op: 'connect', a: 'esp1.999', b: 'led1.A' }] }, /does not exist/i);
  await expectFail({ operations: [{ op: 'connect', a: 'bb1.z99', b: 'led1.A' }] }, /does not exist/i);
  await expectFail({ operations: [{ op: 'connect', a: 'led1.A', b: 'led1.A' }] }, /itself/i);
  await expectFail({ operations: [{ op: 'connect', a: 'bb1.a1', b: 'bb1.b1' }] }, /already connected/i);
  await expectFail({ operations: [{ op: 'connect', a: 'bb1.l+.1', b: 'bb1.l+.5' }] }, /already connected/i);
  await expectFail(
    {
      operations: [
        { op: 'connect', a: 'esp1.2', b: 'led1.A' },
        { op: 'connect', a: 'led1.A', b: 'esp1.2' },
      ],
    },
    /already connected/i,
  );
  await expectFail({ operations: [{ op: 'connect', a: '@hole,0,0,0,0,1,0', b: 'esp1.2' }] }, /not a valid/i);

  // Full breadboard strip rejection (all 5 holes on L5 occupied).
  await expectFail(
    {
      operations: [
        { op: 'connect', a: 'esp1.12', b: 'bb1.a5' },
        { op: 'connect', a: 'esp1.13', b: 'bb1.b5' },
        { op: 'connect', a: 'esp1.14', b: 'bb1.c5' },
        { op: 'connect', a: 'esp1.25', b: 'bb1.d5' },
        { op: 'connect', a: 'esp1.26', b: 'bb1.e5' },
        { op: 'connect', a: 'esp1.27', b: 'bb1.a5' },
      ],
    },
    /full/i,
  );

  // Occupied breadboard hole collision on plug & non-pluggable part rejection.
  await expectFail({ operations: [{ op: 'plug', id: 'esp1', board: 'bb1', hole: 'a1', r: 0 }] }, /does not fit/i);
  await expectFail(
    {
      operations: [
        { op: 'add', id: 'sup1', kind: 'supply' },
        { op: 'plug', id: 'sup1', board: 'bb1', hole: 'e5' },
      ],
    },
    /cannot be plugged/i,
  );
  await expectFail(
    {
      operations: [
        { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A', r: 0 },
        { op: 'add', id: 'led2', kind: 'led' },
        { op: 'plug', id: 'led2', board: 'bb1', hole: 'e5', pin: 'A', r: 0 },
      ],
    },
    /already occupied/i,
  );

  // Preview mode rejects invalid ops too.
  await expectFail({ operations: [{ op: 'connect', a: 'esp1.2', b: 'esp1.2' }] }, /itself/i, true);

  // Active drag blocks commit (preview still allowed).
  h.ctx.bench.drag = { type: 'part' };
  await expectFail({ operations: [{ op: 'add', id: 'r1', kind: 'resistor' }] }, /drag/i, false);
  const prevWhileDrag = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'add', id: 'r1', kind: 'resistor' }] }, true),
  );
  assert.equal(prevWhileDrag.preview, true);
  h.ctx.bench.drag = null;

  // Extra direct validation checks: NaN/Infinity, symbol keys, invalid recolor, bad schematic.
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { vf: Number.NaN } }] }, /finite number/i);
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: { vf: Number.POSITIVE_INFINITY } }] }, /finite number/i);
  const symProps: any = { vf: 2.0 };
  symProps[Symbol('evil')] = 1;
  await expectFail({ operations: [{ op: 'configure', id: 'led1', props: symProps }] }, /symbol/i);
  await expectFail({ operations: [{ op: 'recolor', a: 'esp1.2', b: 'led1.A', color: 'chartreuse' }] }, /not a supported wire color/i);
  await expectFail({ operations: [{ op: 'recolor', a: 'esp1.2', b: 'led1.A', color: 'red' }] }, /no wire connects/i);
  await expectFail({ operations: [{ op: 'schematic', id: 'led1', x: 0, y: 0, rot: 0, extra: 1 }] }, /unexpected field/i);
  await expectFail({ operations: [{ op: 'schematic', id: 'led1', x: 0, y: 0, r: 0 }] }, /unexpected field/i);
  await expectFail({ operations: [{ op: 'schematic', id: 'led1', x: 0, y: 0, rot: 45 }] }, /0, 90, 180, or 270/i);
  await expectFail({ operations: [{ op: 'schematic', id: 'led1', x: 0, y: 0, rot: Math.PI / 2 }] }, /0, 90, 180, or 270/i);
  await expectFail({ operations: [{ op: 'schematic', id: 'led1', x: 0, y: 20000, rot: 0 }] }, /between/i);
  await expectFail({ operations: [{ op: 'rename', id: 'led1', name: '  padded  ' }] }, /whitespace/i);
  await expectFail({ operations: [{ op: 'rename', id: 'led1', name: 'bad\nname' }] }, /control/i);

  // Schematic-only change works and commits/undoes/redoes cleanly via Bench3D.travel().
  const schRes = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'schematic', id: 'led1', x: 50, y: -25, rot: 180 }] }, false),
  );
  assert.deepEqual(schRes.scene.parts.find((p) => p.id === 'led1')!.schematic, { x: 50, y: -25, rot: 180 });
  assert.equal(h.past.length, 1);
  assert.equal(JSON.parse(h.past[0]).parts.find((p: any) => p.id === 'led1').schematic, undefined);
  assert.equal(h.undo(), true);
  assert.equal(h.ctx.bench.scene.parts.find((p: any) => p.id === 'led1').schematic, undefined);
  assert.equal(h.redo(), true);
  assert.deepEqual(h.ctx.bench.scene.parts.find((p: any) => p.id === 'led1').schematic, { x: 50, y: -25, rot: 180 });
});

test('auto-placement avoids overlaps across multiple added parts and handles loose-wire disconnect', async () => {
  const h = createFakeHarness({
    parts: [{ id: 'led1', kind: 'led', props: {}, pose: { x: 0, z: 0, r: 0 } }],
    wires: [{ a: '@hole,10,20,30,0,1000,0', b: 'led1.A', color: '#c4281f' }],
  });
  const res = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'add', id: 'led2', kind: 'led' },
          { op: 'add', id: 'led3', kind: 'led' },
          { op: 'disconnect', a: '@hole,10,20,30,0,1000,0', b: 'led1.A' },
        ],
      },
      false,
    ),
  );
  assert.equal(res.counts.parts, 3);
  assert.equal(res.counts.wires, 0);
  const pos = res.scene.parts.map((p) => `${p.pose.x},${p.pose.z}`);
  assert.equal(new Set(pos).size, 3);
});

test('rotated breadboard plug, board+x/z plug, rename to id, disconnect+reconnect, add-remove-add, and travel rollback', async () => {
  const h = createFakeHarness({
    parts: [
      { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: 10, z: -20, r: 0.4 } },
      { id: 'esp1', kind: 'esp32', props: {}, pose: { x: -120, z: 0, r: 0 } },
    ],
    wires: [],
  });

  // Plug onto a rotated breadboard with r omitted.
  const rotPlug = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'add', id: 'led1', kind: 'led', name: 'Lamp' },
          { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A' },
          { op: 'rename', id: 'led1', name: 'led1' },
          { op: 'connect', a: 'esp1.2', b: 'led1.A', color: 'blue' },
          { op: 'disconnect', a: 'esp1.2', b: 'bb1.d5' },
          { op: 'connect', a: 'esp1.2', b: 'led1.A', color: 'orange' },
          { op: 'add', id: 'tmp1', kind: 'resistor' },
          { op: 'remove', id: 'tmp1' },
          { op: 'add', id: 'tmp1', kind: 'resistor', props: { ohms: 1000 } },
        ],
      },
      false,
    ),
  );
  const led1 = rotPlug.scene.parts.find((p) => p.id === 'led1')!;
  assert.equal(led1.name, undefined); // renaming to id clears explicit name
  assert.equal(led1.pose.in, 'bb1');
  assert.deepEqual(
    rotPlug.scene.plugs.sort((a, b) => a.a.localeCompare(b.a)),
    [
      { a: 'led1.A', b: 'bb1.e5' },
      { a: 'led1.K', b: 'bb1.e6' },
    ],
  );
  assert.equal(rotPlug.scene.wires.length, 1);
  assert.equal(rotPlug.scene.wires[0].color, WIRES.orange);
  assert.equal(rotPlug.scene.parts.find((p) => p.id === 'tmp1')!.props.ohms, 1000);

  // Plug by board + x/z (no hole) onto an unrotated breadboard.
  const e12 = holeAt('e12')!;
  const xyPlug = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'add', id: 'bb2', kind: 'breadboard', x: 180, z: 0 },
          { op: 'add', id: 'led2', kind: 'led' },
          { op: 'plug', id: 'led2', board: 'bb2', x: 180 + e12[0] + 1.27, z: e12[1] },
        ],
      },
      false,
    ),
  );
  assert.equal(xyPlug.scene.parts.find((p) => p.id === 'led2')!.pose.in, 'bb2');

  // Simulate bench.travel throwing mid-commit -> schematic and scene roll back.
  const beforeRollback = JSON.stringify(h.ctx.bench.scene);
  const origTravel = h.ctx.bench.travel.bind(h.ctx.bench);
  let failOnce = true;
  h.ctx.bench.travel = (scene: any) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated travel failure');
    }
    return origTravel(scene);
  };
  await assert.rejects(
    () =>
      editCircuit(
        h.ctx,
        {
          operations: [
            { op: 'schematic', id: 'led1', x: 99, y: 88, rot: 90 },
            { op: 'configure', id: 'tmp1', props: { ohms: 4700 } },
          ],
        },
        false,
      ),
    /simulated travel failure/,
  );
  assert.equal(JSON.stringify(h.ctx.bench.scene), beforeRollback);
});

test('preserves schematic rot and metadata across unrelated edits and schematic layout updates', async () => {
  const initialSchematic = {
    x: 240,
    y: 120,
    rot: 270,
    nets: { A: 'LED_DRIVE' },
    flags: { K: 'gnd' as const },
    folded: { K: true },
  };
  const h = createFakeHarness({
    parts: [
      { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0 } },
      { id: 'led1', kind: 'led', props: {}, pose: { x: 100, z: 0, r: 0 }, schematic: structuredClone(initialSchematic) },
    ],
    wires: [],
  });

  // Unrelated edits (move, rotate, configure, rename, plug) must preserve schematic verbatim.
  const unrelated = circuitOutput.parse(
    await editCircuit(
      h.ctx,
      {
        operations: [
          { op: 'move', id: 'led1', x: 80, z: 20 },
          { op: 'rotate', id: 'led1', delta: Math.PI / 2 },
          { op: 'configure', id: 'led1', props: { vf: 2.1 } },
          { op: 'rename', id: 'led1', name: 'Indicator' },
          { op: 'plug', id: 'led1', board: 'bb1', hole: 'e5', pin: 'A', r: 0 },
        ],
      },
      false,
    ),
  );
  assert.deepEqual(unrelated.scene.parts.find((p) => p.id === 'led1')!.schematic, initialSchematic);

  // Updating schematic layout preserves nets/flags/folded and applies new rot in degrees.
  const updated = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'schematic', id: 'led1', x: 300, y: 180, rot: 90 }] }, false),
  );
  assert.deepEqual(updated.scene.parts.find((p) => p.id === 'led1')!.schematic, {
    x: 300,
    y: 180,
    rot: 90,
    nets: { A: 'LED_DRIVE' },
    flags: { K: 'gnd' },
    folded: { K: true },
  });

  // Single undo restores previous schematic layout and metadata.
  assert.equal(h.undo(), true);
  assert.deepEqual(h.ctx.bench.scene.parts.find((p: any) => p.id === 'led1').schematic, initialSchematic);

  // Unnormalized existing rot (e.g. 360) is normalized without dropping metadata on unrelated edit.
  h.ctx.bench.scene.parts.find((p: any) => p.id === 'led1').schematic = {
    x: 160,
    y: 80,
    rot: 360,
    nets: { A: 'SIG' },
  };
  const norm = circuitOutput.parse(
    await editCircuit(h.ctx, { operations: [{ op: 'rename', id: 'led1', name: 'Status' }] }, true),
  );
  assert.deepEqual(norm.scene.parts.find((p) => p.id === 'led1')!.schematic, {
    x: 160,
    y: 80,
    rot: 0,
    nets: { A: 'SIG' },
  });
});

test('deregister hook cleanly', () => {
  hooks.deregister();
});
