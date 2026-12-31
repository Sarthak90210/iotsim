const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const repo = process.cwd();
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const versionOf = buf => `${buf.length}:${sha256(buf)}`;

function seedProject(tmp, name, obj, rawText = null) {
  const file = path.join(tmp, 'projects', name, 'project.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = rawText ?? JSON.stringify(obj);
  fs.writeFileSync(file, text);
  return { file, text };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listTmpFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
}

function childPids(pid) {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
      .trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function waitFor(fn, label, ms = 10000) {
  const deadline = Date.now() + ms;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) { lastErr = e; }
    await delay(80);
  }
  throw lastErr || new Error(`Timed out waiting for: ${label}`);
}
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  return port;
}

async function waitPortClosed(port) {
  for (let i = 0; i < 40; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/projects`);
      await delay(100);
    } catch {
      return;
    }
  }
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/projects`));
}

async function launch(tmp, port) {
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  const instance = await electron.launch({
    executablePath: process.env.BENCH_EXECUTABLE || require('electron'),
    chromiumSandbox: true,
    env,
    args: ['--user-data-dir=' + path.join(tmp, 'profile'), ...(process.env.BENCH_EXECUTABLE ? [] : ['.'])],
  });
  const page = await instance.firstWindow();
  page.on('pageerror', e => console.error('PAGEERROR:', e.message));
  await page.waitForFunction(() => window.lab?.bench && location.hash.length > 1, null, { timeout: 45000 });
  assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
    const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
  }), [true, true, false]);
  assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
  await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 45000 });
  return { instance, page };
}

async function closeClean(instance, port) {
  const exited = once(instance.process(), 'exit');
  await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const timer = AbortSignal.timeout(12000);
  await Promise.race([exited, once(timer, 'abort').then(() => { throw Error('Close timed out'); })]);
  await delay(100);
  await waitPortClosed(port);
}

async function killAbrupt(instance, port) {
  const children = childPids(instance.process().pid);
  instance.process().kill('SIGKILL');
  for (const pid of children) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  await delay(200);
  await waitPortClosed(port);
}

async function readRecoveryState(page) {
  return await page.evaluate(async () => {
    const lsKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('bench.recovery.v1:')) lsKeys.push(k);
    }
    const idbKeys = await new Promise(resolve => {
      const req = indexedDB.open('bench-recovery', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('drafts')) req.result.createObjectStore('drafts', { keyPath: 'project' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('drafts', 'readonly');
        const g = tx.objectStore('drafts').getAllKeys();
        g.onsuccess = () => resolve(g.result || []);
        g.onerror = () => resolve([]);
      };
      req.onerror = () => resolve([]);
    });
    return { lsKeys: lsKeys.sort(), idbKeys: [...idbKeys].sort() };
  });
}

async function openProjectViaMenu(page, name, { anyway = false } = {}) {
  try {
    await page.locator('#project').click({ timeout: 5000 });
  } catch (err) {
    const diag = await page.evaluate(() => {
      const b = document.getElementById('project');
      const r = b?.getBoundingClientRect();
      const top = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      return { rect: r, disabled: b?.disabled, hidden: b?.hidden, flex: b?.style.getPropertyValue('--flex'), show: b?.style.getPropertyValue('--show'), top: top ? `${top.tagName}#${top.id}.${top.className}` : null };
    });
    console.error('openProjectViaMenu diag:', diag);
    await page.evaluate(() => document.getElementById('project').click());
  }
  await page.locator('[popover] button, .menu button', { hasText: new RegExp(`^${name}$`) }).first().click();
  if (anyway) await page.locator('#unsaved').getByRole('button', { name: `Open ${name} anyway` }).click();
  await page.waitForFunction(target => location.hash === '#' + target, name, { timeout: 10000 });
}

async function renameProjectViaMenu(page, nextName) {
  await page.locator('#project').click();
  await page.locator('[popover] button, .menu button', { hasText: /^Rename$/ }).first().click();
  await page.locator('#create').waitFor({ state: 'visible' });
  await page.locator('#create-name').fill(nextName);
  await page.locator('#create button[value=ok]').click();
  await page.waitForFunction(target => location.hash === '#' + target, nextName, { timeout: 10000 });
}

async function rawWsClient(port) {
  const key = crypto.randomBytes(16).toString('base64');
  const sock = net.createConnection(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.write(
    `GET / HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    `Origin: http://127.0.0.1:${port}\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${key}\r\n` +
    `Sec-WebSocket-Version: 13\r\n\r\n`
  );
  let buf = Buffer.alloc(0);
  let upgraded = false;
  let openResolve, openReject;
  const opened = new Promise((resolve, reject) => { openResolve = resolve; openReject = reject; });
  const waiters = [];
  const dispatch = text => {
    const msg = JSON.parse(text);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const [w] = waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  };
  const sendFrame = (opcode, payloadBuf) => {
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let head;
    if (len < 126) {
      head = Buffer.alloc(2 + 4);
      head[0] = 0x80 | opcode;
      head[1] = 0x80 | len;
      mask.copy(head, 2);
    } else if (len < 65536) {
      head = Buffer.alloc(4 + 4);
      head[0] = 0x80 | opcode;
      head[1] = 0x80 | 126;
      head.writeUInt16BE(len, 2);
      mask.copy(head, 4);
    } else {
      head = Buffer.alloc(10 + 4);
      head[0] = 0x80 | opcode;
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(head, 10);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    sock.write(Buffer.concat([head, masked]));
  };
  sock.on('error', err => { if (!upgraded) openReject(err); });
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buf.subarray(0, end).toString('utf8');
      if (!head.startsWith('HTTP/1.1 101')) {
        openReject(new Error('WS upgrade rejected: ' + head.split('\r\n')[0]));
        sock.destroy();
        return;
      }
      upgraded = true;
      buf = buf.subarray(end + 4);
      openResolve();
    }
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 1) dispatch(payload.toString('utf8'));
      else if (opcode === 9) sendFrame(10, payload);
      else if (opcode === 8) { sock.end(); return; }
    }
  });
  await opened;
  return {
    send(obj) { sendFrame(1, Buffer.from(JSON.stringify(obj), 'utf8')); },
    waitFor(pred, ms = 5000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS wait timed out')), ms);
        waiters.push({ pred, resolve, timer });
      });
    },
    close() {
      try { sendFrame(8, Buffer.alloc(0)); } catch {}
      sock.end();
      sock.destroy();
    },
  };
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(repo, '.electron-recovery-'));
  const port = await freePort();
  const readOnlyDirs = [];
  let instance = null;
  try {
    if (!process.env.BENCH_EXECUTABLE) {
      for (const folder of ['web', 'roms', 'examples', 'arduino']) {
        fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
      }
    }
    const cleanSeed = {
      scene: {
        parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }],
        wires: [],
      },
      code: {
        board1: {
          lang: 'arduino',
          source: 'void setup() {}\nvoid loop() { /* clean-seed */ }\n',
        },
      },
    };
    const alphaSeed = {
      scene: {
        parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }],
        wires: [],
      },
      code: {
        board1: {
          lang: 'arduino',
          source: 'void setup() {}\nvoid loop() { /* alpha-base */ }\n',
        },
      },
    };
    const betaSeed = {
      scene: {
        parts: [{ id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } }],
        wires: [],
      },
      code: {
        board1: {
          lang: 'arduino',
          source: 'void setup() {}\nvoid loop() { /* beta-base */ }\n',
        },
      },
    };
    const clean = seedProject(tmp, 'clean', cleanSeed, JSON.stringify(cleanSeed)); // compact untouched bytes
    const alpha = seedProject(tmp, 'alpha', alphaSeed);
    const beta = seedProject(tmp, 'beta', betaSeed, JSON.stringify(betaSeed));
    const conflictProj = seedProject(tmp, 'conflictproj', alphaSeed);
    const undoProj = seedProject(tmp, 'undoproj', { scene: { parts: [], wires: [] }, code: {} });

    // 1. Clean open + X-Project-Version header + byte-identical preservation
    ({ instance } = await launch(tmp, port));
    let page = await instance.firstWindow();
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/clean`);
    const rawBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get('x-project-version'), versionOf(rawBuf));
    console.log('PASS 1a: X-Project-Version matches SHA-256 of exact bytes');

    await openProjectViaMenu(page, 'clean');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('clean-seed'));
    await page.waitForTimeout(700);
    assert.deepEqual(await readRecoveryState(page), { lsKeys: [], idbKeys: [] });
    assert.equal(fs.readFileSync(clean.file, 'utf8'), clean.text);
    console.log('PASS 1b: Clean open preserves exact bytes and creates no recovery drafts');

    // Set up controllable WebSocket interception
    let offline = false;
    const sockets = new Set();
    await page.routeWebSocket(`ws://127.0.0.1:${port}/`, ws => {
      if (offline) {
        ws.close({ code: 1000, reason: 'offline-test' });
        return;
      }
      const upstream = ws.connectToServer();
      const entry = { ws, upstream };
      sockets.add(entry);
      ws.onMessage(msg => { if (!offline) upstream.send(msg); });
      upstream.onMessage(msg => { if (!offline) ws.send(msg); });
      ws.onClose(() => sockets.delete(entry));
    });
    const dropWs = async () => {
      offline = true;
      for (const entry of [...sockets]) {
        sockets.delete(entry);
        try { await entry.ws.close({ code: 1000, reason: 'drop' }); } catch {}
        try { await entry.upstream.close({ code: 1000, reason: 'drop' }); } catch {}
      }
      await page.waitForFunction(() => document.getElementById('status')?.textContent.includes('stopped'), null, { timeout: 10000 });
    };
    const restoreWs = async () => {
      offline = false;
      await waitFor(() => sockets.size > 0, 'websocket reconnect', 10000);
      await page.waitForFunction(() => !document.getElementById('status')?.textContent.includes('stopped'), null, { timeout: 10000 });
    };

    // Reload onto #alpha with routeWebSocket attached
    await page.evaluate(() => { location.hash = '#alpha'; });
    await page.reload();
    await page.waitForFunction(() => window.lab?.bench && location.hash === '#alpha' && window.monaco?.editor?.getModels().length === 1, null, { timeout: 45000 });
    await page.waitForFunction(() => !document.getElementById('status')?.textContent.includes('stopped'), null, { timeout: 10000 });
    await waitFor(() => sockets.size > 0, 'initial routed websocket', 10000);

    // 2. Disconnect -> edit code AND scene -> wait past 400ms debounce -> reconnect
    await dropWs();
    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* reconnect-code */ }\n');
      lab.bench.add('pot');
    });
    await page.waitForTimeout(650);
    assert.equal(readJson(alpha.file).scene.parts.length, 1);
    assert.ok(!readJson(alpha.file).code.board1.source.includes('reconnect-code'));
    const midRec = await readRecoveryState(page);
    assert.deepEqual(midRec.lsKeys, ['bench.recovery.v1:alpha']);
    assert.deepEqual(midRec.idbKeys, ['alpha']);

    await restoreWs();
    await waitFor(() => {
      const d = readJson(alpha.file);
      return d.scene.parts.length === 2 && d.code.board1.source.includes('reconnect-code');
    }, 'alpha reconnect save', 5000);
    assert.equal(await page.evaluate(() => lab.bench.parts.size), 2);
    assert.ok(await page.evaluate(() => monaco.editor.getModels()[0].getValue().includes('reconnect-code')));
    await waitFor(async () => {
      const s = await readRecoveryState(page);
      return s.lsKeys.length === 0 && s.idbKeys.length === 0;
    }, 'alpha recovery cleared', 5000);
    assert.deepEqual(listTmpFiles(path.dirname(alpha.file)), []);
    console.log('PASS 2: Disconnect -> edit code+scene -> reconnect persists and clears recovery');

    // 3. Dirty project switch while offline -> switch back offline -> background flush on reconnect
    await dropWs();
    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* alpha-switch */ }\n');
      lab.bench.add('resistor');
    });
    await page.waitForTimeout(100);
    // Without a connection nobody knows what the running board stored last, so the switch asks. The way back does not.
    await openProjectViaMenu(page, 'beta', { anyway: true });
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('beta-base'));
    assert.equal(await page.evaluate(() => lab.bench.parts.size), 1);

    // Switch back to alpha while still offline -> edits preserved
    await openProjectViaMenu(page, 'alpha');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('alpha-switch'));
    assert.equal(await page.evaluate(() => lab.bench.parts.size), 3);

    // Switch to clean beta, then reconnect -> alpha flushes in background, beta bytes stay untouched!
    await openProjectViaMenu(page, 'beta');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('beta-base'));
    await restoreWs();
    await waitFor(() => {
      const d = readJson(alpha.file);
      return d.scene.parts.length === 3 && d.code.board1.source.includes('alpha-switch');
    }, 'alpha background flush', 5000);
    assert.equal(await page.evaluate(() => location.hash), '#beta');
    assert.equal(fs.readFileSync(beta.file, 'utf8'), beta.text);
    await waitFor(async () => {
      const s = await readRecoveryState(page);
      return s.lsKeys.length === 0 && s.idbKeys.length === 0;
    }, 'alpha background recovery cleared', 5000);
    console.log('PASS 3: Dirty project switch offline, reopen offline, background flush preserves beta bytes');

    // 4. Failed write (chmod 0555) -> no hang/loss -> restore permissions -> retry saves cleanly
    await openProjectViaMenu(page, 'alpha');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('alpha-switch'));
    const alphaDir = path.dirname(alpha.file);
    fs.chmodSync(alphaDir, 0o555);
    readOnlyDirs.push(alphaDir);
    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* after-chmod */ }\n');
      lab.bench.add('led');
    });
    const okBefore = await page.evaluate(() => lab.finishSaving());
    assert.equal(okBefore, false);
    assert.equal(readJson(alpha.file).scene.parts.length, 3);
    assert.ok(!readJson(alpha.file).code.board1.source.includes('after-chmod'));
    assert.deepEqual(listTmpFiles(alphaDir), []);
    assert.ok((await page.locator('#notes').textContent()).includes('Could not save'));

    fs.chmodSync(alphaDir, 0o755);
    readOnlyDirs.length = 0;
    const okAfter = await page.evaluate(() => lab.finishSaving());
    assert.equal(okAfter, true);
    assert.equal(readJson(alpha.file).scene.parts.length, 4);
    assert.ok(readJson(alpha.file).code.board1.source.includes('after-chmod'));
    assert.deepEqual(listTmpFiles(alphaDir), []);
    assert.deepEqual(await readRecoveryState(page), { lsKeys: [], idbKeys: [] });
    console.log('PASS 4: Failed write preserves draft/disk, retry after recovery succeeds cleanly');

    // 5. Conflict detection: external newer disk data must NOT be silently clobbered
    await openProjectViaMenu(page, 'conflictproj');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('alpha-base'));
    await dropWs();
    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* local-edit */ }\n');
      lab.bench.add('pot');
    });
    await page.waitForTimeout(150);
    const externalData = {
      scene: {
        parts: [
          { id: 'board1', kind: 'esp32', props: {}, pose: { x: 0, z: 0, r: 0 } },
          { id: 'servo1', kind: 'servo', props: {}, pose: { x: 60, z: 0, r: 0 } },
        ],
        wires: [],
      },
      code: {
        board1: {
          lang: 'arduino',
          source: 'void setup() {}\nvoid loop() { /* external-disk-edit */ }\n',
        },
      },
    };
    fs.writeFileSync(conflictProj.file, JSON.stringify(externalData, null, 2));
    await restoreWs();
    await page.waitForTimeout(900);
    assert.ok(readJson(conflictProj.file).code.board1.source.includes('external-disk-edit'));
    assert.equal(readJson(conflictProj.file).scene.parts[1].kind, 'servo');
    assert.ok(await page.evaluate(() => monaco.editor.getModels()[0].getValue().includes('local-edit')));
    assert.equal(await page.evaluate(() => lab.data.scene.parts[1].kind), 'pot');
    assert.ok((await page.locator('#notes').textContent()).includes('changed on disk'));
    assert.equal(await page.evaluate(() => lab.finishSaving()), false);
    assert.ok(readJson(conflictProj.file).code.board1.source.includes('external-disk-edit'));

    // Reload disk version via menu clears recovery and adopts disk version
    await page.locator('#project').click();
    await page.locator('[popover] button, .menu button', { hasText: /Reload disk version/ }).first().click();
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('external-disk-edit'));
    assert.equal(await page.evaluate(() => lab.data.scene.parts[1].kind), 'servo');
    assert.deepEqual(await readRecoveryState(page), { lsKeys: [], idbKeys: [] });
    console.log('PASS 5: Newer disk data is not silently clobbered; explicit reload resolves conflict');

    // 6. Rename clean project (exact bytes) and dirty project (flushes edits before rename, no stale key)
    await openProjectViaMenu(page, 'clean');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('clean-seed'));
    await renameProjectViaMenu(page, 'clean_renamed');
    const cleanRenamedFile = path.join(tmp, 'projects', 'clean_renamed', 'project.json');
    assert.equal(fs.existsSync(clean.file), false);
    assert.equal(fs.readFileSync(cleanRenamedFile, 'utf8'), clean.text);

    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* renamed-dirty */ }\n');
      lab.bench.add('button');
    });
    await renameProjectViaMenu(page, 'clean_final');
    const cleanFinalFile = path.join(tmp, 'projects', 'clean_final', 'project.json');
    await page.waitForTimeout(300);
    assert.equal(fs.existsSync(cleanRenamedFile), false);
    assert.equal(readJson(cleanFinalFile).scene.parts.length, 2);
    assert.ok(readJson(cleanFinalFile).code.board1.source.includes('renamed-dirty'));
    assert.deepEqual(await readRecoveryState(page), { lsKeys: [], idbKeys: [] });
    console.log('PASS 6: Clean rename preserves exact bytes; dirty rename flushes edits and migrates cleanly');

    // 7. Undo/redo discrete adds vs continuous prop edit grouping
    await openProjectViaMenu(page, 'undoproj');
    await page.waitForFunction(() => lab.bench.parts.size === 0);
    await page.evaluate(() => { lab.bench.add('resistor'); lab.bench.add('led'); });
    const count = () => page.evaluate(() => lab.bench.parts.size);
    assert.equal(await count(), 2);
    await page.keyboard.press('Control+z');
    assert.equal(await count(), 1);
    await page.keyboard.press('Control+y');
    assert.equal(await count(), 2);
    await page.keyboard.press('Control+z');
    assert.equal(await count(), 1);
    await page.keyboard.press('Control+z');
    assert.equal(await count(), 0);
    // Continuous prop edits on the same non-boolean property still group into one undo step
    await page.evaluate(() => {
      const spec = lab.bench.add('resistor');
      spec.props.ohms = 220; lab.bench.changed();
    });
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const spec = lab.data.scene.parts[0];
      spec.props.ohms = 330; lab.bench.changed();
      spec.props.ohms = 470; lab.bench.changed();
      spec.props.ohms = 560; lab.bench.changed();
    });
    assert.equal(await page.evaluate(() => lab.data.scene.parts[0].props.ohms), 560);
    await page.keyboard.press('Control+z');
    assert.equal(await page.evaluate(() => lab.data.scene.parts[0].props.ohms), 220);
    console.log('PASS 7: Discrete part adds undo individually; continuous prop edits stay grouped');

    // 8. Server protocol checks: validation, bad name, stale replay, idempotent retry, concurrent write, deleted guard
    const protoDir = path.join(tmp, 'projects', 'proto');
    const c1 = await rawWsClient(port);
    const c2 = await rawWsClient(port);
    try {
      const badNameReq = crypto.randomUUID();
      c1.send({ t: 'save', project: '../evil', request: badNameReq, rev: 1, baseVersion: 'absent', data: alphaSeed });
      assert.equal((await c1.waitFor(m => m.t === 'saved' && m.request === badNameReq)).ok, false);

      const badDataReq = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: badDataReq, rev: 1, baseVersion: 'absent', data: null });
      assert.equal((await c1.waitFor(m => m.t === 'saved' && m.request === badDataReq)).ok, false);

      const r1 = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: r1, rev: 1, baseVersion: 'absent', data: alphaSeed });
      const ack1 = await c1.waitFor(m => m.t === 'saved' && m.request === r1);
      assert.equal(ack1.ok, true);
      assert.equal(ack1.rev, 1);
      const v1 = ack1.version;

      // Concurrent write: c1 and c2 both target v1; exactly one succeeds, one conflicts!
      const p1 = { ...alphaSeed, code: { board1: { lang: 'arduino', source: 'void setup(){}\nvoid loop(){ /* c1 */ }\n' } } };
      const p2 = { ...alphaSeed, code: { board1: { lang: 'arduino', source: 'void setup(){}\nvoid loop(){ /* c2 */ }\n' } } };
      const rc1 = crypto.randomUUID(), rc2 = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: rc1, rev: 2, baseVersion: v1, data: p1 });
      c2.send({ t: 'save', project: 'proto', request: rc2, rev: 2, baseVersion: v1, data: p2 });
      const [ar1, ar2] = await Promise.all([
        c1.waitFor(m => m.t === 'saved' && m.request === rc1),
        c2.waitFor(m => m.t === 'saved' && m.request === rc2),
      ]);
      const wins = [ar1, ar2].filter(a => a.ok);
      const conflicts = [ar1, ar2].filter(a => !a.ok && a.conflict);
      assert.equal(wins.length, 1);
      assert.equal(conflicts.length, 1);
      const v2 = wins[0].version;
      const winData = ar1.ok ? p1 : p2;

      // Stale replay rejected
      const staleReq = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: staleReq, rev: 0, baseVersion: 'absent', data: betaSeed });
      const staleAck = await c1.waitFor(m => m.t === 'saved' && m.request === staleReq);
      assert.equal(staleAck.ok, false);
      assert.equal(staleAck.conflict, true);
      assert.equal(staleAck.diskVersion, v2);
      assert.equal(readJson(path.join(protoDir, 'project.json')).code.board1.source, winData.code.board1.source);

      // Idempotent retry of already-persisted payload returns ok: true
      const idemReq = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: idemReq, rev: 2, baseVersion: v1, data: winData });
      const idemAck = await c1.waitFor(m => m.t === 'saved' && m.request === idemReq);
      assert.equal(idemAck.ok, true);
      assert.equal(idemAck.version, v2);

      const renameErrReq = crypto.randomUUID();
      c1.send({ t: 'rename', project: 'missing_proj', to: 'other_proj', request: renameErrReq });
      const renameErr = await c1.waitFor(m => m.t === 'error' && m.op === 'rename' && m.request === renameErrReq);
      assert.equal(renameErr.from, 'missing_proj');

      // Delete guard: stale save must not recreate deleted project
      const delRes = await fetch(`http://127.0.0.1:${port}/api/projects/proto`, { method: 'DELETE' });
      assert.equal(delRes.ok, true);
      const deadReq = crypto.randomUUID();
      c1.send({ t: 'save', project: 'proto', request: deadReq, rev: 3, baseVersion: v2, data: betaSeed });
      const deadAck = await c1.waitFor(m => m.t === 'saved' && m.request === deadReq);
      assert.equal(deadAck.ok, false);
      assert.equal(deadAck.conflict, true);
      assert.equal(deadAck.deleted, true);
      assert.equal(fs.existsSync(path.join(protoDir, 'project.json')), false);
      assert.deepEqual(listTmpFiles(protoDir), []);
    } finally {
      c1.close();
      c2.close();
    }
    console.log('PASS 8: Atomic server persistence, validation, stale replay, concurrency & delete guard');

    // 9a. Renderer crash before 400ms debounce -> clean app exit/relaunch recovers code AND scene
    await openProjectViaMenu(page, 'alpha');
    await page.waitForFunction(() => monaco.editor.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('after-chmod'));
    await page.evaluate(() => {
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* renderer-crash-edit */ }\n');
      lab.bench.add('pot');
    });
    // Crash renderer immediately (well before 400ms debounce)
    await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    await delay(300);
    assert.ok(!readJson(alpha.file).code.board1.source.includes('renderer-crash-edit'));
    // In a real renderer crash the browser process stays alive and flushes storage on shutdown.
    const crashExit = once(instance.process(), 'exit');
    await instance.evaluate(({ BrowserWindow, app }) => { BrowserWindow.getAllWindows()[0].destroy(); app.quit(); });
    await Promise.race([crashExit, delay(8000).then(() => { throw new Error('Crash shutdown timed out'); })]);
    await waitPortClosed(port);
    instance = null;

    ({ instance, page } = await launch(tmp, port));
    try {
      await page.waitForFunction(() => location.hash === '#alpha' && window.monaco?.editor?.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('renderer-crash-edit'), null, { timeout: 15000 });
    } catch (e) {
      console.error('9a diag:', await page.evaluate(() => ({ hash: location.hash, parts: lab.bench.parts.size, code: monaco.editor.getModels()[0]?.getValue() })), await readRecoveryState(page));
      throw e;
    }
    await waitFor(() => {
      const d = readJson(alpha.file);
      return d.scene.parts.length === 5 && d.code.board1.source.includes('renderer-crash-edit');
    }, '9a recovery saved', 5000);
    assert.equal(await page.evaluate(() => lab.bench.parts.size), 5);
    await waitFor(async () => {
      const s = await readRecoveryState(page);
      return s.lsKeys.length === 0 && s.idbKeys.length === 0;
    }, '9a recovery cleared', 5000);
    console.log('PASS 9a: Abrupt renderer crash before debounce recovers code+scene on relaunch');

    // 9b. Abrupt SIGKILL before 400ms debounce (once IndexedDB put commits) -> relaunch recovers code AND scene
    await page.waitForTimeout(300);
    const probe9b = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('bench-recovery', 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const t0 = performance.now();
      monaco.editor.getModels()[0].setValue('void setup() {}\nvoid loop() { /* sigkill-edit */ }\n');
      lab.bench.add('resistor');
      while (performance.now() - t0 < 380) {
        const last = await new Promise(resolve => {
          const tx = db.transaction('drafts', 'readonly');
          const g = tx.objectStore('drafts').get('alpha');
          g.onsuccess = () => {
            const rec = g.result;
            if (!rec) return resolve(null);
            const parsed = JSON.parse(rec.json);
            resolve({ rev: rec.rev, parts: parsed.scene.parts.length, hasCode: parsed.code.board1.source.includes('sigkill-edit') });
          };
          g.onerror = () => resolve(null);
        });
        if (last?.parts === 6 && last?.hasCode) return { ok: true, idbMs: Math.round(performance.now() - t0), last };
        await new Promise(r => setTimeout(r, 10));
      }
      return { ok: false, idbMs: Math.round(performance.now() - t0) };
    });
    const diskHasSigkill = readJson(alpha.file).code.board1.source.includes('sigkill-edit');
    console.log('9b pre-kill:', { ...probe9b, diskHasSigkill, diskParts: readJson(alpha.file).scene.parts.length });
    assert.equal(probe9b.ok, true, 'Expected IDB draft commit before 380ms');
    const idbMs = probe9b.idbMs;
    assert.ok(idbMs < 400, `Expected IDB commit before 400ms debounce, got ${idbMs}ms`);
    assert.equal(diskHasSigkill, false);
    assert.equal(readJson(alpha.file).scene.parts.length, 5);
    await killAbrupt(instance, port);
    instance = null;

    ({ instance, page } = await launch(tmp, port));
    try {
      await page.waitForFunction(() => location.hash === '#alpha' && window.monaco?.editor?.getModels().length === 1 && monaco.editor.getModels()[0].getValue().includes('sigkill-edit'), null, { timeout: 15000 });
    } catch (e) {
      console.error('9b diag:', await page.evaluate(() => ({ hash: location.hash, parts: lab.bench.parts.size, code: monaco.editor.getModels()[0]?.getValue() })), await readRecoveryState(page));
      throw e;
    }
    await waitFor(() => {
      const d = readJson(alpha.file);
      return d.scene.parts.length === 6 && d.code.board1.source.includes('sigkill-edit');
    }, '9b recovery saved', 5000);
    assert.equal(await page.evaluate(() => lab.bench.parts.size), 6);
    await waitFor(async () => {
      const s = await readRecoveryState(page);
      return s.lsKeys.length === 0 && s.idbKeys.length === 0;
    }, '9b recovery cleared', 5000);
    console.log(`PASS 9b: Abrupt SIGKILL before debounce (idb committed in ${idbMs}ms) recovers code+scene on relaunch`);

    await closeClean(instance, port);
    instance = null;
    console.log('PASS recovery regression suite');
  } finally {
    for (const dir of readOnlyDirs) {
      try { fs.chmodSync(dir, 0o755); } catch {}
    }
    if (instance) {
      try { await closeClean(instance, port); } catch { await killAbrupt(instance, port).catch(() => {}); }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
