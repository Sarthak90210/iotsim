// End-to-end Electron check for P4 and second-wave course parts:
// - Verifies catalog integrity in the renderer (every entry)
// - Runs real compiled Pro Mini firmware (D13 blink, A6/A7 analogRead, reset, save/reopen)
// - Runs real compiled Uno firmware reading soil, waterlevel, flame, hall, tilt, touchpad
// - Saves, closes cleanly, reopens, and verifies persistence + backend shutdown.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const PROMINI_SKETCH = String.raw`void setup() {
  Serial.begin(9600);
  pinMode(13, OUTPUT);
  digitalWrite(13, HIGH);
  Serial.println("PROMINI_START");
}
void loop() {
  Serial.print("a6=");
  Serial.print(analogRead(A6));
  Serial.print(" a7=");
  Serial.println(analogRead(A7));
  delay(80);
}`;

const UNO_SENSORS_SKETCH = String.raw`void setup() {
  Serial.begin(9600);
  pinMode(2, INPUT);
  pinMode(3, INPUT);
  pinMode(4, INPUT);
  pinMode(5, INPUT);
  Serial.println("UNO_START");
}
void loop() {
  Serial.print("s="); Serial.print(analogRead(A0));
  Serial.print(" w="); Serial.print(analogRead(A1));
  Serial.print(" f="); Serial.print(digitalRead(2));
  Serial.print(" t="); Serial.print(digitalRead(3));
  Serial.print(" tp="); Serial.print(digitalRead(4));
  Serial.print(" h="); Serial.println(digitalRead(5));
  delay(80);
}`;

function prepareAssets(tmp) {
  const indexPath = path.resolve('web/parts/index.js');
  const indexText = fs.readFileSync(indexPath, 'utf8');
  const hasModels = indexText.includes('promini') && indexText.includes('soil') && indexText.includes('rfid');
  for (const folder of ['roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  if (hasModels) {
    fs.symlinkSync(path.resolve('web'), path.join(tmp, 'web'), 'junction');
    return false;
  }
  // Astra's 3D models are not merged into this copy yet: copy web/ into the isolated LAB_ROOT
  // with a minimal placeholder module so Electron tests run without modifying repo files.
  const webDst = path.join(tmp, 'web');
  fs.cpSync(path.resolve('web'), webDst, { recursive: true });
  const stub = `import * as THREE from 'three';
const makeStub = (group, spec) => {
  const list = spec.catalog.pins || [];
  const pins = list.map((name, i) => {
    const col = i % 12, row = Math.floor(i / 12);
    return { name, at: [(col - 5.5) * 2.54, 4, (row - 1) * 2.54], dir: [0, 1, 0], fit: 'male' };
  });
  const m = new THREE.Mesh(new THREE.BoxGeometry(Math.max(8, Math.min(40, list.length * 2.54)), 4, 12), new THREE.MeshStandardMaterial({ color: 0x3b6e5c }));
  m.position.y = 2;
  group.add(m);
  return { pins, hull: [[20, 6, 12, 0, 3, 0]], controls: [], update() {} };
};
export const stub = makeStub;
`;
  fs.writeFileSync(path.join(webDst, 'parts/_course_stub.js'), stub);
  const newKinds = [
    'promini', 'soil', 'waterlevel', 'flame', 'sound', 'hall', 'tilt',
    'touchpad', 'irrx', 'remote', 'rtc', 'matrix', 'pca9685', 'loadcell',
    'rfid', 'meter', 'funcgen',
  ];
  const entry = `_course_stub: [${newKinds.map(k => `'${k}:stub'`).join(', ')}],`;
  fs.writeFileSync(path.join(webDst, 'parts/index.js'), indexText.replace('const FILES = {', 'const FILES = {\n  ' + entry));
  return true;
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.course-test-'));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();

  const usingStub = process.env.BENCH_EXECUTABLE ? false : prepareAssets(tmp);
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  const file = path.join(tmp, 'projects', 'coursecheck', 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  let instance;
  try {
    for (const reopen of [false, true]) {
      instance = await electron.launch({
        executablePath: process.env.BENCH_EXECUTABLE || require('electron'),
        chromiumSandbox: true,
        env,
        args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(process.env.BENCH_EXECUTABLE ? [] : ['.'])],
      });
      const page = await instance.firstWindow();
      page.on('pageerror', e => console.error('PAGEERROR:', e.message));
      await page.waitForFunction(() => window.lab?.bench && location.hash === '#coursecheck', { timeout: 45000 });
      assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
        const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
      }), [true, true, false]);
      await page.waitForFunction(() => !!window.monaco?.editor);

      if (!reopen) {
        const count = await page.evaluate(async () => {
          const cat = await (await fetch('/catalog.json')).json();
          return Object.keys(cat).length;
        });
        assert.equal(count, 67, "every kind is in the catalog");

        await page.evaluate(() => {
          const b = lab.bench;
          b.add('promini');
          b.add('uno');
          b.add('soil');
          b.add('waterlevel');
          b.add('flame');
          b.add('tilt');
          b.add('touchpad');
          b.add('hall');
          b.add('pot');
          // Pro Mini A6/A7 divider from pot
          b.connect('promini1.5V', 'pot1.1');
          b.connect('promini1.GND', 'pot1.2');
          b.connect('promini1.A6', 'pot1.W');
          b.connect('promini1.5V', 'promini1.A7');
          // Uno reads all digital/ADC sensors
          b.connect('uno1.5V', 'soil1.V+');
          b.connect('uno1.GND', 'soil1.GND');
          b.connect('uno1.A0', 'soil1.AO');
          b.connect('uno1.5V', 'waterlevel1.V+');
          b.connect('uno1.GND', 'waterlevel1.GND');
          b.connect('uno1.A1', 'waterlevel1.AO');
          b.connect('uno1.5V', 'flame1.V+');
          b.connect('uno1.GND', 'flame1.GND');
          b.connect('uno1.D2', 'flame1.DO');
          b.connect('uno1.5V', 'tilt1.V+');
          b.connect('uno1.GND', 'tilt1.GND');
          b.connect('uno1.D3', 'tilt1.DO');
          b.connect('uno1.5V', 'touchpad1.V+');
          b.connect('uno1.GND', 'touchpad1.GND');
          b.connect('uno1.D4', 'touchpad1.SIG');
          b.connect('uno1.5V', 'hall1.V+');
          b.connect('uno1.GND', 'hall1.GND');
          b.connect('uno1.D5', 'hall1.SIG');
        });

        for (const [id, src] of [['promini1', PROMINI_SKETCH], ['uno1', UNO_SENSORS_SKETCH]]) {
          await page.evaluate(id => lab.bench.select(id), id);
          await page.locator('#inspector label.set:has-text("Run Arduino firmware") input').check();
          await page.waitForFunction(id => !!lab.data.code[id]?.source, id);
          await page.evaluate(({ id, src }) => {
            const editor = monaco.editor.getEditors()[0];
            editor.getModel().setValue(src);
            if (lab.data.code[id].source !== src) throw Error('Wrong board selected');
            document.getElementById('build').click();
          }, { id, src });
        }
      }

      // Verify Pro Mini serial output & D13 high & A6/A7 readings.
      await page.evaluate(() => lab.bench.select('promini1'));
      await page.waitForFunction(() => document.getElementById('log').textContent.includes('PROMINI_START'), { timeout: 60000 });
      await page.waitForFunction(() => /a6=\d+ a7=102[0-3]/.test(document.getElementById('log').textContent), { timeout: 30000 });
      assert.ok(await page.evaluate(() => lab.state.promini1.pins.D13 > 4.5));

      // Verify Uno reads real sensor voltages from soil, waterlevel, flame, tilt, touchpad, hall.
      await page.evaluate(() => lab.bench.select('uno1'));
      await page.waitForFunction(() => document.getElementById('log').textContent.includes('UNO_START'), { timeout: 60000 });
      await page.waitForFunction(() => /s=\d+ w=\d+ f=1 t=0 tp=0 h=1/.test(document.getElementById('log').textContent), { timeout: 30000 });

      const exited = once(instance.process(), 'exit');
      await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http://127.0.0.1')).close());
      await Promise.race([exited, once(AbortSignal.timeout(12000), 'abort').then(() => { throw Error('Close timed out'); })]);
      instance = null;
      await delay(100);
      await assert.rejects(fetch('http://127.0.0.1:' + port));
      console.log('PASS desktop/course.cjs reopen=' + reopen + (usingStub ? ' (temp placeholder assets)' : ' (real assets)'));
    }
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
