// Runs the packaged Windows simulator (lab.exe) under Wine with no network.
// Loads a circuit, runs MicroPython on the emulated ESP32, saves a project and restarts.
// This does not launch the Electron window and does not replace a clean Windows check.
// Usage: node desktop/windows-sim-wine-test.cjs   (after node desktop/cross-windows.cjs)
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { locateWine } = require('./cross-windows-wine-test.cjs');

const work = path.resolve(__dirname, '..', '.cache', 'winverify');
const bench = path.join(work, 'stage', 'resources', 'bench');
const PORT = 8461; // private to this network namespace
const windows = p => 'Z:' + p.replaceAll('/', '\\');

function enterNamespace(wine) {
  const script = [
    'set -e',
    'wr="$1"; shift',
    'ip link set lo up',
    ...(wine.wineRoot ? [
      'mount -t overlay overlay -o "lowerdir=$wr/usr/share:/usr/share" /usr/share',
      'mount -t overlay overlay -o "lowerdir=$wr/usr/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu" /usr/lib/x86_64-linux-gnu'
    ] : []),
    'exec "$@"'
  ].join('\n');
  const res = spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--kill-child', '--',
    'sh', '-c', script, '_', wine.wineRoot || '', process.execPath, __filename], {
    stdio: 'inherit', timeout: 240000, env: { ...process.env, SIM_WINE_INNER: '1' }
  });
  process.exitCode = res.status ?? 1;
}

async function inner(wine) {
  const root = fs.mkdtempSync(path.join(work, 'sim-'));
  const home = path.join(root, 'workspace');
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  const env = { ...process.env, ...wine.env, WINEPREFIX: path.join(root, 'prefix'), LAB_ROOT: windows(home), LAB_ASSETS: windows(bench) };
  delete env.DISPLAY;
  const url = `http://127.0.0.1:${PORT}`;
  const servers = [];

  const start = async () => {
    const child = spawn(wine.bin, [path.join(bench, 'lab.exe'), String(PORT)], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    servers.push(child);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    for (let i = 0; i < 900 && !out.includes('ESP32 lab is running at ' + url); i++) {
      if (child.exitCode !== null) throw Error(`lab.exe exited ${child.exitCode}: ${out} ${err}`.slice(0, 600));
      await delay(100);
    }
    assert.ok(out.includes('ESP32 lab is running at ' + url), 'lab.exe did not start: ' + err.slice(0, 400));
    const ws = new WebSocket(url.replace('http', 'ws') + '/', { headers: { origin: url } });
    const seen = { state: null, serial: '', messages: [] };
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'state') seen.state = m;
      else { if (m.t === 'serial') seen.serial += m.text; seen.messages.push(m); }
    };
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(Error('WebSocket refused')); });
    const until = async (what, check, ms = 60000) => {
      for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (check()) return;
      throw Error(`Timed out: ${what}. Serial: ${seen.serial.slice(-300)} Messages: ${JSON.stringify(seen.messages.filter(m => m.t !== 'serial').slice(-4)).slice(0, 500)}`);
    };
    return { child, ws, seen, until, send: m => ws.send(JSON.stringify(m)) };
  };
  const stop = async s => { s.ws.close(); s.child.kill('SIGKILL'); await delay(500); };

  try {
    let s = await start();
    console.log('[PASS] lab.exe starts and accepts its own page');
    for (const p of ['/', '/catalog.json']) assert.equal((await fetch(url + p)).status, 200, p);
    assert.equal((await fetch(url + '/', { headers: { origin: 'http://evil.test' } })).status, 403);
    console.log('[PASS] serves the interface and refuses other origins');

    const project = { scene: { parts: [{ id: 'dev', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }], wires: [] }, code: {} };
    s.send({ t: 'clear' });
    s.send({ t: 'scene', scene: project.scene });
    const source = 'from machine import Pin\nled=Pin(2,Pin.OUT)\nled.value(1)\nprint("WINE_SIM", 6*7)\nwhile True:\n    pass\n';
    s.send({ t: 'build', id: 'dev', project: 'wine', lang: 'python', source });
    await s.until('MicroPython output', () => s.seen.serial.includes('WINE_SIM 42'), 90000);
    const pins = () => s.seen.state?.parts?.dev?.pins || {};
    const volts = () => pins()['2'] ?? pins().IO2 ?? pins().D2 ?? pins().GPIO2;
    await s.until('GPIO2 high, pins ' + Object.keys(pins()), () => volts() > 3);
    console.log(`[PASS] MicroPython runs on the emulated ESP32 and drives GPIO2 to ${volts().toFixed(2)} V, rate ${s.seen.state.rate}x`);

    // Save twice. Replacing an open or existing file is where Windows differs from Linux.
    let version = 'absent';
    for (const rev of [1, 2]) {
      project.code = { dev: { lang: 'python', source: source + '# revision ' + rev } };
      s.send({ t: 'save', project: 'wine', request: 'save' + rev, rev, baseVersion: version, data: project });
      const reply = () => s.seen.messages.find(m => m.t === 'saved' && m.request === 'save' + rev);
      await s.until('save ' + rev, reply, 15000);
      assert.equal(reply().ok, true, JSON.stringify(reply()));
      version = reply().version;
    }
    await stop(s);
    s = await start();
    const disk = await (await fetch(url + '/api/projects/wine')).json();
    assert.ok(JSON.stringify(disk).includes('# revision 2'));
    console.log('[PASS] project is saved, overwritten and survives a restart');
    await stop(s);
    console.log('PASS Windows simulator under Wine (offline, Electron window not covered)');
  } finally {
    for (const c of servers) c.kill('SIGKILL');
    spawnSync(wine.server, ['-k'], { env, stdio: 'ignore', timeout: 15000 });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

const wine = locateWine(path.join(work, 'wine-root'));
if (process.env.SIM_WINE_INNER) inner(wine).then(() => process.exit(0), err => { console.error('FAIL', err); process.exit(1); });
else enterNamespace(wine);
