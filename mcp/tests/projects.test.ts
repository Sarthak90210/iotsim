import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { projects } from '../projects.ts';
import { checkpoint, projectAction, validateAndCloneProjectData } from '../../web/agent-projects.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SAMPLE_INO = 'void setup() { pinMode(2, OUTPUT); }\nvoid loop() { digitalWrite(2, HIGH); }\n';
const SAMPLE_PY = 'from machine import Pin\nled = Pin(2, Pin.OUT)\nled.on()\n';

interface MockModel {
  value: string;
  disposed: boolean;
  getValue: () => string;
  setValue: (next: string) => void;
  dispose: () => void;
}

interface MockOptions {
  project?: string;
  data?: Record<string, any>;
  active?: string | null;
  storedProjects?: Record<string, any>;
  examples?: Record<string, any>;
  builds?: Record<string, any>;
  logs?: Record<string, Array<[string, string]>>;
  mode?: { running: boolean; speed: number };
  faults?: string[];
  past?: string[];
  future?: string[];
  saveResult?: boolean;
  withRenameHook?: boolean;
  renameHookResult?: { ok: boolean; error?: string };
  autoConfirmRenameViaWs?: boolean;
  recoveryDraftOnOpen?: Record<string, any> | null;
  buildOutcome?: { state: 'started' | 'done' | 'failed'; why?: string; line?: number } | null;
  onBuild?: (id: string) => void;
}

function makeModel(initial: string, onChange?: (value: string) => void): MockModel {
  const model: MockModel = {
    value: initial,
    disposed: false,
    getValue() {
      return model.value;
    },
    setValue(next: string) {
      model.value = next;
      onChange?.(next);
    },
    dispose() {
      model.disposed = true;
    },
  };
  return model;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function createMockEnv(opts: MockOptions = {}) {
  let project = opts.project ?? 'alpha';
  let data: Record<string, any> = clone(
    opts.data ?? {
      scene: {
        parts: [
          { id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, y: 0, z: 0, r: 0 } },
          { id: 'led1', kind: 'led', props: {}, pose: { x: 40, y: 0, z: 10, r: 0 } },
        ],
        wires: [{ a: 'board1.2', b: 'led1.A', color: '#c4281f' }],
        plugs: [],
      },
      code: {
        board1: {
          lang: 'arduino',
          source: SAMPLE_INO,
          python: SAMPLE_PY,
          path: '',
        },
      },
      probes: ['board1.2'],
    },
  );
  let active: string | null = opts.active === undefined ? 'board1' : opts.active;
  const mode = opts.mode ? { ...opts.mode } : { running: true, speed: 1 };
  const builds: Record<string, any> = clone(opts.builds ?? {});
  const logs: Record<string, Array<[string, string]>> = clone(opts.logs ?? {});
  const state: Record<string, any> = {};
  const frames: Record<string, any> = {};
  const faults: string[] = [...(opts.faults ?? [])];
  const past: string[] = [...(opts.past ?? [])];
  const future: string[] = [...(opts.future ?? [])];
  const storedProjects = new Map<string, any>(
    Object.entries(opts.storedProjects ?? { alpha: clone(data) }).map(([k, v]) => [k, clone(v)]),
  );
  const examples = new Map<string, any>(
    Object.entries(opts.examples ?? {}).map(([k, v]) => [k, clone(v)]),
  );
  const models: Record<string, MockModel> = {};
  const calls: string[] = [];
  const sent: any[] = [];
  const getPaths: string[] = [];
  const saveResult = opts.saveResult ?? true;
  let editorModel: MockModel | null = null;
  let saveCalls = 0;

  const boards = () => (data.scene?.parts ?? []).filter((p: any) => p.kind === 'esp32').map((p: any) => p.id);

  const codeOf = (id: string) => {
    calls.push(`codeOf:${id}`);
    data.code ??= {};
    const c = (data.code[id] ??= {});
    c.lang ??= 'arduino';
    c.source ??= '// starter\n';
    c.python ??= '# starter\n';
    c.path ??= '';
    return c;
  };

  for (const [id, entry] of Object.entries<any>(data.code ?? {})) {
    if (entry.lang !== 'file') {
      const mSource = makeModel(entry.source ?? '', next => {
        if (data.code?.[id]) data.code[id].source = next;
        saveCalls++;
      });
      const mPython = makeModel(entry.python ?? '', next => {
        if (data.code?.[id]) data.code[id].python = next;
        saveCalls++;
      });
      models[`${id} source`] = mSource;
      models[`${id} python`] = mPython;
    }
  }
  if (active && data.code?.[active] && data.code[active].lang !== 'file') {
    const field = data.code[active].lang === 'python' ? 'python' : 'source';
    editorModel = models[`${active} ${field}`] ?? null;
  }

  const scope = {
    channels: (data.probes ?? []).map((end: string) => ({ end, events: [] })),
    toggle(end: string) {
      calls.push(`scope.toggle:${end}`);
      const idx = scope.channels.findIndex((c: any) => c.end === end);
      if (idx >= 0) scope.channels.splice(idx, 1);
      else if (scope.channels.length < 6) scope.channels.push({ end, events: [] });
      data.probes = scope.channels.map((c: any) => c.end);
    },
  };

  const bench = {
    travel(scene: any) {
      calls.push('bench.travel');
      data.scene = clone(scene);
      const ids = boards();
      if (!ids.includes(active)) active = ids[0] ?? null;
    },
  };

  const ctx: any = {
    bench,
    scope,
    plot: { boards: {}, clear: () => {} },
    overlay: {},
    send(msg: any) {
      calls.push(`send:${msg.t}`);
      sent.push(clone(msg));
      if (msg.t === 'mode' && typeof msg.running === 'boolean') {
        mode.running = msg.running;
      }
      if (msg.t === 'rename' && opts.autoConfirmRenameViaWs !== false) {
        const current = storedProjects.get(msg.project);
        if (current) {
          storedProjects.delete(msg.project);
          storedProjects.set(msg.to, current);
          project = msg.to;
        }
      }
    },
    async get(url: string) {
      getPaths.push(url);
      calls.push(`get:${url}`);
      if (url === '/api/projects') return [...storedProjects.keys()];
      if (url === '/api/examples') return [...examples.keys()];
      if (url.startsWith('/api/projects/')) {
        const name = decodeURIComponent(url.slice('/api/projects/'.length));
        if (!storedProjects.has(name)) throw new Error('404');
        return clone(storedProjects.get(name));
      }
      if (url.startsWith('/api/examples/')) {
        const name = decodeURIComponent(url.slice('/api/examples/'.length));
        if (!examples.has(name)) throw new Error('404');
        return clone(examples.get(name));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    async open(name: string, fresh?: any) {
      calls.push(`open:${name}`);
      project = name;
      if (fresh) {
        data = clone(fresh);
        storedProjects.set(name, clone(fresh));
      } else if (opts.recoveryDraftOnOpen) {
        data = clone(opts.recoveryDraftOnOpen);
      } else {
        data = clone(storedProjects.get(name));
      }
      const ids = boards();
      active = ids[0] ?? null;
      scope.channels = (data.probes ?? []).map((end: string) => ({ end, events: [] }));
      for (const k of Object.keys(models)) delete models[k];
      for (const id of ids) {
        const c = data.code?.[id];
        if (c && c.lang !== 'file') {
          models[`${id} source`] = makeModel(c.source ?? '');
          models[`${id} python`] = makeModel(c.python ?? '');
        }
      }
      past.length = 0;
      future.length = 0;
    },
    async finishSaving() {
      calls.push('finishSaving');
      if (!saveResult) return false;
      if (project) storedProjects.set(project, clone(data));
      return true;
    },
    save() {
      calls.push('save');
      saveCalls++;
    },
    show(id: string) {
      calls.push(`show:${id}`);
      active = id;
    },
    codeOf,
    build(id: string) {
      calls.push(`build:${id}`);
      opts.onBuild?.(id);
      builds[id] = opts.buildOutcome ? { ...opts.buildOutcome } : { state: 'started' };
    },
    upload() {
      calls.push('upload');
      if (!active || builds[active]?.state === 'started') return;
      ctx.build(active);
    },
    edit() {
      calls.push('edit');
      if (!active) return;
      const c = data.code?.[active];
      if (!c || c.lang === 'file') return;
      const field = c.lang === 'python' ? 'python' : 'source';
      editorModel = models[`${active} ${field}`] ?? makeModel(c[field] ?? '');
      models[`${active} ${field}`] = editorModel;
    },
    travel(from: string[], to: string[]) {
      calls.push('travel');
      if (!from.length) return;
      to.push(JSON.stringify(data.scene));
      const next = JSON.parse(from.pop()!);
      bench.travel(next);
    },
    past,
    future,
    EMPTY: () => ({ scene: { parts: [], wires: [] }, code: {} }),
    boards,
    get data() {
      return data;
    },
    get project() {
      return project;
    },
    get active() {
      return active;
    },
    get state() {
      return state;
    },
    get builds() {
      return builds;
    },
    get models() {
      return models;
    },
    get editor() {
      return { getModel: () => editorModel, setModel: (m: MockModel) => { editorModel = m; } };
    },
    get logs() {
      return logs;
    },
    get mode() {
      return mode;
    },
    get frames() {
      return frames;
    },
    get faults() {
      return faults;
    },
  };

  if (opts.withRenameHook) {
    ctx.rename = async (target: string) => {
      calls.push(`rename:${target}`);
      if (opts.renameHookResult && !opts.renameHookResult.ok) return opts.renameHookResult;
      const current = storedProjects.get(project);
      storedProjects.delete(project);
      storedProjects.set(target, current);
      project = target;
      return { ok: true };
    };
  }

  return {
    ctx,
    calls,
    sent,
    getPaths,
    storedProjects,
    examples,
    getSaveCalls: () => saveCalls,
    snapshot: () => ({
      project,
      active,
      data: clone(data),
      past: [...past],
      future: [...future],
      mode: { ...mode },
      builds: clone(builds),
      models: Object.fromEntries(Object.entries(models).map(([k, m]) => [k, m.value])),
    }),
  };
}

function captureConsole() {
  const out: string[] = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig) as Array<keyof typeof orig>) {
    console[k] = (...args: any[]) => { out.push(`${k}:${args.join(' ')}`); };
  }
  return {
    out,
    restore() {
      Object.assign(console, orig);
    },
  };
}

test('Zod 4 schema contract, host extensions, JSON Schema, and strictness', () => {
  assert.deepEqual(Object.keys(projects).sort(), [
    'build_and_run',
    'create_project',
    'edit_firmware',
    'inspect_project',
    'list_projects',
    'manage_project',
  ]);

  for (const [name, spec] of Object.entries(projects)) {
    assert.equal(typeof spec.description, 'string', `${name} description`);
    assert.ok(spec.description.length > 10, `${name} description non-empty`);
    assert.equal(typeof spec.input.extend, 'function', `${name} input extendable`);
    assert.equal(typeof spec.output.extend, 'function', `${name} output extendable`);
    const inJson = z.toJSONSchema(spec.input);
    const outJson = z.toJSONSchema(spec.output);
    assert.equal(inJson.additionalProperties, false, `${name} input strict JSON schema`);
    assert.equal(outJson.additionalProperties, false, `${name} output strict JSON schema`);
  }

  // Host fields are absent from our schemas so host can add them cleanly.
  assert.equal('project' in projects.inspect_project.input.shape, false);
  assert.equal('version' in projects.inspect_project.output.shape, false);
  assert.equal('name' in projects.create_project.input.shape, true);
  assert.equal('project' in projects.create_project.input.shape, false);
  assert.equal('version' in projects.create_project.input.shape, false);
  for (const writeTool of ['manage_project', 'edit_firmware', 'build_and_run'] as const) {
    assert.equal('project' in projects[writeTool].input.shape, false);
    assert.equal('version' in projects[writeTool].input.shape, false);
    assert.equal('confirm' in projects[writeTool].input.shape, false);
    assert.equal('previewToken' in projects[writeTool].input.shape, false);
  }

  const hostWrite = projects.edit_firmware.input.extend({
    project: z.string(),
    version: z.string(),
    confirm: z.boolean(),
    previewToken: z.string(),
  });
  assert.ok(hostWrite.parse({ source: 'void loop(){}', project: 'alpha', version: '1:abc', confirm: true, previewToken: 'tok' }));
  assert.throws(() => hostWrite.parse({ source: 'void loop(){}', project: 'alpha', version: '1:abc', confirm: true, previewToken: 'tok', extra: 1 }));

  const hostInspect = projects.inspect_project.input.extend({ project: z.string() });
  assert.equal(hostInspect.parse({ project: 'alpha' }).limit, 25);
  const hostInspectOut = projects.inspect_project.output.extend({ version: z.string() });
  assert.ok(hostInspectOut.shape.version);

  assert.equal(projects.list_projects.input.parse({}).limit, 25);
  assert.equal(projects.list_projects.input.parse({ limit: 100 }).limit, 100);
  assert.throws(() => projects.list_projects.input.parse({ limit: 0 }));
  assert.throws(() => projects.list_projects.input.parse({ limit: 101 }));
  assert.throws(() => projects.list_projects.input.parse({ extra: true }));

  // Unsafe project names rejected
  for (const bad of ['', '../evil', 'a/b', 'a\\b', 'my proj', 'a.b', 'a:b', 'a'.repeat(64), 'CON', 'nul', 'COM1', 'lpt9']) {
    assert.throws(() => projects.create_project.input.parse({ name: bad }), `expected rejection for "${bad}"`);
  }

  // Delete is never offered, and cross-field rules reject invalid combinations
  assert.throws(() => projects.manage_project.input.parse({ action: 'delete', target: 'alpha' } as any));
  assert.throws(() => projects.manage_project.input.parse({ action: 'open' }));
  assert.throws(() => projects.manage_project.input.parse({ action: 'save', target: 'beta' }));
  assert.throws(() => projects.manage_project.input.parse({ action: 'restore' }));
  assert.throws(() => projects.manage_project.input.parse({ action: 'checkpoint', data: { scene: { parts: [], wires: [] } } }));
  assert.throws(() => projects.manage_project.input.parse({ action: 'import_json' }));
  assert.throws(() => projects.edit_firmware.input.parse({ lang: 'file', source: '/etc/passwd' } as any));
  assert.throws(() => projects.edit_firmware.input.parse({ source: 'abc\0def' }));
  assert.throws(() => projects.edit_firmware.input.parse({ source: 'x'.repeat(128 * 1024 + 1) }));
  assert.throws(() => projects.create_project.input.parse({ name: 'p2', example: 'ex1', data: { scene: { parts: [], wires: [] } } }));
  assert.throws(() => projects.create_project.input.parse({ name: 'p2', data: { scene: { parts: [], wires: [] }, code: { b1: { lang: 'file', path: '/tmp/a.bin' } } } as any }));
  assert.throws(() => projects.create_project.input.parse({ name: 'p2', data: { scene: { parts: [], wires: [] }, code: { b1: { lang: 'arduino', path: '/tmp/a.bin' } } } }));
});

test('real fixture JSON files validate under create_project/import_json schema', () => {
  const fixtures = fs.readdirSync(path.join(ROOT, 'examples')).map(name => path.join(ROOT, 'examples', name, 'project.json')).filter(file => fs.existsSync(file));
  assert.ok(fixtures.length >= 3);
  for (const file of fixtures) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const validated = projects.create_project.input.parse({ name: 'fixture_check', data: parsed });
    assert.equal(validated.name, 'fixture_check');
  }
});

test('part.schematic metadata is strictly validated, preserved, and roundtripped across checkpoint, edit, export, import, restore, and duplicate', async () => {
  const boardSchematic = {
    x: 240,
    y: -120,
    rot: 90 as const,
    nets: { '2': 'LED_SIG', 'l+.1': 'RAIL_POS' },
    flags: { GND: 'gnd' as const, '3V3': 'pwr' as const },
    folded: { GND: true },
  };
  const ledSchematic = { x: 400, y: 80, rot: 270 as const };

  const dataWithSchematic = {
    scene: {
      parts: [
        { id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, y: 0, z: 0, r: 0 }, schematic: boardSchematic },
        { id: 'led1', kind: 'led', props: {}, pose: { x: 40, y: 0, z: 10, r: 0 }, schematic: ledSchematic },
      ],
      wires: [{ a: 'board1.2', b: 'led1.A', color: '#c4281f' }],
      plugs: [],
    },
    code: {
      board1: { lang: 'arduino', source: SAMPLE_INO, python: SAMPLE_PY, path: '' },
    },
    probes: ['board1.2'],
  };

  // Schema accepts valid schematic metadata and rejects malformed/extra/unsafe fields
  assert.ok(projects.create_project.input.parse({ name: 'sch_ok', data: dataWithSchematic }));
  for (const badSchematic of [
    {},
    { x: 0, y: 0 },
    { x: NaN, y: 0, rot: 0 },
    { x: 100001, y: 0, rot: 0 },
    { x: 0, y: -100001, rot: 0 },
    { x: 0, y: 0, rot: 45 },
    { x: 0, y: 0, rot: 360 },
    { x: 0, y: 0, rot: -90 },
    { x: 0, y: 0, rot: 0, extra: true },
    { x: 0, y: 0, rot: 0, r: 0 },
    { x: 0, y: 0, rot: 0, nets: { '2': '' } },
    { x: 0, y: 0, rot: 0, nets: { '2': '   ' } },
    { x: 0, y: 0, rot: 0, nets: { 'bad..pin': 'SIG' } },
    { x: 0, y: 0, rot: 0, nets: { '2': 'x'.repeat(65) } },
    { x: 0, y: 0, rot: 0, flags: { GND: 'invalid' } },
    { x: 0, y: 0, rot: 0, folded: { GND: 'yes' } },
  ]) {
    const bad = clone(dataWithSchematic);
    (bad.scene.parts[0] as any).schematic = badSchematic;
    assert.throws(
      () => projects.create_project.input.parse({ name: 'sch_bad', data: bad }),
      `schema should reject schematic ${JSON.stringify(badSchematic)}`,
    );
    const badEnv = createMockEnv({ project: 'bad_sch', data: bad });
    assert.throws(
      () => checkpoint(badEnv.ctx, 'bad'),
      `checkpoint should reject schematic ${JSON.stringify(badSchematic)}`,
    );
  }

  // Prototype pollution keys rejected at runtime inside schematic and schematic maps
  const protoSch = clone(dataWithSchematic);
  (protoSch.scene.parts[0] as any).schematic = JSON.parse('{"x":0,"y":0,"rot":0,"__proto__":{"polluted":true}}');
  assert.throws(() => checkpoint(createMockEnv({ project: 'p', data: protoSch }).ctx));
  const protoNet = clone(dataWithSchematic);
  (protoNet.scene.parts[0] as any).schematic = JSON.parse('{"x":0,"y":0,"rot":0,"nets":{"__proto__":"bad"}}');
  assert.throws(() => checkpoint(createMockEnv({ project: 'p', data: protoNet }).ctx));

  // Roundtrip through checkpoint, edit_firmware, export_json, mutate, restore, duplicate, import_json
  const env = createMockEnv({ project: 'sch_proj', data: dataWithSchematic });
  const cpId = checkpoint(env.ctx, 'with-schematic');
  assert.match(cpId, /^cp-[1-9]\d*$/);

  const edited = projects.edit_firmware.output.parse(
    await projectAction(env.ctx, 'edit_firmware', { lang: 'python', source: 'print("ok")\n', project: 'sch_proj' }, false),
  );
  assert.equal(edited.applied, true);
  assert.ok(edited.checkpointId);

  const exported = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'export_json', project: 'sch_proj' }, false),
  );
  assert.deepEqual(exported.exported!.scene.parts[0].schematic, boardSchematic);
  assert.deepEqual(exported.exported!.scene.parts[1].schematic, ledSchematic);

  // Mutate schematic in-place then restore from checkpoint and confirm exact roundtrip
  env.ctx.data.scene.parts[0].schematic = { x: 0, y: 0, rot: 0 };
  env.ctx.data.scene.parts[1].schematic = { x: 0, y: 0, rot: 180 };
  const restored = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'restore', checkpointId: cpId, project: 'sch_proj' }, false),
  );
  assert.equal(restored.applied, true);
  assert.deepEqual(env.ctx.data.scene.parts[0].schematic, boardSchematic);
  assert.deepEqual(env.ctx.data.scene.parts[1].schematic, ledSchematic);

  // Duplicate preserves schematic
  const dup = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'duplicate', target: 'sch_copy', project: 'sch_proj' }, false),
  );
  assert.equal(dup.activeProject, 'sch_copy');
  assert.deepEqual(env.storedProjects.get('sch_copy').scene.parts[0].schematic, boardSchematic);
  assert.deepEqual(env.storedProjects.get('sch_copy').scene.parts[1].schematic, ledSchematic);

  // Import into new project preserves schematic
  const imp = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'import_json', target: 'sch_imported', data: exported.exported!, project: 'sch_copy' }, false),
  );
  assert.equal(imp.activeProject, 'sch_imported');
  assert.deepEqual(env.storedProjects.get('sch_imported').scene.parts[0].schematic, boardSchematic);
  assert.deepEqual(env.storedProjects.get('sch_imported').scene.parts[1].schematic, ledSchematic);

  // Parts without schematic do not gain a stray schematic key
  const plainEnv = createMockEnv({ project: 'plain' });
  const plainExp = projects.manage_project.output.parse(
    await projectAction(plainEnv.ctx, 'manage_project', { action: 'export_json' }, false),
  );
  assert.equal('schematic' in plainExp.exported!.scene.parts[0], false);
});

test('list_projects paginates with default 25, max 100, filters unsafe names, and rejects bad cursors', async () => {
  const stored: Record<string, any> = {};
  for (let i = 1; i <= 30; i++) {
    stored[`proj-${String(i).padStart(2, '0')}`] = { scene: { parts: [], wires: [] }, code: {} };
  }
  stored['../escape'] = { scene: { parts: [], wires: [] }, code: {} };
  stored['CON'] = { scene: { parts: [], wires: [] }, code: {} };

  const env = createMockEnv({
    project: 'proj-01',
    storedProjects: stored,
    examples: { 'servo-mirror': { scene: { parts: [], wires: [] }, code: {} }, 'bad/name': { scene: { parts: [], wires: [] }, code: {} } },
  });

  const p1 = projects.list_projects.output.parse(await projectAction(env.ctx, 'list_projects', {}));
  assert.equal(p1.total, 30);
  assert.equal(p1.items.length, 25);
  assert.equal(p1.activeProject, 'proj-01');
  assert.equal(p1.items[0].active, true);
  assert.equal(p1.nextCursor, 'c:25');

  const p2 = projects.list_projects.output.parse(await projectAction(env.ctx, 'list_projects', { cursor: p1.nextCursor! }));
  assert.equal(p2.items.length, 5);
  assert.equal(p2.nextCursor, null);

  const all = projects.list_projects.output.parse(await projectAction(env.ctx, 'list_projects', { scope: 'all', limit: 100 }));
  assert.equal(all.total, 31);
  assert.equal(all.items.some(i => i.kind === 'example' && i.name === 'servo-mirror'), true);
  assert.equal(all.items.some(i => i.name.includes('..') || i.name === 'CON' || i.name.includes('/')), false);

  await assert.rejects(() => projectAction(env.ctx, 'list_projects', { cursor: 'c:01' }));
  await assert.rejects(() => projectAction(env.ctx, 'list_projects', { cursor: 'c:999' }));
  await assert.rejects(() => projectAction(env.ctx, 'list_projects', { limit: 101 }));
  assert.equal(env.calls.some(c => c.startsWith('codeOf') || c.startsWith('open') || c === 'save'), false);
});

test('inspect_project operates on active project, hides external paths, bounds logs, and never mutates', async () => {
  const con = captureConsole();
  try {
    const env = createMockEnv({
      project: 'fileproj',
      data: {
        scene: {
          parts: [
            { id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } },
            { id: 'board2', kind: 'esp32', props: {}, pose: { x: 80, z: 0, r: 0 } },
            { id: 'res1', kind: 'resistor', props: { ohms: 220 }, pose: { x: 20, z: 10, r: 0 } },
          ],
          wires: [
            { a: 'board1.2', b: 'res1.1', color: '#efbf1f' },
            { a: 'board2.GND', b: 'board1.GND', color: '#1d2022' },
          ],
          plugs: [],
        },
        code: {
          board1: { lang: 'file', path: '/secret/home/fw.elf', source: '' },
          // board2 deliberately absent to verify codeOf() is NOT called
        },
        probes: ['board1.2'],
      },
      logs: {
        board2: Array.from({ length: 30 }, (_, i) => [`line-${i}-${'x'.repeat(200)}\n`, 'serial'] as [string, string]),
      },
      builds: { board2: { state: 'failed', why: 'Line 1: boom', line: 1 } },
      faults: ['board2 stopped: panic'],
    });

    const before = env.snapshot();
    const res = projects.inspect_project.output.parse(
      await projectAction(env.ctx, 'inspect_project', { project: 'fileproj', includeLogs: true, includeScene: true, limit: 2 }),
    );
    assert.equal('version' in res, false);
    assert.equal(res.fileModeBlocked, true);
    assert.equal(res.boards.length, 2);
    assert.equal(res.boards[0].fileMode, true);
    assert.equal(res.boards[0].hasExternalPath, true);
    assert.equal(res.boards[0].source, null);
    assert.equal(JSON.stringify(res).includes('/secret/home/fw.elf'), false);
    assert.equal(res.boards[1].build.state, 'failed');
    assert.equal(res.boards[1].build.line, 1);
    assert.ok(res.boards[1].recentLogs !== null);
    assert.ok(res.boards[1].recentLogs!.length <= 20);
    const totalLogChars = res.boards[1].recentLogs!.reduce((sum, l) => sum + l.text.length, 0);
    assert.ok(totalLogChars <= 4000);
    assert.equal(res.parts.length, 2);
    assert.equal(res.wires.length, 2);
    assert.deepEqual(env.snapshot(), before);
    assert.equal(env.calls.some(c => c.startsWith('codeOf')), false);
    assert.equal(con.out.length, 0);

    // Mismatched project rejected
    await assert.rejects(() => projectAction(env.ctx, 'inspect_project', { project: 'other' }), /does not match/);
    // Unknown board rejected
    await assert.rejects(() => projectAction(env.ctx, 'inspect_project', { board: 'missing' }), /does not exist/);

    // Pagination on parts section
    const partsPage1 = projects.inspect_project.output.parse(
      await projectAction(env.ctx, 'inspect_project', { section: 'parts', limit: 2 }),
    );
    assert.equal(partsPage1.parts.length, 2);
    assert.equal(partsPage1.nextCursor, 'c:2');
    const partsPage2 = projects.inspect_project.output.parse(
      await projectAction(env.ctx, 'inspect_project', { section: 'parts', limit: 2, cursor: partsPage1.nextCursor! }),
    );
    assert.equal(partsPage2.parts.length, 1);
    assert.equal(partsPage2.nextCursor, null);

    // Multi-byte UTF-8 source truncates cleanly by byte length without splitting surrogate pairs
    const emojiEnv = createMockEnv({
      project: 'emoji',
      data: {
        scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
        code: { board1: { lang: 'python', python: '😀'.repeat(40000), path: '' } },
      },
    });
    const emojiRes = projects.inspect_project.output.parse(await projectAction(emojiEnv.ctx, 'inspect_project', {}));
    assert.equal(emojiRes.boards[0].sourceTruncated, true);
    assert.ok(Buffer.byteLength(emojiRes.boards[0].source!, 'utf8') <= 128 * 1024);
    assert.equal(emojiRes.boards[0].source!.length % 2, 0);
  } finally {
    con.restore();
  }
});

test('create_project supports empty, example, inline data, preview non-mutation, and blocks unsafe/file inputs', async () => {
  const validExample = {
    scene: {
      parts: [{ id: 'leader', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }],
      wires: [],
    },
    code: { leader: { lang: 'arduino', source: SAMPLE_INO } },
  };
  const fileExample = {
    scene: {
      parts: [{ id: 'leader', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }],
      wires: [],
    },
    code: { leader: { lang: 'file', path: '/tmp/evil.bin' } },
  };
  const env = createMockEnv({
    examples: { good: validExample, evil: fileExample },
  });

  // Preview does not mutate
  const before = env.snapshot();
  const prev = projects.create_project.output.parse(
    await projectAction(env.ctx, 'create_project', { name: 'new_proj', example: 'good' }, true),
  );
  assert.equal(prev.preview, true);
  assert.equal(prev.applied, false);
  assert.equal(prev.saved, false);
  assert.deepEqual(env.snapshot(), before);
  assert.equal(env.storedProjects.has('new_proj'), false);

  // Execute from example
  const created = projects.create_project.output.parse(
    await projectAction(env.ctx, 'create_project', { name: 'new_proj', example: 'good' }, false),
  );
  assert.equal(created.applied, true);
  assert.equal(created.saved, true);
  assert.equal(created.activeProject, 'new_proj');
  assert.equal(created.boardCount, 1);
  assert.equal(env.storedProjects.has('new_proj'), true);

  // Reject collision, file-mode example, unsafe name, prototype pollution
  await assert.rejects(() => projectAction(env.ctx, 'create_project', { name: 'new_proj' }), /already exists/);
  await assert.rejects(() => projectAction(env.ctx, 'create_project', { name: 'bad_ex', example: 'evil' }), /File-mode/);
  await assert.rejects(() => projectAction(env.ctx, 'create_project', { name: '../oops' }), /Project name|name/);
  const polluted = JSON.parse('{"scene":{"parts":[],"wires":[]},"__proto__":{"polluted":true}}');
  await assert.rejects(() => projectAction(env.ctx, 'create_project', { name: 'proto_proj', data: polluted }), /forbidden key/);

  // Create from inline data with save failure fails loudly
  const failEnv = createMockEnv({ saveResult: false });
  await assert.rejects(() => projectAction(failEnv.ctx, 'create_project', { name: 'unsaved_proj' }), /could not be confirmed saved/);
});

test('manage_project open guards file-mode projects, unsafe data, and recovery-draft file mode', async () => {
  const safeProj = {
    scene: { parts: [{ id: 'b1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
    code: { b1: { lang: 'python', python: SAMPLE_PY, path: '' } },
    probes: [],
  };
  const fileProj = {
    scene: { parts: [{ id: 'b1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
    code: { b1: { lang: 'file', path: '/etc/passwd' } },
  };
  const pathProj = {
    scene: { parts: [{ id: 'b1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
    code: { b1: { lang: 'arduino', source: SAMPLE_INO, path: '/tmp/fw.bin' } },
  };
  const env = createMockEnv({
    project: 'alpha',
    storedProjects: {
      alpha: safeProj,
      beta: safeProj,
      fileproj: fileProj,
      pathproj: pathProj,
    },
  });

  // Preview open does not call open()
  const prev = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'open', target: 'beta', project: 'alpha' }, true),
  );
  assert.equal(prev.preview, true);
  assert.equal(env.ctx.project, 'alpha');

  // File-mode and non-empty path rejected BEFORE open()
  const callsBefore = env.calls.filter(c => c.startsWith('open:')).length;
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'open', target: 'fileproj' }), /File-mode/);
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'open', target: 'pathproj' }), /File-mode/);
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'open', target: 'missing' }), /not found/);
  assert.equal(env.calls.filter(c => c.startsWith('open:')).length, callsBefore);

  // An open that the page refuses, or that another switch overtakes, is not reported as done
  const open = env.ctx.open;
  env.ctx.open = async () => false;
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'open', target: 'beta' }), /"beta" was not opened\. "alpha" is still open/);
  env.ctx.open = async () => undefined;
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'duplicate', target: 'copy' }), /"copy" was not opened/);
  env.ctx.open = open;

  // Valid open succeeds
  const opened = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'open', target: 'beta', project: 'alpha' }, false),
  );
  assert.equal(opened.applied, true);
  assert.equal(opened.activeProject, 'beta');

  // Open works when no active project is currently set
  const emptyEnv = createMockEnv({ project: '', storedProjects: { beta: safeProj } });
  const openedFromEmpty = projects.manage_project.output.parse(
    await projectAction(emptyEnv.ctx, 'manage_project', { action: 'open', target: 'beta' }, false),
  );
  assert.equal(openedFromEmpty.activeProject, 'beta');

  // Post-open detection if a local recovery draft reintroduced file mode
  const recoveryEnv = createMockEnv({
    project: 'alpha',
    storedProjects: { alpha: safeProj, beta: safeProj },
    recoveryDraftOnOpen: fileProj,
  });
  await assert.rejects(
    () => projectAction(recoveryEnv.ctx, 'manage_project', { action: 'open', target: 'beta' }, false),
    /recovery draft|file-mode/,
  );
});

test('manage_project save, duplicate, rename (WS fallback & hook), undo, redo', async () => {
  const env = createMockEnv({ project: 'alpha' });
  const saved = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'save', project: 'alpha' }, false),
  );
  assert.equal(saved.saved, true);

  // Duplicate preview and execute
  const dupPrev = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'duplicate', target: 'alpha_copy', project: 'alpha' }, true),
  );
  assert.equal(dupPrev.preview, true);
  assert.equal(env.storedProjects.has('alpha_copy'), false);

  const dup = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'duplicate', target: 'alpha_copy', project: 'alpha' }, false),
  );
  assert.equal(dup.applied, true);
  assert.equal(dup.activeProject, 'alpha_copy');
  assert.equal(env.storedProjects.has('alpha_copy'), true);
  await assert.rejects(() => projectAction(env.ctx, 'manage_project', { action: 'duplicate', target: 'alpha' }), /already exists/);

  // Create checkpoint on alpha_copy, then rename via WS fallback and verify checkpoint migrated
  const cpId = checkpoint(env.ctx, 'before-rename');
  const ren = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'rename', target: 'alpha_renamed', project: 'alpha_copy' }, false),
  );
  assert.equal(ren.applied, true);
  assert.equal(ren.activeProject, 'alpha_renamed');
  assert.equal(env.sent.some(m => m.t === 'rename' && m.project === 'alpha_copy' && m.to === 'alpha_renamed'), true);
  const inspected = projects.inspect_project.output.parse(await projectAction(env.ctx, 'inspect_project', {}));
  assert.equal(inspected.checkpoints.some(c => c.id === cpId), true);

  // Rename hook path
  const hookEnv = createMockEnv({ project: 'p1', withRenameHook: true });
  const hookRen = projects.manage_project.output.parse(
    await projectAction(hookEnv.ctx, 'manage_project', { action: 'rename', target: 'p2', project: 'p1' }, false),
  );
  assert.equal(hookRen.activeProject, 'p2');
  assert.equal(hookEnv.calls.includes('rename:p2'), true);

  const hookFailEnv = createMockEnv({ project: 'p1', withRenameHook: true, renameHookResult: { ok: false, error: 'disk busy' } });
  await assert.rejects(() => projectAction(hookFailEnv.ctx, 'manage_project', { action: 'rename', target: 'p2' }), /disk busy/);

  // Undo/redo preview and execute
  const undoEnv = createMockEnv({
    project: 'u1',
    past: [JSON.stringify({ parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, y: 0, z: 0, r: 0 } }], wires: [], plugs: [] })],
  });
  const undoPrev = projects.manage_project.output.parse(
    await projectAction(undoEnv.ctx, 'manage_project', { action: 'undo' }, true),
  );
  assert.equal(undoPrev.preview, true);
  assert.equal(undoEnv.ctx.data.scene.parts.length, 2);

  const undone = projects.manage_project.output.parse(
    await projectAction(undoEnv.ctx, 'manage_project', { action: 'undo' }, false),
  );
  assert.equal(undone.undoDepth, 0);
  assert.equal(undone.redoDepth, 1);
  assert.equal(undone.partCount, 1);

  const redone = projects.manage_project.output.parse(
    await projectAction(undoEnv.ctx, 'manage_project', { action: 'redo' }, false),
  );
  assert.equal(redone.undoDepth, 1);
  assert.equal(redone.redoDepth, 0);
  assert.equal(redone.partCount, 2);

  await assert.rejects(() => projectAction(undoEnv.ctx, 'manage_project', { action: 'redo' }), /Nothing to redo/);
});

test('checkpoint and restore preserve scene, code, models, probes, and isolate instances/projects', async () => {
  const envA = createMockEnv({ project: 'alpha' });
  const envB = createMockEnv({ project: 'alpha' });

  const cp1 = checkpoint(envA.ctx, 'initial');
  assert.match(cp1, /^cp-[1-9]\d*$/);
  // Isolated store: envB cannot restore envA's checkpoint
  await assert.rejects(() => projectAction(envB.ctx, 'manage_project', { action: 'restore', checkpointId: cp1 }), /not found/);

  // Mutate scene, code, probes, and add a temporary board model
  envA.ctx.data.scene.parts.push({ id: 'tempBoard', kind: 'esp32', props: {}, pose: { x: 99, y: 0, z: 0, r: 0 } });
  const tempModel = makeModel('temp code');
  envA.ctx.models['tempBoard source'] = tempModel;
  envA.ctx.data.code.board1.lang = 'python';
  envA.ctx.data.code.board1.python = 'print("changed")\n';
  envA.ctx.models['board1 python'].setValue('print("changed")\n');
  envA.ctx.scope.toggle('board1.2');

  // Preview restore does not mutate
  const beforeRestore = envA.snapshot();
  const prev = projects.manage_project.output.parse(
    await projectAction(envA.ctx, 'manage_project', { action: 'restore', checkpointId: cp1 }, true),
  );
  assert.equal(prev.preview, true);
  assert.deepEqual(envA.snapshot(), beforeRestore);

  // Execute restore
  const restored = projects.manage_project.output.parse(
    await projectAction(envA.ctx, 'manage_project', { action: 'restore', checkpointId: cp1 }, false),
  );
  assert.equal(restored.applied, true);
  assert.equal(restored.saved, true);
  assert.equal(envA.ctx.data.scene.parts.length, 2);
  assert.equal(envA.ctx.data.code.board1.lang, 'arduino');
  assert.equal(envA.ctx.data.code.board1.python, SAMPLE_PY);
  assert.equal(envA.ctx.models['board1 python'].value, SAMPLE_PY);
  assert.equal(tempModel.disposed, true);
  assert.equal('tempBoard source' in envA.ctx.models, false);
  assert.deepEqual(envA.ctx.data.probes, ['board1.2']);

  // Eviction cap at 50 checkpoints per project
  const ids: string[] = [];
  for (let i = 0; i < 55; i++) ids.push(checkpoint(envA.ctx, `bulk-${i}`));
  await assert.rejects(() => projectAction(envA.ctx, 'manage_project', { action: 'restore', checkpointId: cp1 }), /not found/);
  const latestCp = ids.at(-1)!;
  const inspected = projects.inspect_project.output.parse(await projectAction(envA.ctx, 'inspect_project', { section: 'checkpoints', limit: 100 }));
  assert.equal(inspected.summary.checkpointCount, 50);
  assert.equal(inspected.checkpoints[0].id, latestCp);
});

test('manage_project export_json and import_json round-trip safely and reject unsafe payloads', async () => {
  const env = createMockEnv({ project: 'alpha' });
  const exp = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'export_json' }, false),
  );
  assert.ok(exp.exported);
  assert.equal('path' in (exp.exported!.code?.board1 ?? {}), false);

  const importedPayload = {
    scene: {
      parts: [{ id: 'b2', kind: 'esp32', props: {}, pose: { x: 10, z: 20, r: 0 } }],
      wires: [],
    },
    code: {
      b2: { lang: 'python', python: 'print("imported")\n' },
    },
    probes: [],
  };

  // Preview import into active project does not mutate
  const before = env.snapshot();
  const prev = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'import_json', data: importedPayload }, true),
  );
  assert.equal(prev.preview, true);
  assert.deepEqual(env.snapshot(), before);

  // Import into active project creates automatic checkpoint and is reversible
  const impActive = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'import_json', data: importedPayload }, false),
  );
  assert.equal(impActive.applied, true);
  assert.ok(impActive.checkpointId);
  assert.equal(env.ctx.data.scene.parts[0].id, 'b2');
  assert.equal(env.ctx.data.code.b2.python, 'print("imported")\n');

  // Restore original state via auto checkpoint
  await projectAction(env.ctx, 'manage_project', { action: 'restore', checkpointId: impActive.checkpointId! }, false);
  assert.equal(env.ctx.data.scene.parts[0].id, 'board1');

  // Import into new target project
  const impNew = projects.manage_project.output.parse(
    await projectAction(env.ctx, 'manage_project', { action: 'import_json', target: 'imported_proj', data: importedPayload }, false),
  );
  assert.equal(impNew.activeProject, 'imported_proj');
  assert.equal(env.storedProjects.has('imported_proj'), true);

  // File-mode export is rejected
  const fileEnv = createMockEnv({
    project: 'fileproj',
    data: {
      scene: { parts: [{ id: 'b1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
      code: { b1: { lang: 'file', path: '/secret/app.elf' } },
    },
  });
  await assert.rejects(() => projectAction(fileEnv.ctx, 'manage_project', { action: 'export_json' }), /File-mode/);
});

test('edit_firmware auto-checkpoints, updates model, rejects file mode, and respects preview', async () => {
  const env = createMockEnv({ project: 'alpha' });
  const before = env.snapshot();
  const prev = projects.edit_firmware.output.parse(
    await projectAction(env.ctx, 'edit_firmware', { lang: 'python', source: 'print("hi")\n', project: 'alpha' }, true),
  );
  assert.equal(prev.preview, true);
  assert.equal(prev.applied, false);
  assert.equal(prev.checkpointId, null);
  assert.equal(prev.changed, true);
  assert.deepEqual(env.snapshot(), before);
  assert.equal(env.calls.some(c => c.startsWith('codeOf')), false);

  const edited = projects.edit_firmware.output.parse(
    await projectAction(env.ctx, 'edit_firmware', { lang: 'python', source: 'print("hi")\n', project: 'alpha' }, false),
  );
  assert.equal(edited.applied, true);
  assert.equal(edited.saved, true);
  assert.ok(edited.checkpointId);
  assert.equal(env.ctx.data.code.board1.lang, 'python');
  assert.equal(env.ctx.data.code.board1.python, 'print("hi")\n');
  assert.equal(env.ctx.data.code.board1.source, SAMPLE_INO); // other language preserved
  assert.equal(env.ctx.models['board1 python'].value, 'print("hi")\n');

  // File-mode board cannot be edited
  const fileEnv = createMockEnv({
    project: 'f1',
    data: {
      scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
      code: { board1: { lang: 'file', path: '/tmp/fw.elf' } },
    },
  });
  await assert.rejects(() => projectAction(fileEnv.ctx, 'edit_firmware', { lang: 'arduino', source: SAMPLE_INO }), /file mode/);
  await assert.rejects(() => projectAction(env.ctx, 'edit_firmware', { lang: 'file', source: '/tmp/x' } as any), /lang must be/);

  // Save failure reports checkpoint ID
  const failSaveEnv = createMockEnv({ project: 'alpha', saveResult: false });
  await assert.rejects(
    () => projectAction(failSaveEnv.ctx, 'edit_firmware', { source: 'void setup(){}\nvoid loop(){}\n' }),
    /checkpoint "cp-1"/,
  );
});

test('build_and_run targets simulator only, resumes paused sim, waits if requested, and rejects file mode', async () => {
  const env = createMockEnv({
    project: 'alpha',
    mode: { running: false, speed: 1 },
    buildOutcome: { state: 'done' },
  });

  // Preview does not start simulation or call build/upload
  const prev = projects.build_and_run.output.parse(
    await projectAction(env.ctx, 'build_and_run', { board: 'board1', project: 'alpha' }, true),
  );
  assert.equal(prev.preview, true);
  assert.equal(prev.target, 'simulator');
  assert.equal(env.ctx.mode.running, false);
  assert.equal(env.calls.includes('upload'), false);

  // Execute resumes simulation and builds
  const built = projects.build_and_run.output.parse(
    await projectAction(env.ctx, 'build_and_run', { board: 'board1', project: 'alpha' }, false),
  );
  assert.equal(built.applied, true);
  assert.equal(built.ok, true);
  assert.equal(built.target, 'simulator');
  assert.equal(built.simulationRunning, true);
  assert.equal(built.buildState, 'done');
  assert.equal(env.sent.some(m => m.t === 'mode' && m.running === true), true);

  // Wait for async failure
  const failBuildEnv = createMockEnv({
    project: 'alpha',
    onBuild(id) {
      setTimeout(() => {
        failBuildEnv.ctx.builds[id] = { state: 'failed', why: 'Line 2: syntax error', line: 2 };
      }, 15);
    },
  });
  const failed = projects.build_and_run.output.parse(
    await projectAction(failBuildEnv.ctx, 'build_and_run', { timeoutMs: 500 }, false),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.buildState, 'failed');
  assert.equal(failed.line, 2);

  // Reject already-in-progress build
  const busyEnv = createMockEnv({ project: 'alpha', builds: { board1: { state: 'started' } } });
  await assert.rejects(() => projectAction(busyEnv.ctx, 'build_and_run', {}), /already in progress/);

  // Reject file mode and non-empty path
  const fileEnv = createMockEnv({
    project: 'f1',
    data: {
      scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
      code: { board1: { lang: 'file', path: '/tmp/fw.elf' } },
    },
  });
  await assert.rejects(() => projectAction(fileEnv.ctx, 'build_and_run', {}), /rejects file mode/);

  const pathEnv = createMockEnv({
    project: 'f2',
    data: {
      scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
      code: { board1: { lang: 'arduino', source: SAMPLE_INO, path: '/tmp/fw.elf' } },
    },
  });
  await assert.rejects(() => projectAction(pathEnv.ctx, 'build_and_run', {}), /rejects file mode/);

  // Reject empty source
  const emptySrcEnv = createMockEnv({
    project: 'e1',
    data: {
      scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
      code: { board1: { lang: 'arduino', source: '   ' } },
    },
  });
  await assert.rejects(() => projectAction(emptySrcEnv.ctx, 'build_and_run', {}), /no arduino source/);
});

test('implementation files contain no logging, filesystem, shell, delete, or direct network calls', () => {
  const files = [
    path.join(ROOT, 'web/agent-projects.js'),
    path.join(ROOT, 'mcp/projects.ts'),
  ];
  const forbidden = [
    /\bconsole\./,
    /\bnode:fs\b|\bchild_process\b|\brequire\s*\(/,
    /\bfetch\s*\(/,
    /\bDELETE\b/,
    /\beval\s*\(|\bnew\s+Function\b/,
    /\bprocess\.env\b|\bprocess\.stdout\b|\bprocess\.stderr\b/,
  ];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(content), false, `${path.basename(file)} matched forbidden pattern ${pattern}`);
    }
  }
});

test('saved board flash stays with a project, and only whole sectors are taken', () => {
  const data = (flash: unknown) => ({ scene: { parts: [{ id: 'node', kind: 'nodemcu', pose: { x: 0, z: 0, r: 0 }, props: { firmware: true } }], wires: [] }, code: {}, flash });
  const sector = Buffer.alloc(4096, 0xff).toString('base64');
  assert.deepEqual(validateAndCloneProjectData(data({ node: { 1019: sector } })).flash, { node: { 1019: sector } });
  // The server leaves out the erased end of a sector.
  assert.deepEqual(validateAndCloneProjectData(data({ node: { 1019: '', 1020: 'AAAA' } })).flash, { node: { 1019: '', 1020: 'AAAA' } });
  for (const bad of [[], { node: { 1019: 'AAA' } }, { node: { 1019: Buffer.alloc(4097).toString('base64') } }, { node: { 1024: sector } }, { node: { '01': sector } }, { node: { x: sector } }, { 'a b': {} }, { node: 'x' }]) {
    assert.throws(() => validateAndCloneProjectData(data(bad)), undefined, JSON.stringify(bad).slice(0, 60));
  }
});

test('ESP32 tagged flash is strictly validated, cross-checked against board kind, and capped at 512 KiB decoded', () => {
  const sector4k = Buffer.alloc(4096, 0x55).toString('base64');
  const smallSector = Buffer.alloc(128, 0xab).toString('base64');
  const espData = (flash: unknown) => ({
    scene: { parts: [{ id: 'dev', kind: 'esp32', pose: { x: 0, z: 0, r: 0 }, props: {} }], wires: [] },
    code: {},
    flash,
  });
  const layout = 'a1'.repeat(32);
  const good = { dev: { kind: 'esp32', layout, sectors: { '9': smallSector, '10': '' } } };
  assert.deepEqual(validateAndCloneProjectData(espData(good)).flash, good);
  projects.create_project.input.parse({ name: 'esp32_flash_ok', data: espData(good) });

  // Oversize: 129 * 4096 = 528384 > 524288 bytes
  const tooMany: Record<string, string> = {};
  for (let i = 0; i < 129; i++) tooMany[String(9 + i)] = sector4k;
  const badCases: unknown[] = [
    { dev: { '9': sector4k } }, // plain ESP8266 map on ESP32 board
    { dev: { kind: 'esp32', layout: '', sectors: {} } },
    { dev: { kind: 'esp32', layout, sectors: { '0x9000': smallSector } } },
    { dev: { kind: 'esp32', layout, sectors: { '9': 'not!base64' } } },
    { dev: { kind: 'esp32', layout, sectors: { '1024': smallSector } } },
    { dev: { kind: 'esp32', layout: 'default-4mb-nvs', sectors: {} } },
    { dev: { kind: 'esp32', layout, sectors: tooMany } },
    { missing: { kind: 'esp32', layout, sectors: {} } },
  ];
  for (const bad of badCases) {
    assert.throws(() => validateAndCloneProjectData(espData(bad)), undefined, JSON.stringify(bad).slice(0, 80));
  }

  // Tagged ESP32 flash rejected on ESP8266 board
  const mixedBad = {
    scene: { parts: [{ id: 'node', kind: 'nodemcu', pose: { x: 0, z: 0, r: 0 }, props: { firmware: true } }], wires: [] },
    code: {},
    flash: { node: { kind: 'esp32', layout: 'nvs', sectors: {} } },
  };
  assert.throws(() => validateAndCloneProjectData(mixedBad), /plain sector map/);

  // AVR boards keep their EEPROM and the flash pages that a sketch wrote itself.
  const avr = (kind: string, flash: unknown) => ({ scene: { parts: [{ id: 'a', kind, pose: { x: 0, z: 0, r: 0 }, props: { firmware: true } }], wires: [] }, code: {}, flash: { a: flash } });
  const kept = { kind: 'mega', eeprom: Buffer.alloc(4096, 7).toString('base64'), flash: { '1023': Buffer.alloc(256, 1).toString('base64') } };
  assert.deepEqual(validateAndCloneProjectData(avr('mega', kept)).flash, { a: kept });
  for (const [kind, bad] of [['uno', kept], ['uno', { ...kept, kind: 'uno' }], ['mega', { kind: 'mega' }], ['mega', { ...kept, flash: { '1024': kept.flash['1023'] } }], ['mega', { ...kept, flash: { '1': 'AAAA' } }]] as const) {
    assert.throws(() => validateAndCloneProjectData(avr(kind, bad)), undefined, kind + JSON.stringify(bad).slice(0, 60));
  }

  // ESP32-S3 and ESP32-C3 tagged flash round-trip and reject cross-kind mismatches
  for (const kind of ['esp32s3', 'esp32c3'] as const) {
    const other = kind === 'esp32s3' ? 'esp32c3' : 'esp32s3';
    const d = {
      scene: { parts: [{ id: 'dev', kind, pose: { x: 0, z: 0, r: 0 }, props: {} }], wires: [] },
      code: {},
      flash: { dev: { kind, layout, sectors: { '9': smallSector } } },
    };
    assert.deepEqual(validateAndCloneProjectData(d).flash, d.flash);
    projects.create_project.input.parse({ name: `${kind}_flash_ok`, data: d });
    const mismatch = { ...d, flash: { dev: { kind: other, layout, sectors: {} } } };
    assert.throws(() => validateAndCloneProjectData(mismatch));
  }

  // inspect_project exposes schematic annotations and hasSavedFlash without flash bytes
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/catalog.json'), 'utf8'));
  const inspectData = {
    scene: {
      parts: [
        { id: 'dev', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 }, schematic: { x: 40, y: 80, rot: 0, nets: { '25': 'SIG_A' }, flags: { GND: 'gnd' }, folded: { GND: true } } },
        { id: 'mini', kind: 'promini', props: { firmware: true }, pose: { x: 60, z: 0, r: 0 } },
      ],
      wires: [],
    },
    code: { dev: { lang: 'arduino', source: SAMPLE_INO, python: '', path: '' }, mini: { lang: 'arduino', source: SAMPLE_INO, python: '', path: '' } },
    flash: good,
  };
  const ctx = {
    project: 'p6test',
    active: 'dev',
    catalog,
    data: inspectData,
    mode: { running: true, speed: 1 },
    faults: [],
    builds: {},
    logs: {},
    past: [],
    future: [],
  };
  const out = projectAction(ctx, 'inspect_project', { project: 'p6test', includeScene: true }, true);
  return out.then(async (res: any) => {
    projects.inspect_project.output.parse(res);
    assert.equal(res.boards.find((b: any) => b.id === 'dev').hasSavedFlash, true);
    assert.equal(res.boards.find((b: any) => b.id === 'mini').hasSavedFlash, false);
    assert.deepEqual(res.parts[0].schematic.nets, { '25': 'SIG_A' });
    assert.deepEqual(res.parts[0].schematic.flags, { GND: 'gnd' });
    assert.deepEqual(res.parts[0].schematic.folded, { GND: true });
    assert.equal(JSON.stringify(res).includes(smallSector), false);
    // promini rejects MicroPython
    await assert.rejects(() => projectAction(ctx, 'edit_firmware', { project: 'p6test', board: 'mini', lang: 'python', source: SAMPLE_PY }, true), /Arduino C\+\+/);
  });
});

test('project guide round-trips across import, export, checkpoint, restore, and inspect; examples meta=1 falls back cleanly', async () => {
  const guide = {
    title: 'First Light',
    goal: 'Blink GPIO18 through a 330 ohm resistor.',
    try: 'Change the delay to 200 ms and re-upload.',
    look: 'Watch the LED current and serial log.',
    closed: false,
  };
  const baseData = { scene: { parts: [{ id: 'dev', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] }, code: {}, guide };
  assert.deepEqual(validateAndCloneProjectData(baseData).guide, guide);
  projects.create_project.input.parse({ name: 'guided', data: baseData });

  // Reject unknown keys, control chars, >400 chars, non-boolean closed
  for (const badGuide of [
    { ...guide, extra: 'nope' },
    { title: 'A'.repeat(401) },
    { goal: 'bad\x00text' },
    { closed: 'yes' },
  ]) {
    assert.throws(() => validateAndCloneProjectData({ ...baseData, guide: badGuide }), undefined, JSON.stringify(badGuide).slice(0, 60));
    assert.equal(projects.create_project.input.safeParse({ name: 'guided', data: { ...baseData, guide: badGuide } }).success, false);
  }

  // Round-trip through checkpoint -> export_json -> import_json (no guide) -> restore -> inspect_project
  const data: Record<string, any> = JSON.parse(JSON.stringify(baseData));
  const ctx = {
    project: 'guided',
    active: 'dev',
    data,
    mode: { running: true, speed: 1 },
    faults: [],
    builds: {},
    logs: {},
    past: [],
    future: [],
    bench: { travel(next: any) { data.scene = next; } },
    save() {},
    async finishSaving() { return true; },
    async get(p: string) {
      if (p === '/api/examples?meta=1') {
        return {
          examples: [{
            name: 'first-light',
            about: { title: 'First Light', goal: 'Blink an LED', needs: ['esp32:esp32'], try: 'Edit delay', look: 'Watch LED', ignored: 'drop' },
          }],
          cores: ['esp32:esp32'],
          arduinoCli: true,
        };
      }
      if (p === '/api/examples') return ['first-light'];
      return [];
    },
  };
  const cp = checkpoint(ctx, 'with guide');
  const exp = await projectAction(ctx, 'manage_project', { project: 'guided', action: 'export_json' }, false);
  assert.deepEqual(exp.exported.guide, guide);
  const insp1 = await projectAction(ctx, 'inspect_project', { project: 'guided' }, true);
  projects.inspect_project.output.parse(insp1);
  assert.deepEqual(insp1.guide, guide);

  // Import without guide clears guide cleanly
  const noGuide = { scene: baseData.scene, code: {} };
  await projectAction(ctx, 'manage_project', { project: 'guided', action: 'import_json', data: noGuide }, false);
  assert.equal('guide' in ctx.data, false);
  const insp2 = await projectAction(ctx, 'inspect_project', { project: 'guided' }, true);
  assert.equal(insp2.guide, null);

  // Restore checkpoint brings guide back
  await projectAction(ctx, 'manage_project', { project: 'guided', action: 'restore', checkpointId: cp }, false);
  assert.deepEqual(ctx.data.guide, guide);

  // list_projects with /api/examples?meta=1
  const exMeta = await projectAction(ctx, 'list_projects', { scope: 'examples' }, true);
  projects.list_projects.output.parse(exMeta);
  assert.deepEqual(exMeta.cores, ['esp32:esp32']);
  assert.equal(exMeta.arduinoCli, true);
  assert.deepEqual(exMeta.items[0].about, {
    title: 'First Light', goal: 'Blink an LED', needs: ['esp32:esp32'], try: 'Edit delay', look: 'Watch LED',
  });

  // Fallback when /api/examples?meta=1 fails on an older server
  ctx.get = async (p: string) => {
    if (p === '/api/examples?meta=1') throw new Error('404');
    if (p === '/api/examples') return ['servo-mirror'];
    return [];
  };
  const exFallback = await projectAction(ctx, 'list_projects', { scope: 'examples' }, true);
  projects.list_projects.output.parse(exFallback);
  assert.deepEqual(exFallback.items, [{ name: 'servo-mirror', kind: 'example', active: false }]);
  assert.equal('cores' in exFallback, false);
});
