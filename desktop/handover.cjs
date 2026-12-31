// Handing the simulator over: from one project to the next, from a broken connection to a new one, from
// one window to another and to the end of the app. A board that stores something all the time must lose
// nothing in any of them, and no window may touch the project of the other.
// Uses an isolated LAB_ROOT, profile and port.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');

// Counts in the EEPROM: with every W, or by itself after a B until an E.
const SKETCH = `#include <EEPROM.h>
unsigned n; bool busy;
void setup() { Serial.begin(115200); EEPROM.get(0, n); Serial.println("boot " + String(n) + "."); }
void loop() { int c = Serial.read(); if (c == 'B') busy = true; if (c == 'E') busy = false; if (c == 'W' || busy) { n++; EEPROM.put(0, n); Serial.println("wrote " + String(n) + "."); } }`;

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-handover-')), packaged = process.env.BENCH_EXECUTABLE;
  const srv = net.createServer().listen(0, '127.0.0.1'); await once(srv, 'listening'); const { port } = srv.address(); srv.close();
  if (!packaged) for (const folder of ['web', 'roms', 'arduino', 'examples']) fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  const flash = n => ({ u: { kind: 'uno', eeprom: Buffer.from([n & 255, n >> 8]).toString('base64') } });
  const uno = n => ({ scene: { parts: [{ id: 'u', kind: 'uno', props: { firmware: true, usb: true }, pose: { x: 0, z: 0, r: 0 } }], wires: [] }, code: { u: { lang: 'arduino', source: SKETCH, python: '', path: '' } }, flash: flash(n) });
  const file = name => path.join(tmp, 'projects', name, 'project.json');
  for (const [name, n] of [['hand-one', 1000], ['hand-two', 2000], ['hand-three', 3000]]) { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), JSON.stringify(uno(n))); }
  const stored = name => Buffer.from(JSON.parse(fs.readFileSync(file(name), 'utf8')).flash.u.eeprom, 'base64').readUInt16LE(0);
  let instance;
  try {
    instance = await electron.launch({ executablePath: packaged || require('electron'), chromiumSandbox: true, env: { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp }, args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(packaged ? [] : ['.'])] });
    // `heard` is the last number that the board told each project, and `deaf` swallows requests for saved data
    const prepare = async page => {
      page.setDefaultTimeout(60000); page.on('pageerror', e => { console.error('pageerror:', e.message); process.exitCode = 1; });
      await page.waitForFunction(() => window.lab?.bench && window.labGuide && location.hash && lab.data.scene.parts.length);
      await page.evaluate(() => {
        const send = WebSocket.prototype.send; window.deaf = 0; window.heard = {};
        WebSocket.prototype.send = function (m) { window.wire = this; if (window.deaf > 0 && m.includes('"flush_flash"')) { window.deaf--; return; } send.call(this, m); };
        let text = ''; labGuide.on('serial', e => { text += e.text; for (const x of text.matchAll(/(?:wrote|boot) (\d+)\./g)) window.heard[e.project] = +x[1]; text = text.slice(text.lastIndexOf('.') + 1); });
        labGuide.on('opened', () => { text = ''; });
      });
      await page.waitForFunction(() => window.wire);
    };
    const tools = page => {
      const type = c => page.evaluate(c => { document.getElementById('line').value = c; document.getElementById('send').requestSubmit(); }, c);
      const at = (name, n) => page.waitForFunction(([name, n]) => window.heard[name] >= n, [name, n], { timeout: 90000 });
      return {
        type, at, heard: name => page.evaluate(n => window.heard[n], name),
        open: async name => { await page.evaluate(n => { delete window.heard[n]; }, name); await page.locator('#project').click(); await page.locator(`button:has-text("${name}")`).last().click(); },
        there: name => page.waitForFunction(h => location.hash === h, '#' + name),
        write: async (name, n) => { await type('W'); await at(name, n); },
        save: async name => { assert.equal(await page.evaluate(() => lab.finishSaving()), true); return stored(name); },
      };
    };
    const page = await instance.firstWindow(); await prepare(page); const a = tools(page);
    if (await page.evaluate(() => location.hash) !== '#hand-one') { await a.open('hand-one'); await a.there('hand-one'); }
    await a.at('hand-one', 1000);

    // The next project takes a while to load. What the board stores in that time is not lost.
    let release, asked; const slow = async route => { asked(); await new Promise(r => { release = r; }); await route.continue(); };
    const wait = new Promise(r => { asked = r; });
    await page.route('**/api/projects/hand-two*', slow); await a.open('hand-two'); await wait;
    await a.write('hand-one', 1001); release(); await a.there('hand-two'); await page.unroute('**/api/projects/hand-two*');
    await a.at('hand-two', 2000); await a.save('hand-two'); assert.equal(stored('hand-one'), 1001);
    // The same for a board that never stops storing, back and forth.
    for (const [from, to] of [['hand-two', 'hand-one'], ['hand-one', 'hand-two'], ['hand-two', 'hand-three']]) {
      await a.type('B'); const n = await a.heard(from); await a.at(from, n + 20);
      await a.open(to); await a.there(to); await a.at(to, 1); await a.save(to);
      const last = await a.heard(from); assert.ok(stored(from) >= last, `${from}: heard ${last}, stored ${stored(from)}`);
    }
    // A switch that is called off lets the bench go on.
    await a.type('B'); await page.evaluate(() => { window.deaf = 1; }); await a.open('hand-one');
    await page.locator('#unsaved').getByRole('button', { name: 'Stay here' }).click(); await a.at('hand-three', await a.heard('hand-three') + 20);
    await a.type('E'); await page.waitForTimeout(500); assert.equal(await a.save('hand-three'), await a.heard('hand-three'));
    console.log('PASS nothing is lost while projects are switched');

    // The connection breaks after a write, and the simulator takes longer than usual to answer afterwards.
    let n = await a.heard('hand-three') + 1; await a.write('hand-three', n);
    n++; await page.evaluate(() => { window.deaf = 1; }); await a.type('W'); await a.at('hand-three', n); await page.evaluate(() => { window.wire.close(); window.heard = {}; });
    await a.at('hand-three', n); assert.equal(await a.heard('hand-three'), n); assert.equal(await a.save('hand-three'), n);
    // If it never answers, the user decides. Until then the bench keeps what it has.
    n++; await a.type('W'); await a.at('hand-three', n); await page.evaluate(() => { window.deaf = 2; window.wire.close(); window.heard = {}; });
    await page.locator('#waiting').getByRole('button', { name: 'Keep waiting' }).click();
    await a.at('hand-three', n); assert.equal(await a.save('hand-three'), n);
    // A switch that comes in the same moment as the lost connection takes the last words along as well.
    n++; await a.type('W'); await a.at('hand-three', n); await page.evaluate(() => { window.deaf = 1; window.wire.close(); });
    await page.waitForFunction(() => window.wire.readyState === 1 && window.deaf === 0); await a.open('hand-one'); await a.there('hand-one'); await a.save('hand-one'); assert.equal(stored('hand-three'), n);
    console.log('PASS nothing is lost across a slow reconnect');

    // A second window opens another project. The first one keeps what it had and waits.
    await a.at('hand-one', 1); await a.type('B'); const before = await a.heard('hand-one'); await a.at('hand-one', before + 20);
    const second = instance.waitForEvent('window');
    await instance.evaluate(({ BrowserWindow }, url) => { new BrowserWindow({ width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } }).loadURL(url); }, `http://127.0.0.1:${port}/#hand-two`);
    const other = await second; await prepare(other); const b = tools(other);
    await page.locator('#elsewhere').waitFor(); await b.at('hand-two', 2000);
    assert.equal(await page.evaluate(() => lab.finishSaving()), true);
    assert.ok(stored('hand-one') >= await a.heard('hand-one')); const kept = fs.readFileSync(file('hand-one'), 'utf8');
    // Nothing that one of them does reaches the other.
    const two = await b.heard('hand-two'); await page.evaluate(() => { lab.bench.add('esp32'); lab.bench.remove(lab.data.scene.parts.at(-1).id); lab.bench.changed(); });
    await b.write('hand-two', two + 1); await b.type('B'); await b.at('hand-two', two + 20); await b.type('E'); await other.waitForTimeout(700);
    assert.equal(await b.save('hand-two'), await b.heard('hand-two')); assert.deepEqual(JSON.parse(fs.readFileSync(file('hand-one'), 'utf8')).flash, JSON.parse(kept).flash);
    assert.deepEqual(await page.evaluate(() => [Object.keys(window.heard).includes('hand-two'), lab.data.flash.u.eeprom]), [false, JSON.parse(kept).flash.u.eeprom]);
    // Escape does not close the notice, and a broken connection does not take the simulator back.
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.locator('#elsewhere').waitFor();
    await page.evaluate(() => window.wire.close()); await page.waitForTimeout(2500); await page.locator('#elsewhere').waitFor(); await b.write('hand-two', await b.heard('hand-two') + 1);
    // The first window takes it back, and now the second one waits with everything it had.
    const last = await b.heard('hand-two'), resumeAt = stored('hand-one'); await page.evaluate(() => { window.heard = {}; });
    await page.locator('#elsewhere').getByRole('button', { name: 'Use it here' }).click(); await other.locator('#elsewhere').waitFor();
    await a.at('hand-one', resumeAt); assert.equal(await a.heard('hand-one'), resumeAt); assert.equal(await page.locator('#elsewhere').count(), 0);
    assert.equal(await b.save('hand-two'), last);
    // The connection of the first window is gone in the moment the second one takes over.
    await a.type('B'); await a.at('hand-one', resumeAt + 20); await page.evaluate(() => { window.wire.close(); });
    await other.locator('#elsewhere').getByRole('button', { name: 'Use it here' }).click(); await b.at('hand-two', last);
    const lost = await a.heard('hand-one'); await page.locator('#elsewhere').waitFor(); assert.ok(await a.save('hand-one') >= lost);
    // The same, and the second window opens yet another project before the first one is back.
    await page.waitForTimeout(500); await page.evaluate(() => { delete window.heard['hand-one']; }); await page.locator('#elsewhere').getByRole('button', { name: 'Use it here' }).click(); await a.at('hand-one', lost); await other.locator('#elsewhere').waitFor();
    const start = await a.heard('hand-one'); await a.type('B'); await a.at('hand-one', start + 20);
    await page.evaluate(() => { const Real = WebSocket; window.WebSocket = class extends Real { constructor(...a) { super(window.away ? 'ws://127.0.0.1:1/' : a[0]); } }; window.away = true; window.wire.close(); });
    await other.locator('#elsewhere').getByRole('button', { name: 'Use it here' }).click(); await other.waitForFunction(() => !document.querySelector('#elsewhere') && lab.state.u?.loaded);
    await b.open('hand-three'); await b.there('hand-three'); await b.at('hand-three', 1);
    const missed = await a.heard('hand-one'); await page.evaluate(() => { window.away = false; }); await page.locator('#elsewhere').waitFor(); assert.ok(await a.save('hand-one') >= missed);
    await instance.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().sort((x, y) => x.id - y.id).at(-1).destroy(); });
    await page.locator('#elsewhere').getByRole('button', { name: 'Use it here' }).click(); await a.at('hand-one', lost);
    console.log('PASS one window at a time works with the simulator');

    // The end of the app: the bench stands still when everything is saved, and goes on if the user stays.
    await page.waitForTimeout(500); await a.type('B'); await a.at('hand-one', await a.heard('hand-one') + 20);
    assert.equal(await page.evaluate(() => lab.finishSaving({ closing: true })), true);
    await page.waitForTimeout(500); const end = await a.heard('hand-one'); await page.waitForTimeout(700);
    assert.equal(await a.heard('hand-one'), end); assert.ok([end, end + 1].includes(stored('hand-one'))); // it may stand between storing and telling
    await page.evaluate(() => lab.keepWorking()); await a.at('hand-one', end + 20);
    const gone = once(instance.process(), 'exit'); await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()).catch(() => {}); await gone; instance = null;
    assert.ok(stored('hand-one') >= end + 20);
    console.log('PASS the app closes with everything the boards stored');
  } catch (e) { for (const w of instance?.windows() ?? []) console.error(await w.evaluate(() => [location.hash, JSON.stringify(window.heard), lab.state.u?.fault, lab.mode, document.getElementById('log').textContent.slice(-300), document.getElementById('status').textContent, [...document.querySelectorAll('dialog[open]')].map(d => d.id), document.getElementById('notes').textContent, Object.entries(localStorage).filter(([k]) => /recovery/.test(k)).map(([k, v]) => { try { const { json, ...rest } = JSON.parse(v); return JSON.stringify(rest); } catch { return k; } })]).catch(String)); throw e;
  } finally {
    await instance?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch(e => { console.error(e); process.exit(1); });
