// The way in: the empty bench, the gallery of examples and every example itself, opened as a student would.
// node desktop/lessons.cjs [--only=first-light,…] [--without-arduino] [--install-core] [--shots=folder]
// --install-core downloads the AVR core (50 MB) into a temporary folder through the button in the gallery.
'use strict';
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict'), crypto = require('node:crypto'), fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const { once } = require('node:events');
const option = name => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
const without = process.argv.includes('--without-arduino'), installs = process.argv.includes('--install-core'), shots = option('shots');
const folders = fs.readdirSync('examples').filter(n => fs.existsSync(`examples/${n}/project.json`)), about = n => JSON.parse(fs.readFileSync(`examples/${n}/about.json`));
const wanted = (option('only')?.split(',') ?? folders).filter(n => !without || !about(n).needs.length);
const digest = () => crypto.createHash('sha256').update(folders.map(n => fs.readFileSync(`examples/${n}/project.json`)).join('')).digest('hex');

/// What each example has to do, with a hand on its controls. `touch` is that hand.
const T = 420000, log = () => document.querySelector('#log').innerText;
const until = (page, f, arg, timeout = T) => page.waitForFunction(f, arg, { timeout, polling: 200 });
const touch = (page, id, value) => page.evaluate(([id, value]) => lab.bench.on.touch(id, value), [id, value]);
const printed = async (page, text) => { try { await until(page, t => document.querySelector('#log').innerText.includes(t), text); } catch (e) { throw Error(`"${text}" never came. The board said: ${await page.evaluate(log)}`, { cause: e }); } };
const CHECKS = {
  async 'first-light'(page) {
    await until(page, () => lab.state.light?.ma > 2, null, 60000); await until(page, () => lab.state.light.ma < 0.1, null, 20000);
    await printed(page, 'on\noff\non');
  },
  async 'night-light'(page) {
    await until(page, () => lab.state.light?.ma >= 0 && document.querySelector('#log').innerText.includes('light:'), null, 60000);
    await touch(page, 'eye', 1); await until(page, () => lab.state.light.ma < 0.4, null, 40000);
    await touch(page, 'eye', 0.05); await until(page, () => lab.state.light.ma > 2.5, null, 40000);
  },
  async 'reaction-game'(page) {
    await until(page, () => lab.state.light?.ma > 2, null, 90000);
    await touch(page, 'press', 1); await printed(page, 'your time:'); await touch(page, 'press', 0);
  },
  async 'weather-station'(page) {
    await printed(page, '22.0 C'); await touch(page, 'sensor', 0.6); await printed(page, '35.0 C');
    await until(page, () => JSON.stringify(lab.state.screen).length > 100, null, 20000);
  },
  async 'uno-screen'(page) {
    await touch(page, 'knob', 0); await printed(page, '0.0'); await touch(page, 'knob', 1); await printed(page, '5.00');
    await until(page, () => /Knob: (4\.9|5\.0)/.test(String.fromCharCode(...lab.state.screen?.text ?? [])), null, 40000);
  },
  async 'parking-sensor'(page) {
    await touch(page, 'eyes', 1); await until(page, () => lab.state.far?.ma > 1);
    await touch(page, 'eyes', 0.012); await until(page, () => lab.state.near?.ma > 1 && lab.state.far.ma < 0.5, null, 40000);
  },
  async 'plant-watering'(page) {
    await touch(page, 'tank', 0.9); await touch(page, 'soil', 0); await printed(page, 'watering'); await until(page, () => lab.state.pump?.rpm > 1000, null, 20000);
    await touch(page, 'soil', 1); await printed(page, 'fine'); await until(page, () => lab.state.pump.rpm < 100, null, 20000);
    await touch(page, 'tank', 0); await printed(page, 'tank empty');
  },
  async 'remote-lamp'(page) { await printed(page, 'Press a key'); await press(page, 'control', '2'); await printed(page, 'key 0x18'); },
  async 'desk-clock'(page) { await until(page, () => /\d\d:\d\d:\d\d/.test(document.querySelector('#log').innerText)); const now = new Date(), time = await page.evaluate(log); assert.ok([0, 1, 2, 59].some(d => time.includes(`${String(now.getHours()).padStart(2, 0)}:${String((now.getMinutes() + 60 - d) % 60).padStart(2, 0)}`)), time); },
  async 'door-lock'(page) { await printed(page, 'Ready'); await touch(page, 'reader', 1); await printed(page, 'DE AD BE EF'); await until(page, () => lab.state.bolt?.angle > 60, null, 40000); },
  async 'lamp-page'(page) { await printed(page, 'Open http://192.168.4.1'); await until(page, () => lab.state.pc?.ip?.startsWith('192.168.4.')); },
  async 'esp8266-servo-link'(page) { await until(page, () => lab.state.turn1); await touch(page, 'turn1', 120); await until(page, () => lab.state.arm1?.angle > 90); },
  async 'home-network'(page) { await until(page, () => lab.state.pc?.ip); await touch(page, 'knob', 0.9); await until(page, () => lab.state.glow?.ma > 2); },
  async 'servo-mirror'(page) {
    // the arms start at 90 degrees, so only two running programs bring all three to both places
    await until(page, () => lab.state.turn1);
    for (const to of [[35, 70, 120], [130, 45, 60]]) {
      for (const [i, angle] of to.entries()) await touch(page, `turn${i + 1}`, angle);
      await until(page, to => to.every((a, i) => Math.abs(lab.state[`arm${i + 1}`]?.angle - a) < 8), to, 60000);
    }
  },
};
const press = (page, id, key) => page.evaluate(async ([id, key]) => { const wait = ms => new Promise(r => setTimeout(r, ms)); lab.bench.on.touch(id, key); await wait(500); lab.bench.on.touch(id, null); }, [id, key]);

/// The gallery, the card and the menu, with the keyboard as well as the mouse.
async function gallery(page) {
  assert.equal(await page.locator('#empty').isVisible(), true);
  await page.locator('#borrow').focus(); await page.keyboard.press('Enter');
  const cards = page.locator('#gallery li button'); await cards.first().waitFor();
  assert.equal(await cards.count(), folders.length);
  for (const card of await cards.all()) for (const part of ['b', 'span', 'em', 'small']) assert.ok((await card.locator(part).innerText()).trim().length > 5, await card.innerText());
  await until(page, () => labGuide.coresKnown, null, 30000); await page.waitForTimeout(300);
  const texts = await cards.allInnerTexts(); assert.match(texts[0], /Blink an LED[^]*Runs without Arduino/);
  if (without) { assert.ok(texts.some(t => /Install Arduino CLI and the Arduino AVR core first/.test(t)), texts.join('\n')); assert.equal(await page.locator('#gallery .how').isVisible(), true); }
  await until(page, () => [...document.querySelectorAll('#gallery img')].every(i => i.complete && i.naturalWidth), null, 20000);
  if (shots) await page.screenshot({ path: path.join(shots, `gallery${without ? '-without-arduino' : ''}.png`) });
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#gallery').isVisible(), false);
  // the first button of the empty bench goes straight to a running circuit
  const start = Date.now(); await page.locator('#lesson').click();
  await until(page, () => lab.state.light?.ma > 2, null, 60000); console.log(`An LED blinked ${((Date.now() - start) / 1000).toFixed(1)} s after one click`);
  const card = page.locator('#guide'); assert.match(await card.innerText(), /Blink an LED[^]*Try[^]*Look at/);
  if (shots) await page.screenshot({ path: path.join(shots, 'guide.png') });
  await page.evaluate(() => lab.bench.select('light')); assert.equal(await card.isVisible(), false); await page.evaluate(() => lab.bench.select(null)); assert.equal(await card.isVisible(), true);
  await card.getByRole('button', { name: 'Close' }).click(); assert.equal(await card.isVisible(), false); assert.equal(await page.evaluate(() => lab.data.guide.closed), true);
  await page.locator('#project').click(); await page.getByRole('menuitem', { name: 'About this project' }).click(); assert.equal(await card.isVisible(), true);
}
async function keys(page) {
  await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press('?'); const list = page.locator('#keys'); await list.waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, 'keys.png') });
  const box = await list.boundingBox(), size = await page.evaluate(() => [innerWidth, innerHeight]); assert.ok(box.y >= 0 && box.y + box.height <= size[1], JSON.stringify(box));
  await page.keyboard.press('Escape'); assert.equal(await list.isVisible(), false);
}
/// What goes wrong is said in plain words, at the place where it can be put right.
async function troubles(page) {
  const notes = text => until(page, text => document.getElementById('notes').textContent.includes(text), text, 60000);
  if (without) {
    await page.evaluate(() => labGuide.browse()); await page.locator('#gallery [data-example="servo-mirror"]').click();
    await until(page, () => /is open, but cannot run yet\. Install Arduino CLI and the Arduino ESP32 core first/.test(document.getElementById('a11y-status').textContent), null, 30000);
    await notes('This needs Arduino CLI, which is not on this computer'); assert.doesNotMatch(await page.locator('#notes').innerText(), /os error/);
  }
  await page.evaluate(() => labGuide.createProjectFromExample('first-light', 'python error'));
  await until(page, () => lab.state.light?.ma > 2, null, 60000);
  await page.evaluate(() => { monaco.editor.getEditors()[0].setValue('from machine import Pin\nPin(18, Pin.OUT).on()\ndef wrong():\n    return not_there\nwrong()\n'); document.getElementById('build').click(); });
  await notes("Line 4: NameError: name 'not_there' isn't defined"); await notes('its pins stay as they were');
  assert.deepEqual(await page.evaluate(() => monaco.editor.getModelMarkers({ owner: 'build' }).map(m => m.startLineNumber)), [4]); assert.ok(await page.evaluate(() => lab.state.light.ma > 2));
  await page.evaluate(() => { monaco.editor.getEditors()[0].setValue('print("fine now")\n'); document.getElementById('build').click(); }); await printed(page, 'fine now');
  assert.doesNotMatch(await page.locator('#notes').innerText(), /NameError/);
  console.log('PASS messages about what is missing or wrong');
}

/// A project leaves as a file and comes back, and a file from a stranger cannot reach this computer's files.
async function files(page, tmp) {
  const name = await page.evaluate(() => labGuide.createProjectFromExample('first-light', 'file check')); assert.equal(name, 'file-check');
  const text = await page.evaluate(async () => { const { projectFile } = await import('./share.js'); return projectFile('file-check', { ...lab.data, flash: { board: { secret: 1 } }, code: { board: { ...lab.data.code.board, path: '/etc/passwd' } } }); });
  assert.doesNotMatch(text, /passwd|secret/);
  const file = path.join(tmp, 'handed in.bench.json'); fs.writeFileSync(file, text);
  await page.locator('#project').click();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('menuitem', { name: 'Open a file' }).click()]); await chooser.setFiles(file);
  await until(page, () => location.hash === '#file-check-2' && lab.state.light?.ma > 2, null, 60000);
  await page.locator('#project').click(); await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await until(page, () => location.hash === '#file-check-2-2' && lab.bench.parts.size === 4, null, 30000);
  const refused = await page.evaluate(async () => {
    const { readProjectFile } = await import('./share.js'), out = [], scene = { parts: [], wires: [] };
    for (const raw of ['hello', '{"a":1}', { bench: 2, data: { scene } }, { bench: 1, name: 'x', data: { scene, evil: 1 } }, { scene: { parts: [{ id: 'a', kind: 'nothing-like-this', pose: { x: 0, z: 0 } }], wires: [] } }, '{"scene":{"parts":[],"wires":[],"__proto__":{"x":1}}}', { scene: { parts: Array.from({ length: 5000 }, (_, i) => ({ id: 'r' + i, kind: 'resistor', pose: { x: 0, z: 0 } })), wires: [] } }])
      try { await readProjectFile(new File([typeof raw === 'string' ? raw : JSON.stringify(raw)], 'x.json')); out.push('taken'); } catch (e) { out.push(e.message); }
    const path = await readProjectFile(new File([JSON.stringify({ scene: { parts: [{ id: 'b', kind: 'esp32', pose: { x: 0, z: 0 } }], wires: [] }, code: { b: { lang: 'file', path: '/etc/passwd' } } })], 'x.json'));
    return { out, path: JSON.stringify(path) };
  });
  assert.ok(refused.out.every(o => o !== 'taken' && o.length > 10), JSON.stringify(refused.out)); assert.doesNotMatch(refused.path, /passwd|"file"/);
  console.log('PASS project files');
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-lessons-')), before = digest(), server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening'); const port = server.address().port; server.close();
  for (const folder of ['web', 'roms', 'examples', 'arduino']) fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  // The compiled cores and sketches are shared, named after what they contain, so that a check waits for its own sketch only.
  if (!installs && !without) {
    fs.mkdirSync(path.join(tmp, '.cache'));
    for (const [name, from] of [['images', process.env.BENCH_TEST_IMAGES || '.cache/images'], ['build', '.cache/build'], ['esp8266', '.cache/esp8266']]) if (fs.existsSync(from)) fs.symlinkSync(path.resolve(from), path.join(tmp, '.cache', name), 'junction');
  }
  fs.mkdirSync(path.join(tmp, 'projects/check'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'projects/check/project.json'), JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp, ...(without && { ARDUINO_CLI: path.join(tmp, 'no-such-program'), PATH: tmp }), ...(installs && { ARDUINO_DIRECTORIES_DATA: path.join(tmp, 'arduino-data'), ARDUINO_DIRECTORIES_DOWNLOADS: path.join(tmp, 'arduino-downloads') }) };
  let app; const failed = [];
  try {
    app = await electron.launch({ executablePath: require('electron'), chromiumSandbox: true, env, args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'] });
    const page = await app.firstWindow(), errors = []; page.on('pageerror', e => { errors.push(e.message); console.error('PAGE', e.stack); });
    await until(page, () => window.lab?.bench && window.monaco?.editor && window.labGuide?.browse && location.hash === '#check', null, 60000);
    if (installs) {
      await page.evaluate(() => labGuide.browse()); const button = page.locator('[data-core="arduino:avr"]'); await button.waitFor({ timeout: 60000 }); await button.click();
      assert.equal(await button.isDisabled(), true); await until(page, () => labGuide.hasArduinoCore('uno'), null, 600000); await button.waitFor({ state: 'detached' });
      assert.ok(fs.existsSync(path.join(tmp, 'arduino-data/packages/arduino/hardware/avr'))); console.log('PASS installing an Arduino core from the gallery'); await page.keyboard.press('Escape');
    }
    if (!option('only') || option('only').includes('gallery')) { await gallery(page); await files(page, tmp); await troubles(page); await keys(page); }
    for (const name of wanted.filter(n => folders.includes(n)).sort((a, b) => about(a).order - about(b).order)) {
      const start = Date.now();
      try {
        assert.ok(CHECKS[name], `no check for ${name}`);
        await page.evaluate(() => labGuide.browse()); await page.locator(`#gallery [data-example="${name}"]`).click();
        await until(page, n => !document.querySelector('#gallery').open && lab.data.guide?.title === n, about(name).title, 60000);
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#notes .bad')].map(n => n.innerText)), []);
        await CHECKS[name](page);
        console.log(`PASS ${name} ${((Date.now() - start) / 1000).toFixed(0)} s`);
      } catch (e) { failed.push(name); console.error(`FAIL ${name}`, e); }
      if (shots) { await page.evaluate(() => lab.bench.fit(0)); await page.waitForTimeout(400); await page.screenshot({ path: path.join(shots, `${name}.png`) }); }
    }
    assert.deepEqual(errors, []);
    await app.close(); app = null;
    assert.equal(digest(), before, 'an example was changed');
    assert.deepEqual(failed, []);
    console.log(`PASS the gallery and ${wanted.length} examples`);
  } finally { await app?.close().catch(() => {}); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
