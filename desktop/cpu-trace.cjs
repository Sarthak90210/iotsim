'use strict';

// Regression tests for the bounded CPU ray tracing fallback on shared GPUs (e.g. Vega 8).
// Uses an isolated LAB_ROOT and temporary Electron profile with Chromium sandboxing enabled.
// Run under `xvfb-run -a node desktop/cpu-trace.cjs [--json=path]`.

const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const REPO_ROOT = path.resolve(__dirname, '..');
const JSON_OUT = process.argv.find(a => a.startsWith('--json='))?.slice('--json='.length) || null;
const SAVE_PNGS = process.argv.includes('--save-pngs');
const PNG_DIR = path.join(REPO_ROOT, '.cache', 'cpu-trace-pngs');
const TIMEOUT_MS = 240_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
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

function makeSandboxRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-cpu-trace-'));
  for (const name of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(tmp, name));
  }
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });
  return tmp;
}

function childPids(pid) {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
      .trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function closeClean(instance, port) {
  const proc = instance.process();
  const exited = once(proc, 'exit');
  try {
    await instance.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      if (w && !w.isDestroyed()) w.close();
    });
    await Promise.race([
      exited,
      delay(10_000).then(() => { throw new Error('Electron close timed out'); }),
    ]);
  } catch {
    const children = childPids(proc.pid);
    try { proc.kill('SIGTERM'); } catch {}
    for (const pid of children) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    await delay(300);
  }
  await waitPortClosed(port);
}

async function saveCanvasPng(page, filename) {
  if (!SAVE_PNGS) return;
  fs.mkdirSync(PNG_DIR, { recursive: true });
  const dataUrl = await page.evaluate(() => lab.bench.stage.renderer.domElement.toDataURL('image/png'));
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(path.join(PNG_DIR, filename), Buffer.from(base64, 'base64'));
}

async function main() {
  const tmp = makeSandboxRoot();
  const port = await freePort();
  const problems = [];
  let instance = null;
  const report = {
    sandboxRoot: tmp,
    port,
    suites: {},
    problems: [],
  };

  try {
    const env = { ...process.env, LAB_ROOT: tmp, LAB_PORT: String(port) };
    instance = await electron.launch({
      executablePath: process.env.BENCH_EXECUTABLE || require('electron'),
      chromiumSandbox: true,
      env,
      args: [
        '--user-data-dir=' + path.join(tmp, 'profile'),
        ...(process.env.BENCH_EXECUTABLE ? [] : ['.']),
      ],
    });

    const page = await instance.firstWindow();
    page.setDefaultTimeout(45_000);
    let phase = 'boot';
    page.on('console', m => {
      if (m.type() === 'error' || m.type() === 'warning') {
        problems.push(`[${phase}][${m.type()}] ${m.text().slice(0, 400)}`);
      }
    });
    page.on('pageerror', e => problems.push(`[pageerror] ${e.message}`));
    page.on('requestfailed', r => problems.push(`[reqfail] ${r.url()}`));

    await page.waitForFunction(() => window.lab?.bench?.stage && location.hash.length > 1, null, { timeout: 45_000 });
    const prefs = await instance.evaluate(({ BrowserWindow }) => {
      const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration };
    });
    assert.deepEqual(prefs, { sandbox: true, contextIsolation: true, nodeIntegration: false });
    await page.waitForTimeout(600);

    // ------------------------------------------------------------------
    // Suite 1: Worker world-space BVH ray intersection parity
    // ------------------------------------------------------------------
    phase = 'workerParity';
    report.suites.workerParity = await page.evaluate(async () => {
      const THREE = await import('three');
      const { MeshBVH, SAH } = await import('./vendor/three-mesh-bvh/index.module.js');

      const worker = new Worker(new URL('./cpu-trace.worker.js', location.href), { type: 'module' });
      const waitMsg = (type, matchFn) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`worker timeout waiting for ${type}`)), 20_000);
        const onMsg = e => {
          if (e.data.type === type && (!matchFn || matchFn(e.data))) {
            clearTimeout(timer);
            worker.removeEventListener('message', onMsg);
            resolve(e.data);
          }
        };
        worker.addEventListener('message', onMsg);
      });
      const probe = (id, ox, oy, oz, dx, dy, dz, skipPartId = -1) => {
        const p = waitMsg('probe', d => d.id === id);
        worker.postMessage({ type: 'probe', id, ox, oy, oz, dx, dy, dz, skipPartId });
        return p;
      };

      const sendShape = (key, geom) => {
        const P = geom.attributes.position;
        if (!geom.attributes.normal) geom.computeVertexNormals();
        const copy = (a, size) => {
          const out = new Float32Array(P.count * size);
          if (a) for (let i = 0; i < P.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = a.getComponent(i, c);
          return out;
        };
        const index = geom.index ? Uint32Array.from(geom.index.array) : Uint32Array.from({ length: P.count }, (_, i) => i);
        const len = index.length;
        const shape = { position: copy(P, 3), normal: copy(gNormal(geom), 3), uv: copy(geom.attributes.uv, 2), index };
        worker.postMessage({ type: 'shape', key, shape }, [shape.position.buffer, shape.normal.buffer, shape.uv.buffer, shape.index.buffer]);
        return len;
      };
      const gNormal = g => g.attributes.normal;

      const box = new THREE.BoxGeometry(10, 10, 10);
      const bc = sendShape(1, box);
      const mNorm = new THREE.Matrix4().makeTranslation(0, 5, 0);
      const mMir = new THREE.Matrix4().makeScale(-1, 1, 1).setPosition(20, 5, 0);
      const builtP = waitMsg('built', d => d.buildId === 1);
      worker.postMessage({
        type: 'build',
        buildId: 1,
        geom: 101,
        materials: [
          { side: 0, alphaTest: 0, map: null }, // FrontSide mat 0
          { side: 0, alphaTest: 0, map: null }, // FrontSide mat 1
          { side: 2, alphaTest: 0, map: null }, // DoubleSide mat 2
        ],
        items: [
          { key: 1, matrix: mNorm.toArray(), lift: 0, groups: [[0, bc / 2, 0], [bc / 2, bc / 2, 1]], partId: 1 },
          { key: 1, matrix: mMir.toArray(), lift: 0, groups: [[0, bc, 2]], partId: 2 },
        ],
      });
      const built = await builtP;

      // Build reference Three.js world-space mesh to compare hits
      const refBox1 = new THREE.Mesh(box.clone(), new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
      refBox1.applyMatrix4(mNorm);
      refBox1.updateMatrixWorld();
      const refBox2 = new THREE.Mesh(box.clone(), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      refBox2.applyMatrix4(mMir);
      refBox2.updateMatrixWorld();
      const rc = new THREE.Raycaster();

      const h1 = (await probe(1, 0, 5, 30, 0, 0, -1)).hit;
      rc.set(new THREE.Vector3(0, 5, 30), new THREE.Vector3(0, 0, -1));
      const r1 = rc.intersectObject(refBox1)[0];

      const hMir = (await probe(2, 20, 5, 30, 0, 0, -1)).hit;
      const hInsideFront = (await probe(3, 0, 5, 0, 0, 0, -1)).hit; // inside FrontSide box => culled miss
      const hInsideDouble = (await probe(4, 20, 5, 0, 0, 0, -1)).hit; // inside DoubleSide mirrored box => hit backface
      const hSkip = (await probe(5, 0, 5, 30, 0, 0, -1, 1)).hit; // skip partId=1 => miss
      const hMiss = (await probe(6, -50, 5, 30, 0, 0, -1)).hit;

      // Confirm per-triangle multi-material split on shared box
      // BoxGeometry face order: +X,-X,+Y (0..17 -> mat 0), -Y,+Z,-Z (18..35 -> mat 1); mirrored box -> mat 2.
      const hRight = (await probe(7, 25, 5, 0, -1, 0, 0)).hit;
      const hLeft1 = (await probe(8, -20, 5, 0, 1, 0, 0)).hit;
      const hTop1 = (await probe(9, 0, 30, 0, 0, -1, 0)).hit;
      const hFront1 = (await probe(11, 0, 5, 25, 0, 0, -1)).hit;

      // Empty build check
      const emptyP = waitMsg('built', d => d.buildId === 2);
      worker.postMessage({ type: 'build', buildId: 2, geom: 102, materials: [], items: [] });
      const empty = await emptyP;
      const hEmpty = (await probe(10, 0, 5, 30, 0, 0, -1)).hit;

      worker.terminate();
      box.dispose();
      refBox1.geometry.dispose(); refBox1.material.dispose();
      refBox2.geometry.dispose(); refBox2.material.dispose();

      return {
        triCount: built.triCount,
        distDiff: h1 && r1 ? Math.abs(h1.t - r1.distance) : null,
        h1Ok: !!h1 && h1.partId === 1 && Math.abs(h1.pz - 5) < 1e-3 && Math.abs(h1.nz - 1) < 1e-3,
        mirOk: !!hMir && hMir.partId === 2 && hMir.matId === 2 && Math.abs(hMir.pz - 5) < 1e-3 && Math.abs(hMir.nz - 1) < 1e-3,
        frontCullOk: hInsideFront === null,
        doubleBackOk: !!hInsideDouble && hInsideDouble.backface === true && Math.abs(hInsideDouble.t - 5) < 1e-3,
        skipPartOk: hSkip === null,
        missOk: hMiss === null,
        matSplitOk: hLeft1?.matId === 0 && hTop1?.matId === 0 && hFront1?.matId === 1 && hRight?.matId === 2,
        emptyOk: empty.triCount === 0 && hEmpty === null,
        meshBvhPresent: typeof MeshBVH === 'function' && typeof SAH === 'number',
      };
    });
    console.log('SUITE 1 (Worker BVH parity):', JSON.stringify(report.suites.workerParity));

    // ------------------------------------------------------------------
    // Suite 2: Physical optics pixels (shadow, reflection, transmission, room lighting)
    // ------------------------------------------------------------------
    // Helper to wait for N samples presented on real Vega 8 WebGL canvas
    await page.evaluate(() => {
      const readCanvasStats = (x0f = 0, y0f = 0, x1f = 1, y1f = 1) => {
        const c = lab.bench.stage.renderer.domElement;
        const gl = lab.bench.stage.renderer.getContext();
        const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        const x0 = Math.max(0, Math.floor(w * x0f));
        const y0 = Math.max(0, Math.floor(h * y0f));
        const rw = Math.max(1, Math.min(w - x0, Math.floor(w * (x1f - x0f))));
        const rh = Math.max(1, Math.min(h - y0, Math.floor(h * (y1f - y0f))));
        const buf = new Uint8Array(rw * rh * 4);
        gl.readPixels(x0, y0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let r = 0, g = 0, b = 0, n = rw * rh;
        const uniq = new Set();
        for (let i = 0; i < buf.length; i += 4) {
          r += buf[i]; g += buf[i + 1]; b += buf[i + 2];
          if (uniq.size < 256 && (i % 64 === 0)) uniq.add(`${buf[i] >> 2},${buf[i + 1] >> 2},${buf[i + 2] >> 2}`);
        }
        r /= n; g /= n; b /= n;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return { r: +r.toFixed(2), g: +g.toFixed(2), b: +b.toFixed(2), lum: +lum.toFixed(2), uniq: uniq.size, buf };
      };
      const sampleRect = (x0f, y0f, x1f, y1f) => {
        const { buf, ...rest } = readCanvasStats(x0f, y0f, x1f, y1f);
        return rest;
      };
      const sampleAtNdc = (worldPt, halfPx = 6) => {
        const s = lab.bench.stage;
        const gl = s.renderer.getContext();
        const v = worldPt.clone().project(s.camera);
        const cx = Math.round((v.x * 0.5 + 0.5) * gl.drawingBufferWidth);
        const cy = Math.round((v.y * 0.5 + 0.5) * gl.drawingBufferHeight);
        const x0 = Math.max(0, cx - halfPx);
        const y0 = Math.max(0, cy - halfPx);
        const rw = Math.max(1, Math.min(gl.drawingBufferWidth - x0, halfPx * 2));
        const rh = Math.max(1, Math.min(gl.drawingBufferHeight - y0, halfPx * 2));
        const buf = new Uint8Array(rw * rh * 4);
        gl.readPixels(x0, y0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let r = 0, g = 0, b = 0, n = rw * rh;
        for (let i = 0; i < buf.length; i += 4) { r += buf[i]; g += buf[i + 1]; b += buf[i + 2]; }
        r /= n; g /= n; b /= n;
        return { r: +r.toFixed(2), g: +g.toFixed(2), b: +b.toFixed(2), lum: +(0.2126 * r + 0.7152 * g + 0.0722 * b).toFixed(2) };
      };
      const waitSamples = async (target, timeoutMs = 25_000) => {
        const t0 = performance.now();
        while (performance.now() - t0 < timeoutMs) {
          const s = lab.bench.stage;
          if (!s.rt) throw new Error('stage.rt became null while waiting for samples: ' + s.rayMessage);
          if (s.rt.presenting && s.raySamples >= target) return { samples: s.raySamples, ms: Math.round(performance.now() - t0) };
          await new Promise(r => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for ${target} samples (got ${lab.bench.stage.raySamples}, presenting=${lab.bench.stage.rt?.presenting}, ready=${lab.bench.stage.rt?.ready})`);
      };
      const diffBuffers = (a, b) => {
        let sum = 0, max = 0, n = a.length / 4;
        for (let i = 0; i < a.length; i += 4) {
          const d = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
          sum += d;
          if (d > max) max = d;
        }
        return { mae: +(sum / n).toFixed(3), max: +max.toFixed(2) };
      };
      window.__ct = { readCanvasStats, sampleRect, sampleAtNdc, waitSamples, diffBuffers };
    });

    // Enable CPU ray tracing via the real UI checkbox and build an optics test bench directly in stage.world
    phase = 'optics';
    report.suites.optics = await page.evaluate(async () => {
      const THREE = await import('three');
      const s = lab.bench.stage;
      const g = new THREE.Group();
      g.name = 'cpu-trace-optics-test';

      // White matte probe floor raised slightly above mat
      const whiteMat = new THREE.MeshPhysicalMaterial({ color: '#f0f0f0', roughness: 0.9, metalness: 0 });
      const floor = new THREE.Mesh(new THREE.BoxGeometry(160, 2, 120), whiteMat);
      floor.position.set(0, 1, 0);
      g.add(floor);

      // Opaque shadow caster on the left so its window shadow (+0.76, -0.62, -0.2) lands cleanly on (-32, 2, 10)
      const blocker = new THREE.Mesh(new THREE.BoxGeometry(18, 34, 28), new THREE.MeshPhysicalMaterial({ color: '#37474f', roughness: 0.8 }));
      blocker.position.set(-52, 19, 16);
      g.add(blocker);

      // Mirror metal slab angled so camera ray reflects straight onto the glowing red emitter at (-3, 16, -4)
      const mirror = new THREE.Mesh(new THREE.BoxGeometry(34, 34, 4), new THREE.MeshPhysicalMaterial({ color: '#f5f5f5', roughness: 0.03, metalness: 1.0 }));
      mirror.position.set(24, 20, -28);
      mirror.rotation.y = -0.393;
      g.add(mirror);
      const redEmitter = new THREE.Mesh(new THREE.BoxGeometry(18, 28, 4), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.2, 0.06, 0.06) }));
      redEmitter.position.set(-3, 16, -4);
      redEmitter.rotation.y = 0.72;
      g.add(redEmitter);

      // Clear tinted blue shell in front of a bright warm yellow block
      const backBlock = new THREE.Mesh(new THREE.BoxGeometry(18, 22, 6), new THREE.MeshPhysicalMaterial({ color: '#ffea00', roughness: 0.6 }));
      backBlock.position.set(-24, 14, -40);
      g.add(backBlock);
      const clearShell = new THREE.Mesh(new THREE.BoxGeometry(20, 24, 2), new THREE.MeshPhysicalMaterial({ color: '#2979ff', roughness: 0.08, transparent: true, opacity: 0.42 }));
      clearShell.position.set(-24, 14, -28);
      g.add(clearShell);

      s.world.add(g);
      s.setRoom({ daylight: 1, lamp: 0.2 });
      s.camera.position.set(32, 34, 100);
      s.camera.lookAt(-4, 14, -12);
      s.camera.updateMatrixWorld();

      // Capture live raster first for comparison
      s.fine.render();
      const rasterStats = window.__ct.sampleRect(0, 0, 1, 1);

      // Enable ray tracing via the real checkbox onchange handler
      const raysEl = document.getElementById('rays');
      raysEl.checked = true;
      await raysEl.onchange();
      const rtMode = s.rt?.mode;
      const noteText = document.getElementById('rays-note')?.textContent || '';
      const msg = s.rayMessage;
      const wait1 = await window.__ct.waitSamples(1);
      const s1Full = window.__ct.readCanvasStats(0, 0, 1, 1);
      const wait4 = await window.__ct.waitSamples(8);
      const s4Full = window.__ct.readCanvasStats(0, 0, 1, 1);
      const progressiveDiff = window.__ct.diffBuffers(s1Full.buf, s4Full.buf);

      // Sample shadow (under blocker's window shadow) vs lit open white floor
      const litFloor = window.__ct.sampleAtNdc(new THREE.Vector3(30, 2, 18), 5);
      const shadowFloor = window.__ct.sampleAtNdc(new THREE.Vector3(-32, 2, 10), 5);
      // Sample mirror surface directly along reflected vector to the red emitter
      const mirrorSample = window.__ct.sampleAtNdc(new THREE.Vector3(24, 20, -25.5), 5);
      // Sample through clear shell (should still carry yellow/green-blue transmitted brightness, not pitch black)
      const clearSample = window.__ct.sampleAtNdc(new THREE.Vector3(-24, 14, -26.5), 4);

      const bounds = {
        width: s.rt.stats.width,
        height: s.rt.stats.height,
        pixels: s.rt.stats.width * s.rt.stats.height,
        stateBytes: s.rt.stats.stateBytes,
        maxStateBytes: s.rt.stats.maxStateBytes,
        buildMs: s.rt.stats.buildMs,
      };

      // Room darkness check (actual presented pixels)
      const brightMean = s4Full.lum;
      s.setRoom({ daylight: 0, lamp: 0 });
      await new Promise(r => setTimeout(r, 260));
      await window.__ct.waitSamples(1);
      const darkFull = window.__ct.readCanvasStats(0, 0, 1, 1);

      window.__opticsGroup = g;
      return {
        rtMode, noteText, msg, rasterUniq: rasterStats.uniq,
        wait1, wait4,
        tracedUniq: s4Full.uniq,
        progressiveDiff,
        litFloor, shadowFloor,
        shadowDarker: shadowFloor.lum < litFloor.lum * 0.85,
        mirrorSample,
        mirrorReflectsRed: mirrorSample.r > mirrorSample.b + 12 && mirrorSample.r > mirrorSample.g + 12,
        clearSample,
        clearNotOpaqueBlack: clearSample.lum > 20,
        brightMean,
        darkMean: darkFull.lum,
        darkDimmer: darkFull.lum < brightMean * 0.75,
        bounds,
      };
    });
    await saveCanvasPng(page, 'optics-dark.png');
    console.log('SUITE 2 (Optics pixels):', JSON.stringify(report.suites.optics, null, 2));

    // Re-capture bright optics PNG cleanly after restoring daylight
    if (SAVE_PNGS) {
      await page.evaluate(async () => {
        lab.bench.stage.setRoom({ daylight: 1, lamp: 0.4 });
        await new Promise(r => setTimeout(r, 260));
        await window.__ct.waitSamples(4);
      });
      await saveCanvasPng(page, 'optics-bright.png');
    }

    // Clean up optics group
    await page.evaluate(() => {
      const g = window.__opticsGroup;
      if (g) {
        g.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
        lab.bench.stage.world.remove(g);
        delete window.__opticsGroup;
      }
    });

    // ------------------------------------------------------------------
    // Suite 3: Small blinking bench (real pixels + independent state buffers + stale cancellation)
    // ------------------------------------------------------------------
    phase = 'smallBlink';
    report.suites.smallBlink = await page.evaluate(async () => {
      const THREE = await import('three');
      const { make } = await import('./parts/index.js');
      const s = lab.bench.stage;
      s.setRoom({ daylight: 0.08, lamp: 0.08 });
      const g = new THREE.Group();
      const ledG = new THREE.Group();
      const ledPart = make('led', ledG, { id: 'led_ct', kind: 'led', props: { color: '#ff2d20' }, pose: { x: -12, z: 0, r: 0, y: 0 } });
      const rgbG = new THREE.Group();
      const rgbPart = make('rgb', rgbG, { id: 'rgb_ct', kind: 'rgb', props: {}, pose: { x: 12, z: 0, r: 0, y: 0 } });
      const wall = new THREE.Mesh(new THREE.BoxGeometry(56, 22, 4), new THREE.MeshPhysicalMaterial({ color: '#eeeeee', roughness: 0.85 }));
      wall.position.set(0, 11, -16);
      g.add(ledG, rgbG, wall);
      s.world.add(g);
      ledPart.update({ ma: 0 });
      rgbPart.update({ rgb: [0, 0, 0] });
      s.camera.position.set(0, 38, 66);
      s.camera.lookAt(0, 8, -4);
      s.camera.updateMatrixWorld();

      await new Promise(r => setTimeout(r, 260));
      await window.__ct.waitSamples(2);
      const keyOff = s.rt.sig.light;
      const samplesOff1 = s.raySamples;
      const bufOff = window.__ct.readCanvasStats(0, 0, 1, 1);

      // Blink LED ON
      ledPart.update({ ma: 18 });
      await new Promise(r => setTimeout(r, 120));
      await window.__ct.waitSamples(2);
      const keyLedOn = s.rt.sig.light;
      const samplesLed1 = s.raySamples;
      const bufLedOn = window.__ct.readCanvasStats(0, 0, 1, 1);
      const diffOffVsLed = window.__ct.diffBuffers(bufOff.buf, bufLedOn.buf);

      // Blink RGB CYAN
      ledPart.update({ ma: 0 });
      rgbPart.update({ rgb: [0, 10, 14] });
      await new Promise(r => setTimeout(r, 120));
      await window.__ct.waitSamples(2);
      const keyCyan = s.rt.sig.light;
      const bufCyan = window.__ct.readCanvasStats(0, 0, 1, 1);
      const diffOffVsCyan = window.__ct.diffBuffers(bufOff.buf, bufCyan.buf);

      // Switch back to LED OFF: verify independent state buffer resumed without clearing
      rgbPart.update({ rgb: [0, 0, 0] });
      await new Promise(r => setTimeout(r, 120));
      const resumed = await window.__ct.waitSamples(samplesOff1 + 1);
      const offResumedKey = s.rt.sig.light;

      // Stale job / build / gen / stateKey chunk injection test
      const rt = s.rt;
      const stBefore = rt.state;
      const totalBefore = stBefore.totalSamples;
      const sum0Before = stBefore.sum[0];
      const badIndices = new Uint32Array([0, 1, 2]);
      const badRgb = new Float32Array([999, 999, 999, 999, 999, 999, 999, 999, 999]);
      rt.handleWorker({ type: 'chunk', jobId: rt.activeJobId + 999, buildId: rt.buildId, gen: rt.gen, stateKey: rt.stateKey, nextSample: 99, nextCursor: 0, indices: badIndices, rgb: badRgb });
      rt.handleWorker({ type: 'chunk', jobId: rt.activeJobId, buildId: rt.buildId + 999, gen: rt.gen, stateKey: rt.stateKey, nextSample: 99, nextCursor: 0, indices: badIndices, rgb: badRgb });
      rt.handleWorker({ type: 'chunk', jobId: rt.activeJobId, buildId: rt.buildId, gen: rt.gen + 999, stateKey: rt.stateKey, nextSample: 99, nextCursor: 0, indices: badIndices, rgb: badRgb });
      rt.handleWorker({ type: 'chunk', jobId: rt.activeJobId, buildId: rt.buildId, gen: rt.gen, stateKey: rt.stateKey + 999, nextSample: 99, nextCursor: 0, indices: badIndices, rgb: badRgb });
      const staleBuildBefore = rt.ready;
      rt.handleWorker({ type: 'built', buildId: rt.buildId + 999, geom: 123, triCount: 1 });
      const staleRejected = stBefore.totalSamples === totalBefore && stBefore.sum[0] === sum0Before && rt.ready === staleBuildBefore;

      // Also verify camera motion drops presenting immediately
      s.camera.position.x += 12;
      s.camera.updateMatrixWorld();
      s.rt.check(true);
      const droppedOnMove = s.rt.presenting === false;
      const jobCancelledOnMove = s.rt.jobRunning === false;

      // Cleanup
      g.traverse(o => { o.geometry?.dispose(); if (Array.isArray(o.material)) o.material.forEach(m => m.dispose()); else o.material?.dispose(); });
      s.world.remove(g);

      return {
        distinctKeys: new Set([keyOff, keyLedOn, keyCyan]).size,
        samplesOff1, samplesLed1,
        resumedOffOk: offResumedKey === keyOff && resumed.samples >= samplesOff1 + 1,
        diffOffVsLed,
        diffOffVsCyan,
        ledChangesPixels: diffOffVsLed.max > 25 && diffOffVsLed.mae > 0.4,
        cyanChangesPixels: diffOffVsCyan.max > 25 && diffOffVsCyan.mae > 0.4,
        staleRejected,
        droppedOnMove,
        jobCancelledOnMove,
      };
    });
    console.log('SUITE 3 (Small bench blink + stale cancel):', JSON.stringify(report.suites.smallBlink));

    // Save small blinking bench screenshot with LED on if requested
    if (SAVE_PNGS) {
      await page.evaluate(async () => {
        const THREE = await import('three');
        const { make } = await import('./parts/index.js');
        const s = lab.bench.stage;
        s.setRoom({ daylight: 0.9, lamp: 0.8 });
        const g = new THREE.Group();
        const ledG = new THREE.Group();
        const ledPart = make('led', ledG, { id: 'led_snap', kind: 'led', props: { color: '#ff2d20' }, pose: { x: -12, z: 0, r: 0, y: 0 } });
        const ringG = new THREE.Group();
        const ringPart = make('ring', ringG, { id: 'ring_snap', kind: 'ring', props: {}, pose: { x: 16, z: 6, r: 0, y: 0 } });
        g.add(ledG, ringG);
        s.world.add(g);
        ledPart.update({ ma: 18 });
        ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i < 8 ? [255, 60, 0] : [0, 180, 255]) });
        s.camera.position.set(4, 48, 72);
        s.camera.lookAt(4, 6, 0);
        s.camera.updateMatrixWorld();
        await new Promise(r => setTimeout(r, 260));
        await window.__ct.waitSamples(8);
        window.__snapG = g;
      });
      await saveCanvasPng(page, 'small-led-ring.png');
      await page.evaluate(() => {
        const g = window.__snapG;
        if (g) { g.traverse(o => { o.geometry?.dispose(); }); lab.bench.stage.world.remove(g); delete window.__snapG; }
      });
    }

    // ------------------------------------------------------------------
    // Suite 4: Big bench (~130k tris + NeoPixel ring) + responsiveness while preparing + invalidation
    // ------------------------------------------------------------------
    phase = 'bigBench';
    report.suites.bigBench = await page.evaluate(async () => {
      const THREE = await import('three');
      const { make } = await import('./parts/index.js');
      const s = lab.bench.stage;
      s.setRoom({ daylight: 0.4, lamp: 0.4 });
      const g = new THREE.Group();
      const ringG = new THREE.Group();
      const ringPart = make('ring', ringG, { id: 'ring_big', kind: 'ring', props: {}, pose: { x: 0, z: 24, r: 0, y: 0 } });
      const heavyGeo = new THREE.SphereGeometry(5, 32, 24);
      const heavyMat = new THREE.MeshPhysicalMaterial({ color: '#455a64', roughness: 0.45 });
      const inst = new THREE.InstancedMesh(heavyGeo, heavyMat, 85);
      const dm = new THREE.Matrix4();
      for (let i = 0; i < 85; i++) {
        dm.makeTranslation((i % 17 - 8) * 14, 5, -55 - Math.floor(i / 17) * 14);
        inst.setMatrixAt(i, dm);
      }
      inst.instanceMatrix.needsUpdate = true;
      const boxMat = new THREE.MeshPhysicalMaterial({ color: '#1565c0', roughness: 0.65 });
      const box = new THREE.Mesh(new THREE.BoxGeometry(14, 14, 14), boxMat);
      box.position.set(-28, 7, 16);
      g.add(ringG, inst, box);
      s.world.add(g);
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i < 8 ? [255, 0, 0] : [0, 0, 255]) });
      s.camera.position.set(0, 120, 180);
      s.camera.lookAt(0, 6, -20);
      s.camera.updateMatrixWorld();

      // Measure main-thread responsiveness (setTimeout drift) during BVH build & initial trace
      const drifts = [];
      let maxDriftMs = 0;
      let ticks = 0;
      let lastT = performance.now();
      const monitor = setInterval(() => {
        const now = performance.now();
        const d = now - lastT - 25;
        drifts.push({ t: Math.round(now), d: Math.round(d), ready: !!s.rt?.ready, building: !!s.rt?.building, presenting: !!s.rt?.presenting });
        maxDriftMs = Math.max(maxDriftMs, d);
        lastT = now;
        ticks++;
      }, 25);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const driftBeforeTrace = Math.round(maxDriftMs);
      maxDriftMs = 0;
      lastT = performance.now();

      const tBuildStart = performance.now();
      await new Promise(r => setTimeout(r, 260));
      // Edit camera mid-preparation to confirm responsiveness & cancellation
      const bBeforeMove = s.rt.buildId;
      s.camera.position.x = 12;
      s.camera.updateMatrixWorld();
      s.rt.check(true);
      const moveMidPrepPresenting = s.rt.presenting;

      const waitBig1 = await window.__ct.waitSamples(1, 35_000);
      clearInterval(monitor);
      const bigBuildMs = s.rt.stats.buildMs;
      const bigTris = s.rt.stats.triangles;
      const bigPixels = s.rt.stats.width * s.rt.stats.height;
      const bigStateBytes = s.rt.stats.stateBytes;
      const bigMaxStateBytes = s.rt.stats.maxStateBytes;
      const bigStats = window.__ct.sampleRect(0, 0, 1, 1);

      // Ring color change: NO BVH rebuild, distinct state key, independent resumed samples
      const buildBeforeRing = s.rt.buildId;
      const ringKey1 = s.rt.sig.light;
      const ringSmp1 = s.raySamples;
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i % 2 ? [0, 255, 0] : [255, 220, 0]) });
      await new Promise(r => setTimeout(r, 140));
      await window.__ct.waitSamples(1, 20_000);
      const ringNoRebuild = s.rt.buildId === buildBeforeRing;
      const ringKey2 = s.rt.sig.light;
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i < 8 ? [255, 0, 0] : [0, 0, 255]) });
      await new Promise(r => setTimeout(r, 140));
      const ringResumed = await window.__ct.waitSamples(ringSmp1 + 1, 20_000);
      const ringResumedOk = s.rt.sig.light === ringKey1 && ringResumed.samples >= ringSmp1 + 1 && s.rt.buildId === buildBeforeRing;

      // Invalidation checks: material change (no rebuild) and geometry move (rebuild)
      const bBeforeMat = s.rt.buildId;
      boxMat.color.set('#2e7d32');
      s.rt.fullCheckAt = 0; s.rt.check(false);
      const matInvalidated = s.rt.outdated && !s.rt.presenting;
      await new Promise(r => setTimeout(r, 260));
      await window.__ct.waitSamples(1, 20_000);
      const matNoRebuild = s.rt.buildId === bBeforeMat;

      const bBeforeGeom = s.rt.buildId;
      box.position.x = -12;
      s.rt.fullCheckAt = 0; s.rt.check(false);
      const geomInvalidated = s.rt.outdated && !s.rt.presenting;
      await new Promise(r => setTimeout(r, 260));
      await window.__ct.waitSamples(1, 30_000);
      const geomDidRebuild = s.rt.buildId > bBeforeGeom;

      // Texture map version change invalidates without rebuild
      const bBeforeTex = s.rt.buildId;
      const tc = document.createElement('canvas'); tc.width = tc.height = 8;
      const tctx = tc.getContext('2d'); tctx.fillStyle = '#ff00ff'; tctx.fillRect(0, 0, 8, 8);
      const tex = new THREE.CanvasTexture(tc);
      boxMat.map = tex; tex.needsUpdate = true;
      s.rt.fullCheckAt = 0; s.rt.check(false);
      const texInvalidated = s.rt.outdated && !s.rt.presenting;
      await new Promise(r => setTimeout(r, 260));
      await window.__ct.waitSamples(1, 20_000);
      const texNoRebuild = s.rt.buildId === bBeforeTex;

      // Cleanup
      g.traverse(o => { o.geometry?.dispose(); });
      heavyMat.dispose();
      boxMat.dispose();
      tex.dispose();
      s.world.remove(g);

      return {
        bigTris, bigBuildMs, bigPixels,
        bigStateBytes, bigMaxStateBytes,
        waitBig1,
        bigUniq: bigStats.uniq,
        maxDriftMs: Math.round(maxDriftMs),
        driftBeforeTrace,
        topDrifts: drifts.sort((a, b) => b.d - a.d).slice(0, 5),
        monitorTicks: ticks,
        bBeforeMove, moveMidPrepPresenting,
        ringNoRebuild, ringKeysDistinct: ringKey1 !== ringKey2, ringResumedOk,
        matInvalidated, matNoRebuild,
        geomInvalidated, geomDidRebuild,
        texInvalidated, texNoRebuild,
      };
    });
    console.log('SUITE 4 (Big bench + responsiveness + invalidation):', JSON.stringify(report.suites.bigBench, null, 2));

    // ------------------------------------------------------------------
    // Suite 5: Cleanup, repeated toggle, manual controls, worker error fallback, WebGL context restore
    // ------------------------------------------------------------------
    phase = 'lifecycle';
    report.suites.lifecycle = await page.evaluate(async () => {
      const s = lab.bench.stage;
      const raysEl = document.getElementById('rays');
      const raysNote = document.getElementById('rays-note');

      // Repeated enable/disable disposal check
      for (let i = 0; i < 3; i++) {
        await s.setRayTracing(false);
        const on = await s.setRayTracing(true);
        if (!on || s.rt?.mode !== 'cpu') throw new Error('Failed re-enable CPU trace on cycle ' + i);
      }
      const prevRt = s.rt;
      const off = await s.setRayTracing(false);
      const disposedOk = off === false && s.rt === null && prevRt.dead === true && prevRt.states.size === 0 && s.rayMessage === '' && (raysNote?.textContent || '') === '';

      // Simulated worker error fallback cleanly resets UI
      raysEl.checked = true;
      await raysEl.onchange();
      const rtErr = s.rt;
      rtErr.worker.onerror({ message: 'simulated worker crash' });
      const workerErrHandled = rtErr.dead === true && s.rt === null && s.rayTracing === false && raysEl.checked === false && /worker failed/i.test(s.rayMessage);

      // Re-enable CPU ray tracing, verify manual room control & WebGL context loss/restore cleanup
      raysEl.checked = true;
      await raysEl.onchange();
      const daylightEl = document.getElementById('daylight');
      let manualControlOk = true;
      if (daylightEl) {
        const before = s.getRoom().daylight;
        daylightEl.value = '0.35';
        daylightEl.oninput?.();
        manualControlOk = Math.abs(s.getRoom().daylight - 0.35) < 1e-3 && s.rayTracing === true;
        daylightEl.value = String(before);
        daylightEl.oninput?.();
      }
      const rtBeforeLoss = s.rt;
      const partsBefore = lab.data.scene.parts.map(p => p.id);
      const gl = s.renderer.getContext();
      const ext = gl.getExtension('WEBGL_lose_context');
      let ctxRestoreOk = false;
      if (ext) {
        const waitEv = name => new Promise(res => gl.canvas.addEventListener(name, () => res(), { once: true }));
        const lostP = waitEv('webglcontextlost');
        ext.loseContext();
        await lostP;
        await new Promise(r => setTimeout(r, 200));
        const restoredP = waitEv('webglcontextrestored');
        ext.restoreContext();
        await restoredP;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        s.draw(16, false);
        const px = new Uint8Array(4), colors = new Set();
        for (let i = 1; i < 8; i++) for (let j = 1; j < 8; j++) {
          gl.readPixels(gl.drawingBufferWidth * i / 8, gl.drawingBufferHeight * j / 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          colors.add(px.join(','));
        }
        ctxRestoreOk = !gl.isContextLost() && rtBeforeLoss.dead === true && s.rt === null && s.reduced === true && colors.size > 2 && JSON.stringify(lab.data.scene.parts.map(p => p.id)) === JSON.stringify(partsBefore);
      }

      delete window.__ct;
      return { disposedOk, workerErrHandled, manualControlOk, ctxRestoreOk, hasLoseContext: !!ext };
    });
    console.log('SUITE 5 (Lifecycle & cleanup):', JSON.stringify(report.suites.lifecycle));

    // Assertions
    const { workerParity, optics, smallBlink, bigBench, lifecycle } = report.suites;
    for (const k of ['h1Ok', 'mirOk', 'frontCullOk', 'doubleBackOk', 'skipPartOk', 'missOk', 'matSplitOk', 'emptyOk']) {
      assert.equal(workerParity[k], true, `workerParity.${k}`);
    }
    assert.ok(workerParity.distDiff < 1e-3, `distDiff too large: ${workerParity.distDiff}`);

    assert.equal(optics.rtMode, 'cpu');
    assert.match(optics.noteText, /CPU ray tracing fallback/i);
    assert.ok(optics.tracedUniq > 8, `expected varied traced pixels, got ${optics.tracedUniq}`);
    assert.ok(optics.bounds.pixels <= 46_080, `resolution exceeded cap: ${optics.bounds.pixels}`);
    assert.ok(optics.bounds.stateBytes <= optics.bounds.maxStateBytes, 'state memory cap exceeded');
    assert.equal(optics.shadowDarker, true, `expected shadow darker than lit floor: ${JSON.stringify(optics.litFloor)} vs ${JSON.stringify(optics.shadowFloor)}`);
    assert.equal(optics.mirrorReflectsRed, true, `expected mirror to reflect red emitter: ${JSON.stringify(optics.mirrorSample)}`);
    assert.equal(optics.clearNotOpaqueBlack, true, `expected clear shell to transmit: ${JSON.stringify(optics.clearSample)}`);
    assert.ok(optics.darkMean > 15, 'unlit bench should remain visible with ray tracing enabled');
    assert.equal(optics.darkDimmer, true, `expected dark room dimmer: ${optics.darkMean} vs ${optics.brightMean}`);

    assert.equal(smallBlink.distinctKeys, 3);
    assert.equal(smallBlink.resumedOffOk, true);
    assert.equal(smallBlink.ledChangesPixels, true, JSON.stringify(smallBlink.diffOffVsLed));
    assert.equal(smallBlink.cyanChangesPixels, true, JSON.stringify(smallBlink.diffOffVsCyan));
    assert.equal(smallBlink.staleRejected, true);
    assert.equal(smallBlink.droppedOnMove, true);
    assert.equal(smallBlink.jobCancelledOnMove, true);

    assert.ok(bigBench.bigTris > 100_000, `expected >100k tris, got ${bigBench.bigTris}`);
    assert.ok(bigBench.bigPixels <= 32_768, `big bench pixels exceeded cap: ${bigBench.bigPixels}`);
    assert.ok(bigBench.bigStateBytes <= bigBench.bigMaxStateBytes, 'big bench state memory cap exceeded');
    assert.ok(bigBench.maxDriftMs < 250, `main thread stalled during big bench prepare: ${bigBench.maxDriftMs}ms`);
    assert.equal(bigBench.moveMidPrepPresenting, false);
    assert.equal(bigBench.ringNoRebuild, true);
    assert.equal(bigBench.ringKeysDistinct, true);
    assert.equal(bigBench.ringResumedOk, true);
    assert.equal(bigBench.matInvalidated, true);
    assert.equal(bigBench.matNoRebuild, true);
    assert.equal(bigBench.geomInvalidated, true);
    assert.equal(bigBench.geomDidRebuild, true);
    assert.equal(bigBench.texInvalidated, true);
    assert.equal(bigBench.texNoRebuild, true);

    assert.equal(lifecycle.disposedOk, true);
    assert.equal(lifecycle.workerErrHandled, true);
    assert.equal(lifecycle.manualControlOk, true);
    if (lifecycle.hasLoseContext) assert.equal(lifecycle.ctxRestoreOk, true);
  } finally {
    report.problems = problems;
    if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
    if (instance) await closeClean(instance, port).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const uniqueProblems = [...new Set(problems)].filter(p => !/CPU ray tracing fallback|CPU ray tracing stopped|X4000|willReadFrequently|GPU stall due to ReadPixels/.test(p));
  console.log('CONSOLE PROBLEMS (unique, filtered):', uniqueProblems.length ? '\n' + uniqueProblems.join('\n') : 'none');
  const unexpected = uniqueProblems.filter(p => !p.startsWith('[lifecycle]') || !/Graphics restored/.test(p));
  if (unexpected.length) {
    process.exitCode = 1;
  }
}

const timer = setTimeout(() => { console.error('GLOBAL TIMEOUT'); process.exit(1); }, TIMEOUT_MS);
timer.unref();
main().catch(err => { console.error('FAIL:', err); process.exit(1); });
