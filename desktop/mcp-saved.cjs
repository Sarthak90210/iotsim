// What boards keep without power, through an agent's checkpoints, a deleted board, undo, an imported
// project and a .hex file: every board must run with the data that its project says it has.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const counter = name => `#include <EEPROM.h>
void setup() {
  Serial.begin(115200);
  int n = EEPROM.read(0) == 255 ? 1 : EEPROM.read(0) + 1;
  EEPROM.write(0, n);
  Serial.println("${name} start " + String(n));
}
void loop() {}`;

module.exports = async ({ page, call, mutate, tmp }) => {
  const file = path.join(tmp, 'projects', 'saved', 'project.json');
  const seen = (id, text) => page.waitForFunction(([id, text]) => { document.querySelector(`#boards [data-id="${id}"]`)?.click(); return document.getElementById('log').textContent.includes(text); }, [id, text], { timeout: 120000 });
  const save = async () => { assert.equal(await page.evaluate(() => lab.finishSaving()), true); return JSON.parse(fs.readFileSync(file, 'utf8')); };
  const first = entry => Buffer.from(entry.eeprom, 'base64')[0];
  await mutate('create_project', { name: 'saved' });
  await page.waitForFunction(() => location.hash === '#saved');
  await mutate('edit_circuit', { operations: [{ op: 'add', id: 'a', kind: 'uno', props: { firmware: true } }, { op: 'add', id: 'b', kind: 'nano', props: { firmware: true } }] });
  for (const id of ['a', 'b']) {
    await mutate('edit_firmware', { board: id, lang: 'arduino', source: counter(id) });
    await mutate('build_and_run', { board: id, timeoutMs: 0 });
    await seen(id, `${id} start 1`);
  }

  // A checkpoint brings back the saved data as well, and the board starts again with it.
  assert.equal(first((await save()).flash.a), 1);
  const { checkpointId } = (await mutate('manage_project', { action: 'checkpoint', label: 'one start' })).untrustedData;
  assert.match(checkpointId, /^cp-/);
  await page.evaluate(() => lab.bench.select('a'));
  for (const n of [2, 3]) { await page.locator('#boards [data-id="a"]').click(); await page.locator('#reset').click(); await seen('a', `a start ${n}`); }
  assert.equal(first((await save()).flash.a), 3);
  await mutate('manage_project', { action: 'restore', checkpointId });
  await seen('a', 'a start 2');
  assert.equal(first((await save()).flash.a), 2);

  // A checkpoint of a board whose program was off, restored while the program runs: the last words of
  // the running board are about the data before the restore.
  const power = firmware => page.evaluate(on => { const p = lab.data.scene.parts.find(p => p.id === 'a'); p.props = { ...p.props, firmware: on }; lab.bench.build(p); lab.bench.changed(); }, firmware);
  await power(false); await page.waitForTimeout(800); assert.equal(first((await save()).flash.a), 2);
  const off = (await mutate('manage_project', { action: 'checkpoint', label: 'program off' })).untrustedData.checkpointId;
  await power(true); await page.locator('#boards [data-id="a"]').click(); await page.locator('#build').click(); await seen('a', 'a start 3');
  await mutate('manage_project', { action: 'restore', checkpointId: off });
  await page.waitForTimeout(1200);
  assert.equal(first((await save()).flash.a), 2);
  await power(true); await page.evaluate(() => { document.getElementById('log').textContent = ''; }); await page.locator('#boards [data-id="a"]').click(); await page.locator('#build').click(); await seen('a', 'a start 3');
  await mutate('manage_project', { action: 'restore', checkpointId });
  await seen('a', 'a start 2');

  // A deleted board takes its program and data along. Undo brings them back, a new board has neither.
  await mutate('edit_circuit', { operations: [{ op: 'remove', id: 'b' }] });
  let now = await save();
  assert.deepEqual([Object.keys(now.code), Object.keys(now.flash)], [['a'], ['a']]);
  await mutate('manage_project', { action: 'checkpoint', label: 'without b' });
  await mutate('edit_circuit', { operations: [{ op: 'add', id: 'b', kind: 'nano', props: { firmware: true } }] });
  await page.waitForTimeout(1500);
  now = await save();
  assert.ok(!/start/.test(now.code.b?.source ?? '') && !now.flash.b, JSON.stringify(now.code.b));
  await page.locator('#undo').click();
  await page.locator('#undo').click();
  await seen('b', 'b start 3');
  now = await save();
  assert.match(now.code.b.source, /start/);
  assert.equal(first(now.flash.b), 3);
  await page.locator('#redo').click();
  assert.equal((await save()).code.b, undefined);
  await page.locator('#undo').click();
  await seen('b', 'b start 4');

  // The same project from a file, with other data in it, replaces what the running boards hold.
  now = await save();
  now.flash = { a: { kind: 'uno', eeprom: Buffer.from([40]).toString('base64') } };
  await mutate('manage_project', { action: 'import_json', data: { scene: now.scene, code: now.code, flash: now.flash } });
  await seen('a', 'a start 41');
  await seen('b', 'b start 1');
  now = await save();
  assert.deepEqual([first(now.flash.a), first(now.flash.b)], [41, 1]);

  // A .hex file from another toolchain, chosen in the window. One for a larger chip is refused.
  await page.locator('#boards [data-id="a"]').click();
  await page.locator('#lang').click();
  assert.equal(await page.getByRole('menuitemradio', { name: 'MicroPython' }).or(page.getByRole('menuitem', { name: 'MicroPython' })).count(), 0);
  await page.getByText('Another toolchain', { exact: true }).click();
  assert.match(await page.locator('#file').innerText(), /Intel HEX/);
  assert.doesNotMatch(await page.locator('#file').innerText(), /ESP-IDF|starts at address 0/);
  const record = (at, bytes) => { const all = [bytes.length, at >> 8, at & 255, 0, ...bytes]; return ':' + [...all, -all.reduce((x, y) => x + y) & 255].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase(); };
  // sbi DDRB,5; sbi PORTB,5; rjmp .: the light on pin 13
  const light = path.join(tmp, 'light.hex'), large = path.join(tmp, 'large.hex'), note = path.join(tmp, 'note.hex'), end = ':00000001FF\n';
  fs.writeFileSync(light, record(0, [0x25, 0x9a, 0x2d, 0x9a, 0xff, 0xcf]) + '\n' + end);
  fs.writeFileSync(large, ':020000040001F9\n' + record(0, [0xff, 0xcf]) + '\n' + end);
  fs.writeFileSync(note, 'nothing');
  const says = text => page.waitForFunction(text => document.getElementById('notes').textContent.includes(text), text, { timeout: 20000 });
  await page.locator('#bin').setInputFiles(light);
  await page.waitForFunction(() => lab.state.a?.pins.D13 > 4, null, { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById('build').textContent === 'Upload');
  await page.locator('#bin').setInputFiles(note);
  await says('not a valid Intel HEX');
  await page.locator('#bin').setInputFiles(large);
  await page.waitForFunction(() => { const t = document.getElementById('notes').textContent; return t && !t.includes('not a valid Intel HEX (.hex)'); }, null, { timeout: 20000 });
  // A path loads by itself, and again when the file changes.
  await page.locator('#path').fill(light); await page.locator('#path').press('Tab'); await page.locator('#build').click();
  await page.waitForFunction(() => lab.state.a?.pins.D13 > 4 && !document.getElementById('notes').textContent.includes('HEX'), null, { timeout: 20000 });
  now = await save();
  assert.deepEqual([now.code.a.lang, now.code.a.path], ['file', light]);
  console.log('PASS checkpoints, import, deleted boards, undo and HEX files keep code and saved data together');
};
