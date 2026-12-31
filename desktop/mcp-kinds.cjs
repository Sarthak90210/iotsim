// Every kind in the catalog through an agent: found, placed, configured, wired, given an input where
// it takes one, read, labelled in the diagram, and still there after the project is opened again.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/// Another value than the one a part starts with, for a parameter of the catalog.
function other(p) {
  if (p.options) return p.options.find(o => o !== p.default);
  if (typeof p.default === 'boolean') return !p.default;
  if (typeof p.default === 'number') { const up = p.default * 1.5 || 1, v = p.max !== undefined && up > p.max ? p.default / 1.5 : up; return Number.isInteger(p.default) ? Math.round(v) : +v.toFixed(4); }
  return p.default?.[0] === '#' ? '#3366ff' : 'other';
}
const INPUTS = {
  button: { input_type: 'button', pressed: true }, slide: { input_type: 'slide', side: 'B' }, joystick: { input_type: 'joystick', x: 0.5, y: -0.5 },
  keypad: { input_type: 'keypad', key: '5' }, encoder: { input_type: 'encoder', angle: 90 }, pir: { input_type: 'motion', active: true },
  mpu: { input_type: 'imu', pitch: 30, roll: 10 }, supply: { input_type: 'supply', on: true, volts: 6 }, touchpad: { input_type: 'touchpad', pressed: true },
  remote: { input_type: 'remote', key: 3 }, fbservo: { input_type: 'servo', angle: 40 }, uno: { input_type: 'manual_board', output: 'D13', level: 'High' },
};

module.exports = async ({ page, call, tmp }) => {
  const change = async (name, params) => {
    const { version, project } = await call('list_projects'), args = name === 'create_project' ? params : { project, version, ...params };
    const preview = await call(name, args); assert.equal(preview.phase, 'preview');
    const done = await call(name, { ...args, previewToken: preview.previewToken, confirm: true }); assert.equal(done.phase, 'applied'); return done;
  };
  const all = async (name, args) => { const items = []; let cursor; do { const r = await call(name, { ...args, limit: 100, ...(cursor && { cursor }) }); items.push(...(r.untrustedData.items ?? [])); cursor = r.untrustedData.nextCursor ?? r.untrustedData.next_cursor ?? r.nextCursor; } while (cursor); return items; };
  await change('create_project', { name: 'kinds' });
  await page.waitForFunction(() => location.hash === '#kinds');
  const catalog = JSON.parse(fs.readFileSync('web/catalog.json', 'utf8')), found = await all('search_components', {});
  assert.deepEqual(found.map(i => i.kind).sort(), Object.keys(catalog).sort());

  const kinds = Object.keys(catalog), id = kind => 'x_' + kind, set = {}, wires = [];
  let ops = [{ op: 'add', id: 'hub', kind: 'uno' }];
  const flush = async () => { if (ops.length) await change('edit_circuit', { operations: ops }); ops = []; };
  for (const [i, kind] of kinds.entries()) {
    const { params = {}, pins } = catalog[kind], key = Object.keys(params).find(k => k !== 'firmware' && other(params[k]) !== undefined);
    const mine = [{ op: 'add', id: id(kind), kind, x: -600 + (i % 9) * 150, z: -410 + Math.floor(i / 9) * 115 }];
    if (key) { set[kind] = { [key]: other(params[key]) }; mine.push({ op: 'configure', id: id(kind), props: set[kind] }); }
    // breadboards take leads in their holes, and the router and the laptop have no pins
    const pin = kind === 'breadboard' ? 'a1' : pins?.[0];
    if (pin) { wires.push(`${id(kind)}.${pin}`); mine.push({ op: 'connect', a: `hub.${['GND', 'GND2', 'GND3', 'NC'][i % 4]}`, b: `${id(kind)}.${pin}` }); }
    if (ops.length + mine.length > 60) await flush();
    ops.push(...mine);
  }
  await flush();
  const scene = await page.evaluate(() => lab.data.scene);
  assert.equal(scene.parts.length, kinds.length + 1);
  for (const kind of kinds) for (const [k, v] of Object.entries(set[kind] ?? {})) assert.equal(scene.parts.find(p => p.id === id(kind)).props?.[k], v, `${kind}.${k}`);
  for (const w of wires) assert.ok(scene.wires.some(x => x.a === w || x.b === w), `${w} is not wired`);
  const unreal = await page.evaluate(() => lab.data.scene.parts.filter(p => !lab.bench.parts.has(p.id)).map(p => p.id));
  assert.deepEqual(unreal, [], 'each has its model on the bench');

  // each control of the catalog in its own unit, and the parts with an input of their own
  const operated = [];
  for (const kind of kinds) {
    const c = catalog[kind].control, input = INPUTS[kind] ?? (c && { input_type: 'control', physical: c.log ? Math.sqrt(c.min * c.max) : (c.min + c.max) / 2, ...(c.unit && { unit: c.unit }) });
    if (!input) continue;
    await change('control_simulation', { action: { type: 'set_input', part_id: id(kind), ...input } }); operated.push(kind);
  }
  for (const kind of Object.keys(INPUTS)) assert.ok(operated.includes(kind), kind);
  await page.waitForTimeout(500);
  const read = await all('read_measurements', { project: 'kinds', source: 'telemetry' });
  for (const kind of kinds) if (kind !== 'breadboard') assert.ok(read.some(i => i.id === id(kind)), `no reading of ${kind}`);

  await change('control_view', { action: { type: 'panel', panel: 'wiring', state: 'open', mode: 'schematic' } });
  const symbols = await page.evaluate(() => lab.data.scene.parts.filter(p => !document.querySelector(`.sch-part[data-part-id="${p.id}"]`)).map(p => p.kind));
  assert.deepEqual(symbols, [], 'each has its symbol in the diagram');
  await change('control_view', { action: { type: 'schematic', op: 'label_net', endpoint: 'x_led.A', text: 'LAMP', flag: '' } });
  await change('control_view', { action: { type: 'panel', panel: 'wiring', state: 'closed' } });

  assert.equal(await page.evaluate(() => lab.finishSaving()), true);
  const before = JSON.parse(fs.readFileSync(path.join(tmp, 'projects', 'kinds', 'project.json'), 'utf8'));
  await change('manage_project', { action: 'open', target: 'trial' });
  await change('manage_project', { action: 'open', target: 'kinds' });
  await page.waitForFunction(() => location.hash === '#kinds');
  const after = await page.evaluate(() => lab.data.scene);
  assert.deepEqual(after.parts.map(p => [p.id, p.kind, p.props]), before.scene.parts.map(p => [p.id, p.kind, p.props])); assert.equal(after.wires.length, before.scene.wires.length);
  console.log(`PASS an agent placed, configured, wired and read ${kinds.length} kinds, and operated ${operated.length}`);
};
