// The last thing a sketch stored belongs to its project, whatever happens in the next moment: the
// board is deleted and brought back, the connection to the simulator breaks, or the project is
// switched while a file is on its way. Uses an isolated LAB_ROOT, profile and port.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');

const SKETCH = `#include <EEPROM.h>
void setup() { Serial.begin(115200); Serial.println("boot " + String(EEPROM.read(0))); }
void loop() { if (Serial.read() == 'W') { EEPROM.write(0, EEPROM.read(0) + 1); Serial.println("wrote " + String(EEPROM.read(0))); } }`;
const HEX = ':02000000FFCF30\n:00000001FF\n';

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-last-writes-')), packaged = process.env.BENCH_EXECUTABLE;
  const srv = net.createServer().listen(0, '127.0.0.1'); await once(srv, 'listening'); const { port } = srv.address(); srv.close();
  if (!packaged) {
    for (const folder of ['web', 'roms', 'arduino', 'examples']) fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  const uno = { scene: { parts: [{ id: 'u', kind: 'uno', props: { firmware: true, usb: true }, pose: { x: 0, z: 0, r: 0 } }], wires: [] }, code: { u: { lang: 'arduino', source: SKETCH, python: '', path: '' } } };
  const flash = n => ({ u: { kind: 'uno', eeprom: Buffer.from([n]).toString('base64') } });
  const big = { scene: { parts: [...uno.scene.parts, { id: 'big', kind: 'uno', props: { firmware: true, usb: true }, pose: { x: 150, z: 0, r: 0 } }], wires: [] }, code: uno.code, flash: { ...flash(30), big: { kind: 'uno', eeprom: 'A'.repeat(1400) } } };
  const file = name => path.join(tmp, 'projects', name, 'project.json');
  for (const [name, data] of Object.entries({ 'store-one': { ...uno, flash: flash(10) }, 'store-two': { ...uno, flash: flash(50) }, 'store-big': big })) { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), JSON.stringify(data)); }
  const stored = name => { const e = JSON.parse(fs.readFileSync(file(name), 'utf8')).flash?.u; return e ? Buffer.from(e.eeprom, 'base64')[0] : null; };
  let instance;
  try {
    instance = await electron.launch({ executablePath: packaged || require('electron'), chromiumSandbox: true, env: { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp }, args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(packaged ? [] : ['.'])] });
    const page = await instance.firstWindow(); page.setDefaultTimeout(60000);
    page.on('pageerror', e => console.error('pageerror:', e.message));
    await page.waitForFunction(() => window.lab?.bench && location.hash && lab.data.scene.parts.length);
    // keep the page's connection within reach, to break it
    await page.evaluate(() => { const send = WebSocket.prototype.send; WebSocket.prototype.send = function (m) { window.wire = this; send.call(this, m); }; });
    const log = text => page.waitForFunction(t => document.getElementById('log').textContent.includes(t), text);
    const open = async name => { if (await page.evaluate(() => location.hash) !== '#' + name) { await page.locator('#project').click(); await page.locator(`button:has-text("${name}")`).last().click(); await page.waitForFunction(h => location.hash === h, '#' + name); } };
    const connected = async () => { await page.waitForFunction(() => window.wire.readyState !== 1); await page.waitForFunction(() => window.wire.readyState === 1); await page.waitForTimeout(500); };
    /// Lets the sketch store a value and does `then` in the page in the moment its message arrives.
    const store = (text, then) => page.evaluate(([text, then]) => new Promise((resolve, reject) => {
      let seen = ''; const act = new Function(`return (${then})()`);
      labGuide.waitFor('serial', e => { if (e.id !== 'u') return false; seen += e.text; if (!seen.includes(text)) return false; act(); return true; }, 30000).then(() => resolve(), reject);
      document.getElementById('line').value = 'W'; document.getElementById('send').requestSubmit();
    }), [text, String(then)]);
    const save = async name => { assert.equal(await page.evaluate(() => lab.finishSaving()), true); return stored(name); };

    // The board is deleted right after it stored something, and an undo brings both back.
    await open('store-one'); await log('boot 10');
    await store('wrote 11', () => lab.bench.remove('u'));
    await page.waitForTimeout(1200); assert.equal(await save('store-one'), null);
    await page.locator('#undo').click(); await log('boot 11'); assert.equal(await save('store-one'), 11);
    // The undo comes in the same moment, before the simulator has said anything.
    await store('wrote 12', () => { lab.bench.remove('u'); document.getElementById('undo').click(); });
    await log('boot 12'); assert.equal(await save('store-one'), 12);
    // Undo, redo and undo again in one go.
    await store('wrote 13', () => { lab.bench.remove('u'); for (const b of ['undo', 'redo', 'undo']) document.getElementById(b).click(); });
    await log('boot 13'); await page.waitForTimeout(800); assert.equal(await save('store-one'), 13);
    // Switching the firmware off and on again keeps it too.
    const firmware = on => page.evaluate(on => { const p = lab.data.scene.parts[0]; p.props = { ...p.props, firmware: on }; lab.bench.build(p); lab.bench.changed(); }, on);
    await store('wrote 14', () => { const p = lab.data.scene.parts[0]; p.props = { ...p.props, firmware: false }; lab.bench.build(p); lab.bench.changed(); });
    await page.waitForTimeout(800); assert.equal(await save('store-one'), 14);
    await firmware(true); await page.locator('#build').click(); await log('boot 14');
    // Also in one go.
    await store('wrote 15', () => { const p = lab.data.scene.parts[0], set = firmware => { p.props = { ...p.props, firmware }; lab.bench.build(p); lab.bench.changed(); }; set(false); set(true); document.getElementById('build').click(); });
    await log('boot 15'); await page.waitForTimeout(800); assert.equal(await save('store-one'), 15);
    // A new board with the name of a deleted one starts empty, and stays so.
    await store('wrote 16', () => { const same = structuredClone({ parts: lab.data.scene.parts, wires: [] }); lab.bench.remove('u'); lab.bench.travel(same); });
    await page.waitForTimeout(1200); assert.equal(await save('store-one'), null); assert.equal(await page.evaluate(() => /wrote/.test(lab.data.code.u?.source ?? '')), false);
    await page.locator('#undo').click(); await page.locator('#undo').click();
    await log('boot 16'); assert.equal(await save('store-one'), 16);
    console.log('PASS last writes of deleted and restored boards');

    // The connection breaks right after a write. Until it is back the page does not call the project saved.
    await store('wrote 17', () => window.wire.close());
    assert.equal(await page.evaluate(() => lab.finishSaving()), false);
    await page.evaluate(() => { document.getElementById('log').textContent = ''; }); await log('boot 17'); assert.equal(await save('store-one'), 17);
    // The same with the board deleted and restored while there is no connection.
    await store('wrote 18', () => { window.wire.close(); });
    await page.evaluate(() => { lab.bench.remove('u'); document.getElementById('undo').click(); });
    await log('boot 18'); assert.equal(await save('store-one'), 18);
    // Afterwards the history works as before.
    await store('wrote 19', () => { lab.bench.remove('u'); document.getElementById('undo').click(); });
    await log('boot 19'); assert.equal(await save('store-one'), 19);
    console.log('PASS last writes across a lost connection');

    // The connection breaks in the moment the firmware is switched off, before or after the simulator hears of it.
    await store('wrote 20', () => { const p = lab.data.scene.parts[0]; p.props = { ...p.props, firmware: false }; lab.bench.build(p); lab.bench.changed(); window.wire.close(); });
    assert.equal(await page.evaluate(() => lab.finishSaving()), false);
    await connected(); assert.equal(await save('store-one'), 20);
    await firmware(true); await page.locator('#build').click(); await log('boot 20');
    await store('wrote 21', () => { window.wire.close(); const p = lab.data.scene.parts[0]; p.props = { ...p.props, firmware: false }; lab.bench.build(p); lab.bench.changed(); });
    await connected(); assert.equal(await save('store-one'), 21);
    await firmware(true); await page.locator('#build').click(); await log('boot 21');
    console.log('PASS firmware switched off as the connection breaks');

    // An undo switches the firmware on again, with its program.
    await firmware(false); await page.waitForTimeout(1000);
    assert.ok(!await page.evaluate(() => lab.state.u?.loaded));
    await page.locator('#undo').click(); await page.waitForFunction(() => lab.state.u?.loaded); await page.waitForTimeout(300);
    // An erase right after an undo is not overruled by the last words of the board from before it.
    await store('wrote 22', () => { lab.bench.remove('u'); document.getElementById('undo').click(); lab.bench.select('u'); [...document.querySelectorAll('#inspector button')].find(b => /Erase saved data/.test(b.textContent)).click(); });
    await page.waitForTimeout(1200); assert.equal(await save('store-one'), null);
    await page.locator('#build').click(); await log('boot 255');
    await store('wrote 0', () => {}); await store('wrote 1', () => {}); assert.equal(await save('store-one'), 1);
    // Another kind of board under the same name has neither the code nor the data, and an undo brings both back.
    await page.evaluate(() => { const next = structuredClone({ parts: lab.data.scene.parts, wires: [] }); next.parts[0].kind = 'nano'; lab.bench.travel(next); });
    await page.waitForTimeout(800); assert.equal(await save('store-one'), null); assert.equal(await page.evaluate(() => /wrote/.test(lab.data.code.u?.source ?? '')), false);
    await page.locator('#undo').click(); await log('boot 1'); assert.equal(await save('store-one'), 1);
    await page.locator('#redo').click(); await page.waitForTimeout(500); assert.equal(await page.evaluate(() => /wrote/.test(lab.data.code.u?.source ?? '')), false); assert.equal(await save('store-one'), null);
    await page.locator('#undo').click(); await log('boot 1');
    for (let n = 2; n <= 19; n++) await store('wrote ' + n, () => {});
    assert.equal(await save('store-one'), 19);
    console.log('PASS undo of a switch, an erase and another kind');

    // Without a connection a file is refused, whatever board the simulator still has.
    let asked = 0; await page.route('**/api/firmware/**', route => { asked++; return route.continue(); });
    await page.evaluate(() => window.wire.close());
    await page.locator('#bin').setInputFiles({ name: 'spin.hex', mimeType: 'text/plain', buffer: Buffer.from(HEX) });
    await page.waitForFunction(() => /not connected/.test(document.getElementById('notes').textContent) || /stopped/.test(document.getElementById('status')?.textContent ?? '')); assert.equal(asked, 0);
    await page.unroute('**/api/firmware/**'); await connected(); await page.waitForTimeout(500);

    // Saved data that no board can use stays, and does not keep the other board from being saved.
    await open('store-big'); await log('boot 30'); await store('wrote 31', () => {});
    assert.equal(await save('store-big'), 31);
    assert.equal(JSON.parse(fs.readFileSync(file('store-big'), 'utf8')).flash.big.eeprom.length, 1400);
    await open('store-one'); await log('boot 19');
    console.log('PASS refused files and unusable data');

    // A file that is still on its way when the project is switched does not end up on the next project's board.
    let release; const held = new Promise(r => { release = r; });
    let arrived; const waiting = new Promise(r => { arrived = r; });
    await page.route('**/api/firmware/**', async route => { arrived(); await held; await route.continue(); });
    await page.locator('#bin').setInputFiles({ name: 'spin.hex', mimeType: 'text/plain', buffer: Buffer.from(HEX) }); await waiting;
    await open('store-two'); await log('boot 50');
    const answered = page.waitForResponse('**/api/firmware/**'); release(); assert.equal((await answered).status(), 200);
    await page.waitForTimeout(700);
    await store('wrote 51', () => {}); // its own sketch still runs
    assert.equal(await save('store-two'), 51); assert.equal(stored('store-one'), 19); assert.doesNotMatch(await page.locator('#log').innerText(), /Loaded AVR \.hex/);
    // To its own board it still goes.
    await page.unroute('**/api/firmware/**');
    await page.locator('#bin').setInputFiles({ name: 'spin.hex', mimeType: 'text/plain', buffer: Buffer.from(HEX) }); await log('Loaded AVR .hex');
    console.log('PASS a late file does not reach another project');
  } finally {
    await instance?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch(e => { console.error(e); process.exit(1); });
