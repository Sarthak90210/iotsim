'use strict';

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
const NO_VULKAN = process.argv.includes('--no-vulkan');
const JSON_OUT = process.argv.find(a => a.startsWith('--json='))?.slice('--json='.length) || null;
const TIMEOUT_MS = 180000;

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-render-check-'));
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
      delay(10000).then(() => { throw new Error('Electron close timed out'); }),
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

async function main() {
  const tmp = makeSandboxRoot();
  const port = await freePort();
  const problems = [];
  let instance = null;
  const report = {
    mode: NO_VULKAN ? 'default-no-vulkan' : 'vulkan-angle',
    sandboxRoot: tmp,
    port,
    suites: {},
    problems: [],
  };

  try {
    const env = { ...process.env, LAB_ROOT: tmp, LAB_PORT: String(port) };
    if (NO_VULKAN) env.LAB_VULKAN = '0';
    else delete env.LAB_VULKAN;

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
    page.setDefaultTimeout(30000);
    page.on('console', m => {
      if (m.type() === 'error' || m.type() === 'warning') {
        problems.push(`[${m.type()}] ${m.text().slice(0, 400)}`);
      }
    });
    page.on('pageerror', e => problems.push(`[pageerror] ${e.message}`));
    page.on('requestfailed', r => problems.push(`[reqfail] ${r.url()}`));

    await page.waitForFunction(() => window.lab?.bench?.stage && location.hash.length > 1, null, { timeout: 45000 });
    const prefs = await instance.evaluate(({ BrowserWindow }) => {
      const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration };
    });
    assert.deepEqual(prefs, { sandbox: true, contextIsolation: true, nodeIntegration: false });
    await page.waitForTimeout(800);

    // ------------------------------------------------------------------
    // Suite 1: Normal GPU guard & fallback on Vega 8 (guard 100% intact)
    // ------------------------------------------------------------------
    report.suites.vegaFallback = await page.evaluate(async () => {
      const s = lab.bench.stage;
      const gl = s.renderer.getContext();
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      const exts = {
        EXT_color_buffer_float: !!gl.getExtension('EXT_color_buffer_float'),
        EXT_float_blend: !!gl.getExtension('EXT_float_blend'),
        KHR_parallel_shader_compile: !!gl.getExtension('KHR_parallel_shader_compile'),
        EXT_disjoint_timer_query_webgl2: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
        maxTextures: s.renderer.capabilities.maxTextures,
        maxTextureSize: s.renderer.capabilities.maxTextureSize,
      };
      const sharedBefore = s.shared;
      // 1a. Verify the GPU path tracer constructor guard STILL rejects Vega 8 directly.
      const { RayTracer } = await import('./raytrace.js');
      let directGuardRejected = false;
      let directGuardMessage = '';
      try {
        const gRt = new RayTracer(s, () => {});
        gRt.dispose?.();
      } catch (e) {
        directGuardRejected = /^Ray tracing (needs|is not supported)/.test(e.message);
        directGuardMessage = e.message;
      }

      // 1b. Verify stage.setRayTracing(true) activates the bounded CPU fallback via existing APIs.
      const raysCheckbox = document.getElementById('rays');
      const raysNote = document.getElementById('rays-note');
      const allowed = await s.setRayTracing(true);
      const rayMessage = s.rayMessage;
      const rtMode = s.rt?.mode || null;
      const rtNull = s.rt === null;
      const rayTracingFlag = s.rayTracing;
      let uiChecked = null, uiNote = null;
      if (raysCheckbox) {
        raysCheckbox.checked = true;
        await raysCheckbox.onchange?.();
        uiChecked = raysCheckbox.checked;
        uiNote = raysNote?.textContent || '';
      }
      // Verify turning it off cleanly disposes the fallback tracer and clears the note.
      const turnedOff = await s.setRayTracing(false);
      const rtAfterOff = s.rt === null;
      const msgAfterOff = s.rayMessage;
      s.fine.render();
      const c = s.renderer.domElement;
      const sm = document.createElement('canvas');
      sm.width = 16; sm.height = 9;
      const g2 = sm.getContext('2d');
      g2.drawImage(c, 0, 0, 16, 9);
      const px = g2.getImageData(0, 0, 16, 9).data;
      let nonZero = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] + px[i + 1] + px[i + 2] > 0) nonZero++;
      }
      return {
        gpu, sharedBefore,
        directGuardRejected, directGuardMessage,
        allowed, rtNull, rtMode, rayTracingFlag, rayMessage,
        uiChecked, uiNote,
        turnedOff, rtAfterOff, msgAfterOff,
        exts, rasterNonZeroPixels: nonZero,
      };
    });
    console.log('SUITE 1 (Vega 8 fallback):', JSON.stringify(report.suites.vegaFallback));

    // ------------------------------------------------------------------
    // Suite 2: Constructor guard matrix (synthetic mock, zero GPU calls)
    // ------------------------------------------------------------------
    report.suites.constructorGuards = await page.evaluate(async () => {
      const { RayTracer } = await import('./raytrace.js');
      const makeGuardStage = ({ gpu, shared, floatBuf = true, floatBlend = true, maxTextures = 32, maxTextureSize = 16384 }) => {
        const gl = {
          RENDERER: 0x1F01,
          getExtension(name) {
            if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 };
            if (name === 'EXT_color_buffer_float') return floatBuf ? {} : null;
            if (name === 'EXT_float_blend') return floatBlend ? {} : null;
            return null;
          },
          getParameter(k) { return (k === 0x9246 || k === 0x1F01) ? gpu : null; },
        };
        return {
          shared,
          renderer: {
            domElement: document.createElement('canvas'),
            capabilities: { maxTextures, maxTextureSize },
            getContext: () => gl,
            debug: { onShaderError: null },
          },
        };
      };
      const cases = [
        { name: 'swiftshader', gpu: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)))', shared: false },
        { name: 'llvmpipe', gpu: 'llvmpipe (LLVM 19.1.0, 256 bits)', shared: false },
        { name: 'vega8_shared', gpu: 'ANGLE (AMD, Vulkan 1.4.354 (AMD Radeon Vega 8 Graphics (RADV RAVEN) (0x000015DD)), radv)', shared: true },
        { name: 'intel_shared', gpu: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0)', shared: true },
        { name: 'apple_shared', gpu: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', shared: true },
        { name: 'no_float_buf', gpu: 'NVIDIA GeForce RTX 3060', shared: false, floatBuf: false },
        { name: 'low_max_textures', gpu: 'NVIDIA GeForce RTX 3060', shared: false, maxTextures: 8 },
        { name: 'low_max_tex_size', gpu: 'NVIDIA GeForce RTX 3060', shared: false, maxTextureSize: 2048 },
        { name: 'no_float_blend', gpu: 'NVIDIA GeForce RTX 3060', shared: false, floatBlend: false },
      ];
      const results = {};
      for (const c of cases) {
        try {
          const rt = new RayTracer(makeGuardStage(c), () => {});
          rt.dispose?.();
          results[c.name] = { rejected: false, guardRejected: false, message: null };
        } catch (e) {
          const guardRejected = /^Ray tracing (needs|is not supported)/.test(e.message);
          results[c.name] = { rejected: true, guardRejected, message: e.message };
        }
      }
      return results;
    });
    console.log('SUITE 2 (Constructor guards):', JSON.stringify(report.suites.constructorGuards, null, 2));

    // ------------------------------------------------------------------
    // Suite 3: Real web/raytrace.worker.js CPU BVH build & round-trip
    // ------------------------------------------------------------------
    report.suites.worker = await page.evaluate(async () => {
      const THREE = await import('three');
      const { MeshBVH } = await import('./vendor/three-mesh-bvh/index.module.js');

      const worker = new Worker(new URL('./raytrace.worker.js', location.href), { type: 'module' });
      const callBuild = (id, items) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker build timeout')), 30000);
        const onMsg = e => {
          if (e.data.id === id) {
            clearTimeout(timer);
            worker.removeEventListener('message', onMsg);
            resolve(e.data);
          }
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ id, items });
      });

      const sendShape = (key, geom) => {
        const P = geom.attributes.position;
        if (!geom.attributes.normal) geom.computeVertexNormals();
        const copy = (a, size) => {
          const out = new Float32Array(P.count * size);
          if (a) for (let i = 0; i < P.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = a.getComponent(i, c);
          return out;
        };
        const index = geom.index ? Uint32Array.from(geom.index.array) : Uint32Array.from({ length: P.count }, (_, i) => i);
        const indexLen = index.length;
        const shape = { position: copy(P, 3), normal: copy(geom.attributes.normal, 3), uv: copy(geom.attributes.uv, 2), index };
        worker.postMessage({ key, shape }, [shape.position.buffer, shape.normal.buffer, shape.uv.buffer, shape.index.buffer]);
        return indexLen;
      };

      const checkDeserialize = data => {
        if (data.error) return { ok: false, error: data.error };
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
        g.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
        g.setAttribute('uv', new THREE.BufferAttribute(data.uv, 2));
        g.setAttribute('materialIndex', new THREE.BufferAttribute(data.material, 1));
        g.setIndex(new THREE.BufferAttribute(data.index, 1));
        const bvh = MeshBVH.deserialize(data.bvh, g, { setIndex: false });
        const tris = data.index.length / 3;
        return { ok: !!bvh && tris > 0, tris, verts: data.position.length / 3, hasIndirect: !!data.bvh.indirectBuffer, matIds: [...new Set(data.material)].sort((a, b) => a - b) };
      };

      const box = new THREE.BoxGeometry(10, 10, 10);
      const boxCount = sendShape(1, box);
      const mir = new THREE.Matrix4().makeScale(-1, 1, 1).setPosition(20, 5, 0);
      const idM = new THREE.Matrix4();
      const tSmall0 = performance.now();
      const small = await callBuild(1, [
        { key: 1, matrix: idM.toArray(), lift: 0.012, groups: [[0, boxCount / 2, 0], [boxCount / 2, boxCount / 2, 1]] },
        { key: 1, matrix: mir.toArray(), lift: 0, groups: [[0, boxCount, 2]] },
      ]);
      const smallMs = +(performance.now() - tSmall0).toFixed(1);
      const smallInfo = checkDeserialize(small);
      const triSignedArea = (data, startTri) => {
        const idx = data.index, p = data.position;
        const a = idx[startTri * 3], b = idx[startTri * 3 + 1], c = idx[startTri * 3 + 2];
        const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
        const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const avgNx = data.normals[a * 3] + data.normals[b * 3] + data.normals[c * 3];
        const avgNy = data.normals[a * 3 + 1] + data.normals[b * 3 + 1] + data.normals[c * 3 + 1];
        const avgNz = data.normals[a * 3 + 2] + data.normals[b * 3 + 2] + data.normals[c * 3 + 2];
        return nx * avgNx + ny * avgNy + nz * avgNz;
      };
      const normalWindingOutward = triSignedArea(small, 0) > 0;
      const mirroredWindingOutward = triSignedArea(small, boxCount / 3) > 0;

      const sphere = new THREE.SphereGeometry(8, 32, 24);
      const sphCount = sendShape(2, sphere);
      const largeItems = [];
      for (let i = 0; i < 88; i++) {
        const m = new THREE.Matrix4().makeTranslation((i % 11 - 5) * 18, 8, (Math.floor(i / 11) - 4) * 18);
        largeItems.push({ key: 2, matrix: m.toArray(), lift: 0, groups: [[0, sphCount, i % 16]] });
      }
      const tLarge0 = performance.now();
      const large = await callBuild(2, largeItems);
      const largeMs = +(performance.now() - tLarge0).toFixed(1);
      const largeInfo = checkDeserialize(large);

      worker.postMessage({ drop: [1] });
      const errRes = await callBuild(3, [{ key: 1, matrix: idM.toArray(), lift: 0, groups: [[0, boxCount, 0]] }]);

      let emptyRes;
      try { emptyRes = await callBuild(4, []); }
      catch (e) { emptyRes = { error: e.message }; }

      box.dispose();
      sphere.dispose();
      worker.terminate();
      return {
        small: { ...smallInfo, buildMs: smallMs, normalWindingOutward, mirroredWindingOutward },
        large: { ...largeInfo, buildMs: largeMs },
        droppedKeyReturnsError: !!errRes.error,
        droppedKeyError: errRes.error || null,
        emptyItemsResult: emptyRes.error ? { ok: false, error: emptyRes.error } : { ok: true, tris: emptyRes.index.length / 3 },
      };
    });
    console.log('SUITE 3 (Worker BVH):', JSON.stringify(report.suites.worker));

    // ------------------------------------------------------------------
    // Suite 4 setup: real RayTracer + real WebGLPathTracer + real Worker
    // with zero-GPU-stress instrumented mock WebGL2 renderer
    // ------------------------------------------------------------------
    await page.evaluate(async () => {
      const THREE = await import('three');
      const { RayTracer } = await import('./raytrace.js');
      const { setRoom } = await import('./light.js');
      const { make } = await import('./parts/index.js');

      const realNow = performance.now.bind(performance);
      const origNowDesc = Object.getOwnPropertyDescriptor(performance, 'now') || Object.getOwnPropertyDescriptor(Performance.prototype, 'now');
      const origRAF = window.requestAnimationFrame;
      const origCAF = window.cancelAnimationFrame;
      const origRTDispose = THREE.WebGLRenderTarget.prototype.dispose;

      const targetMeta = new WeakMap();
      let nextTargetId = 1;
      const getTId = t => {
        if (!t) return null;
        if (!targetMeta.has(t)) targetMeta.set(t, { id: nextTargetId++, clears: 0, draws: 0, disposed: false, drawsByState: {} });
        return targetMeta.get(t);
      };
      THREE.WebGLRenderTarget.prototype.dispose = function () {
        getTId(this).disposed = true;
        return origRTDispose.call(this);
      };

      let fakeNow = 10000;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => fakeNow });
      let nextRafId = 1;
      const rafQueue = new Map();
      window.requestAnimationFrame = fn => { const id = nextRafId++; rafQueue.set(id, fn); return id; };
      window.cancelAnimationFrame = id => { rafQueue.delete(id); };
      const pumpRaf = () => {
        const cbs = [...rafQueue.values()];
        rafQueue.clear();
        for (const cb of cbs) cb(fakeNow);
      };
      const stepMs = (ms, step = 16) => {
        const end = fakeNow + ms;
        while (fakeNow < end) {
          fakeNow = Math.min(end, fakeNow + step);
          pumpRaf();
        }
      };
      const flushMicrotasks = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
      const waitForBuilt = async (rt, prevBuildId, timeoutMs = 20000) => {
        const deadline = realNow() + timeoutMs;
        while (realNow() < deadline) {
          if (rt.dead) throw new Error('rt died unexpectedly (build)');
          if (rt.buildId > prevBuildId && !rt.building) return;
          await new Promise(r => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for worker build (prev=${prevBuildId}, cur=${rt.buildId}, building=${!!rt.building})`);
      };

      function createMockEnv({ floatBlend = true, parallelCompile = false, timerExt = true } = {}) {
        const props = new WeakMap();
        const compileCalls = [];
        const pendingCompiles = [];
        const syncs = new Map();
        const queries = new Map();
        let nextSyncId = 1, nextQueryId = 1;
        let currentRT = null;
        let currentScissor = new THREE.Vector4(0, 0, 640, 360);
        let currentViewport = new THREE.Vector4(0, 0, 640, 360);
        let scissorTest = false;
        let clearColor = new THREE.Color(0, 0, 0);
        let clearAlpha = 0;
        let bufW = 640, bufH = 360;
        let dpr = 1;
        let nextQueryMs = 12;
        let nextDisjoint = false;
        let syncReady = true;
        let activeTag = 'init';
        const glListeners = new Map();
        const drawTargetLog = [];
        const clearTargetLog = [];
        const domElement = {
          width: bufW,
          height: bufH,
          addEventListener(ev, fn) { if (!glListeners.has(ev)) glListeners.set(ev, []); glListeners.get(ev).push(fn); },
          removeEventListener(ev, fn) { const arr = glListeners.get(ev); if (arr) glListeners.set(ev, arr.filter(x => x !== fn)); },
          dispatchEvent(ev) { for (const fn of glListeners.get(ev.type) || []) fn(ev); },
        };

        const gl = {
          RENDERER: 0x1F01,
          SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
          SYNC_STATUS: 0x9114,
          SIGNALED: 0x9119,
          UNSIGNALED: 0x9118,
          TIME_ELAPSED_EXT: 0x88BF,
          QUERY_RESULT_AVAILABLE: 0x8867,
          QUERY_RESULT: 0x8866,
          GPU_DISJOINT_EXT: 0x8FBB,
          getExtension(name) {
            if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 };
            if (name === 'EXT_color_buffer_float') return {};
            if (name === 'EXT_float_blend') return floatBlend ? {} : null;
            if (name === 'KHR_parallel_shader_compile') return parallelCompile ? {} : null;
            if (name === 'EXT_disjoint_timer_query_webgl2') return timerExt ? { TIME_ELAPSED_EXT: 0x88BF, GPU_DISJOINT_EXT: 0x8FBB } : null;
            return null;
          },
          getParameter(k) {
            if (k === 0x9246 || k === 0x1F01) return 'Mock Discrete GPU (Test Harness)';
            if (k === 0x8FBB) return nextDisjoint;
            return null;
          },
          fenceSync() { const s = { id: nextSyncId++, signaled: syncReady }; syncs.set(s.id, s); return s; },
          getSyncParameter(s, p) { return p === 0x9114 ? (s.signaled ? 0x9119 : 0x9118) : 0; },
          deleteSync(s) { if (s) syncs.delete(s.id); },
          flush() {},
          createQuery() { const q = { id: nextQueryId++, ms: nextQueryMs, ready: true }; queries.set(q.id, q); return q; },
          beginQuery() {},
          endQuery() {},
          deleteQuery(q) { if (q) queries.delete(q.id); },
          getQueryParameter(q, p) {
            if (p === 0x8867) return q.ready;
            if (p === 0x8866) return q.ms * 1e6;
            return 0;
          },
        };

        const renderer = {
          domElement,
          capabilities: { maxTextures: 32, maxTextureSize: 16384, isWebGL2: true, maxSamples: 4 },
          extensions: {
            get(name) {
              if (name === 'EXT_float_blend') return floatBlend ? {} : null;
              if (name === 'KHR_parallel_shader_compile') return parallelCompile ? {} : null;
              return gl.getExtension(name);
            },
          },
          properties: {
            get(obj) {
              if (!props.has(obj)) props.set(obj, {});
              return props.get(obj);
            },
          },
          debug: { onShaderError: null },
          autoClear: true,
          getContext: () => gl,
          getContextAttributes: () => ({ premultipliedAlpha: true }),
          getRenderTarget: () => currentRT,
          setRenderTarget(rt) { currentRT = rt; if (rt) getTId(rt); },
          getDrawingBufferSize(out) { return out.set(bufW, bufH); },
          getPixelRatio: () => dpr,
          setPixelRatio(v) { dpr = v; },
          getScissor(out) { return out.copy(currentScissor); },
          setScissor(v) { if (v?.isVector4) currentScissor.copy(v); },
          getScissorTest: () => scissorTest,
          setScissorTest(v) { scissorTest = !!v; },
          getViewport(out) { return out.copy(currentViewport); },
          setViewport(v) { if (v?.isVector4) currentViewport.copy(v); },
          getClearColor(out) { return out.copy(clearColor); },
          getClearAlpha: () => clearAlpha,
          setClearColor(c, a = 1) { clearColor.set(c); clearAlpha = a; },
          clearColor() {
            if (currentRT) {
              const m = getTId(currentRT);
              m.clears++;
              clearTargetLog.push({ targetId: m.id, tag: activeTag, t: fakeNow });
            }
          },
          clearDepth() {},
          render() {
            if (currentRT) {
              const m = getTId(currentRT);
              m.draws++;
              m.drawsByState[activeTag] = (m.drawsByState[activeTag] || 0) + 1;
              drawTargetLog.push({ targetId: m.id, tag: activeTag, t: fakeNow });
            }
          },
          initRenderTarget() {},
          initTexture() {},
          copyTextureToTexture() {},
          compile(mesh) {
            const mat = mesh?.material;
            if (mat) {
              const p = renderer.properties.get(mat);
              p.currentProgram = p.currentProgram || { isReady: () => true };
            }
            return mat ? new Set([mat]) : new Set();
          },
          compileAsync(mesh) {
            let resolveFn;
            const promise = new Promise(r => { resolveFn = r; });
            const mat = mesh?.material;
            const rec = {
              t: fakeNow, mat, resolved: false,
              resolve: () => {
                if (rec.resolved) return;
                rec.resolved = true;
                if (mat) {
                  const p = renderer.properties.get(mat);
                  p.currentProgram = { isReady: () => true };
                }
                resolveFn(mesh);
              },
            };
            compileCalls.push(rec);
            pendingCompiles.push(rec);
            return promise;
          },
        };

        const messages = [];
        let captureCalls = 0, presentCalls = 0;
        const world = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(32, bufW / bufH, 6, 4200);
        camera.position.set(0, 60, 120);
        camera.lookAt(0, 8, 0);
        camera.updateMatrixWorld();

        const stage = {
          shared: false,
          renderer,
          world,
          camera,
          stale: 0,
          bloom: { renderToScreen: false, render() {} },
          out: { renderToScreen: true, render() { presentCalls++; } },
          say(msg) { messages.push({ t: fakeNow, kind: 'stage', msg }); },
          capture() { captureCalls++; },
        };
        const failMessages = [];
        const sayFail = msg => { failMessages.push({ t: fakeNow, kind: 'fail', msg }); };
        return {
          gl, renderer, world, camera, stage, sayFail,
          messages, failMessages, compileCalls, pendingCompiles,
          drawTargetLog, clearTargetLog, syncs,
          setActiveTag(tag) { activeTag = tag; },
          setBufferSize(w, h) { bufW = w; bufH = h; domElement.width = w; domElement.height = h; camera.aspect = w / h; camera.updateProjectionMatrix(); },
          setNextQuery(ms, disjoint = false) { nextQueryMs = ms; nextDisjoint = disjoint; },
          getCaptureCalls: () => captureCalls,
          resetCaptureCalls: () => { captureCalls = 0; },
          getPresentCalls: () => presentCalls,
          resetPresentCalls: () => { presentCalls = 0; },
          resolveAllCompiles() { while (pendingCompiles.length) pendingCompiles.pop().resolve(); },
        };
      }

      const buildSmallScene = world => {
        const ledG = new THREE.Group();
        const ledPart = make('led', ledG, { id: 'led1', kind: 'led', props: { color: '#ff3b2f' }, pose: { x: -12, z: 0, r: 0, y: 0 } });
        const rgbG = new THREE.Group();
        const rgbPart = make('rgb', rgbG, { id: 'rgb1', kind: 'rgb', props: {}, pose: { x: 12, z: 0, r: 0, y: 0 } });
        const matBox = new THREE.MeshPhysicalMaterial({ color: '#1565c0', roughness: 0.7, metalness: 0 });
        const box = new THREE.Mesh(new THREE.BoxGeometry(16, 16, 16), matBox);
        box.position.set(0, 8, -20);
        world.add(ledG, rgbG, box);
        ledPart.update({ ma: 0 });
        rgbPart.update({ rgb: [0, 0, 0] });
        return { ledG, ledPart, rgbG, rgbPart, box, matBox };
      };

      window.__rc = {
        THREE, RayTracer, setRoom, make,
        getTId, pumpRaf, stepMs, flushMicrotasks, waitForBuilt,
        createMockEnv, buildSmallScene,
        advanceNow: ms => { fakeNow += ms; },
        getNow: () => fakeNow,
        cleanup: () => {
          window.requestAnimationFrame = origRAF;
          window.cancelAnimationFrame = origCAF;
          THREE.WebGLRenderTarget.prototype.dispose = origRTDispose;
          if (origNowDesc) Object.defineProperty(performance, 'now', origNowDesc);
          delete window.__rc;
        },
      };
    });

    report.suites.rayLogic = {};

    // 4a. Async compilation & failure paths
    report.suites.rayLogic.asyncCompile = await page.evaluate(async () => {
      const H = window.__rc;
      const env = H.createMockEnv({ parallelCompile: false });
      H.setRoom({ lamp: 1, daylight: 1 });
      H.buildSmallScene(env.world);
      const rt = new H.RayTracer(env.stage, env.sayFail);
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      await H.waitForBuilt(rt, 0);

      const afterBuildCompileCount = env.compileCalls.length;
      const drawsBeforeCompileDone = env.drawTargetLog.length;
      H.stepMs(300, 50);
      const compilingFlag = rt.pt.isCompiling;
      const drawsWhileCompiling = env.drawTargetLog.length - drawsBeforeCompileDone;
      const preparingMsgs = env.messages.filter(m => /Preparing ray tracing/.test(m.msg)).length;

      env.resolveAllCompiles();
      await H.flushMicrotasks();
      H.stepMs(50, 16);
      const stillCompilingAfter = rt.pt.isCompiling;
      const clearedMsg = env.messages[env.messages.length - 1]?.msg === '';
      const samplesAfterCompile = rt.pt.samples;

      // Geometry rebuild AFTER shader is already compiled
      const tempMesh = new H.THREE.Mesh(new H.THREE.BoxGeometry(4, 4, 4), new H.THREE.MeshPhysicalMaterial({ color: '#d32f2f' }));
      tempMesh.position.set(28, 2, 0);
      env.world.add(tempMesh);
      const msgCountBeforeRebuild = env.messages.filter(m => /Preparing ray tracing/.test(m.msg)).length;
      const compileCountBeforeRebuild = env.compileCalls.length;
      const prevB = rt.buildId;
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      await H.waitForBuilt(rt, prevB);
      H.stepMs(30, 15);
      const compileCallsAddedOnRebuild = env.compileCalls.length - compileCountBeforeRebuild;
      const preparingMsgsOnRebuild = env.messages.filter(m => /Preparing ray tracing/.test(m.msg)).length - msgCountBeforeRebuild;
      env.resolveAllCompiles();
      await H.flushMicrotasks();
      rt.dispose();
      tempMesh.geometry.dispose();
      tempMesh.material.dispose();

      // Timeout fallback (> 120s while isCompiling)
      const envTO = H.createMockEnv({ parallelCompile: false });
      H.buildSmallScene(envTO.world);
      const rtTO = new H.RayTracer(envTO.stage, envTO.sayFail);
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      await H.waitForBuilt(rtTO, 0);
      H.advanceNow(120001); H.pumpRaf();
      const timeoutDead = rtTO.dead;
      const timeoutMsg = envTO.failMessages[0]?.msg || '';
      const timeoutClearedTold = envTO.messages[envTO.messages.length - 1]?.msg === '';

      // onShaderError fallback
      const envSE = H.createMockEnv();
      const rtSE = new H.RayTracer(envSE.stage, envSE.sayFail);
      envSE.renderer.debug.onShaderError();
      const shaderErrDead = rtSE.dead;
      const shaderErrHookCleared = envSE.renderer.debug.onShaderError === null;
      const shaderErrMsg = envSE.failMessages[0]?.msg || '';

      // webglcontextlost fallback
      const envCL = H.createMockEnv();
      const rtCL = new H.RayTracer(envCL.stage, envCL.sayFail);
      let prevented = false;
      envCL.renderer.domElement.dispatchEvent({ type: 'webglcontextlost', preventDefault() { prevented = true; } });
      const ctxLostDead = rtCL.dead;
      const ctxLostMsg = envCL.failMessages[0]?.msg || '';

      // worker.onerror fallback
      const envWE = H.createMockEnv();
      const rtWE = new H.RayTracer(envWE.stage, envWE.sayFail);
      rtWE.worker.onerror({ message: 'mock worker boom' });
      const workerErrDead = rtWE.dead;
      const workerErrMsg = envWE.failMessages[0]?.msg || '';

      // worker { error } message fallback
      const envWM = H.createMockEnv();
      const rtWM = new H.RayTracer(envWM.stage, envWM.sayFail);
      rtWM.building = { id: 999 };
      rtWM.built({ id: 999, error: 'mock build failure' });
      const workerBuildErrDead = rtWM.dead;
      const workerBuildErrMsg = envWM.failMessages[0]?.msg || '';

      return {
        afterBuildCompileCount, compilingFlag, drawsWhileCompiling, preparingMsgs,
        stillCompilingAfter, clearedMsg, samplesAfterCompile: +samplesAfterCompile.toFixed(3),
        compileCallsAddedOnRebuild, preparingMsgsOnRebuild,
        timeoutDead, timeoutMsg, timeoutClearedTold,
        shaderErrDead, shaderErrHookCleared, shaderErrMsg,
        ctxLostDead, ctxLostPrevented: prevented, ctxLostMsg,
        workerErrDead, workerErrMsg,
        workerBuildErrDead, workerBuildErrMsg,
      };
    });
    console.log('SUITE 4a (Async compile & fallbacks):', JSON.stringify(report.suites.rayLogic.asyncCompile, null, 2));

    // 4b. Independent blink accumulation & presentation on SMALL bench
    report.suites.rayLogic.smallBlink = await page.evaluate(async () => {
      const H = window.__rc;
      const env = H.createMockEnv();
      H.setRoom({ lamp: 0.12, daylight: 0.10 });
      const p = H.buildSmallScene(env.world);
      const rt = new H.RayTracer(env.stage, env.sayFail);
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      await H.waitForBuilt(rt, 0);
      env.resolveAllCompiles();
      await H.flushMicrotasks();

      const blinkSeq = [
        { name: 'both_off', ma: 0, rgb: [0, 0, 0] },
        { name: 'led_on', ma: 16, rgb: [0, 0, 0] },
        { name: 'rgb_red', ma: 0, rgb: [12, 0, 0] },
        { name: 'rgb_cyan', ma: 0, rgb: [2, 8, 12] },
        { name: 'rgb_white', ma: 0, rgb: [12, 12, 12] },
        { name: 'led_on_rgb_cyan', ma: 16, rgb: [2, 8, 12] },
      ];
      const runToSamples = (targetSamples, tag) => {
        env.setActiveTag(tag);
        for (let i = 0; i < 600 && !rt.dead && rt.pt.samples < targetSamples; i++) {
          H.advanceNow(16); H.pumpRaf();
        }
        if (rt.dead) throw new Error('rt died in smallBlink: ' + env.failMessages[0]?.msg);
      };
      const switchState = (st, waitMs = 80) => {
        env.setActiveTag(st.name);
        p.ledPart.update({ ma: st.ma });
        p.rgbPart.update({ rgb: st.rgb });
        H.stepMs(waitMs, 16);
      };

      const r1 = {};
      const targetIds = new Set();
      for (let idx = 0; idx < blinkSeq.length; idx++) {
        const st = blinkSeq[idx];
        if (idx > 0) switchState(st, 80);
        else env.setActiveTag(st.name);
        runToSamples(3.25 + idx * 0.17, st.name);
        const tid = H.getTId(rt.state.target).id;
        targetIds.add(tid);
        r1[st.name] = {
          key: rt.sig.light,
          targetId: tid,
          samples: +rt.pt.samples.toFixed(4),
          clears: H.getTId(rt.state.target).clears,
          taskPresent: !!rt.pt._pathTracer._task,
          opacity: +rt.pt._pathTracer.material.opacity.toFixed(4),
        };
      }

      const r2 = {};
      for (const st of blinkSeq) {
        const expected = r1[st.name];
        env.setActiveTag(st.name);
        p.ledPart.update({ ma: st.ma });
        p.rgbPart.update({ rgb: st.rgb });
        H.advanceNow(16); H.pumpRaf();
        H.advanceNow(70); H.pumpRaf();
        const resumedSamples = rt.pt.samples;
        const resumedTid = H.getTId(rt.state.target).id;
        const resumedClears = H.getTId(rt.state.target).clears;
        const resumedOpacity = rt.pt._pathTracer.material.opacity;
        const keyMatch = rt.sig.light === expected.key;
        const targetMatch = resumedTid === expected.targetId;
        const notCleared = resumedClears === expected.clears;
        const preserved = resumedSamples >= expected.samples - 1e-6;
        runToSamples(resumedSamples + 2, st.name);
        r2[st.name] = {
          keyMatch, targetMatch, notCleared, preserved,
          before: expected.samples, resumed: +resumedSamples.toFixed(4), after: +rt.pt.samples.toFixed(4),
          opacityBefore: expected.opacity, opacityResumed: +resumedOpacity.toFixed(4),
          presenting: rt.presenting,
        };
      }

      const crossDraws = [];
      for (const st of blinkSeq) {
        const meta = H.getTId(rt.states.get(r1[st.name].key).target);
        const tags = Object.keys(meta.drawsByState);
        if (tags.length !== 1 || tags[0] !== st.name) crossDraws.push({ state: st.name, tags });
      }

      // Fade=1 skips capture() when switching between converged states
      switchState(blinkSeq[0], 80); runToSamples(24, blinkSeq[0].name);
      switchState(blinkSeq[1], 80); runToSamples(24, blinkSeq[1].name);
      for (let k = 0; k < 2; k++) {
        H.advanceNow(2200);
        switchState(blinkSeq[k], 80);
        runToSamples(25 + k, blinkSeq[k].name);
      }
      env.resetCaptureCalls();
      switchState(blinkSeq[0], 80);
      const fade1CaptureCalls = env.getCaptureCalls();
      const fade1Presenting = rt.presenting;

      // MAX_SAMPLES + lagging recent state expiry check:
      // Ensure state 0 is actually captured & presented at fade < 1 while state 2 is still recent (< 4000ms),
      // then advance past RECENT_MS (4500ms) and verify whether present() re-runs to reach fade = 1.
      switchState(blinkSeq[2], 80);
      const lagSmpBefore = +rt.pt.samples.toFixed(2);
      switchState(blinkSeq[0], 80);
      rt.pt.samples = 320;
      rt.state.samples = 320;
      rt.captured = false;
      rt.checkedAt = 0;
      env.resetPresentCalls();
      H.advanceNow(16); H.pumpRaf();
      const fadeAtMaxWhileLagRecent = +rt.fade().toFixed(4);
      const presentCallsWhileLagRecent = env.getPresentCalls();
      env.resetPresentCalls();
      H.advanceNow(4500); H.pumpRaf();
      const fadeExpectedAfterExpiry = +rt.fade().toFixed(4);
      const presentCallsAfterExpiry = env.getPresentCalls();

      // A -> B -> A inside BLINK_MS (60ms) with normal non-converged state
      rt.pt.samples = 50;
      rt.state.samples = 50;
      rt.presenting = true;
      rt.checkedAt = 0;
      const beforeABA = { key: rt.sig.light, samples: rt.pt.samples, clears: H.getTId(rt.state.target).clears };
      p.ledPart.update({ ma: 16 });
      H.advanceNow(16); H.pumpRaf();
      p.ledPart.update({ ma: 0 });
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(70); H.pumpRaf();
      const abaPreserved = rt.sig.light === beforeABA.key && rt.pt.samples >= beforeABA.samples && H.getTId(rt.state.target).clears === beforeABA.clears;

      // Rapid blinking (> 4 * BLINK_MS) drops presenting=false and sets stage.stale=3
      env.stage.stale = 0;
      rt.presenting = true;
      rt.pt.samples = 50;
      rt.state.samples = 50;
      rt.lit = false;
      for (let i = 0; i < 10; i++) {
        p.ledPart.update({ ma: i % 2 ? 16 : 0 });
        H.advanceNow(40); H.pumpRaf();
      }
      const rapidDropped = rt.presenting === false && env.stage.stale === 3;
      H.advanceNow(100); H.pumpRaf();
      const rapidRecovered = !rt.lit;

      // > LIGHTS (8) states LRU eviction
      let maxStates = 0;
      const lruColors = [
        [12,0,0],[0,12,0],[0,0,12],[12,12,0],[0,12,12],[12,0,12],[12,12,12],
        [4,0,0],[0,4,0],[0,0,4],[8,4,0],[0,8,4],[4,0,8],[2,8,12],
      ];
      const clearsBeforeLru = env.clearTargetLog.length;
      for (let i = 0; i < lruColors.length; i++) {
        env.setActiveTag(`lru_${i}`);
        p.rgbPart.update({ rgb: lruColors[i] });
        H.stepMs(96, 16);
        maxStates = Math.max(maxStates, rt.states.size);
      }
      const lruFinalStates = rt.states.size;
      const lruClearsTriggered = env.clearTargetLog.length - clearsBeforeLru;

      rt.dispose();
      const allStatesDisposed = [...rt.states.values()].every(s => H.getTId(s.target).disposed);

      return {
        smallTris: rt.stats.triangles,
        uniqueKeys: new Set(Object.values(r1).map(v => v.key)).size,
        uniqueTargets: targetIds.size,
        crossDraws,
        r2AllPassed: Object.values(r2).every(v => v.keyMatch && v.targetMatch && v.notCleared && v.preserved && v.after > v.resumed),
        r2,
        fade1CaptureCalls, fade1Presenting,
        maxSamplesExpiryCheck: { lagSmpBefore, fadeAtMaxWhileLagRecent, presentCallsWhileLagRecent, fadeExpectedAfterExpiry, presentCallsAfterExpiry },
        abaPreserved, rapidDropped, rapidRecovered,
        maxStates, lruFinalStates, lruClearsTriggered, allStatesDisposed,
      };
    });
    console.log('SUITE 4b (Small bench blink):', JSON.stringify(report.suites.rayLogic.smallBlink, null, 2));

    // 4c. Large bench (~130k tris) blink (LED + RGB + NeoPixel ring) + full invalidation matrix
    report.suites.rayLogic.largeBench = await page.evaluate(async () => {
      const H = window.__rc;
      const env = H.createMockEnv();
      H.setRoom({ lamp: 0.25, daylight: 0.25 });
      const p = H.buildSmallScene(env.world);
      const ringG = new H.THREE.Group();
      const ringPart = H.make('ring', ringG, { id: 'ring1', kind: 'ring', props: {}, pose: { x: 0, z: 24, r: 0, y: 0 } });
      const heavyGeo = new H.THREE.SphereGeometry(5, 32, 24);
      const heavyMat = new H.THREE.MeshPhysicalMaterial({ color: '#455a64', roughness: 0.5 });
      const inst = new H.THREE.InstancedMesh(heavyGeo, heavyMat, 85);
      const dm = new H.THREE.Matrix4();
      for (let i = 0; i < 85; i++) {
        dm.makeTranslation((i % 17 - 8) * 14, 5, -55 - Math.floor(i / 17) * 14);
        inst.setMatrixAt(i, dm);
      }
      inst.instanceMatrix.needsUpdate = true;
      env.world.add(ringG, inst);
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i < 8 ? [255, 0, 0] : [0, 0, 255]) });

      const rt = new H.RayTracer(env.stage, env.sayFail);
      H.advanceNow(20); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      await H.waitForBuilt(rt, 0);
      env.resolveAllCompiles();
      await H.flushMicrotasks();

      const largeTris = rt.stats.triangles;
      const ringSpotCount = rt.leds.length;

      // Blink LED + ring color states (keeping all 16 ring discs visible so no BVH rebuild)
      env.setActiveTag('large_s0');
      H.stepMs(160, 16);
      const s0Key = rt.sig.light, s0Tid = H.getTId(rt.state.target).id, s0Smp = rt.pt.samples;
      const s0Build = rt.buildId;
      env.setActiveTag('large_s1');
      p.ledPart.update({ ma: 16 });
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i % 2 ? [0, 255, 0] : [255, 180, 0]) });
      H.stepMs(160, 16);
      const s1Key = rt.sig.light, s1Tid = H.getTId(rt.state.target).id, s1Smp = rt.pt.samples;
      const s1RingSpots = rt.leds.length;
      const ringColorNoRebuild = rt.buildId === s0Build;
      env.setActiveTag('large_s0');
      p.ledPart.update({ ma: 0 });
      ringPart.update({ leds: Array.from({ length: 16 }, (_, i) => i < 8 ? [255, 0, 0] : [0, 0, 255]) });
      H.advanceNow(16); H.pumpRaf(); H.advanceNow(70); H.pumpRaf();
      const s0ResumedOk = rt.sig.light === s0Key && H.getTId(rt.state.target).id === s0Tid && rt.pt.samples >= s0Smp && s1Key !== s0Key && s1Tid !== s0Tid && s1Smp > 0 && ringColorNoRebuild;

      // Invalidation matrix on large bench
      const invResults = {};
      const checkInv = async (name, fn, expectRebuild) => {
        const b0 = rt.buildId, st0 = rt.states.size, r0 = rt.roomSeen;
        fn();
        H.advanceNow(20); H.pumpRaf();
        const midOutdated = rt.outdated || rt.lit || rt.sig.geom !== rt.geomSeen;
        const midPresenting = rt.presenting;
        H.advanceNow(200); H.pumpRaf();
        if (rt.building) await H.waitForBuilt(rt, b0);
        env.resolveAllCompiles();
        await H.flushMicrotasks();
        H.stepMs(96, 16);
        const rebuilt = rt.buildId > b0;
        invResults[name] = {
          pass: midOutdated && !midPresenting && rebuilt === expectRebuild,
          rebuilt, expectRebuild, midOutdated, midPresenting,
          roomChanged: rt.roomSeen !== r0, statesBefore: st0, statesAfter: rt.states.size,
        };
      };

      await checkInv('geom_move', () => { p.box.position.x = 24; }, true);
      await checkInv('geom_rotate', () => { p.box.rotation.y = 0.6; }, true);
      await checkInv('geom_vertex_mutate', () => {
        const P = p.box.geometry.attributes.position;
        P.setY(0, P.getY(0) + 5);
        P.needsUpdate = true;
      }, true);
      await checkInv('instanced_matrix', () => {
        dm.makeTranslation(0, 20, -40);
        inst.setMatrixAt(0, dm);
        inst.instanceMatrix.needsUpdate = true;
      }, true);
      const addedBox = new H.THREE.Mesh(new H.THREE.BoxGeometry(6, 6, 6), new H.THREE.MeshPhysicalMaterial({ color: '#e53935' }));
      await checkInv('geom_add', () => { env.world.add(addedBox); }, true);
      await checkInv('geom_visible_false', () => { addedBox.visible = false; }, true);
      await checkInv('geom_visible_true', () => { addedBox.visible = true; }, true);
      await checkInv('geom_remove', () => { env.world.remove(addedBox); addedBox.geometry.dispose(); addedBox.material.dispose(); }, true);

      await checkInv('mat_color', () => { p.matBox.color.set('#2e7d32'); }, false);
      await checkInv('mat_roughness', () => { p.matBox.roughness = 0.05; }, false);
      await checkInv('mat_metalness', () => { p.matBox.metalness = 1.0; }, false);
      await checkInv('mat_clearcoat', () => { p.matBox.clearcoat = 1.0; }, false);
      await checkInv('mat_transmission', () => { p.matBox.transmission = 0.9; }, false);
      await checkInv('mat_opacity', () => { p.matBox.transparent = true; p.matBox.opacity = 0.4; }, false);
      await checkInv('mat_side', () => { p.matBox.side = H.THREE.DoubleSide; }, false);
      await checkInv('mat_map_version', () => {
        const c = document.createElement('canvas'); c.width = c.height = 4;
        const t = new H.THREE.CanvasTexture(c);
        p.matBox.map = t;
        t.needsUpdate = true;
      }, false);
      await checkInv('room_dim', () => { H.setRoom({ lamp: 0.1, daylight: 0.1 }); }, false);
      await checkInv('room_dark', () => { H.setRoom({ lamp: 0, daylight: 0 }); }, false);
      await checkInv('room_bright', () => { H.setRoom({ lamp: 1, daylight: 1 }); }, false);

      // Room change while converged (MAX_SAMPLES)
      rt.pt.samples = 320;
      rt.state.samples = 320;
      rt.presenting = true;
      rt.checkedAt = 0;
      const rBeforeConv = rt.roomSeen;
      H.setRoom({ lamp: 0.4, daylight: 0.4 });
      H.advanceNow(200); H.pumpRaf();
      H.advanceNow(200); H.pumpRaf();
      H.stepMs(96, 16);
      const roomFromConvergedOk = rt.roomSeen > rBeforeConv && rt.pt.samples < 320;

      await checkInv('camera_move', () => { env.camera.position.set(30, 50, 110); env.camera.lookAt(0, 8, 0); }, false);
      await checkInv('canvas_resize', () => { env.setBufferSize(800, 450); }, false);

      // ledLens opacity flips `light` only (not `look`)
      const lensMat = new H.THREE.MeshPhysicalMaterial({ color: '#ff3b2f', transparent: true, opacity: 0.44 });
      lensMat.userData.ledLens = true;
      const lensMesh = new H.THREE.Mesh(new H.THREE.BoxGeometry(1, 1, 1), lensMat);
      env.world.add(lensMesh);
      rt.fullCheckAt = 0; rt.checkedAt = 0; rt.check();
      const look0 = rt.sig.look, light0 = rt.sig.light;
      lensMat.opacity = 0.52;
      rt.fullCheckAt = 0; rt.checkedAt = 0; rt.check();
      const ledLensLightOnly = rt.sig.look === look0 && rt.sig.light !== light0;
      env.world.remove(lensMesh); lensMesh.geometry.dispose(); lensMat.dispose();

      // Check material cache growth across 3 add/remove cycles with unique materials
      const matsBefore = rt.materials.size;
      for (let i = 0; i < 3; i++) {
        const b0 = rt.buildId;
        const m = new H.THREE.Mesh(new H.THREE.BoxGeometry(5, 5, 5), new H.THREE.MeshPhysicalMaterial({ color: i % 2 ? '#e53935' : '#43a047' }));
        env.world.add(m);
        H.advanceNow(20); H.pumpRaf(); H.advanceNow(200); H.pumpRaf();
        await H.waitForBuilt(rt, b0);
        env.resolveAllCompiles(); await H.flushMicrotasks();
        const b1 = rt.buildId;
        env.world.remove(m); m.geometry.dispose(); m.material.dispose();
        H.advanceNow(20); H.pumpRaf(); H.advanceNow(200); H.pumpRaf();
        await H.waitForBuilt(rt, b1);
        env.resolveAllCompiles(); await H.flushMicrotasks();
      }
      const matsAfter = rt.materials.size;
      const shapesAfter = rt.shapes.size;

      // Timer query guards: saturated 64-bit Vulkan duration & disjoint flag ignored
      rt.tileMs = 10;
      env.setNextQuery(999999, false);
      rt.time(1, () => { rt.pt.samples = 1.1; });
      rt.readTimer();
      const ignoredSaturated = rt.tileMs === 10;
      env.setNextQuery(500, true);
      rt.time(1, () => { rt.pt.samples = 1.2; });
      rt.readTimer();
      const ignoredDisjoint = rt.tileMs === 10;

      // retile() bounds
      rt.tiles = 6; rt.pt.tiles.set(6, 6); rt.tileMs = 30;
      rt.retile();
      const retiledUp = rt.tiles;
      rt.tileMs = 0.5;
      rt.retile();
      const retiledDown = rt.tiles;

      rt.dispose();
      heavyGeo.dispose(); heavyMat.dispose();
      H.cleanup();

      return {
        largeTris, ringSpotCount, s1RingSpots, ringColorNoRebuild, s0ResumedOk,
        invalidation: invResults,
        allInvalidationsPassed: Object.values(invResults).every(v => v.pass),
        roomFromConvergedOk, ledLensLightOnly,
        materialsCacheBefore: matsBefore, materialsCacheAfter: matsAfter, shapesCacheAfter: shapesAfter,
        ignoredSaturated, ignoredDisjoint, retiledUp, retiledDown,

      };
    });
    console.log('SUITE 4c (Large bench blink + invalidation):', JSON.stringify(report.suites.rayLogic.largeBench, null, 2));

    // ------------------------------------------------------------------
    // Suite 5: Catalog vs web/thumbs integrity check
    // ------------------------------------------------------------------
    report.suites.thumbs = await page.evaluate(async () => {
      const cat = await (await fetch('./catalog.json')).json();
      const kinds = Object.keys(cat);
      const missing = [], bad = [], dims = new Set();
      for (const k of kinds) {
        const res = await fetch(`./thumbs/${k}.webp`);
        if (!res.ok) { missing.push(`${k} (${res.status})`); continue; }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          dims.add(`${img.naturalWidth}x${img.naturalHeight}`);
          const c = document.createElement('canvas');
          c.width = img.naturalWidth; c.height = img.naturalHeight;
          const g = c.getContext('2d');
          g.drawImage(img, 0, 0);
          const px = g.getImageData(0, 0, c.width, c.height).data;
          let opaque = 0;
          for (let i = 3; i < px.length; i += 4) if (px[i] > 16) opaque++;
          if (opaque < 100) bad.push(`${k} (too sparse: ${opaque} px)`);
        } catch (e) {
          bad.push(`${k} (${e.message})`);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      return { count: kinds.length, dims: [...dims], missing, bad };
    });
    console.log('SUITE 5 (Thumbs integrity):', JSON.stringify(report.suites.thumbs));

    for (const [name,result] of Object.entries(report.suites.constructorGuards))
      assert.equal(result.guardRejected,true,name);
    const {smallBlink:small,largeBench:large,asyncCompile:compile}=report.suites.rayLogic;
    assert.equal(compile.drawsWhileCompiling,0);
    assert.ok(compile.compilingFlag && compile.samplesAfterCompile > 0 && compile.timeoutDead);
    assert.equal(small.uniqueTargets,6);
    assert.deepEqual(small.crossDraws,[]);
    for (const field of ['r2AllPassed','abaPreserved','rapidDropped','rapidRecovered','allStatesDisposed'])
      assert.equal(small[field],true,field);
    for (const field of ['allInvalidationsPassed','s0ResumedOk','roomFromConvergedOk','ledLensLightOnly'])
      assert.equal(large[field],true,field);
    assert.equal(large.materialsCacheAfter,large.materialsCacheBefore);
    assert.equal(report.suites.vegaFallback.directGuardRejected, true, 'GPU RayTracer guard must still reject Vega 8 directly');
    assert.equal(report.suites.vegaFallback.allowed, true, 'Vega 8 should activate bounded CPU ray tracing fallback');
    assert.equal(report.suites.vegaFallback.rtMode, 'cpu', 'stage.rt.mode must be cpu on Vega 8 fallback');
    assert.equal(report.suites.vegaFallback.uiChecked, true, '#rays checkbox must stay checked while CPU fallback is active');
    assert.match(report.suites.vegaFallback.uiNote, /CPU ray tracing fallback/i, '#rays-note must show the CPU fallback notice');
    assert.equal(report.suites.vegaFallback.turnedOff, false, 'Turning ray tracing off must return false');
    assert.equal(report.suites.vegaFallback.rtAfterOff, true, 'stage.rt must be null after disabling CPU fallback');
    assert.equal(report.suites.vegaFallback.msgAfterOff, '', 'stage.rayMessage must clear when ray tracing is disabled');
    assert.equal(report.suites.thumbs.missing.length, 0, 'All catalog parts must have thumbnails');
    assert.equal(report.suites.thumbs.bad.length, 0, 'All thumbnails must decode and be non-empty');
  } finally {
    report.problems = problems;
    if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
    if (instance) await closeClean(instance, port).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const realProblems = problems.filter(p => !/Ray tracing needs a separate graphics card|CPU ray tracing fallback|X4000|willReadFrequently/.test(p));
  console.log('CONSOLE PROBLEMS (filtered):', realProblems.length ? realProblems.join('\n') : 'none');
}

const timer = setTimeout(() => { console.error('GLOBAL TIMEOUT'); process.exit(1); }, TIMEOUT_MS);
timer.unref();
main().catch(err => { console.error('FAIL:', err); process.exit(1); });
