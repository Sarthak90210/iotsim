// End-to-end Electron test for ESP32 persistent flash, explicit flush on
// immediate close/switch, unknown part kind preservation, /api/examples?meta=1
// and window.labGuide hooks. Uses an isolated LAB_ROOT and fresh profile.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const SKETCH = String.raw`#include <Preferences.h>
#include <EEPROM.h>
Preferences prefs;
void report(const char* tag) {
  prefs.begin("bench", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  EEPROM.begin(64);
  uint8_t e = EEPROM.read(0); if (e == 0xff) e = 0;
  e += 1;
  EEPROM.write(0, e);
  EEPROM.commit();
  Serial.printf("%s n=%lu e=%u\n", tag, (unsigned long)n, e);
}
void setup() {
  Serial.begin(115200);
  report("BOOT");
}
void loop() {
  if (Serial.available()) {
    int ch = Serial.read();
    if (ch == 'W') report("WROTE");
  }
  delay(20);
}`;

async function unusedPort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  return port;
}

async function launchApp(env, tmp, profileName, hash) {
  const packaged = process.env.BENCH_EXECUTABLE;
  const instance = await electron.launch({
    executablePath: packaged || require('electron'),
    chromiumSandbox: true,
    env,
    args: ['--user-data-dir=' + path.join(tmp, profileName), ...(packaged ? [] : ['.'])],
  });
  const page = await instance.firstWindow();
  page.on('pageerror', e => console.error('pageerror:', e.message));
  await page.waitForFunction(h => window.lab?.bench && (!h || location.hash === h), hash || '', { timeout: 45000 });
  assert.deepEqual(
    await instance.evaluate(({ BrowserWindow }) => {
      const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
    }),
    [true, true, false],
  );
  assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
  await page.waitForFunction(() => !!window.monaco?.editor, { timeout: 45000 });
  return { instance, page };
}

async function closeApp(instance, port) {
  const exited = once(instance.process(), 'exit');
  await instance.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http://127.0.0.1'));
    win.close();
  });
  const timer = AbortSignal.timeout(12000);
  await Promise.race([exited, once(timer, 'abort').then(() => { throw new Error('Close timed out'); })]);
  await delay(100);
  await assert.rejects(fetch('http://127.0.0.1:' + port));
}

function makeProject(tmp, name, data) {
  const file = path.join(tmp, 'projects', name, 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

async function waitLog(page, pattern, timeout = 120000) {
  await page.waitForFunction(
    re => new RegExp(re).test(document.getElementById('log')?.textContent || ''),
    pattern.source,
    { timeout },
  );
  return page.evaluate(() => document.getElementById('log').textContent);
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-flash-'));
  const port = await unusedPort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  const packaged = process.env.BENCH_EXECUTABLE;

  if (!packaged) {
    for (const folder of ['web', 'roms', 'arduino']) {
      fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
    }
    // Copy examples into tmp so we can add a fixture with about.json without touching repo examples.
    fs.cpSync(path.resolve('examples'), path.join(tmp, 'examples'), { recursive: true });
    // Share the warm ESP32 build cache through symlinks.
    fs.mkdirSync(path.join(tmp, '.cache'), { recursive: true });
    for (const name of ['build', 'images']) {
      const src = path.resolve('.cache', name);
      if (fs.existsSync(src)) fs.symlinkSync(src, path.join(tmp, '.cache', name), 'junction');
    }
  }

  // A package only offers its own examples, so there the checks use its first two.
  const demo = packaged ? 'first-light' : 'demo-lesson';
  const demoAbout = packaged ? JSON.parse(fs.readFileSync('examples/first-light/about.json', 'utf8')) : { title: 'Demo Lesson Title', order: -2, needs: ['esp32:esp32'] };
  const demoDir = path.join(tmp, 'examples', 'demo-lesson');
  fs.mkdirSync(demoDir, { recursive: true });
  fs.writeFileSync(path.join(demoDir, 'project.json'), JSON.stringify({
    scene: { parts: [{ id: 'r1', kind: 'resistor', props: { ohms: 330 }, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
    code: {},
  }));
  fs.writeFileSync(path.join(demoDir, 'about.json'), JSON.stringify({
    title: 'Demo Lesson Title',
    goal: 'Verify metadata',
    needs: ['esp32:esp32'],
    try: 'Turn it',
    look: 'Watch the band',
    order: -2,
  }));
  const demoDir2 = path.join(tmp, 'examples', 'demo-second');
  fs.mkdirSync(demoDir2, { recursive: true });
  fs.writeFileSync(path.join(demoDir2, 'project.json'), JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));
  fs.writeFileSync(path.join(demoDir2, 'about.json'), JSON.stringify({ title: 'Second Lesson', order: -1 }));

  const baseEsp = {
    scene: { parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] },
    code: { board1: { lang: 'arduino', source: SKETCH, python: '', path: '' } },
  };
  const fileA = makeProject(tmp, 'flash-a', baseEsp);
  const fileB = makeProject(tmp, 'flash-b', baseEsp);
  const unknownOriginal = {
    scene: {
      parts: [
        { id: 'r1', kind: 'resistor', props: { ohms: 470 }, pose: { x: 0, z: 0, r: 0 } },
        { id: 'mystery1', kind: 'quantum_sensor', name: 'Mystery', props: { gain: 42 }, pose: { x: 40, z: 20, r: 0 } },
      ],
      wires: [{ a: 'mystery1.OUT', b: 'r1.1', color: '#ff0000' }],
      plugs: [{ a: 'mystery1.GND', b: 'bb1.a1' }],
    },
    code: { mystery1: { lang: 'arduino', source: '// future board', python: '', path: '' } },
    flash: { mystery1: { 10: 'AAAA' } },
    probes: ['mystery1.OUT'],
  };
  const fileUnknown = makeProject(tmp, 'unknown-kind', unknownOriginal);
  const fileCorrupt = makeProject(tmp, 'wrong-flash', {
    ...baseEsp,
    flash: { board1: { 9: 'AQIDBA==' } },
  });

  let instance;
  try {
    // 1. First session: test /api/examples, window.labGuide, NVS+EEPROM write, immediate close (<500ms).
    let app = await launchApp(env, tmp, 'profile-1', '#flash-a');
    instance = app.instance;
    const page1 = app.page;

    const apiCheck = await page1.evaluate(async () => {
      const legacy = await (await fetch('/api/examples')).json();
      const meta = await (await fetch('/api/examples?meta=1')).json();
      await window.labGuide.coresReady;
      const pausedPromise = window.labGuide.waitFor('running', e => e.running === false, 5000);
      document.getElementById('run').click();
      const pausedEv = await pausedPromise;
      const runningPromise = window.labGuide.waitFor('running', e => e.running === true, 5000);
      document.getElementById('run').click();
      const runningEv = await runningPromise;
      return { legacy, meta, hasEsp32: window.labGuide.hasArduinoCore('esp32'), pausedEv, runningEv };
    });
    assert.equal(apiCheck.pausedEv.running, false);
    assert.ok(Array.isArray(apiCheck.legacy) && apiCheck.legacy.includes(demo));
    assert.ok(Array.isArray(apiCheck.meta.examples) && Array.isArray(apiCheck.meta.cores));
    const demoMeta = apiCheck.meta.examples.find(e => e.name === demo);
    assert.equal(demoMeta?.about?.title, demoAbout.title);
    assert.equal(demoMeta?.about?.order, demoAbout.order);
    assert.deepEqual(demoMeta?.about?.needs, demoAbout.needs);
    assert.equal(apiCheck.meta.examples[0]?.name, demo, 'examples with lowest order come first');
    if (!packaged) assert.equal(apiCheck.meta.examples[1]?.name, 'demo-second', 'examples sorted by order');
    const orders = apiCheck.meta.examples.map(e => e.about?.order ?? 999);
    assert.deepEqual(orders, [...orders].sort((a, b) => a - b), 'examples sorted by order');
    assert.equal(apiCheck.runningEv.running, true);
    assert.equal(apiCheck.hasEsp32, apiCheck.meta.cores.includes('esp32:esp32'));

    // Check create dialog uses about.title.
    await page1.locator('#project').click();
    await page1.locator('[role="menuitem"]:has-text("New project"), button:has-text("New project")').first().click();
    await page1.waitForSelector('#create[open]');
    const optionText = await page1.locator(`#create-start option[value="${demo}"]`).textContent();
    assert.equal(optionText, demoAbout.title);
    await page1.locator('#create button[value="cancel"]').click();

    // Wait for initial boot, then verify window.labGuide.waitFor('serial') on a live command write.
    await waitLog(page1, /BOOT n=1 e=1/);
    const serialPromise = page1.evaluate(() => {
      let buf = '';
      const p = window.labGuide.waitFor('serial', e => {
        if (e.id !== 'board1') return false;
        buf += e.text;
        return buf.includes('WROTE n=2 e=2');
      }, 30000);
      document.getElementById('line').value = 'W';
      document.getElementById('send').requestSubmit();
      return p;
    });
    const serialEvent = await serialPromise;
    assert.equal(serialEvent.id, 'board1');
    await waitLog(page1, /WROTE n=2 e=2/, 30000);
    await closeApp(instance, port);
    instance = null;

    const savedA1 = JSON.parse(fs.readFileSync(fileA, 'utf8'));
    assert.equal(savedA1.flash?.board1?.kind, 'esp32', 'expected tagged ESP32 flash saved on immediate close');
    assert.match(savedA1.flash.board1.layout, /^[0-9a-f]{64}$/);
    assert.ok(Object.keys(savedA1.flash.board1.sectors).length >= 1);

    // 2. Second session (brand-new profile): reopen flash-a, verify persistence across process restart,
    //    test immediate write + project switch to same-ID flash-b, paused save, and inspector erase.
    app = await launchApp(env, tmp, 'profile-2', '#flash-a');
    instance = app.instance;
    const page2 = app.page;

    await waitLog(page2, /BOOT n=3 e=3/);
    const logAfterReopen = await page2.evaluate(() => document.getElementById('log').textContent);
    assert.ok(!logAfterReopen.includes('BOOT n=1'), `expected persisted count, got: ${logAfterReopen}`);

    // Write n=4, then immediately switch to flash-b (same board id `board1`).
    await page2.evaluate(() => {
      document.getElementById('line').value = 'W';
      document.getElementById('send').requestSubmit();
    });
    await waitLog(page2, /WROTE n=4 e=4/, 30000);
    await page2.locator('#project').click();
    await page2.locator('button:has-text("flash-b")').first().click();
    await page2.waitForFunction(() => location.hash === '#flash-b' && window.lab.data.scene.parts[0]?.id === 'board1', { timeout: 30000 });
    await waitLog(page2, /BOOT n=1 e=1/);

    // Confirm flash-a on disk received n=4 flush and flash-b stayed isolated at n=1.
    const savedA2 = JSON.parse(fs.readFileSync(fileA, 'utf8'));
    const savedB1 = JSON.parse(fs.readFileSync(fileB, 'utf8'));
    assert.notDeepEqual(savedA2.flash.board1.sectors, savedB1.flash?.board1?.sectors);

    // Switch back to flash-a, confirm n=5, test paused save and inspector Erase saved data.
    await page2.locator('#project').click();
    await page2.locator('button:has-text("flash-a")').first().click();
    await page2.waitForFunction(() => location.hash === '#flash-a', { timeout: 30000 });
    await waitLog(page2, /BOOT n=5 e=5/);

    // Paused save completes cleanly without hanging.
    await page2.locator('#run').click();
    await page2.waitForFunction(() => window.lab.mode.running === false);
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    await page2.locator('#run').click();
    await page2.waitForFunction(() => window.lab.mode.running === true);

    // A simulator that does not answer: nothing is lost silently, neither on closing nor on switching.
    await page2.evaluate(() => { const real = WebSocket.prototype.send; WebSocket.prototype.send = function (m) { if (!String(m).includes('"flush_flash"')) real.call(this, m); }; window.answerAgain = () => { WebSocket.prototype.send = real; }; });
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), false);
    const toB = async () => { await page2.locator('#project').click(); await page2.locator('button:has-text("flash-b")').first().click(); };
    await toB();
    const warning = page2.locator('#unsaved');
    await warning.waitFor({ timeout: 15000 });
    await warning.getByRole('button', { name: 'Try again' }).click();
    await warning.waitFor({ timeout: 15000 });
    await warning.getByRole('button', { name: 'Stay here' }).click();
    assert.equal(await page2.evaluate(() => location.hash), '#flash-a');
    await toB();
    await warning.waitFor({ timeout: 15000 });
    await page2.evaluate(() => window.answerAgain());
    await warning.getByRole('button', { name: 'Try again' }).click();
    await page2.waitForFunction(() => location.hash === '#flash-b', null, { timeout: 30000 });
    await page2.locator('#project').click();
    await page2.locator('button:has-text("flash-a")').first().click();
    await page2.waitForFunction(() => location.hash === '#flash-a', { timeout: 30000 });
    await waitLog(page2, /BOOT n=6 e=6/);

    // Inspector Erase saved data clears only flash-a's board1 and resets to n=1.
    await page2.evaluate(() => lab.bench.select('board1'));
    const eraseBtn = page2.locator('#inspector button:has-text("Erase saved data")');
    await eraseBtn.waitFor({ state: 'visible' });
    assert.equal(await eraseBtn.isEnabled(), true);
    await eraseBtn.click();
    await waitLog(page2, /BOOT n=1 e=1/, 30000);
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    const erasedA = JSON.parse(fs.readFileSync(fileA, 'utf8'));
    assert.notDeepEqual(erasedA.flash?.board1?.sectors, savedA2.flash.board1.sectors, 'expected flash-a sectors reset after erase');
    const intactB = JSON.parse(fs.readFileSync(fileB, 'utf8'));
    assert.equal(intactB.flash?.board1?.kind, 'esp32', 'erasing flash-a must not affect flash-b');

    // 3. Wrong-format flash entry warns visibly and leaves original data untouched on disk.
    await page2.locator('#project').click();
    await page2.locator('button:has-text("wrong-flash")').first().click();
    await page2.waitForFunction(() => location.hash === '#wrong-flash', { timeout: 30000 });
    await page2.waitForFunction(() => document.getElementById('notes').textContent.includes('does not match this board type'), { timeout: 30000 });
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(fileCorrupt, 'utf8')).flash.board1, { 9: 'AQIDBA==' });
    // The sketch starts and stores something of its own. The project keeps what it had until somebody erases it.
    await waitLog(page2, /BOOT n=1 e=1/);
    await page2.evaluate(() => { document.getElementById('line').value = 'W'; document.getElementById('send').requestSubmit(); });
    await waitLog(page2, /WROTE n=2 e=2/, 30000);
    await delay(2500);
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(fileCorrupt, 'utf8')).flash.board1, { 9: 'AQIDBA==' }, 'the refused data must stay');
    await page2.evaluate(() => lab.bench.select('board1'));
    await page2.locator('#inspector button:has-text("Erase saved data")').click();
    await waitLog(page2, /BOOT n=1 e=1/, 30000);
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    assert.equal(JSON.parse(fs.readFileSync(fileCorrupt, 'utf8')).flash.board1.kind, 'esp32');

    // 4. Unknown part kind warns visibly and keeps original part, wire, plug, probe, code, and flash after editing & saving.
    await page2.locator('#project').click();
    await page2.locator('button:has-text("unknown-kind")').first().click();
    await page2.waitForFunction(() => location.hash === '#unknown-kind', { timeout: 30000 });
    await page2.waitForFunction(() => document.getElementById('notes').textContent.includes('quantum_sensor'), { timeout: 15000 });
    assert.equal(await page2.evaluate(() => lab.bench.parts.has('r1')), true);
    await page2.evaluate(() => { lab.bench.add('led'); });
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    const savedUnknown = JSON.parse(fs.readFileSync(fileUnknown, 'utf8'));
    assert.ok(savedUnknown.scene.parts.some(p => p.id === 'led1' && p.kind === 'led'));
    assert.deepEqual(savedUnknown.scene.parts.find(p => p.id === 'mystery1'), unknownOriginal.scene.parts[1]);
    assert.deepEqual(savedUnknown.scene.wires.find(w => w.a === 'mystery1.OUT'), unknownOriginal.scene.wires[0]);
    assert.deepEqual(savedUnknown.scene.plugs.find(p => p.a === 'mystery1.GND'), unknownOriginal.scene.plugs[0]);
    assert.deepEqual(savedUnknown.code.mystery1, unknownOriginal.code.mystery1);
    assert.deepEqual(savedUnknown.flash.mystery1, unknownOriginal.flash.mystery1);
    assert.deepEqual(savedUnknown.probes, ['mystery1.OUT']);

    // 5. window.labGuide.createProjectFromExample opens an independent copy and emits opened.
    const openedPromise = page2.evaluate(() => window.labGuide.waitFor('opened', e => e.project === 'my-demo', 10000));
    const created = await page2.evaluate(demo => window.labGuide.createProjectFromExample(demo, 'My Demo'), demo);
    assert.equal(created, 'my-demo');
    await openedPromise;
    assert.equal(await page2.evaluate(() => window.labGuide.project), 'my-demo');
    await page2.evaluate(() => window.labGuide.setGuide({ title: 'My Demo', goal: 'Test', closed: false }));
    assert.equal(await page2.evaluate(() => window.labGuide.guide?.title), 'My Demo');
    await page2.evaluate(() => window.labGuide.setGuide({ closed: true }));
    assert.equal(await page2.evaluate(() => window.labGuide.guide?.closed), true);
    assert.equal(await page2.evaluate(() => window.lab.finishSaving()), true);
    const savedDemo = JSON.parse(fs.readFileSync(path.join(tmp, 'projects', 'my-demo', 'project.json'), 'utf8'));
    const { title, goal, closed } = savedDemo.guide;
    assert.deepEqual({ title, goal, closed }, { title: 'My Demo', goal: 'Test', closed: true });
    if (!packaged) assert.deepEqual(Object.keys(savedDemo.guide).sort(), ['closed', 'goal', 'title']);

    await closeApp(instance, port);
    instance = null;
    console.log('PASS desktop flash persistence, immediate close flush, switch isolation, erase, unknown kind guard, examples meta and labGuide');
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
