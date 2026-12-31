import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { circuitInput } from '../circuit.ts';
import { controls } from '../controls.ts';
import { projects } from '../projects.ts';
import { control } from '../../web/agent-controls.js';
import { validateAndCloneProjectData } from '../../web/agent-projects.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/catalog.json'), 'utf8')) as Record<string, Record<string, any>>;

const KNOWN_KEY_KINDS = new Set(['keypad', 'remote']);
const KNOWN_PRESS_KINDS = new Set(['button', 'touchpad', 'rfid']);
const KNOWN_TOGGLE_KINDS = new Set(['slide']);

function sampleValueForParam(def: Record<string, any>): boolean | number | string {
  if (Array.isArray(def.options) && def.options.length > 0) return def.options[0];
  if (typeof def.default === 'boolean') return !def.default;
  if (typeof def.default === 'number') {
    if (typeof def.min === 'number' && typeof def.max === 'number') {
      return Number(((def.min + def.max) / 2).toPrecision(4));
    }
    return def.default;
  }
  if (typeof def.default === 'string') return def.default;
  throw new Error(`Unsupported param definition: ${JSON.stringify(def)}`);
}

function makeParityCtx(parts: Array<Record<string, any>>, state: Record<string, Record<string, any>>) {
  const sent: Array<Record<string, any>> = [];
  const partMap = new Map<string, Record<string, any>>();
  for (const spec of parts) {
    const cat = CATALOG[spec.kind];
    partMap.set(spec.id, {
      spec,
      board: spec.kind === 'breadboard',
      pins: (cat?.pins || []).map((name: string) => ({ name })),
    });
  }
  const bench = {
    parts: partMap,
    selected: null,
    selectedWire: undefined,
    build() {},
    changed() {},
    showHalo() {},
    select() {},
    redraw() {},
  };
  return {
    sent,
    ctx: {
      bench,
      catalog: CATALOG,
      holeAt: (h: string) => (/^[a-j]([1-9]|[12]\d|30)$|^[lr][+-]\.\d+$/.test(h) ? [0, 0] : null),
      data: { scene: { parts, wires: [], plugs: [] }, code: {}, probes: [] },
      state,
      active: null,
      mode: { running: true, speed: 1 },
      logs: {},
      builds: {},
      faults: [],
      warnings: [],
      frames: {},
      past: [],
      future: [],
      send(msg: Record<string, any>) { sent.push(msg); },
    },
  };
}

function stimulusForKind(kind: string, id: string, cat: Record<string, any>): Record<string, any> | null {
  if (kind === 'supply') return { type: 'set_input', part_id: id, input_type: 'supply', volts: 5, on: true };
  if (kind === 'joystick') return { type: 'set_input', part_id: id, input_type: 'joystick', x: 0.5, y: -0.5, pressed: true };
  if (kind === 'encoder') return { type: 'set_input', part_id: id, input_type: 'encoder', angle: 90, pressed: false };
  if (kind === 'servo' || kind === 'fbservo') return { type: 'set_input', part_id: id, input_type: 'servo', angle: 90 };
  if (kind === 'mpu') return { type: 'set_input', part_id: id, input_type: 'imu', pitch: 15, roll: -10 };
  if (kind === 'pir') return { type: 'set_input', part_id: id, input_type: 'motion', active: true };
  if (kind === 'soil') return { type: 'set_input', part_id: id, input_type: 'soil', percent: 55 };
  if (kind === 'waterlevel') return { type: 'set_input', part_id: id, input_type: 'waterlevel', depth_mm: 20 };
  if (kind === 'meter') return { type: 'set_input', part_id: id, input_type: 'meter', mode: 'Ohm' };
  if (KNOWN_KEY_KINDS.has(kind)) return { type: 'set_input', part_id: id, input_type: 'control', key: kind === 'remote' ? 'PLAY' : '5' };
  if (KNOWN_TOGGLE_KINDS.has(kind)) return { type: 'set_input', part_id: id, input_type: 'slide', side: 'B' };
  if (KNOWN_PRESS_KINDS.has(kind)) return { type: 'set_input', part_id: id, input_type: 'control', pressed: true };
  if (kind === 'esp32' || kind === 'esp32s3' || kind === 'esp32c3') return { type: 'set_input', part_id: id, input_type: 'board_button', en: true };
  if (cat?.params?.firmware && cat?.params?.output && cat?.params?.level) {
    return { type: 'set_input', part_id: id, input_type: 'manual_board', usb: true, output: cat.params.output.options[0], level: 'High' };
  }
  if (cat?.control && typeof cat.control.min === 'number' && typeof cat.control.max === 'number') {
    const mid = Number(((cat.control.min + cat.control.max) / 2).toPrecision(4));
    return {
      type: 'set_input',
      part_id: id,
      input_type: 'control',
      physical: mid,
      ...(cat.control.unit ? { unit: cat.control.unit } : {}),
    };
  }
  if (cat?.params?.mode?.options) {
    return { type: 'set_input', part_id: id, input_type: 'control', mode: cat.params.mode.options[0] };
  }
  return null;
}

test('every catalog kind can be placed, wired, configured, stimulated, and read over MCP', async () => {
  const kinds = Object.keys(CATALOG);
  assert.ok(kinds.length >= 64, `Expected full catalog, got ${kinds.length} kinds`);

  const parts: Array<Record<string, any>> = [];
  const state: Record<string, Record<string, any>> = {};
  const knownKinds = new Set(kinds);

  for (const [index, kind] of kinds.entries()) {
    const cat = CATALOG[kind];
    const id = `p${index}_${kind}`;
    const pins: string[] = Array.isArray(cat.pins) ? cat.pins : [];
    const params: Record<string, Record<string, any>> = cat.params || {};

    // 1. Place: add op validates strictly under Zod circuitInput schema.
    const ops: Array<Record<string, any>> = [{ op: 'add', id, kind }];

    // 2. Wire: every catalog pin reference passes strict Zod schemas.
    for (const pin of pins) {
      const ref = `${id}.${pin}`;
      assert.doesNotThrow(
        () => circuitInput.parse({ operations: [{ op: 'connect', a: ref, b: 'bb.a1' }] }),
        `Pin ref "${ref}" failed circuitInput schema for kind "${kind}"`,
      );
    }

    // 3. Configure: every catalog parameter passes strict Zod circuitInput schema.
    const propEntries = Object.entries(params);
    if (propEntries.length > 0) {
      const sampleProps: Record<string, boolean | number | string> = {};
      for (const [k, def] of propEntries) sampleProps[k] = sampleValueForParam(def);
      ops.push({ op: 'configure', id, props: sampleProps });
    }
    assert.doesNotThrow(
      () => circuitInput.parse({ operations: ops }),
      `place/configure failed for catalog kind "${kind}"`,
    );

    const spec = { id, kind, props: (kind === 'esp32' || kind === 'esp32s3' || kind === 'esp32c3') ? {} : (cat.params?.firmware ? { firmware: false } : {}), pose: { x: 0, z: 0, r: 0 } };
    parts.push(spec);
    state[id] = {
      value: 0.5,
      on: true,
      lit: true,
      powered: true,
      frame: 'OMITTED_RAW_FRAME',
      pins: Object.fromEntries(pins.map((p, i) => [p, Number(((i % 5) + 0.25).toFixed(2))])),
    };
  }

  // Validate whole project round-trip containing every catalog kind.
  const projectData = { scene: { parts, wires: [], plugs: [] }, code: {}, probes: [] };
  projects.create_project.input.parse({ name: 'parity_all', data: projectData });
  validateAndCloneProjectData(projectData, { knownKinds });

  const { ctx } = makeParityCtx(parts, state);

  // 4. Read + Pin-set parity across all catalog kinds (summary + telemetry + scope probe).
  const readSum = await control(ctx, 'read_measurements', { source: 'summary', limit: 100 }, false);
  controls.read_measurements.output.parse(readSum);
  assert.equal(readSum.total, kinds.length);

  const readTel = await control(ctx, 'read_measurements', { source: 'telemetry', include_pins: true, limit: 100 }, false);
  controls.read_measurements.output.parse(readTel);
  const telById = new Map<string, any>(readTel.items.map((item: any) => [item.id, item]));

  for (const [index, kind] of kinds.entries()) {
    const id = `p${index}_${kind}`;
    const cat = CATALOG[kind];
    const expectedPins = new Set<string>(cat.pins || []);
    const row = telById.get(id);
    assert.ok(row, `Missing telemetry row for kind "${kind}"`);
    assert.equal('frame' in row.readings, false, `Raw frame leaked for "${kind}"`);
    const actualPins = new Set<string>(Object.keys(row.pins || {}));
    assert.deepEqual(actualPins, expectedPins, `Pin set mismatch for kind "${kind}"`);

    // 5. Stimulate every interactive catalog kind through both Zod schema and control().
    const stim = stimulusForKind(kind, id, cat);
    if (stim) {
      const parsed = controls.control_simulation.input.parse({ action: stim });
      const res = await control(ctx, 'control_simulation', parsed, false);
      controls.control_simulation.output.parse(res);
      assert.equal(res.applied, true, `Stimulus failed for kind "${kind}"`);

      // Reject mismatched unit on physical control inputs.
      if (stim.input_type === 'control' && typeof stim.physical === 'number' && cat.control?.unit) {
        const badUnit = cat.control.unit === '%' ? 'mm' : '%';
        await assert.rejects(
          () => control(ctx, 'control_simulation', { action: { ...stim, unit: badUnit } }, false),
          /Bad unit/i,
          `Mismatched unit should be rejected for kind "${kind}"`,
        );
      }
    }
  }
});
