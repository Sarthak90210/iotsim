// End-to-end Electron check for ESP32-S3 and ESP32-C3: adds both boards,
// verifies catalog/inspector/schematic/CPU panel, builds and uploads real
// Arduino sketches through the app, checks onboard RGB/blue LED state, and
// verifies bidirectional serial console output. Uses an isolated LAB_ROOT.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const S3_SKETCH = String.raw`void setup() {
  Serial.begin(115200);
  rgbLedWrite(48, 16, 48, 80);
  Serial.printf("S3_APP %s\n", ESP.getChipModel());
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    if (c == 'Q') Serial.println("S3_ECHO_Q");
  }
  delay(10);
}`;

const C3_SKETCH = String.raw`void setup() {
  Serial.begin(115200);
  pinMode(8, OUTPUT);
  digitalWrite(8, LOW);
  Serial.printf("C3_APP %s\n", ESP.getChipModel());
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    if (c == 'Q') {
      digitalWrite(8, HIGH);
      Serial.println("C3_ECHO_Q");
    }
  }
  delay(10);
}`;

async function unusedPort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  return port;
}

function seedWarmBuild(tmp, chipTag, targetName) {
  const src = path.resolve('.cache/complete/chips', chipTag, 'out');
  if (!fs.existsSync(path.join(src, 'core'))) return;
  const dst = path.join(tmp, '.cache', 'build', targetName, 'out');
  fs.mkdirSync(dst, { recursive: true });
  for (const name of ['core', 'build.options.json', 'sdkconfig', 'flash_args', 'partitions.csv']) {
    const p = path.join(src, name);
    if (fs.existsSync(p)) fs.cpSync(p, path.join(dst, name), { recursive: true });
  }
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-chips-'));
  const port = await unusedPort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  let instance;

  try {
    for (const folder of ['web', 'roms', 'arduino', 'examples']) {
      fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
    }
    fs.mkdirSync(path.join(tmp, '.cache', 'images'), { recursive: true });
    // Copy warm cores (if present) so arduino-cli does not rebuild the whole core inside tmp.
    seedWarmBuild(tmp, 's3', 'esp32s3');
    seedWarmBuild(tmp, 'c3', 'esp32c3');

    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'],
    });
    const page = await instance.firstWindow();
    page.on('pageerror', e => console.error('pageerror:', e.message));
    await page.waitForFunction(() => window.lab?.bench && !!window.monaco?.editor, null, { timeout: 45000 });
    await page.waitForFunction(() => (document.getElementById('project')?.textContent || '').trim().length > 0, null, { timeout: 15000 });
    await delay(300);

    const added = await page.evaluate(() => {
      const s3 = lab.bench.add('esp32s3');
      const c3 = lab.bench.add('esp32c3');
      lab.bench.fit(0);
      return { s3: s3.id, c3: c3.id, names: [lab.data.scene.parts.find(p => p.id === s3.id)?.kind, lab.data.scene.parts.find(p => p.id === c3.id)?.kind] };
    });
    assert.deepEqual(added.names, ['esp32s3', 'esp32c3']);

    // Build and upload both boards through the real UI editor + Upload button.
    for (const [id, source, wantBoot, wantEcho, mode] of [
      [added.s3, S3_SKETCH, 'S3_APP ESP32-S3', 'S3_ECHO_Q', 's3'],
      [added.c3, C3_SKETCH, 'C3_APP ESP32-C3', 'C3_ECHO_Q', 'c3'],
    ]) {
      await page.evaluate(id => lab.bench.select(id), id);
      await page.waitForFunction(id => document.querySelector('#boards button[aria-selected="true"]')?.dataset.id === id, id, { timeout: 10000 });
      await page.waitForFunction(id => {
        const m = window.monaco?.editor?.getEditors?.()?.[0]?.getModel?.();
        return Boolean(m && lab.data.code[id]);
      }, id, { timeout: 15000 });
      await page.waitForFunction(
        ({ want }) => (document.querySelector('#inspector h2')?.textContent || '').includes(want),
        { want: mode === 's3' ? 'ESP32-S3' : 'ESP32-C3' },
        { timeout: 10000 },
      );

      await page.evaluate(({ id, source }) => {
        const model = monaco.editor.getEditors()[0].getModel();
        model.setValue(source);
        if (lab.data.code[id].source !== source) throw new Error('wrong editor model for ' + id);
        document.getElementById('build').click();
      }, { id, source });

      await page.waitForFunction(
        want => (document.getElementById('log')?.textContent || '').includes(want),
        wantBoot,
        { timeout: 180000 },
      ).catch(async err => {
        const diag = await page.evaluate(id => ({
          lang: lab.data.code[id]?.lang,
          status: document.getElementById('status')?.textContent,
          notes: document.getElementById('notes')?.textContent,
          log: (document.getElementById('log')?.textContent || '').slice(-2000),
          state: lab.state[id],
        }), id);
        console.error('[desktop/chips] timeout diag for', id, JSON.stringify(diag, null, 2));
        throw err;
      });
      await page.waitForFunction(
        ({ id, mode }) => mode === 's3'
          ? JSON.stringify(lab.state[id]?.rgb) === '[16,48,80]'
          : lab.state[id]?.led === true,
        { id, mode },
        { timeout: 10000 },
      );

      // Bidirectional serial input through the console form.
      await page.evaluate(() => {
        document.getElementById('line').value = 'Q';
        document.getElementById('send').requestSubmit();
      });
      await page.waitForFunction(
        want => (document.getElementById('log')?.textContent || '').includes(want),
        wantEcho,
        { timeout: 15000 },
      );
      console.log(`[desktop/chips] ${id} build, upload, LED and bidirectional serial ok`);
    }

    // Verify CPU panel renders RV32IMC registers for C3 and Xtensa LX7 registers for S3.
    await page.keyboard.press('s');
    await page.waitForSelector('#signals:not([hidden])', { timeout: 10000 });
    await page.locator('#signals [data-pane="chip"]').click();
    await page.evaluate(id => lab.bench.select(id), added.c3);
    await page.waitForFunction(() => {
      const t = document.getElementById('chip')?.textContent || '';
      return /RV32IMC/.test(t) && /x1\s+/.test(t) && /mstatus/.test(t);
    }, null, { timeout: 15000 });
    await page.evaluate(id => lab.bench.select(id), added.s3);
    await page.waitForFunction(() => {
      const t = document.getElementById('chip')?.textContent || '';
      return /Xtensa LX7/.test(t) && /a0\s+/.test(t) && /\bps\s+/.test(t);
    }, null, { timeout: 15000 });
    console.log('[desktop/chips] CPU view ok for both S3 (Xtensa LX7) and C3 (RV32IMC)');

    // Verify schematic view opens cleanly with both chips.
    await page.locator('#wire-open').click();
    await page.waitForSelector('#wiring[open]', { timeout: 10000 });
    const schState = await page.evaluate(() => window.labSchematic.getState());
    assert.ok(schState.parts.some(p => p.id === added.s3), 'S3 missing from schematic');
    assert.ok(schState.parts.some(p => p.id === added.c3), 'C3 missing from schematic');
    await delay(200);
    console.log('[desktop/chips] PASS');
  } finally {
    if (instance) {
      const exited = once(instance.process(), 'exit');
      await instance.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http://127.0.0.1'));
        win?.close();
      }).catch(() => {});
      await Promise.race([exited, delay(8000)]);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
