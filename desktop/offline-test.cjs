'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { findArduinoCli, checkEsp32Core } = require('./windows-deps.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXECUTABLE = path.join(REPO_ROOT, 'dist', 'esp32-bench-linux-x64', 'esp32-bench');
const MP_TOKEN = 'OFFLINE_MP_OK_2026';
const MP_SOURCE = [
  'from machine import Pin',
  'import time',
  '',
  'led = Pin(2, Pin.OUT)',
  'led.value(1)',
  'i = 0',
  'while True:',
  `    print("${MP_TOKEN}", i, "pin2=", led.value())`,
  '    i += 1',
  '    time.sleep_ms(200)',
  ''
].join('\n');

function enterNetworkNamespace() {
  if (process.platform !== 'linux') {
    throw Error('Kernel network namespace isolation (unshare --net) requires Linux.');
  }
  const uid = process.getuid();
  const gid = process.getgid();
  const env = { ...process.env, OFFLINE_NETNS_ACTIVE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const innerCmd = [
    'ip link set lo up',
    'u="$1"; g="$2"; shift 2',
    'exec unshare --user --map-user="$u" --map-group="$g" -- "$@"'
  ].join(' && ');
  const child = spawnSync(
    'unshare',
    [
      '--user', '--map-root-user', '--net', '--',
      'sh', '-c', innerCmd, '_',
      String(uid), String(gid),
      process.execPath, __filename,
      ...process.argv.slice(2)
    ],
    { stdio: 'inherit', env }
  );
  if (child.error) {
    throw Error(`Could not enter isolated network namespace via unshare: ${child.error.message}`);
  }
  process.exit(child.status ?? 1);
}

function tryTcpConnect(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function verifyNetworkIsolation() {
  // Confirm loopback works inside the namespace.
  const srv = net.createServer(sock => {
    sock.on('error', () => {});
    sock.end('OK');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const loopbackPort = srv.address().port;
  const loopbackOk = await tryTcpConnect('127.0.0.1', loopbackPort, 1500);
  srv.close();
  assert.equal(loopbackOk, true, 'Loopback (127.0.0.1) must remain enabled inside the offline namespace.');

  // Confirm external IPv4/IPv6 routes are absent/unreachable.
  const extResults = [];
  for (const [host, port] of [['1.1.1.1', 80], ['93.184.216.34', 443], ['8.8.8.8', 53]]) {
    const reachable = await tryTcpConnect(host, port, 1000);
    extResults.push({ host, port, reachable });
    assert.equal(reachable, false, `External network must be denied in offline test, but ${host}:${port} was reachable.`);
  }

  return { loopbackOk, externalBlocked: extResults.every(r => !r.reachable), testedTargets: extResults };
}

async function pickFreePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  return port;
}

function isAllowedOfflineUrl(url) {
  if (url.startsWith('data:') || url.startsWith('blob:') || url === 'about:blank') return true;
  try {
    const parsed = new URL(url);
    return ['http:', 'ws:'].includes(parsed.protocol) && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function probeArduinoDownloadRequirements(tmpDir) {
  const cli = findArduinoCli(process.env, process.platform);
  const report = {
    cliFound: Boolean(cli),
    cliPath: cli,
    cleanOfflineCompile: null,
    cleanOfflineLibSearch: null,
    hostCorePreinstalled: null,
    hostOfflineCompile: null
  };
  if (!cli) {
    report.cleanOfflineCompile = { status: 'cli_missing', needsPriorDownload: true };
    report.cleanOfflineLibSearch = { status: 'cli_missing', needsPriorDownload: true };
    return report;
  }

  // Simulate a clean machine with empty Arduino data/user/downloads directories inside the offline netns.
  const cleanDir = path.join(tmpDir, 'arduino-clean');
  const sketchDir = path.join(cleanDir, 'sketch');
  const buildDir = path.join(cleanDir, 'build');
  fs.mkdirSync(sketchDir, { recursive: true });
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(sketchDir, 'sketch.ino'), 'void setup() {}\nvoid loop() {}\n');
  const cleanEnv = {
    ...process.env,
    ARDUINO_DIRECTORIES_DATA: path.join(cleanDir, 'data'),
    ARDUINO_DIRECTORIES_DOWNLOADS: path.join(cleanDir, 'downloads'),
    ARDUINO_DIRECTORIES_USER: path.join(cleanDir, 'user')
  };
  const cleanCompile = spawnSync(
    cli,
    ['compile', '--no-color', '-b', 'esp32:esp32:esp32', '--build-path', buildDir, sketchDir],
    { encoding: 'utf8', env: cleanEnv, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  report.cleanOfflineCompile = {
    exitCode: cleanCompile.status,
    needsPriorDownload: cleanCompile.status !== 0,
    summary: (cleanCompile.stderr || cleanCompile.stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ')
  };

  const cleanSearch = spawnSync(
    cli,
    ['lib', 'search', 'Servo', '--json', '--omit-releases-details'],
    { encoding: 'utf8', env: cleanEnv, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  report.cleanOfflineLibSearch = {
    exitCode: cleanSearch.status,
    needsPriorDownload: cleanSearch.status !== 0,
    summary: (cleanSearch.stderr || cleanSearch.stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ')
  };

  // Read-only check of whether the current host already has esp32:esp32 pre-downloaded.
  const hostCore = checkEsp32Core(cli, process.env);
  report.hostCorePreinstalled = { ok: hostCore.ok, version: hostCore.version, detail: hostCore.detail };

  if (process.argv.includes('--probe-arduino-compile') && hostCore.ok) {
    const outDir = path.join(tmpDir, 'arduino-host-build');
    fs.mkdirSync(outDir, { recursive: true });
    const hostCompile = spawnSync(
      cli,
      ['compile', '--no-color', '-b', 'esp32:esp32:esp32', '--build-path', outDir, sketchDir],
      { encoding: 'utf8', env: process.env, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    report.hostOfflineCompile = {
      exitCode: hostCompile.status,
      ok: hostCompile.status === 0,
      summary: (hostCompile.stdout || hostCompile.stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ')
    };
  }
  return report;
}

async function run() {
  if (process.env.OFFLINE_NETNS_ACTIVE !== '1') {
    enterNetworkNamespace();
    return;
  }

  const executable = path.resolve(process.env.BENCH_EXECUTABLE || DEFAULT_EXECUTABLE);
  assert.ok(fs.existsSync(executable), `Packaged Linux executable not found: ${executable}`);
  fs.accessSync(executable, fs.constants.X_OK);

  const netStatus = await verifyNetworkIsolation();
  const { _electron: electron } = require('playwright-core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-bench-offline-'));
  const labRoot = path.join(tmpDir, 'workspace');
  const userDataDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(labRoot, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const port = await pickFreePort();
  const baseEnv = { ...process.env, LAB_PORT: String(port), LAB_ROOT: labRoot };
  delete baseEnv.ELECTRON_RUN_AS_NODE;

  const projectName = 'offline-check';
  const projectFile = path.join(labRoot, 'projects', projectName, 'project.json');
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  const results = {
    executable,
    networkIsolation: netStatus,
    runs: [],
    features: {
      offlineBundled: [
        'Desktop UI, HTML/CSS/JS modules, icons.svg, local Mona Sans/Barlow/JetBrains Mono fonts',
        'Monaco editor, Three.js 3D bench renderer, Rapier physics engine',
        'Bundled examples (including servo-mirror)',
        'Project creation, editing, save-on-close, and reopening persistence',
        'Circuit simulation and bundled MicroPython 1.29.0 ESP32 firmware execution',
        'Loading prebuilt merged .bin / ESP-IDF / PlatformIO firmware from local disk'
      ],
      offlineWithPriorDownload: [
        'Arduino C++ sketch compilation (needs arduino-cli + pre-downloaded board cores, with bundled libraries in arduino/libraries)',
        'Arduino library search (only if library_index.json is already cached in Arduino data directory)'
      ],
      requiresNetwork: [
        'Installing arduino-cli and downloading board cores for the first time',
        'Installing new Arduino libraries via the Libraries dialog (arduino-cli lib install)',
        'Updating the Arduino library index or board manager index'
      ]
    },
    arduinoProbe: null
  };

  let instance = null;
  try {
    for (const reopen of [false, true]) {
      const requests = [];
      const blockedExternal = [];
      const httpFailures = [];
      const requestFailures = [];
      const pageErrors = [];
      const loadedUrls = new Set();

      instance = await electron.launch({
        executablePath: executable,
        chromiumSandbox: true,
        env: baseEnv,
        args: ['--user-data-dir=' + userDataDir]
      });
      const page = await instance.firstWindow();
      page.on('pageerror', err => pageErrors.push(err.message));
      page.on('request', req => {
        const url = req.url();
        requests.push(url);
        if (!isAllowedOfflineUrl(url)) blockedExternal.push(url);
      });
      page.on('response', res => {
        const url = res.url();
        if (res.status() >= 400) httpFailures.push({ url, status: res.status() });
        else loadedUrls.add(url);
      });
      page.on('requestfailed', req => {
        const failure = req.failure()?.errorText || 'unknown';
        // Ignore aborted WS/navigation during shutdown; record all others.
        requestFailures.push({ url: req.url(), failure });
      });

      await page.waitForFunction(
        hash => Boolean(window.lab?.bench) && location.hash === hash,
        '#' + projectName,
        { timeout: 45000 }
      );

      // Security assertions: sandbox, contextIsolation, nodeIntegration must stay locked down.
      const webPrefs = await instance.evaluate(({ BrowserWindow }) => {
        const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return [p.sandbox, p.contextIsolation, p.nodeIntegration];
      });
      assert.deepEqual(webPrefs, [true, true, false], 'Electron webPreferences must keep sandbox enabled.');
      assert.equal(await page.evaluate(() => typeof window.process), 'undefined', 'Renderer must not expose Node process.');

      // Local assets, Monaco editor, fonts, and WebGL health.
      await page.waitForFunction(() => Boolean(window.monaco?.editor), null, { timeout: 30000 });
      const contextLost = await page.evaluate(() => window.lab.bench.renderer.getContext().isContextLost());
      assert.equal(contextLost, false, 'WebGL context must be active and not lost.');
      const loadedFonts = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replaceAll('"', '')))].sort();
      });
      for (const expectedFont of ['Barlow', 'JetBrains Mono', 'Mona Sans']) {
        assert.ok(loadedFonts.includes(expectedFont), `Expected local font "${expectedFont}" to load; got ${JSON.stringify(loadedFonts)}`);
      }

      // Confirm bundled examples load strictly over loopback.
      const examplesCheck = await page.evaluate(async () => {
        const list = await (await fetch('/api/examples')).json();
        const mirror = await (await fetch('/api/examples/servo-mirror')).json();
        return { list, parts: mirror?.scene?.parts?.length || 0, wires: mirror?.scene?.wires?.length || 0 };
      });
      assert.ok(examplesCheck.list.includes('servo-mirror'), 'Bundled servo-mirror example must be listed.');
      assert.equal(examplesCheck.parts, 9, 'servo-mirror example must load 9 parts offline.');
      assert.equal(examplesCheck.wires, 19, 'servo-mirror example must load 19 wires offline.');

      // Actual simulation offline with bundled MicroPython firmware.
      let boardId;
      if (!reopen) {
        await page.locator('#first').click();
        await page.waitForFunction(() => window.lab.bench.parts.size === 1, null, { timeout: 10000 });
        boardId = await page.evaluate(() => window.lab.data.scene.parts.find(p => p.kind === 'esp32')?.id);
        assert.ok(boardId, 'Adding first ESP32 must create a board part.');

        // Also add a second circuit component to verify multi-part persistence.
        await page.evaluate(() => window.lab.bench.add('resistor'));
        await page.waitForFunction(() => window.lab.bench.parts.size === 2, null, { timeout: 10000 });

        // Select MicroPython through the actual language menu.
        await page.locator('#lang').click();
        await page.getByText('MicroPython', { exact: true }).click();
        await page.waitForFunction(id => window.lab.data.code[id]?.lang === 'python', boardId, { timeout: 10000 });

        // Populate MicroPython code via Monaco's Python model so onDidChangeModelContent fires identically to editing.
        await page.evaluate(src => {
          const model = window.monaco.editor.getModels().find(m => m.getLanguageId() === 'python');
          if (!model) throw Error('Python Monaco model was not created.');
          model.setValue(src);
        }, MP_SOURCE);
        await page.waitForFunction(
          ([id, token]) => Boolean(window.lab.data.code[id]?.python?.includes(token)),
          [boardId, MP_TOKEN],
          { timeout: 10000 }
        );

        await page.locator('#build').click();
      } else {
        await page.waitForFunction(() => window.lab.bench.parts.size === 2, null, { timeout: 15000 });
        boardId = await page.evaluate(() => window.lab.data.scene.parts.find(p => p.kind === 'esp32')?.id);
        assert.ok(boardId, 'Reopened project must restore the ESP32 board.');
        const persisted = await page.evaluate(id => ({
          kinds: window.lab.data.scene.parts.map(p => p.kind).sort(),
          lang: window.lab.data.code[id]?.lang,
          python: window.lab.data.code[id]?.python
        }), boardId);
        assert.deepEqual(persisted.kinds, ['esp32', 'resistor'], 'Reopened project must restore both parts.');
        assert.equal(persisted.lang, 'python', 'Reopened project must keep MicroPython language.');
        assert.equal(persisted.python, MP_SOURCE, 'Reopened project must keep exact MicroPython source.');
      }

      // Wait for real Xtensa execution of MicroPython printing our token over serial and driving GPIO 2 HIGH.
      await page.waitForFunction(
        token => (document.getElementById('log')?.textContent || '').includes(token),
        MP_TOKEN,
        { timeout: 120000 }
      );
      await page.waitForFunction(
        id => {
          const text = document.getElementById('clock')?.textContent || '0.0 s';
          const v = window.lab.state?.[id]?.pins?.['2'];
          return text !== '0.0 s' && typeof v === 'number' && v > 2.5;
        },
        boardId,
        { timeout: 30000 }
      );

      const simSnapshot = await page.evaluate(id => ({
        clock: document.getElementById('clock')?.textContent || '',
        gpio2Volts: window.lab.state?.[id]?.pins?.['2'],
        logSample: (document.getElementById('log')?.textContent || '').split('\n').filter(l => l.includes('OFFLINE_MP_OK')).slice(-2)
      }), boardId);

      // Combine Performance API entries (from byte 0 of navigation) with Playwright response listeners.
      const perfEntries = await page.evaluate(() => [
        ...performance.getEntriesByType('navigation').map(e => ({ name: e.name, status: e.responseStatus ?? 0 })),
        ...performance.getEntriesByType('resource').map(e => ({ name: e.name, status: e.responseStatus ?? 0 }))
      ]);
      for (const entry of perfEntries) {
        if (!isAllowedOfflineUrl(entry.name)) blockedExternal.push(entry.name);
        if (entry.status >= 400) httpFailures.push({ url: entry.name, status: entry.status });
        else loadedUrls.add(entry.name);
      }

      // Verify required local assets loaded over loopback with zero errors.
      const loadedPaths = [...loadedUrls].map(u => {
        try { return new URL(u).pathname; } catch { return u; }
      });
      for (const reqPath of [
        '/',
        '/style.css',
        '/app.js',
        '/catalog.json',
        '/icons.svg',
        '/vendor/fonts/mona-sans-latin.woff2',
        '/vendor/fonts/jetbrains-mono-latin.woff2',
        '/vendor/fonts/barlow-latin-400-normal.woff2',
        '/vendor/monaco/vs/loader.js',
        '/vendor/monaco/vs/editor/editor.main.js',
        '/vendor/three/three.module.js',
        '/vendor/rapier/rapier.mjs',
        '/api/examples/servo-mirror'
      ]) {
        assert.ok(loadedPaths.includes(reqPath), `Expected local asset "${reqPath}" to load with HTTP < 400.`);
      }
      assert.deepEqual(blockedExternal, [], `Unexpected external requests: ${JSON.stringify(blockedExternal)}`);
      assert.deepEqual(httpFailures, [], `Unexpected HTTP failures: ${JSON.stringify(httpFailures)}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${JSON.stringify(pageErrors)}`);
      const realReqFailures = requestFailures.filter(r => !r.url.includes('/favicon') && r.failure !== 'net::ERR_ABORTED');
      assert.deepEqual(realReqFailures, [], `Unexpected request failures: ${JSON.stringify(realReqFailures)}`);

      // Graceful close -> verify save-on-close and server shutdown.
      const exited = once(instance.process(), 'exit');
      await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      const timer = AbortSignal.timeout(12000);
      await Promise.race([exited, once(timer, 'abort').then(() => { throw Error('Close timed out'); })]);
      instance = null;

      const diskData = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
      assert.deepEqual(diskData.scene.parts.map(p => p.kind).sort(), ['esp32', 'resistor']);
      assert.equal(diskData.code[boardId].lang, 'python');
      assert.equal(diskData.code[boardId].python, MP_SOURCE);

      await delay(150);
      await assert.rejects(fetch(`http://127.0.0.1:${port}`), 'Backend server must shut down after window closes.');

      results.runs.push({
        reopen,
        webPrefs,
        loadedFonts,
        requestCount: requests.length,
        loadedPathCount: new Set(loadedPaths).size,
        examplesCheck,
        simSnapshot
      });
    }

    results.arduinoProbe = probeArduinoDownloadRequirements(tmpDir);
    assert.equal(results.arduinoProbe.cleanOfflineCompile.needsPriorDownload, true, 'Expected clean offline Arduino compile without pre-downloaded core to fail.');
    if (process.argv.includes('--firmware-boards')) {
      // These cases require preinstalled cores. Keep the default offline
      // check usable even on clean machines with no Arduino compiler.
      for (const suite of ['--avr','--link8266']) {
        execFileSync(process.execPath, [path.join(__dirname,'test.cjs'),suite], {
          cwd:REPO_ROOT, env:{...process.env,BENCH_EXECUTABLE:executable},
          timeout: 420000, stdio:'inherit',
        });
      }
      results.offlineArduinoBoards=['uno','nano','nodemcu','d1mini'];
    }
    console.log(JSON.stringify(results, null, 2));
    console.log('PASS offline packaged Linux test (kernel netns, loopback only, sandbox enabled, MicroPython sim, persistence)');
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(err => {
  console.error('FAIL offline test:', err);
  process.exitCode = 1;
});
