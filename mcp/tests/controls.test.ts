import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { controls } from '../controls.ts';
import { control } from '../../web/agent-controls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/catalog.json'), 'utf8')) as Record<string, unknown>;

const RESERVED_FIELDS = new Set(['project', 'version', 'confirm', 'preview']);

function assertNoReservedKeys(schema: unknown, path = 'root') {
  const json = z.toJSONSchema(schema as z.ZodType, { io: 'input' }) as Record<string, unknown>;
  const walk = (node: unknown, p: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((child, idx) => walk(child, `${p}[${idx}]`));
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      for (const [key, val] of Object.entries(obj.properties as Record<string, unknown>)) {
        assert.equal(RESERVED_FIELDS.has(key), false, `Forbidden reserved field "${key}" found at ${p}`);
        walk(val, `${p}.${key}`);
      }
    }
    if (Array.isArray(obj.oneOf)) obj.oneOf.forEach((child, i) => walk(child, `${p}.oneOf[${i}]`));
    if (Array.isArray(obj.anyOf)) obj.anyOf.forEach((child, i) => walk(child, `${p}.anyOf[${i}]`));
    if (obj.items) walk(obj.items, `${p}.items`);
  };
  walk(json, path);
}

function makeMockCtx(overrides: Record<string, unknown> = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const signalsCalls: Array<string | undefined> = [];
  const showCalls: string[] = [];
  const selectCalls: Array<[string | null, number | undefined]> = [];
  const fitCalls: number[] = [];
  const buildCalls: string[] = [];
  const changedCalls: number[] = [];
  const plotCleared: string[] = [];
  const redrawCalls: number[] = [];
  const travelCalls: Array<{ from: string[]; to: string[] }> = [];
  const schematicCalls: string[] = [];
  const rayCalls: boolean[] = [];
  let schematicNets: Array<Record<string, unknown>> = [
    { id: 'net-1', label: 'SIG', customLabel: false, kind: 'sig', folded: false, pins: ['board1.25', 'servo1.SIG'], wireIndices: [0] },
    { id: 'net-2', label: 'GND', customLabel: false, kind: 'gnd', folded: false, pins: ['board1.GND', 'servo1.GND'], wireIndices: [1] },
  ];

  const room = { daylight: 0.8, lamp: 0.5, version: 1 };
  const camera = { position: { x: 0, y: 200, z: 200, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } } };
  const controlsObj = {
    target: { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } },
    minDistance: 28,
    maxDistance: 1900,
    updated: 0,
    update() { this.updated++; },
  };

  let mode = { running: true, speed: 1 };
  let active: string | null = 'board1';
  let simMs = 1234;
  let rate = 0.98;
  let espNowFrames = 42;
  let rayTracing = false;
  let rayMessage = '';
  let schematicState: Record<string, unknown> = { open: false, zoom: 1, layout: 'auto', path: '/secret/home/file', html: '<script>alert(1)</script>' };

  const data = {
    scene: {
      parts: [
        { id: 'board1', kind: 'esp32', name: 'Main ESP32', props: { tx_dbm: 18, radio_loss_percent: 2 }, pose: { x: 0, z: 0, r: 0 } },
        { id: 'board2', kind: 'esp32', props: {}, pose: { x: 100, z: 0, r: 0 } },
        { id: 'router1', kind: 'router', props: { on: true, ssid: 'lab', password: 'super-secret-password', channel: 6 }, pose: { x: -100, z: -50, r: 0 } },
        { id: 'btn1', kind: 'button', props: {}, pose: { x: 40, z: 0, r: 0 } },
        { id: 'sw1', kind: 'slide', props: {}, pose: { x: 60, z: 0, r: 0 } },
        { id: 'pot1', kind: 'pot', props: {}, pose: { x: 80, z: 0, r: 0 } },
        { id: 'ldr1', kind: 'ldr', props: {}, pose: { x: 0, z: 40, r: 0 } },
        { id: 'tmp1', kind: 'tmp36', props: {}, pose: { x: 20, z: 40, r: 0 } },
        { id: 'dht1', kind: 'dht', props: { humidity: 55 }, pose: { x: 40, z: 40, r: 0 } },
        { id: 'ds1', kind: 'ds18b20', props: {}, pose: { x: 60, z: 40, r: 0 } },
        { id: 'bme1', kind: 'bme280', props: { humidity: 50, hectopascals: 1013 }, pose: { x: 80, z: 40, r: 0 } },
        { id: 'sonar1', kind: 'sonar', props: {}, pose: { x: 0, z: 80, r: 0 } },
        { id: 'pir1', kind: 'pir', props: {}, pose: { x: 20, z: 80, r: 0 } },
        { id: 'mpu1', kind: 'mpu', props: {}, pose: { x: 40, z: 80, r: 0 } },
        { id: 'gas1', kind: 'gas', props: {}, pose: { x: 60, z: 80, r: 0 } },
        { id: 'joy1', kind: 'joystick', props: {}, pose: { x: 80, z: 80, r: 0 } },
        { id: 'pad1', kind: 'keypad', props: {}, pose: { x: -40, z: 80, r: 0 } },
        { id: 'enc1', kind: 'encoder', props: { pulses: 20 }, pose: { x: -80, z: 80, r: 0 } },
        { id: 'servo1', kind: 'servo', props: { travel: 180 }, pose: { x: 120, z: 40, r: 0 } },
        { id: 'fb1', kind: 'fbservo', props: { travel: 270 }, pose: { x: 140, z: 40, r: 0 } },
        { id: 'psu1', kind: 'supply', props: { on: true, volts: 5, amps: 2 }, pose: { x: -120, z: 0, r: 0 } },
        { id: 'uno1', kind: 'uno', props: { usb: true, output: 'D2', level: 'Input' }, pose: { x: -120, z: 60, r: 0 } },
        { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: 0, z: -80, r: 0 } },
        { id: 'tft1', kind: 'tft', props: {}, pose: { x: 160, z: 0, r: 0 } },
        { id: 'lcd1', kind: 'lcd', props: {}, pose: { x: 180, z: 0, r: 0 } },
        { id: 'oled1', kind: 'oled', props: {}, pose: { x: 200, z: 0, r: 0 } },
      ],
      wires: [
        { a: 'board1.25', b: 'servo1.SIG', color: '#efbf1f' },
        { a: 'board1.GND', b: 'servo1.GND', color: '#1d2022' },
      ],
      plugs: [],
    },
    code: {},
    probes: [] as string[],
  };

  const partMap = new Map<string, Record<string, unknown>>();
  for (const spec of data.scene.parts) {
    partMap.set(spec.id, {
      spec,
      board: spec.kind === 'breadboard',
      solids: [{ x: spec.pose.x, z: spec.pose.z, w: 15, d: 10, top: 12, bottom: 0, c: 1, s: 0 }],
    });
  }

  const state: Record<string, Record<string, unknown>> = {
    board1: {
      pins: { '2': 3.3, '25': 1.65, '3V3': 3.3, GND: 0 },
      ma: 45.2,
      usb: 45.2,
      led: 0.7,
      off: false,
      channel: 6,
      ip: '10.0.2.15',
      web: 8081,
    },
    board2: {
      pins: { '2': 0, GND: 0 },
      ma: 12.1,
      off: false,
      channel: 6,
      fault: 'IllegalInstruction in /home/user/sketch.ino',
    },
    router1: { on: true, clients: 1 },
    servo1: { angle: 90, volts: 5, ma: 120, us: 1500, pins: { SIG: 1.5, 'V+': 5, GND: 0 } },
    tft1: { light: 1, v: 3, frame: 'BASE64_HUGE_PIXEL_BLOB'.repeat(50), pins: { 'V+': 3.3 } },
    oled1: { v: 2, px: 'OLED_RAW_PIXELS'.repeat(30), pins: { 'V+': 3.3 } },
    lcd1: { v: 1, light: true, on: true, text: Array.from('Hello Bench!                    ', c => c.charCodeAt(0)), cgram: [1, 2, 3, 4] },
  };

  const logs: Record<string, Array<[string, string]>> = {
    board1: [
      ['boot ok\nvalue: 1\n', ''],
      ['Error at /home/sarthak/project/sketch.ino:4:1\n', 'build'],
      ['note line\n', 'note'],
    ],
    board2: [['second board\n', '']],
  };

  const builds: Record<string, Record<string, unknown>> = {
    board2: { state: 'failed', why: 'Line 4: undeclared foo in /home/sarthak/foo.ino', line: 4 },
  };

  const faults = ['board2 stopped: IllegalInstruction in /home/sarthak/sketch.ino'];
  const warnings = ['servo1: held against its motor, it draws 650 mA.'];
  const frames: Record<string, string> = { tft1: 'CACHED_FRAME' };
  const past = ['{"parts":[],"wires":[]}'];
  const future: string[] = [];

  const scope = {
    channels: [] as Array<{ end: string; events: Array<Record<string, unknown>> }>,
    now: 50000,
    span: 50000,
    held: null as number | null,
    trigger: 'auto',
    spans: { value: '50000' },
    triggers: { value: 'auto' },
    drawCalls: 0,
    has(end: string) { return this.channels.some(c => c.end === end); },
    toggle(end: string) {
      if (this.has(end)) this.channels = this.channels.filter(c => c.end !== end);
      else if (this.channels.length < 6) this.channels.push({ end, events: [] });
      data.probes = this.channels.map(c => c.end);
    },
    freeze(on: boolean) { this.held = on ? this.now : null; },
    draw() { this.drawCalls++; },
  };

  const plot = {
    span: 10000,
    boards: {
      board1: {
        series: [
          { name: 'angle', slot: 0, points: [[100, 10], [200, 45], [300, 90]] },
          { name: 'temp', slot: 1, points: [[150, 22.5], [250, 23.0]] },
        ],
      },
    } as Record<string, { series: Array<{ name: string; slot: number; points: Array<[number, number]> }> }>,
    clear(id: string) {
      plotCleared.push(id);
      delete this.boards[id];
    },
  };

  const bench = {
    parts: partMap,
    selected: null as string | null,
    selectedWire: undefined as number | undefined,
    camera,
    controls: controlsObj,
    gliding: 0,
    stage: {
      getRoom: () => ({ ...room }),
      setRoom(next: Record<string, number>) {
        if (next.daylight !== undefined) room.daylight = next.daylight;
        if (next.lamp !== undefined) room.lamp = next.lamp;
      },
      get rayTracing() { return rayTracing; },
      raySamples: 16,
      get rayMessage() { return rayMessage; },
      async setRayTracing(on: boolean) {
        rayCalls.push(on);
        rayTracing = on;
        rayMessage = on ? '' : '';
        return rayTracing;
      },
    },
    fit(ms = 0) { fitCalls.push(ms); },
    build(spec: { id: string }) { buildCalls.push(spec.id); },
    changed() { changedCalls.push(1); },
    showHalo() {},
    redraw(n = 2) { redrawCalls.push(n); },
    select(id: string | null, wire?: number) {
      this.selected = id;
      this.selectedWire = wire;
      selectCalls.push([id, wire]);
      if (id && data.scene.parts.find(p => p.id === id)?.kind === 'esp32') active = id;
    },
  };

  const schematic = {
    open() { schematicCalls.push('open'); schematicState = { ...schematicState, open: true }; },
    close() { schematicCalls.push('close'); schematicState = { ...schematicState, open: false }; },
    fit() { schematicCalls.push('fit'); schematicState = { ...schematicState, zoom: 1.5 }; },
    layout() { schematicCalls.push('layout'); schematicState = { ...schematicState, layout: 'grid' }; },
    setSnap(v: boolean) { schematicCalls.push(`setSnap:${v}`); schematicState = { ...schematicState, snap: v }; },
    setFoldRails(v: boolean) { schematicCalls.push(`setFoldRails:${v}`); schematicState = { ...schematicState, foldRails: v }; },
    labelNet(endpoint: string, text: string, flag: string) {
      schematicCalls.push(`labelNet:${endpoint}:${text}:${flag}`);
      const net = schematicNets.find(n => (n.pins as string[]).includes(endpoint));
      if (!net) return false;
      net.label = text || 'SIG';
      net.customLabel = Boolean(text);
      if (flag) net.kind = flag;
      return true;
    },
    foldNet(endpoint: string, folded: boolean) {
      schematicCalls.push(`foldNet:${endpoint}:${folded}`);
      const net = schematicNets.find(n => (n.pins as string[]).includes(endpoint));
      if (!net) return false;
      net.folded = folded;
      return true;
    },
    getState() { return { ...schematicState, nets: schematicNets.map(n => ({ ...n })) }; },
  };

  const ctx: Record<string, unknown> = {
    bench,
    catalog: CATALOG,
    holeAt: (h: string) => (/^[a-j]([1-9]|[12]\d|30)$|^[lr][+-]\.\d+$/.test(h) ? [0, 0] : null),
    scope,
    plot,
    overlay: {},
    send(msg: Record<string, unknown>) {
      sent.push(msg);
      if (msg.t === 'mode') {
        if (typeof msg.running === 'boolean') mode = { ...mode, running: msg.running };
        if (typeof msg.speed === 'number') mode = { ...mode, speed: msg.speed };
      }
    },
    signals(name?: string) { signalsCalls.push(name); },
    show(id: string) { showCalls.push(id); active = id; },
    travel(from: string[], to: string[]) {
      travelCalls.push({ from: [...from], to: [...to] });
      const item = from.pop();
      if (item !== undefined) to.push(item);
    },
    past,
    future,
    schematic,
    get data() { return data; },
    get state() { return state; },
    get active() { return active; },
    get mode() { return mode; },
    get logs() { return logs; },
    get frames() { return frames; },
    get builds() { return builds; },
    get faults() { return faults; },
    get warnings() { return warnings; },
    get ms() { return simMs; },
    get rate() { return rate; },
    get espNowFrames() { return espNowFrames; },
    setSimMs(v: number) { simMs = v; },
    setMode(m: { running: boolean; speed: number }) { mode = m; },
    ...overrides,
  };

  return {
    ctx,
    sent,
    signalsCalls,
    showCalls,
    selectCalls,
    fitCalls,
    buildCalls,
    changedCalls,
    plotCleared,
    redrawCalls,
    travelCalls,
    schematicCalls,
    rayCalls,
    scope,
    plot,
    bench,
    data,
    logs,
    room,
    setSimMs(v: number) { simMs = v; },
    setMode(m: { running: boolean; speed: number }) { mode = m; },
  };
}

function makeFakeDom() {
  const elements = new Map<string, Record<string, unknown>>();
  const makeClassList = (initial: string[] = []) => {
    const set = new Set(initial);
    return {
      add: (c: string) => set.add(c),
      remove: (c: string) => set.delete(c),
      contains: (c: string) => set.has(c),
      toggle: (c: string, force?: boolean) => {
        const next = force === undefined ? !set.has(c) : force;
        if (next) set.add(c);
        else set.delete(c);
        return next;
      },
    };
  };

  let signalsOpen = false;
  let signalsPane = 'scope';
  let popoverOpen = false;

  const body = {
    classList: makeClassList(['wide']),
    dispatchEvent(ev: { type?: string; key?: string }) {
      if (ev.type === 'keydown' && ev.key?.toLowerCase() === 'h') {
        this.classList.toggle('bare');
      }
      return true;
    },
  };

  const signalsEl = {
    get hidden() { return !signalsOpen; },
    set hidden(v: boolean) { signalsOpen = !v; },
    querySelector(sel: string) {
      if (sel.includes('aria-selected="true"')) return { dataset: { pane: signalsPane } };
      return null;
    },
  };

  const codeBtn = {
    disabled: false,
    clicked: 0,
    click() {
      this.clicked++;
      body.classList.toggle('wide');
    },
  };

  const wiringDlg = {
    open: false,
    close() { this.open = false; },
  };
  const wireOpenBtn = { click() { wiringDlg.open = true; } };
  const wireDoneBtn = { click() { wiringDlg.open = false; } };

  const libraryDlg = {
    open: false,
    close() { this.open = false; },
  };
  const libraryTrigger = { click() { libraryDlg.open = true; } };

  const roomPop = {
    matches(sel: string) { return sel === ':popover-open' && popoverOpen; },
    showPopover() { popoverOpen = true; },
    hidePopover() { popoverOpen = false; },
  };

  const capsule = { classList: makeClassList([]) };
  const countBtn = { click() { capsule.classList.toggle('shut'); } };
  const soundEl = { checked: true, changes: 0, onchange() { this.changes++; } };
  const raysEl = { checked: false };
  const daylightEl = { value: '0.8', inputs: 0, oninput() { this.inputs++; } };
  const lampEl = { value: '0.5', inputs: 0, oninput() { this.inputs++; } };
  const logEl = { children: [] as unknown[], replaceChildren(...xs: unknown[]) { this.children = xs; } };
  const coresEl = {
    querySelectorAll(sel: string) {
      if (sel !== 'section') return [];
      return [
        {
          querySelector(s: string) {
            if (s === 'h3') return { textContent: 'Core 0' };
            if (s === 'p') return { textContent: 'In loop + 0x10, called from app_main' };
            if (s === 'pre.regs') return { textContent: 'a0  400d1234  a1  3ffb0000\npc  400d5678  ps  00060720' };
            return null;
          },
          querySelectorAll(s: string) {
            if (s === 'pre.code span') return [{ textContent: '400d5678  nop\n' }, { textContent: '400d567a  ret.n\n' }];
            return [];
          },
        },
      ];
    },
    querySelector(sel: string) {
      if (sel === 'p.sum') return { textContent: '12.5 million instructions a second, 240,000 cycles of 240 MHz since the start' };
      return null;
    },
  };

  elements.set('signals', signalsEl);
  elements.set('code', codeBtn);
  elements.set('wiring', wiringDlg);
  elements.set('wire-open', wireOpenBtn);
  elements.set('wire-done', wireDoneBtn);
  elements.set('library', libraryDlg);
  elements.set('room', roomPop);
  elements.set('capsule', capsule);
  elements.set('count', countBtn);
  elements.set('sound', soundEl);
  elements.set('rays', raysEl);
  elements.set('daylight', daylightEl);
  elements.set('lamp', lampEl);
  elements.set('log', logEl);
  elements.set('cores', coresEl);

  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevKE = (globalThis as Record<string, unknown>).KeyboardEvent;
  (globalThis as Record<string, unknown>).document = {
    body,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (sel: string) => (sel === '[aria-controls="library"]' ? libraryTrigger : null),
  };
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).KeyboardEvent = class FakeKeyboardEvent {
    type: string;
    key: string;
    bubbles: boolean;
    cancelable: boolean;
    constructor(type: string, init: { key?: string; bubbles?: boolean; cancelable?: boolean } = {}) {
      this.type = type;
      this.key = init.key ?? '';
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  };

  return {
    signalsEl,
    setSignalsState(open: boolean, pane = 'scope') { signalsOpen = open; signalsPane = pane; },
    body,
    codeBtn,
    wiringDlg,
    libraryDlg,
    roomPop,
    capsule,
    soundEl,
    raysEl,
    daylightEl,
    lampEl,
    restore() {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevKE === undefined) delete (globalThis as Record<string, unknown>).KeyboardEvent;
      else (globalThis as Record<string, unknown>).KeyboardEvent = prevKE;
    },
  };
}

function validateRoundTrip(tool: keyof typeof controls, input: unknown, output: unknown) {
  controls[tool].input.parse(input);
  controls[tool].output.parse(output);
  assert.deepEqual(JSON.parse(JSON.stringify(output)), output);
}

test('controls exports strict Zod v4 schemas without reserved fields', () => {
  assert.deepEqual(Object.keys(controls).sort(), ['control_simulation', 'control_view', 'read_measurements']);
  for (const [name, def] of Object.entries(controls)) {
    assert.equal(def.input instanceof z.ZodObject, true, `${name}.input must be ZodObject`);
    assert.equal(def.output instanceof z.ZodObject, true, `${name}.output must be ZodObject`);
    assert.equal(typeof def.input.extend, 'function');
    assert.equal(typeof def.output.extend, 'function');
    assert.equal(typeof def.description, 'string');
    assert.ok(def.description.length > 20);
    assertNoReservedKeys(def.input, `${name}.input`);
    assertNoReservedKeys(def.output, `${name}.output`);

    // Must be strict (reject unknown top-level keys) and stay strict after host .extend().
    const extended = def.input.extend({ project: z.string(), version: z.string(), confirm: z.boolean().optional(), preview: z.boolean().optional() });
    assert.equal(extended.safeParse({ extra_bad_key: 1, project: 'demo', version: 'v1' }).success, false);

    // JSON Schema generation must succeed cleanly.
    const inJson = z.toJSONSchema(def.input, { io: 'input' }) as Record<string, unknown>;
    const outJson = z.toJSONSchema(def.output) as Record<string, unknown>;
    assert.equal(inJson.additionalProperties, false);
    assert.equal(outJson.additionalProperties, false);
  }

  // read_measurements limit/cursor contract
  const parsedDefault = controls.read_measurements.input.parse({});
  assert.equal(parsedDefault.limit, 25);
  assert.equal(parsedDefault.source, 'summary');
  assert.equal(controls.read_measurements.input.safeParse({ limit: 0 }).success, false);
  assert.equal(controls.read_measurements.input.safeParse({ limit: 101 }).success, false);
  assert.equal(controls.read_measurements.input.safeParse({ limit: 100, cursor: '0' }).success, true);
  assert.equal(controls.read_measurements.input.safeParse({ cursor: '-1' }).success, false);
  assert.equal(controls.read_measurements.input.safeParse({ cursor: 'abc' }).success, false);
  assert.equal(controls.read_measurements.input.safeParse({ preview: true }).success, false);
});

test('control_simulation playback, reset, step, run_for, undo/redo, preview read-only', async () => {
  const m = makeMockCtx();

  // Preview pause does not mutate or send
  const prevPause = await control(m.ctx, 'control_simulation', { action: { type: 'pause' } }, true);
  validateRoundTrip('control_simulation', { action: { type: 'pause' } }, prevPause);
  assert.equal(prevPause.applied, false);
  assert.equal(prevPause.mode.running, false);
  assert.equal(m.sent.length, 0);
  assert.equal((m.ctx.mode as { running: boolean }).running, true);

  // Step while running fails
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'step' } }, false), /paused/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'step' } }, true), /paused/i);

  // Execute pause then step
  const paused = await control(m.ctx, 'control_simulation', { action: { type: 'pause' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'pause' } }, paused);
  assert.equal(paused.applied, true);
  assert.equal(paused.mode.running, false);

  const stepped = await control(m.ctx, 'control_simulation', { action: { type: 'step', board_id: 'board1', count: 3 } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'step', board_id: 'board1', count: 3 } }, stepped);
  assert.equal(stepped.steps_executed, 3);
  assert.deepEqual(m.sent.slice(-3), [
    { t: 'step', id: 'board1' },
    { t: 'step', id: 'board1' },
    { t: 'step', id: 'board1' },
  ]);

  // Speed and run
  const sped = await control(m.ctx, 'control_simulation', { action: { type: 'speed', speed: 0.5 } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'speed', speed: 0.5 } }, sped);
  assert.equal(sped.mode.speed, 0.5);

  const ran = await control(m.ctx, 'control_simulation', { action: { type: 'run', speed: 2 } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'run', speed: 2 } }, ran);
  assert.equal(ran.mode.running, true);
  assert.equal(ran.mode.speed, 2);

  // run_for with sim clock advancing
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let sim = 1000;
  m.setSimMs(sim);
  tickTimer = setInterval(() => {
    sim += 25;
    m.setSimMs(sim);
  }, 5);
  try {
    const rf = await control(m.ctx, 'control_simulation', { action: { type: 'run_for', duration_ms: 40, speed: 2, max_wall_ms: 500 } }, false);
    validateRoundTrip('control_simulation', { action: { type: 'run_for', duration_ms: 40, speed: 2, max_wall_ms: 500 } }, rf);
    assert.equal(rf.completed, true);
    assert.equal(rf.timing_source, 'sim_clock');
    assert.equal(rf.stop_reason, 'completed');
    assert.equal(rf.mode.running, false);
  } finally {
    clearInterval(tickTimer);
  }

  // run_for wall budget exceeded rejected before running
  await assert.rejects(
    () => control(m.ctx, 'control_simulation', { action: { type: 'run_for', duration_ms: 10000, speed: 0.01, max_wall_ms: 500 } }, false),
    /wall time/i,
  );

  // run_for wall_estimate fallback when ctx.ms absent
  const noMs = makeMockCtx({ ms: undefined });
  const rfEst = await control(noMs.ctx, 'control_simulation', { action: { type: 'run_for', duration_ms: 20, speed: 1, max_wall_ms: 200 } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'run_for', duration_ms: 20, speed: 1, max_wall_ms: 200 } }, rfEst);
  assert.equal(rfEst.timing_source, 'wall_estimate');
  assert.equal(rfEst.completed, true);
  assert.ok(Array.isArray(rfEst.notes) && rfEst.notes.length > 0);

  // Reset clears logs & plot and sends reset
  const resetOut = await control(m.ctx, 'control_simulation', { action: { type: 'reset', board_id: 'board1' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'reset', board_id: 'board1' } }, resetOut);
  assert.deepEqual(m.plotCleared, ['board1']);
  assert.deepEqual(m.logs.board1, []);
  assert.deepEqual(m.sent.at(-1), { t: 'reset', id: 'board1' });

  // Undo & redo
  const undoPrev = await control(m.ctx, 'control_simulation', { action: { type: 'undo' } }, true);
  validateRoundTrip('control_simulation', { action: { type: 'undo' } }, undoPrev);
  assert.equal(m.travelCalls.length, 0);

  const undone = await control(m.ctx, 'control_simulation', { action: { type: 'undo' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'undo' } }, undone);
  assert.equal(undone.undo_available, 0);
  assert.equal(undone.redo_available, 1);

  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'undo' } }, false), /nothing to undo/i);

  const redone = await control(m.ctx, 'control_simulation', { action: { type: 'redo' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'redo' } }, redone);
  assert.equal(redone.undo_available, 1);
  assert.equal(redone.redo_available, 0);
});

test('control_simulation typed sensor and actuator inputs & bounds validation', async () => {
  const m = makeMockCtx();

  const cases: Array<[Record<string, unknown>, Record<string, unknown> | null]> = [
    [{ type: 'set_input', part_id: 'btn1', input_type: 'button', pressed: true }, { t: 'touch', id: 'btn1', value: 1 }],
    [{ type: 'set_input', part_id: 'board1', input_type: 'board_button', en: false, boot: true }, { t: 'touch', id: 'board1', value: { EN: false, BOOT: true } }],
    [{ type: 'set_input', part_id: 'sw1', input_type: 'slide', side: 'B' }, { t: 'touch', id: 'sw1', value: 1 }],
    [{ type: 'set_input', part_id: 'pot1', input_type: 'pot', value: 0.75 }, { t: 'touch', id: 'pot1', value: 0.75 }],
    [{ type: 'set_input', part_id: 'ldr1', input_type: 'light', lux: 250 }, { t: 'sense', id: 'ldr1', value: { lux: 250 } }],
    [{ type: 'set_input', part_id: 'ldr1', input_type: 'light', value: 0.5 }, { t: 'touch', id: 'ldr1', value: 0.5 }],
    [{ type: 'set_input', part_id: 'tmp1', input_type: 'temperature', celsius: 42.5 }, { t: 'touch', id: 'tmp1', value: (42.5 + 40) / 165 }],
    [{ type: 'set_input', part_id: 'dht1', input_type: 'temperature', celsius: 20, humidity: 65 }, null],
    [{ type: 'set_input', part_id: 'ds1', input_type: 'temperature', celsius: -55 }, { t: 'touch', id: 'ds1', value: 0 }],
    [{ type: 'set_input', part_id: 'bme1', input_type: 'temperature', celsius: 22.5, humidity: 40, hectopascals: 1005 }, null],
    [{ type: 'set_input', part_id: 'sonar1', input_type: 'distance', cm: 42 }, { t: 'sense', id: 'sonar1', value: { cm: 42 } }],
    [{ type: 'set_input', part_id: 'sonar1', input_type: 'distance', cm: null }, { t: 'sense', id: 'sonar1', value: { cm: null } }],
    [{ type: 'set_input', part_id: 'sonar1', input_type: 'distance', value: 0.3 }, { t: 'touch', id: 'sonar1', value: 0.3 }],
    [{ type: 'set_input', part_id: 'pir1', input_type: 'motion', active: true }, { t: 'touch', id: 'pir1', value: 1 }],
    [{ type: 'set_input', part_id: 'pir1', input_type: 'motion', level: 0.6 }, { t: 'touch', id: 'pir1', value: 0.6 }],
    [{ type: 'set_input', part_id: 'mpu1', input_type: 'imu', pitch: 15, roll: -10, g: [0, 0, 1], dps: [1, -2, 3] }, null],
    [{ type: 'set_input', part_id: 'gas1', input_type: 'gas', ppm: 100 }, null],
    [{ type: 'set_input', part_id: 'joy1', input_type: 'joystick', x: -0.5, y: 0.5, pressed: true }, { t: 'touch', id: 'joy1', value: [-0.5, 0.5, 1] }],
    [{ type: 'set_input', part_id: 'pad1', input_type: 'keypad', key: '#' }, { t: 'touch', id: 'pad1', value: 14 }],
    [{ type: 'set_input', part_id: 'pad1', input_type: 'keypad', key: null }, { t: 'touch', id: 'pad1', value: null }],
    [{ type: 'set_input', part_id: 'enc1', input_type: 'encoder', angle: 90, pressed: true }, { t: 'touch', id: 'enc1', value: [90, 1] }],
    [{ type: 'set_input', part_id: 'servo1', input_type: 'servo', angle: 120 }, { t: 'touch', id: 'servo1', value: 120 }],
    [{ type: 'set_input', part_id: 'fb1', input_type: 'servo', angle: 250 }, { t: 'touch', id: 'fb1', value: 250 }],
    [{ type: 'set_input', part_id: 'servo1', input_type: 'servo', angle: null }, { t: 'touch', id: 'servo1', value: null }],
    [{ type: 'set_input', part_id: 'psu1', input_type: 'supply', on: false, volts: 3.3, amps: 1.5 }, null],
    [{ type: 'set_input', part_id: 'uno1', input_type: 'manual_board', usb: true, output: 'D13', level: 'High' }, null],
  ];

  for (const [action, expectedMsg] of cases) {
    const before = m.sent.length;
    const out = await control(m.ctx, 'control_simulation', { action }, false);
    validateRoundTrip('control_simulation', { action }, out);
    assert.equal(out.applied, true);
    if (expectedMsg) {
      assert.deepEqual(m.sent[before], expectedMsg);
    }
  }

  // Verify gas log conversion (100 ppm on 10..10000 log scale = 1/3)
  const gasMsg = m.sent.find(msg => msg.id === 'gas1');
  assert.ok(gasMsg && Math.abs((gasMsg.value as number) - 1 / 3) < 1e-6);

  // Verify props updates reached bench.build + bench.changed
  assert.ok(m.buildCalls.includes('dht1'));
  assert.ok(m.buildCalls.includes('bme1'));
  assert.ok(m.buildCalls.includes('psu1'));
  assert.ok(m.buildCalls.includes('uno1'));

  // Reject wrong part type, out-of-range travel, wrong temp sensor bounds, missing fields
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'btn1', input_type: 'servo', angle: 90 } }), /not valid for part/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'servo1', input_type: 'servo', angle: 200 } }), /between 0 and 180/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'dht1', input_type: 'temperature', celsius: 100 } }), /between -40 and 80/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'tmp1', input_type: 'temperature', humidity: 50 } }), /does not support humidity/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'dht1', input_type: 'temperature', hectopascals: 1000 } }), /does not support hectopascals/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'uno1', input_type: 'manual_board', output: 'D99' } }), /Invalid output pin/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'mpu1', input_type: 'imu', pitch: 10 } }), /both "pitch" and "roll"/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'set_input', part_id: 'ghost', input_type: 'button', pressed: true } }), /does not exist/i);
});

test('control_simulation serial, debug, probes, and sequences', async () => {
  const m = makeMockCtx();

  // Serial
  const ser = await control(m.ctx, 'control_simulation', { action: { type: 'serial', board_id: 'board1', text: 'AT+RST' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'serial', board_id: 'board1', text: 'AT+RST' } }, ser);
  assert.equal(ser.bytes_sent, 7);
  assert.deepEqual(m.sent.at(-1), { t: 'serial', id: 'board1', text: 'AT+RST\n' });
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'serial', board_id: 'btn1', text: 'x' } }), /not an ESP32/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'serial', text: 'bad\0byte' } }), /NUL/i);

  // Debug watch/unwatch
  const dw = await control(m.ctx, 'control_simulation', { action: { type: 'debug', op: 'watch', board_id: 'board2' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'debug', op: 'watch', board_id: 'board2' } }, dw);
  assert.deepEqual(m.showCalls, ['board2']);
  assert.deepEqual(m.signalsCalls, ['chip']);
  assert.deepEqual(m.sent.at(-1), { t: 'chip', id: 'board2' });

  const du = await control(m.ctx, 'control_simulation', { action: { type: 'debug', op: 'unwatch' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'debug', op: 'unwatch' } }, du);
  assert.deepEqual(m.sent.at(-1), { t: 'chip', id: '' });

  // Probes
  const pAdd = await control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'add', endpoint: 'board1.25' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'probe', op: 'add', endpoint: 'board1.25' } }, pAdd);
  assert.deepEqual(pAdd.probes, ['board1.25']);

  const pCfg = await control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'configure', span_us: 10000, trigger: 'board1.25' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'probe', op: 'configure', span_us: 10000, trigger: 'board1.25' } }, pCfg);
  assert.equal(pCfg.scope_span_us, 10000);
  assert.equal(pCfg.scope_trigger, 'board1.25');

  const pHold = await control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'hold' } }, false);
  validateRoundTrip('control_simulation', { action: { type: 'probe', op: 'hold' } }, pHold);
  assert.equal(pHold.scope_held, true);

  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'add', endpoint: 'bb1.a1' } }), /no probeable pins/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'add', endpoint: 'board1.999' } }), /no pin/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'configure', span_us: 12345 } }), /span_us/i);
  await assert.rejects(
    () => control(m.ctx, 'control_simulation', { action: { type: 'probe', op: 'set', endpoints: ['board1.2', 'board1.4', 'board1.5', 'board1.12', 'board1.13', 'board1.14', 'board1.15'] } }),
    /at most 6/i,
  );

  // Sequence preview uses shadow state (pause -> step -> probe add -> configure trigger)
  const seqInput = {
    action: {
      type: 'sequence',
      steps: [
        { type: 'pause' },
        { type: 'step', board_id: 'board1', count: 2 },
        { type: 'probe', op: 'add', endpoint: 'board1.2' },
        { type: 'probe', op: 'configure', trigger: 'board1.2' },
      ],
    },
  };
  const seqPrev = await control(m.ctx, 'control_simulation', seqInput, true);
  validateRoundTrip('control_simulation', seqInput, seqPrev);
  assert.equal(seqPrev.applied, false);
  assert.equal(seqPrev.sequence?.length, 4);
  assert.equal(m.scope.has('board1.2'), false); // untouched during preview

  // Sequence execution succeeds even when mode echo is lagged
  const lagged = makeMockCtx({
    send(msg: Record<string, unknown>) {
      // Deliberately do NOT update ctx.mode synchronously to mirror real async WebSocket echo.
      lagged.sent.push(msg);
    },
  });
  const seqRun = await control(lagged.ctx, 'control_simulation', seqInput, false);
  validateRoundTrip('control_simulation', seqInput, seqRun);
  assert.equal(seqRun.completed, true);
  assert.equal(seqRun.applied, true);
  assert.deepEqual(lagged.sent.slice(0, 3), [
    { t: 'mode', running: false },
    { t: 'step', id: 'board1' },
    { t: 'step', id: 'board1' },
  ]);

  // Sequence rejects nested sequences and catches partial runtime failure cleanly
  await assert.rejects(
    () => control(m.ctx, 'control_simulation', { action: { type: 'sequence', steps: [{ type: 'sequence', steps: [{ type: 'pause' }] }] } }),
    /nested/i,
  );
  let calls = 0;
  const failCtx = makeMockCtx({
    send() {
      calls++;
      if (calls === 2) throw new Error('boom at /home/secret/file.rs:10 <script>x</script>');
    },
  });
  const partial = await control(failCtx.ctx, 'control_simulation', {
    action: { type: 'sequence', steps: [{ type: 'pause' }, { type: 'serial', board_id: 'board1', text: 'hi' }, { type: 'run' }] },
  }, false);
  validateRoundTrip('control_simulation', {
    action: { type: 'sequence', steps: [{ type: 'pause' }, { type: 'serial', board_id: 'board1', text: 'hi' }, { type: 'run' }] },
  }, partial);
  assert.equal(partial.completed, false);
  assert.equal(partial.applied, true);
  assert.equal(partial.sequence?.length, 2);
  assert.equal(partial.sequence?.[1].applied, false);
  assert.equal(partial.sequence?.[1].error?.includes('/home/secret'), false);
  assert.equal(partial.sequence?.[1].error?.includes('<script>'), false);
});

test('read_measurements covers all sources, pagination, bounds, and redaction', async () => {
  const m = makeMockCtx();
  const dom = makeFakeDom();
  try {
    m.scope.toggle('servo1.SIG');
    m.scope.channels[0].events.push(
      { t: 1000, v: 0 },
      { t: 2000, hz: 50, phases: [[0.075, 3.3], [1, 0]] },
    );

    // summary pagination
    const sum = await control(m.ctx, 'read_measurements', { source: 'summary', limit: 5, cursor: '0' }, true);
    validateRoundTrip('read_measurements', { source: 'summary', limit: 5, cursor: '0' }, sum);
    assert.equal(sum.items.length, 5);
    assert.equal(sum.next_cursor, '5');
    assert.equal(sum.esp_now_total_frames, 42);

    // telemetry omits raw pixel blobs & decodes LCD ASCII
    const tel = await control(m.ctx, 'read_measurements', { source: 'telemetry', part_id: 'tft1', include_pins: true }, false);
    validateRoundTrip('read_measurements', { source: 'telemetry', part_id: 'tft1', include_pins: true }, tel);
    const tftItem = tel.items[0] as Record<string, unknown>;
    assert.equal(tftItem.frame_present, true);
    assert.equal('frame' in (tftItem.readings as Record<string, unknown>), false);

    const lcdTel = await control(m.ctx, 'read_measurements', { source: 'telemetry', part_id: 'lcd1', include_pins: false }, false);
    validateRoundTrip('read_measurements', { source: 'telemetry', part_id: 'lcd1', include_pins: false }, lcdTel);
    assert.equal(((lcdTel.items[0] as Record<string, unknown>).readings as Record<string, unknown>).text, 'Hello Bench!                    ');
    assert.equal('pins' in (lcdTel.items[0] as Record<string, unknown>), false);

    // faults combine runtime + build + warnings and redact host paths
    const flt = await control(m.ctx, 'read_measurements', { source: 'faults', limit: 25 }, false);
    validateRoundTrip('read_measurements', { source: 'faults', limit: 25 }, flt);
    assert.equal(flt.total, 3);
    for (const item of flt.items as Array<{ message: string }>) {
      assert.equal(item.message.includes('/home/'), false);
    }

    // serial pagination & path redaction
    const ser = await control(m.ctx, 'read_measurements', { source: 'serial', board_id: 'board1', limit: 2, cursor: '1' }, false);
    validateRoundTrip('read_measurements', { source: 'serial', board_id: 'board1', limit: 2, cursor: '1' }, ser);
    assert.equal(ser.total, 4);
    assert.equal(ser.items.length, 2);
    assert.equal(ser.next_cursor, '3');
    const buildLine = (ser.items[1] as { text: string }).text;
    assert.equal(buildLine.includes('/home/sarthak'), false);
    assert.equal(buildLine.includes('[path]'), true);

    // plot filtering & pagination
    const plt = await control(m.ctx, 'read_measurements', { source: 'plot', board_id: 'board1', series: 'angle', limit: 2 }, false);
    validateRoundTrip('read_measurements', { source: 'plot', board_id: 'board1', series: 'angle', limit: 2 }, plt);
    assert.equal(plt.total, 3);
    assert.equal(plt.next_cursor, '2');
    assert.equal(plt.plot_series?.length, 2);

    // scope volts + PWM metrics
    const scp = await control(m.ctx, 'read_measurements', { source: 'scope', endpoint: 'servo1.SIG', limit: 10 }, false);
    validateRoundTrip('read_measurements', { source: 'scope', endpoint: 'servo1.SIG', limit: 10 }, scp);
    assert.equal(scp.total, 2);
    const pwmEv = scp.items[1] as { kind: string; duty_percent: number; pulse_us: number };
    assert.equal(pwmEv.kind, 'pwm');
    assert.equal(pwmEv.duty_percent, 7.5);
    assert.equal(pwmEv.pulse_us, 1500);

    // debug from DOM fallback
    const dbgDom = await control(m.ctx, 'read_measurements', { source: 'debug' }, false);
    validateRoundTrip('read_measurements', { source: 'debug' }, dbgDom);
    assert.equal(dbgDom.debug_source, 'dom');
    assert.equal(dbgDom.debug_mips, 12.5);
    assert.equal(dbgDom.debug_cycles, 240000);
    assert.equal((dbgDom.items[0] as { pc: string }).pc, '400d5678');

    // debug from ctx.chip preferred
    const chipCtx = makeMockCtx({
      chip: {
        id: 'board1',
        mips: 24.2,
        cycles: 999999,
        cores: [{ pc: '400d0001', ps: '00060000', in: 'setup', from: 'app_main', waiting: true, a: ['00000001'], code: [['400d0001', 'entry']] }],
      },
    });
    const dbgCtx = await control(chipCtx.ctx, 'read_measurements', { source: 'debug' }, false);
    validateRoundTrip('read_measurements', { source: 'debug' }, dbgCtx);
    assert.equal(dbgCtx.debug_source, 'ctx');
    assert.equal(dbgCtx.debug_mips, 24.2);

    // esp_now never exposes router password
    const radio = await control(m.ctx, 'read_measurements', { source: 'esp_now' }, false);
    validateRoundTrip('read_measurements', { source: 'esp_now' }, radio);
    assert.equal(radio.esp_now_total_frames, 42);
    assert.equal(JSON.stringify(radio).includes('super-secret-password'), false);

    // malformed cursor rejected
    await assert.rejects(() => control(m.ctx, 'read_measurements', { source: 'summary', cursor: 'bad' }), /cursor/i);
  } finally {
    dom.restore();
  }
});

test('control_view camera, room, render, sound, panels, selection, schematic', async () => {
  const m = makeMockCtx();
  const dom = makeFakeDom();
  try {
    // get_state + schematic sanitization
    const st = await control(m.ctx, 'control_view', { action: { type: 'get_state' } }, true);
    validateRoundTrip('control_view', { action: { type: 'get_state' } }, st);
    assert.equal(st.view.schematic_available, true);
    assert.equal('path' in (st.view.schematic_state ?? {}), false);
    assert.equal('html' in (st.view.schematic_state ?? {}), false);
    assert.equal(st.view.schematic_state?.open, false);

    // fit preview vs apply
    const fitPrev = await control(m.ctx, 'control_view', { action: { type: 'fit', duration_ms: 300 } }, true);
    validateRoundTrip('control_view', { action: { type: 'fit', duration_ms: 300 } }, fitPrev);
    assert.equal(fitPrev.applied, false);
    assert.deepEqual(m.fitCalls, []);

    const fitOut = await control(m.ctx, 'control_view', { action: { type: 'fit', duration_ms: 300 } }, false);
    validateRoundTrip('control_view', { action: { type: 'fit', duration_ms: 300 } }, fitOut);
    assert.deepEqual(m.fitCalls, [300]);

    // camera & zoom & focus_part
    const camOut = await control(m.ctx, 'control_view', { action: { type: 'camera', position: [10, 150, 120], target: [5, 0, 5] } }, false);
    validateRoundTrip('control_view', { action: { type: 'camera', position: [10, 150, 120], target: [5, 0, 5] } }, camOut);
    assert.deepEqual(camOut.view.camera?.position, [10, 150, 120]);
    assert.deepEqual(camOut.view.camera?.target, [5, 0, 5]);

    const zoomOut = await control(m.ctx, 'control_view', { action: { type: 'zoom', distance: 100 } }, false);
    validateRoundTrip('control_view', { action: { type: 'zoom', distance: 100 } }, zoomOut);
    assert.ok(Math.abs((zoomOut.view.camera?.distance ?? 0) - 100) < 0.2);

    const focOut = await control(m.ctx, 'control_view', { action: { type: 'focus_part', part_id: 'servo1', select: true } }, false);
    validateRoundTrip('control_view', { action: { type: 'focus_part', part_id: 'servo1', select: true } }, focOut);
    assert.equal(focOut.view.selected_part, 'servo1');
    assert.deepEqual(focOut.view.camera?.target, [120, 6, 40]);

    // room, render, sound
    const roomOut = await control(m.ctx, 'control_view', { action: { type: 'room', daylight: 0.2, lamp: 0.9 } }, false);
    validateRoundTrip('control_view', { action: { type: 'room', daylight: 0.2, lamp: 0.9 } }, roomOut);
    assert.equal(dom.daylightEl.value, '0.2');
    assert.equal(dom.lampEl.value, '0.9');

    const renOut = await control(m.ctx, 'control_view', { action: { type: 'render', ray_tracing: true } }, false);
    validateRoundTrip('control_view', { action: { type: 'render', ray_tracing: true } }, renOut);
    assert.equal(renOut.view.ray_tracing, true);
    assert.equal(dom.raysEl.checked, true);

    const sndOut = await control(m.ctx, 'control_view', { action: { type: 'sound', enabled: false } }, false);
    validateRoundTrip('control_view', { action: { type: 'sound', enabled: false } }, sndOut);
    assert.equal(sndOut.view.sound_enabled, false);
    assert.equal(dom.soundEl.changes, 1);

    // panels
    const sigOut = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'signals', state: 'open', pane: 'plot' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'signals', state: 'open', pane: 'plot' } }, sigOut);
    assert.deepEqual(m.signalsCalls, ['plot']);

    dom.setSignalsState(true, 'plot');
    const sigClose = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'signals', state: 'closed' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'signals', state: 'closed' } }, sigClose);
    assert.equal(m.signalsCalls.length, 2);

    const bareOn = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'bare', state: 'open' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'bare', state: 'open' } }, bareOn);
    assert.equal(bareOn.view.panels.bare, true);

    const codeOff = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'code', state: 'closed' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'code', state: 'closed' } }, codeOff);
    assert.equal(codeOff.view.panels.code_open, false);

    const wireOn = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'wiring', state: 'open' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'wiring', state: 'open' } }, wireOn);
    assert.equal(wireOn.view.panels.wiring_open, true);

    const libOn = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'library', state: 'open' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'library', state: 'open' } }, libOn);
    assert.equal(libOn.view.panels.library_open, true);

    const popOn = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'room_popover', state: 'open' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'room_popover', state: 'open' } }, popOn);
    assert.equal(popOn.view.panels.room_popover_open, true);

    const notesOff = await control(m.ctx, 'control_view', { action: { type: 'panel', panel: 'notes', state: 'closed' } }, false);
    validateRoundTrip('control_view', { action: { type: 'panel', panel: 'notes', state: 'closed' } }, notesOff);
    assert.equal(notesOff.view.panels.notes_open, false);

    // selection & select_board
    const selWire = await control(m.ctx, 'control_view', { action: { type: 'select', wire_index: 1 } }, false);
    validateRoundTrip('control_view', { action: { type: 'select', wire_index: 1 } }, selWire);
    assert.equal(selWire.view.selected_wire, 1);
    await assert.rejects(() => control(m.ctx, 'control_view', { action: { type: 'select', wire_index: 9 } }), /between 0 and 1/i);

    const sb = await control(m.ctx, 'control_view', { action: { type: 'select_board', board_id: 'board2', select: false } }, false);
    validateRoundTrip('control_view', { action: { type: 'select_board', board_id: 'board2', select: false } }, sb);
    assert.equal(sb.view.active_board, 'board2');
    await assert.rejects(() => control(m.ctx, 'control_view', { action: { type: 'select_board', board_id: 'btn1' } }), /not an ESP32/i);

    // schematic open/fit/layout/close/get_state + preview safety
    const schPrev = await control(m.ctx, 'control_view', { action: { type: 'schematic', op: 'open' } }, true);
    validateRoundTrip('control_view', { action: { type: 'schematic', op: 'open' } }, schPrev);
    assert.equal(schPrev.applied, false);
    assert.deepEqual(m.schematicCalls, []);

    for (const op of ['open', 'fit', 'layout', 'get_state', 'close'] as const) {
      const out = await control(m.ctx, 'control_view', { action: { type: 'schematic', op } }, false);
      validateRoundTrip('control_view', { action: { type: 'schematic', op } }, out);
    }
    assert.deepEqual(m.schematicCalls, ['open', 'fit', 'layout', 'close']);

    // missing schematic fails cleanly
    const noSch = makeMockCtx({ schematic: undefined });
    await assert.rejects(() => control(noSch.ctx, 'control_view', { action: { type: 'schematic', op: 'open' } }), /not available/i);
  } finally {
    dom.restore();
  }
});

test('security guards reject unknown tools, extra keys, prototype keys, paths, and non-object args', async () => {
  const m = makeMockCtx();

  await assert.rejects(() => control(m.ctx, 'raw_ws', {}), /Unknown tool/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'pause' }, ws: { t: 'clear' } }), /Unexpected property/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', JSON.parse('{"action":{"type":"pause"},"__proto__":{"polluted":true}}')), /Forbidden property/i);
  await assert.rejects(() => control(m.ctx, 'control_simulation', { action: { type: 'build', path: '/etc/passwd' } }), /Unsupported simulation action/i);
  await assert.rejects(() => control(m.ctx, 'control_view', { action: { type: 'camera', position: [0, 0, 0] } }), /between 1 and 2000/i);
  await assert.rejects(() => control(m.ctx, 'control_view', { action: { type: 'camera', position: 'bad' } }), /3-number array/i);
  await assert.rejects(() => control(m.ctx, 'read_measurements', null), /must be an object/i);
  await assert.rejects(() => control(m.ctx, 'read_measurements', { source: 'summary', part_id: '../evil' }), /Invalid part_id/i);
  await assert.rejects(() => control(null, 'control_simulation', { action: { type: 'pause' } }), /unavailable/i);
});

test('ESP8266 firmware boards expose their own radio, serial and CPU only while enabled', async () => {
  const target = 'node1';
  const item = { id:target, kind:'nodemcu', props:{firmware:true} };
  const m = makeMockCtx({
    data: {scene:{parts:[item,{id:'other',kind:'d1mini',props:{firmware:true}}],wires:[]}},
    active: target,
    state:{node1:{channel:1,mac:'18:FE:34:01:02:03',received:7,rssi:-45}},
    chip:{id:target,cores:[{pc:'40201002',a:['40000000']}],cycles:80000,mips:5.8},
  });
  const radioArgs = {source:'esp_now',board_id:target};
  const radio = await control(m.ctx,'read_measurements',radioArgs,false);
  validateRoundTrip('read_measurements',radioArgs,radio);
  assert.equal(radio.items.length,1);
  assert.equal(radio.items[0].kind,'nodemcu');
  assert.equal(radio.items[0].received,7);
  assert.equal(radio.items[0].rssi,-45);
  assert.equal(radio.items[0].mac,'18:FE:34:01:02:03');
  const dbg = await control(m.ctx,'read_measurements',{source:'debug',board_id:target},false);
  assert.equal(dbg.debug_board_id,target);
  assert.equal(dbg.debug_cycles,80000);
  const mismatch = await control(m.ctx,'read_measurements',{source:'debug',board_id:'other'},false);
  assert.equal(mismatch.available,false);
  const serial = {action:{type:'serial',board_id:target,text:'X'}};
  await control(m.ctx,'control_simulation',serial,false);
  assert.equal(m.sent.at(-1)?.id,target);
  item.props.firmware=false;
  await assert.rejects(()=>control(m.ctx,'control_simulation',serial,false),/firmware-enabled/);
});

test('board_button uses only the physical inputs of the selected firmware board', async () => {
  for (const kind of ['uno','nano','nodemcu','d1mini']) {
    const part = {id:'main', kind, props:{firmware:true}};
    const m = makeMockCtx({data:{scene:{parts:[part],wires:[]}}});
    const action = {type:'set_input', part_id:'main', input_type:'board_button', reset:true};
    const payload = {action};
    const out = await control(m.ctx,'control_simulation',payload,false);
    validateRoundTrip('control_simulation',payload,out);
    const pin = ['uno','nano'].includes(kind) ? 'RESET' : 'RST';
    assert.deepEqual(m.sent.at(-1),{t:'touch',id:'main',value:{[pin]:true}});
    const press = (extra:object) => control(m.ctx,'control_simulation',{action:{...action,...extra}},false);
    await assert.rejects(() => press({boot:true}),/Unexpected property/i);
    if(kind==='nodemcu') {
      await press({reset:false,flash:true});
      assert.deepEqual(m.sent.at(-1)?.value,{RST:false,FLASH:true});
    } else await assert.rejects(() => press({flash:true}),/Unexpected property/i);
    part.props.firmware=false;
    await assert.rejects(() => press({reset:false}),/Enable board firmware/i);
  }
});

test('the laptop pings, opens pages and publishes, and the network can be read', async () => {
  const events: Record<string, Array<Record<string, unknown>>> = { pc: [{ k: 'ping', to: 'sensor.local', ip: '10.0.2.100', sent: 4, got: 0, end: true, at: 5 }] };
  const parts = [
    { id: 'pc', kind: 'laptop', props: {} },
    { id: 'net', kind: 'router', props: { ssid: 'home', password: 'super-secret-password' } },
    { id: 'node', kind: 'nodemcu', props: { firmware: true } },
  ];
  const state: Record<string, Record<string, unknown>> = {
    pc: { joined: true, wifi: 'Joined home', ip: '10.0.2.200', rssi: -40, mqtt: ['door'], proxy: 40123 },
    net: { on: true, ip: '10.0.2.2', clients: 1, devices: [{ id: 'node', what: 'ESP8266', name: 'sensor', ip: '10.0.2.100', mac: '18:FE:34:00:00:01', rssi: -51 }] },
    node: { powered: true },
  };
  const erased: string[] = [];
  const m = makeMockCtx({ data: { scene: { parts, wires: [] } }, state, network: { events, words: (e: Record<string, unknown>) => `${e.k} ${e.topic ?? e.to ?? e.url}` }, eraseFlash: (id: string) => erased.push(id) });
  const send = m.ctx.send as (msg: Record<string, unknown>) => void;
  let answer = (msg: Record<string, unknown>): Array<Record<string, unknown>> => [];
  m.ctx.send = (msg: Record<string, unknown>) => { send(msg); if (msg.t === 'lan') setTimeout(() => events.pc.push(...answer(msg)), 20); };
  const act = async (action: Record<string, unknown>, preview = false) => {
    const out = await control(m.ctx, 'control_simulation', { action }, preview);
    validateRoundTrip('control_simulation', { action }, out);
    return out;
  };

  // an older answer from the same host is not taken for the new one
  answer = msg => [{ k: 'ping', to: msg.to, ip: '10.0.2.100', seq: 1, ms: 3 }, { k: 'ping', to: msg.to, ip: '10.0.2.100', seq: 2, ms: 5 }, { k: 'ping', to: msg.to, ip: '10.0.2.100', sent: 4, got: 2, end: true }];
  const ping = await act({ type: 'laptop', op: 'ping', part_id: 'pc', host: 'sensor.local' });
  assert.deepEqual(ping.ping, { ip: '10.0.2.100', sent: 4, received: 2, average_ms: 4 });

  answer = msg => [{ k: 'page', request: 'another', url: msg.url, status: 500, text: 'no', bytes: 2 }, { k: 'page', request: msg.request, url: msg.url, status: 200, type: 'text/html', text: 'x'.repeat(20000), bytes: 20000 }];
  const page = await act({ type: 'laptop', op: 'open_page', part_id: 'pc', url: 'http://sensor.local/set?on=1' });
  assert.deepEqual([page.page.status, page.page.truncated, page.page.text.length], [200, true, 16000]);
  answer = msg => [{ k: 'page', request: msg.request, url: msg.url, error: 'Nobody is called nobody.' }];
  await assert.rejects(() => act({ type: 'laptop', op: 'open_page', part_id: 'pc', url: 'http://nobody/' }), /Nobody is called nobody/);

  await act({ type: 'laptop', op: 'publish', part_id: 'pc', topic: 'lamp/set', message: 'on', retain: true });
  assert.deepEqual(m.sent.at(-1), { t: 'lan', id: 'pc', request: (m.sent.at(-1) as Record<string, unknown>).request, do: 'publish', topic: 'lamp/set', text: 'on', retain: true });
  const count = m.sent.length;
  await act({ type: 'laptop', op: 'publish', part_id: 'pc', topic: 'a', message: '' }, true);
  await act({ type: 'erase_flash', board_id: 'node' }, true);
  assert.deepEqual([m.sent.length, erased.length], [count, 0]);
  await act({ type: 'erase_flash', board_id: 'node' });
  assert.deepEqual(erased, ['node']);

  for (const [bad, why] of [
    [{ type: 'laptop', op: 'ping', part_id: 'node', host: 'x' }, /not a laptop/],
    [{ type: 'laptop', op: 'open_page', part_id: 'pc', url: 'file:///etc/passwd' }, /http/],
    [{ type: 'laptop', op: 'open_page', part_id: 'pc', url: 'http://a/', body: 'x' }, /POST/],
    [{ type: 'laptop', op: 'publish', part_id: 'pc', topic: 'a/#' }, /topic/],
    [{ type: 'laptop', op: 'ping', part_id: 'pc', host: 'x', url: 'http://a/' }, /Unexpected property/],
  ] as Array<[Record<string, unknown>, RegExp]>) await assert.rejects(() => control(m.ctx, 'control_simulation', { action: bad }, false), why);

  const read = { source: 'network' };
  const net = await control(m.ctx, 'read_measurements', read, false);
  validateRoundTrip('read_measurements', read, net);
  assert.equal(JSON.stringify(net).includes('super-secret-password'), false);
  assert.equal(JSON.stringify(net).includes('40123'), false);
  assert.deepEqual(net.items.slice(0, 3).map((i: Record<string, unknown>) => [i.record, i.id, i.ip]), [['router', 'net', '10.0.2.2'], ['device', 'node', '10.0.2.100'], ['laptop', 'pc', '10.0.2.200']]);
  assert.equal(net.items[3].record, 'event');

  state.pc.joined = false;
  await assert.rejects(() => act({ type: 'laptop', op: 'ping', part_id: 'pc', host: 'x' }), /not on a network/);
});

test('P6 course parts, generic catalog controls, plot/serial controls, schematic semantic API, and ESP32 erase', async () => {
  const parts = [
    { id: 'mini', kind: 'promini', props: { firmware: false, usb: true, output: 'D2', level: 'Input' }, pose: { x: 0, z: 0, r: 0 } },
    { id: 'soil1', kind: 'soil', props: {}, pose: { x: 20, z: 0, r: 0 } },
    { id: 'wl1', kind: 'waterlevel', props: {}, pose: { x: 40, z: 0, r: 0 } },
    { id: 'flame1', kind: 'flame', props: {}, pose: { x: 60, z: 0, r: 0 } },
    { id: 'snd1', kind: 'sound', props: {}, pose: { x: 80, z: 0, r: 0 } },
    { id: 'hall1', kind: 'hall', props: {}, pose: { x: 100, z: 0, r: 0 } },
    { id: 'tilt1', kind: 'tilt', props: {}, pose: { x: 120, z: 0, r: 0 } },
    { id: 'tp1', kind: 'touchpad', props: {}, pose: { x: 140, z: 0, r: 0 } },
    { id: 'rem1', kind: 'remote', props: {}, pose: { x: 160, z: 0, r: 0 } },
    { id: 'lc1', kind: 'loadcell', props: {}, pose: { x: 180, z: 0, r: 0 } },
    { id: 'rfid1', kind: 'rfid', props: {}, pose: { x: 200, z: 0, r: 0 } },
    { id: 'dmm1', kind: 'meter', props: { mode: 'V' }, pose: { x: 220, z: 0, r: 0 } },
    { id: 'esp1', kind: 'esp32', props: {}, pose: { x: 0, z: 40, r: 0 } },
    { id: 'uno1', kind: 'uno', props: { firmware: false }, pose: { x: 40, z: 40, r: 0 } },
    { id: 'bb1', kind: 'breadboard', props: {}, pose: { x: 80, z: 40, r: 0 } },
  ];
  const state: Record<string, Record<string, unknown>> = {
    soil1: { moisture: 60, volts: 1.9, lit: true, powered: true, pins: { GND: 0, 'V+': 5, AO: 1.9 } },
    wl1: { depth_mm: 20, volts: 2.1, lit: true, powered: true },
    lc1: { grams: 2500, value: 0.5, lit: true },
    rem1: { sending: true, keys: ['PLAY'] },
    dmm1: { mode: 'Ohm', text: '220', unit: 'ohm', beep: false },
    esp1: { pins: { '25': 1.5, GND: 0 } },
  };
  const flashObj = { kind: 'esp32', layout: 'nvs-v1', sectors: { '36864': Buffer.alloc(64, 0xaa).toString('base64') } };
  const data = { scene: { parts, wires: [{ a: 'esp1.25', b: 'soil1.AO', color: '#efbf1f' }], plugs: [] }, code: {}, probes: [], flash: { esp1: flashObj } };
  const erased: string[] = [];
  const m = makeMockCtx({
    data,
    state,
    active: 'esp1',
    eraseFlash: (id: string) => { erased.push(id); delete (data.flash as Record<string, unknown>)[id]; },
  });
  const dom = makeFakeDom();
  try {
    // Replace schematic nets to match this scene.
    const sch = m.ctx.schematic as Record<string, any>;
    const schCalls = m.schematicCalls;
    sch.labelNet = (ep: string, text: string, flag: string) => {
      schCalls.push(`label:${ep}:${text}:${flag}`);
      return ep === 'esp1.25' || ep === 'bb1.a1';
    };
    sch.foldNet = (ep: string, folded: boolean) => {
      schCalls.push(`fold:${ep}:${folded}`);
      return ep === 'esp1.25';
    };
    const act = async (action: Record<string, unknown>, preview = false) => {
      const out = await control(m.ctx, 'control_simulation', { action }, preview);
      validateRoundTrip('control_simulation', { action }, out);
      return out;
    };

    // soil & waterlevel typed inputs + bounds
    const soilRes = await act({ type: 'set_input', part_id: 'soil1', input_type: 'soil', percent: 60 });
    assert.equal(soilRes.applied_value, 0.6);
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'soil1', value: 0.6 });
    assert.equal(soilRes.measured?.moisture, 60);
    assert.deepEqual(soilRes.limits, { min: 0, max: 100, unit: '%' });
    await assert.rejects(() => act({ type: 'set_input', part_id: 'soil1', input_type: 'soil', percent: 150 }), /100/);

    const wlRes = await act({ type: 'set_input', part_id: 'wl1', input_type: 'waterlevel', depth_mm: 20 });
    assert.equal(wlRes.applied_value, 0.5);
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'wl1', value: 0.5 });
    await assert.rejects(() => act({ type: 'set_input', part_id: 'wl1', input_type: 'waterlevel', depth_mm: 45 }), /40/);

    // Generic catalog-driven control (normal, reversed, unit rejection)
    await act({ type: 'set_input', part_id: 'flame1', input_type: 'control', physical: 75, unit: '%' });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'flame1', value: 0.75 });
    await act({ type: 'set_input', part_id: 'snd1', input_type: 'control', physical: 70, unit: 'dB' });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'snd1', value: 0.5 });
    // hall has reversed min: 40, max: 0 mm
    const hallNear = await act({ type: 'set_input', part_id: 'hall1', input_type: 'control', physical: 10, unit: 'mm' });
    assert.equal(hallNear.applied_value, 0.75);
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'hall1', value: 0.75 });
    await act({ type: 'set_input', part_id: 'lc1', input_type: 'control', physical: 2500, unit: 'g' });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'lc1', value: 0.5 });
    await assert.rejects(() => act({ type: 'set_input', part_id: 'lc1', input_type: 'control', physical: 2.5, unit: 'kg' }), /Bad unit/i);

    // tilt, touchpad, remote, rfid, meter
    await act({ type: 'set_input', part_id: 'tilt1', input_type: 'tilt', angle: 45 });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'tilt1', value: 0.5 });
    await act({ type: 'set_input', part_id: 'tp1', input_type: 'touchpad', pressed: true });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'tp1', value: 1 });
    await act({ type: 'set_input', part_id: 'rem1', input_type: 'remote', key: 'PLAY' });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'rem1', value: 5 });
    await act({ type: 'set_input', part_id: 'rfid1', input_type: 'rfid', near: true });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'rfid1', value: 1 });
    await act({ type: 'set_input', part_id: 'dmm1', input_type: 'meter', mode: 'Beep' });
    assert.equal(parts.find(p => p.id === 'dmm1')?.props.mode, 'Beep');

    // promini manual board + firmware mode reset + native debug/erase_flash, no esp_now
    await act({ type: 'set_input', part_id: 'mini', input_type: 'manual_board', output: 'D13', level: 'High' });
    assert.equal(parts[0].props.output, 'D13');
    parts[0].props.firmware = true;
    await act({ type: 'set_input', part_id: 'mini', input_type: 'board_button', reset: true });
    assert.deepEqual(m.sent.at(-1), { t: 'touch', id: 'mini', value: { RESET: true } });
    await act({ type: 'pause' });
    await act({ type: 'debug', op: 'step', board_id: 'mini' });
    assert.deepEqual(m.sent.at(-1), { t: 'step', id: 'mini' });
    await act({ type: 'run' });
    await act({ type: 'erase_flash', board_id: 'mini' });
    assert.deepEqual(erased, ['mini']);
    assert.deepEqual(m.plotCleared, ['mini']);
    erased.length = 0;
    m.plotCleared.length = 0;
    await assert.rejects(() => control(m.ctx, 'read_measurements', { source: 'esp_now', board_id: 'mini' }, false), /no Wi-Fi radio/i);

    // uno NC pin is discoverable and probeable from catalog
    await act({ type: 'probe', op: 'add', endpoint: 'uno1.NC' });
    assert.ok(m.scope.has('uno1.NC'));

    // plot span & clear + clear_serial
    const plotCfg = await act({ type: 'plot', op: 'configure', span_ms: 60000 });
    assert.equal(plotCfg.plot_span_ms, 60000);
    assert.equal(m.plot.span, 60000);
    await act({ type: 'plot', op: 'clear', board_id: 'esp1' });
    assert.deepEqual(m.plotCleared, ['esp1']);
    await act({ type: 'clear_serial', board_id: 'esp1' });

    // ESP32 erase_flash works (and rejects silent no-op)
    await act({ type: 'erase_flash', board_id: 'esp1' });
    assert.deepEqual(erased, ['esp1']);
    data.flash.esp1 = flashObj;
    const noopErase = makeMockCtx({ data, state, active: 'esp1', eraseFlash: () => undefined });
    await assert.rejects(() => control(noopErase.ctx, 'control_simulation', { action: { type: 'erase_flash', board_id: 'esp1' } }, false), /not enabled/i);

    // New telemetry fields readable and bounded
    const tel = await control(m.ctx, 'read_measurements', { source: 'telemetry', limit: 25 }, false);
    validateRoundTrip('read_measurements', { source: 'telemetry', limit: 25 }, tel);
    const byId = new Map<string, any>(tel.items.map((i: any) => [i.id, i]));
    assert.equal(byId.get('lc1')?.readings.grams, 2500);
    assert.deepEqual(byId.get('rem1')?.readings.keys, ['PLAY']);
    assert.equal(byId.get('dmm1')?.readings.unit, 'ohm');

    // Schematic semantic API: set_snap, set_fold_rails, label_net, fold_net, invalid endpoint/label/flag
    const viewAct = async (action: Record<string, unknown>, preview = false) => {
      const out = await control(m.ctx, 'control_view', { action }, preview);
      validateRoundTrip('control_view', { action }, out);
      return out;
    };
    const snapPrev = await viewAct({ type: 'schematic', op: 'set_snap', snap: false }, true);
    assert.equal(snapPrev.applied, false);
    await viewAct({ type: 'schematic', op: 'set_snap', snap: false });
    await viewAct({ type: 'schematic', op: 'set_fold_rails', fold_rails: true });
    const lblRes = await viewAct({ type: 'schematic', op: 'label_net', endpoint: 'esp1.25', text: 'SOIL_AO', flag: 'pwr' });
    assert.equal(lblRes.applied, true);
    await viewAct({ type: 'schematic', op: 'label_net', endpoint: 'bb1.a1', text: 'RAIL', flag: '' });
    await viewAct({ type: 'schematic', op: 'fold_net', endpoint: 'esp1.25', folded: true });
    assert.ok(m.schematicCalls.includes('setSnap:false'));
    assert.ok(m.schematicCalls.includes('setFoldRails:true'));
    assert.ok(m.schematicCalls.includes('label:esp1.25:SOIL_AO:pwr'));
    assert.ok(m.schematicCalls.includes('label:bb1.a1:RAIL:'));
    assert.ok(m.schematicCalls.includes('fold:esp1.25:true'));
    await assert.rejects(() => viewAct({ type: 'schematic', op: 'label_net', endpoint: 'esp1.NOPE', text: 'X', flag: '' }), /no pin/i);
    await assert.rejects(() => viewAct({ type: 'schematic', op: 'label_net', endpoint: 'bb1.z99', text: 'X', flag: '' }), /no hole/i);
    await assert.rejects(() => viewAct({ type: 'schematic', op: 'label_net', endpoint: 'esp1.25', text: 'A'.repeat(25), flag: '' }), /24/);
    await assert.rejects(() => viewAct({ type: 'schematic', op: 'label_net', endpoint: 'soil1.AO', text: 'X', flag: '' }), /not on a wired net/i);
  } finally {
    dom.restore();
  }
});
