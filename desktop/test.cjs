const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function test() {
  const link8266 = process.argv.includes('--link8266');
  const esp8266 = process.argv.includes('--esp8266');
  const network = process.argv.includes('--network');
  const avr = process.argv.includes('--avr');
  const wiring = process.argv.includes('--wiring');
  const mirror = process.argv.includes('--mirror');
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-test-'));
  const packaged = process.env.BENCH_EXECUTABLE;
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  process.env.NETWORK_PORT = String(port);
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  if (!packaged) for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  const file = path.join(tmp, 'projects', 'check', 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const untouched = JSON.stringify({ scene: { parts: [], wires: [] }, code: {} });
  fs.writeFileSync(file, untouched);
  if (mirror && process.env.BENCH_TEST_IMAGES) {
    fs.cpSync(process.env.BENCH_TEST_IMAGES, path.join(tmp, '.cache/images'), {recursive: true});
  }
  // The compiled cores are shared, so that a check waits for its own sketch and not for the whole Arduino core.
  if (!packaged) for (const name of ['build', 'images', 'esp8266']) {
    const from = path.resolve('.cache', name), to = path.join(tmp, '.cache', name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (fs.existsSync(from) && !fs.existsSync(to)) fs.symlinkSync(from, to, 'junction');
  }
  let instance;
  try {
    for (const reopen of [false, true]) {
      instance = await electron.launch({
        executablePath: packaged || require('electron'), chromiumSandbox: true, env,
        args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(packaged ? [] : ['.'])]
      });
      const page = await instance.firstWindow();
      page.on('pageerror', e => console.error(e.message));
      await page.waitForFunction(hash => window.lab?.bench && location.hash === hash, mirror && reopen ? '#mirror' : link8266 && reopen ? '#link8266' : '#check', { timeout: 45000 });
      // Monaco supplies an AMD require function even in sandboxed browsers.
      assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
        const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
      }), [true, true, false]);
      assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
      await page.waitForFunction(() => !!window.monaco?.editor);
      assert.equal(await page.evaluate(() => lab.bench.renderer.getContext().isContextLost()), false);
      console.log('Ready', await page.evaluate(() => lab.bench.stage.gpu));
      if (link8266) await require('./link8266.cjs')(page,reopen);
      else if (esp8266) await require('./esp8266-test.cjs')(page,reopen);
      else if (network) await require('./network-test.cjs')(page,reopen,instance);
      else if (avr) await require('./avr-test.cjs')(page,reopen);
      else if (wiring) await require('./wiring.cjs')(page, reopen);
      else if (mirror) await require('./mirror.cjs')(page, reopen);
      else if (!reopen) await page.evaluate(() => { lab.bench.add('resistor'); });
      else assert.equal(await page.evaluate(() => lab.bench.parts.size), 1);
      if (process.argv.includes('--context-loss') && !reopen) await require('./context-loss.cjs')(page);
      const exited = once(instance.process(), 'exit');
      await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http://127.0.0.1')).close());
      const timer = AbortSignal.timeout(12000);
      await Promise.race([exited, once(timer, 'abort').then(() => { throw Error('Close timed out'); })]);
      instance = null;
      if (mirror || link8266) assert.equal(fs.readFileSync(file, 'utf8'), untouched);
      else assert.equal(JSON.parse(fs.readFileSync(file)).scene.parts[0].kind, (esp8266 || network) ? 'nodemcu' : (avr || wiring) ? 'uno' : 'resistor');
      await delay(100);
      await assert.rejects(fetch('http://127.0.0.1:' + port));
    }
    console.log('PASS desktop startup, WebGL, save on close, reopen and backend shutdown');
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
test().catch(e => { console.error(e); process.exitCode = 1; });
