// Bounded progressive CPU ray tracing fallback for shared GPUs (e.g. Vega 8) and software WebGL.
// Keeps the GPU path tracer guard untouched; runs SAH MeshBVH ray tracing in a single Web Worker,
// caps resolution, memory, bounces and samples, caches independent blink states, and yields immediately
// to live WebGL 3D whenever the camera or bench moves.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { adoptLeds, environment, getRoom, isRingDisc, ringLedInfo, FULL, LUX_PER_UNIT, WINDOW, LAMP, lampColor, dayColor } from './light.js';
import { traceFilter, roleOf, convert, LABEL_LIFT, RING_LOBE, RING_CANDELA } from './raytrace.js';

const STILL_MS = 180;
const BLINK_MS = 60;
const RECENT_MS = 4000;
const MAX_STATES = 8;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_WIDTH = 320;
const MAX_HEIGHT = 240;
const MAX_PIXELS = 46_080;       // e.g. ~288x160 at 16:9, ~272x168 at 16:10
const BIG_MAX_PIXELS = 32_768;   // tighter cap for heavy (>40k tri) benches
const MIN_DIM = 48;
const MAX_SAMPLES = 32;
const MAX_TEX_PIXELS = 512 * 256;
const MAX_TEX_AXIS = 1024;
const MAX_TEX_BYTES = 24 * 1024 * 1024;
const MAX_DIRECT_LEDS = 24;
const BUILD_TIMEOUT_MS = 30_000;
const FIRST_SAMPLE_TIMEOUT_MS = 30_000;

const WIN_U = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), WINDOW).normalize();
const WIN_V = new THREE.Vector3().crossVectors(WINDOW, WIN_U).normalize();
const WIN_HALF = [Math.tan(25 * Math.PI / 180), Math.tan(19 * Math.PI / 180)];
const LOBE_COS_OUTER = Math.cos(40 * Math.PI / 180);
const RING_COS_OUTER = Math.cos(RING_LOBE);

// Linear HDR mixer with manual 4-tap bilinear filtering on the Float32 traced DataTexture
// so WebGL2 devices without OES_texture_float_linear still sample smoothly without blacking out.
const makeMixer = () => new THREE.ShaderMaterial({
  uniforms: {
    raster: { value: null },
    traced: { value: null },
    tracedSize: { value: new THREE.Vector2(1, 1) },
    fade: { value: 0 },
  },
  depthTest: false,
  depthWrite: false,
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D raster, traced; uniform vec2 tracedSize; uniform float fade; varying vec2 vUv;
    ${traceFilter}
    vec3 sampleTraced(vec2 uv) {
      vec2 p = clamp(uv, 0.0, 1.0) * tracedSize - 0.5;
      vec2 i = floor(p);
      vec2 f = clamp(p - i, 0.0, 1.0);
      vec2 inv = 1.0 / tracedSize;
      vec2 p00 = (clamp(i, vec2(0.0), tracedSize - 1.0) + 0.5) * inv;
      vec2 p10 = (clamp(i + vec2(1.0, 0.0), vec2(0.0), tracedSize - 1.0) + 0.5) * inv;
      vec2 p01 = (clamp(i + vec2(0.0, 1.0), vec2(0.0), tracedSize - 1.0) + 0.5) * inv;
      vec2 p11 = (clamp(i + vec2(1.0, 1.0), vec2(0.0), tracedSize - 1.0) + 0.5) * inv;
      vec3 c00 = texture2D(traced, p00).rgb;
      vec3 c10 = texture2D(traced, p10).rgb;
      vec3 c01 = texture2D(traced, p01).rgb;
      vec3 c11 = texture2D(traced, p11).rgb;
      return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
    }
    void main() {
      vec3 a = texture2D(raster, vUv).rgb;
      vec3 b = fade > 0.0 ? max(sampleTraced(vUv), 0.0) : a;
      b = filterTrace(b, a, vUv);
      // Keep fine pin and wire detail from the full-resolution live image.
      gl_FragColor = vec4(mix(a, b, 0.58 * fade), 1.0);
    }`,
});

let H = 0;
const mix = x => { H = (Math.imul(H ^ ((x * 4096) | 0), 0x01000193) + 0x9e37) | 0; };
const mixM = e => { for (let i = 0; i < 16; i++) mix(e[i]); };
const mixL = (c, k) => { for (const x of [c.r, c.g, c.b]) mix(Math.round(8 * Math.log2(x * k + 0.02))); };

const V = new THREE.Vector3();
const S = new THREE.Vector2();
const M = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _target = new THREE.Vector3();

function shortGpuLabel(gpu) {
  const m = (gpu || '').match(/(Intel|AMD|Apple|Qualcomm|SwiftShader|llvmpipe|Microsoft Basic)[^(,]*(\([RTM]+\))?[^(,]*/i);
  return m ? m[0].trim() : 'shared graphics';
}

export class CpuRayTracer {
  constructor(stage, reason, onStop) {
    this.stage = stage;
    this.onStop = onStop;
    this.mode = 'cpu';
    this.renderer = stage.renderer;
    this.gpu = stage.gpu || '';
    this.fallbackReason = reason || '';
    const label = shortGpuLabel(this.gpu);
    this.fallbackMessage = `CPU ray tracing fallback active (bounded resolution, progressive): ${label} cannot run GPU path tracing safely. Move or edit parts to return to live 3D.`;

    this.worker = new Worker(new URL('./cpu-trace.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => this.handleWorker(e.data);
    this.worker.onerror = e => this.fail(`CPU ray tracing stopped: its worker failed (${e.message || 'could not load'}).`);

    this.mixer = makeMixer();
    this.quad = new FullScreenQuad(this.mixer);
    this.raster = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType, depthBuffer: false });
    this.output = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType });
    this.composer = null;
    this.tracedTex = null;
    this.tracedBuf = new Float32Array(0);
    this.traceW = 0;
    this.traceH = 0;

    this.materials = new Map();
    this.shapes = new Map();
    this.shapeKeys = new WeakMap();
    this.nextShapeKey = 1;
    this.texCache = new Map(); // tex.id -> { version, bytes }
    this.texBytes = 0;
    this.texCanvas = document.createElement('canvas');
    this.texCtx = this.texCanvas.getContext('2d', { willReadFrequently: true });

    this.states = new Map();
    this.state = null;
    this.stateKey = null;
    this.gen = 1;
    this.jobId = 0;
    this.activeJobId = 0;
    this.jobRunning = false;
    this.buildId = 0;
    this.building = null;
    this.ready = false;
    this.geomSeen = null;
    this.roomSeen = 0;
    this.looked = false;
    this.outdated = false;
    this.lit = false;
    this.litSince = 0;
    this.litAt = 0;
    this.found = null;
    this.sig = {};
    this.overlaySig = 0;
    this.changedAt = performance.now();
    this.presenting = false;
    this.captured = false;
    this.lastFade = 0;
    this.dirtyTex = false;
    this.dead = false;
    this.fullCheckAt = 0;
    this.checkedAt = 0;
    this.firstJobAt = 0;
    this.stats = { mode: 'cpu', triangles: 0, materials: 0, textures: 0, buildMs: 0, width: 0, height: 0, stateBytes: 0, maxStateBytes: MAX_STATE_BYTES };
    this.bounds = { maxPixels: MAX_PIXELS, bigMaxPixels: BIG_MAX_PIXELS, maxSamples: MAX_SAMPLES, maxStates: MAX_STATES, maxStateBytes: MAX_STATE_BYTES, maxTexBytes: MAX_TEX_BYTES };
    this.materialList = [];
    this.sources = [];
    this.discSources = new Set();

    this.lost = e => {
      e.preventDefault();
      this.fail('CPU ray tracing stopped: the graphics context was lost.');
    };
    this.renderer.domElement.addEventListener('webglcontextlost', this.lost);

    this.stage.say(this.fallbackMessage);
    this.tick = this.tick.bind(this);
    this.raf = requestAnimationFrame(this.tick);
  }

  get samples() { return this.ready && this.presenting && this.state ? this.state.completedSamples : 0; }

  fail(message) {
    if (this.dead) return;
    this.dispose();
    this.onStop?.(message);
  }

  computeSize() {
    const size = this.renderer.getDrawingBufferSize(S);
    const bw = Math.max(1, size.x);
    const bh = Math.max(1, size.y);
    const cap = this.stats.triangles > 40_000 ? BIG_MAX_PIXELS : MAX_PIXELS;
    const scale = Math.min(1, MAX_WIDTH / bw, MAX_HEIGHT / bh, Math.sqrt(cap / (bw * bh)));
    const w = Math.max(MIN_DIM, Math.floor((bw * scale) / 2) * 2);
    const h = Math.max(MIN_DIM, Math.floor((bh * scale) / 2) * 2);
    return { w, h };
  }

  cancelActiveJob() {
    if (this.jobRunning) {
      this.worker.postMessage({ type: 'cancel', jobId: this.activeJobId });
      this.jobRunning = false;
      this.activeJobId = 0;
    }
  }

  check(moving = false) {
    if (this.dead) return;
    const { world, camera } = this.stage;
    const now = performance.now();
    const was = this.sig;
    camera.updateMatrixWorld();
    H = 3;
    mixM(camera.matrixWorld.elements);
    mixM(camera.projectionMatrix.elements);
    const s = this.renderer.getDrawingBufferSize(S);
    mix(s.x); mix(s.y);
    const cam = H;

    if (moving) {
      if (this.presenting) { this.presenting = false; this.stage.stale = 3; }
      this.captured = false;
      this.changedAt = now;
      this.cancelActiveJob();
    }

    if (this.found && cam !== was.cam) {
      this.sig.cam = cam;
      this.changedAt = now;
      this.presenting = false;
      this.captured = false;
      this.looked = this.outdated = true;
      this.cancelActiveJob();
      return;
    }

    if (this.found && now - this.fullCheckAt < 12) return;
    this.fullCheckAt = now;

    adoptLeds(world);
    world.updateMatrixWorld();
    const meshes = [], overlays = [], leds = [], discs = [], mats = new Set();
    let geom = 0x811c9dc5;
    let ovH = 0x811c9dc5;
    const visit = o => {
      if (!o.visible) return;
      if (o.isMesh) {
        const role = roleOf(o);
        if (role === 'overlay') {
          overlays.push(o);
          H = ovH; mix(o.id); mixM(o.matrixWorld.elements); if (o.geometry) mix(o.geometry.attributes.position?.version ?? 0); ovH = H;
        } else if (role === 'solid') {
          if (isRingDisc(o)) discs.push(o);
          meshes.push(o);
          H = geom;
          mix(o.id);
          mix(o.geometry.id);
          mix(o.geometry.attributes.position.version);
          mix(o.geometry.index?.version ?? 0);
          mix(o.geometry.attributes.uv?.version ?? 0);
          mixM(o.matrixWorld.elements);
          if (o.isInstancedMesh) mix(o.instanceMatrix.version);
          geom = H;
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) mats.add(m);
        }
      } else if (o.isSprite) {
        const m = o.material;
        if (m && !(m.blending === THREE.AdditiveBlending && m.transparent)) {
          overlays.push(o);
          H = ovH; mix(o.id); mixM(o.matrixWorld.elements); ovH = H;
        }
      } else if ((o.isPointLight || o.isSpotLight) && o.parent !== world) {
        leds.push(o);
      }
      for (const k of o.children) visit(k);
    };
    visit(world);

    H = 1;
    for (const m of mats) {
      mix(m.id);
      if (m.isShaderMaterial && m.uniforms?.tint?.value) { const t = m.uniforms.tint.value; mix(t.r); mix(t.g); mix(t.b); }
      if (m.color && !m.isMeshBasicMaterial) { mix(m.color.r); mix(m.color.g); mix(m.color.b); }
      if (!m.userData.ledLens) mix(m.opacity);
      for (const k of ['roughness', 'metalness', 'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenRoughness', 'specularIntensity', 'ior', 'transmission', 'alphaTest', 'side', 'bumpScale']) {
        if (m[k] !== undefined) mix(m[k]);
      }
      if (m.transparent !== undefined) mix(m.transparent ? 1 : 0);
      for (const k of ['sheenColor', 'specularColor', 'attenuationColor']) if (m[k]) { mix(m[k].r); mix(m[k].g); mix(m[k].b); }
      for (const k of ['map', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'normalMap', 'bumpMap']) if (m[k]) { mix(m[k].id); mix(m[k].version); }
    }
    const look = H;

    H = 2;
    for (const m of mats) {
      if (m.isMeshBasicMaterial) mixL(m.color, 1);
      else if (m.emissive) mixL(m.emissive, m.emissiveIntensity);
      if (m.userData.ledLens) mix(m.opacity);
    }
    for (const l of leds) {
      mixL(l.color, l.intensity / 16);
      l.getWorldPosition(V);
      mix(V.x); mix(V.y); mix(V.z);
    }
    const light = H;
    const room = getRoom().version;

    this.found = { meshes, overlays, leds, discs };
    const overlayChanged = ovH !== this.overlaySig;
    this.overlaySig = ovH;

    const changed = look !== was.look || room !== was.room;
    if (geom !== was.geom || cam !== was.cam || changed) {
      this.changedAt = now;
      this.presenting = false;
      this.captured = false;
      this.outdated = true;
      this.lit ||= changed;
      this.looked ||= cam !== was.cam;
      this.cancelActiveJob();
    }
    if (light !== was.light) {
      if (!this.lit) this.litSince = now;
      this.lit = true;
      this.litAt = now;
      this.cancelActiveJob();
    }
    if (overlayChanged && this.presenting && !this.outdated && this.state && this.fade() > 0) {
      this.present(this.lastFade);
    }
    this.sig = { geom, cam, look, light, room };
  }

  ensureTexture(tex) {
    if (!tex || !tex.image) return null;
    const cached = this.texCache.get(tex.id);
    if (cached && cached.version === tex.version) {
      tex.updateMatrix();
      return {
        id: tex.id,
        wrapS: tex.wrapS,
        wrapT: tex.wrapT,
        flipY: tex.flipY,
        srgb: tex.colorSpace === THREE.SRGBColorSpace,
        m: Array.from(tex.matrix.elements),
      };
    }

    let srcW = 0, srcH = 0;
    const img = tex.image;
    let outW = 0, outH = 0;
    let rgba = null;

    try {
      if (img.data && img.width > 0 && img.height > 0) {
        srcW = img.width; srcH = img.height;
        const scale = Math.min(1, MAX_TEX_AXIS / Math.max(srcW, srcH), Math.sqrt(MAX_TEX_PIXELS / (srcW * srcH)));
        outW = Math.max(1, Math.round(srcW * scale));
        outH = Math.max(1, Math.round(srcH * scale));
        rgba = new Uint8Array(outW * outH * 4);
        const isFloat = img.data instanceof Float32Array;
        const src = img.data;
        const channels = src.length / (srcW * srcH);
        for (let y = 0; y < outH; y++) {
          const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * srcH / outH));
          for (let x = 0; x < outW; x++) {
            const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * srcW / outW));
            const si = Math.floor((sy * srcW + sx) * channels);
            const di = (y * outW + x) * 4;
            const mul = isFloat ? 255 : 1;
            rgba[di] = Math.max(0, Math.min(255, Math.round(src[si] * mul)));
            rgba[di + 1] = Math.max(0, Math.min(255, Math.round((channels > 1 ? src[si + 1] : src[si]) * mul)));
            rgba[di + 2] = Math.max(0, Math.min(255, Math.round((channels > 2 ? src[si + 2] : src[si]) * mul)));
            rgba[di + 3] = channels > 3 ? Math.max(0, Math.min(255, Math.round(src[si + 3] * mul))) : 255;
          }
        }
      } else {
        srcW = img.videoWidth || img.naturalWidth || img.width || 0;
        srcH = img.videoHeight || img.naturalHeight || img.height || 0;
        if (!(srcW > 0 && srcH > 0) || !this.texCtx) return null;
        // Preserve long thin ruler aspect ratios (e.g. 1024x32) while staying inside MAX_TEX_PIXELS
        const scale = Math.min(1, MAX_TEX_AXIS / srcW, MAX_TEX_AXIS / srcH, Math.sqrt(MAX_TEX_PIXELS / (srcW * srcH)));
        outW = Math.max(1, Math.round(srcW * scale));
        outH = Math.max(1, Math.round(srcH * scale));
        this.texCanvas.width = outW;
        this.texCanvas.height = outH;
        this.texCtx.clearRect(0, 0, outW, outH);
        this.texCtx.drawImage(img, 0, 0, outW, outH);
        const im = this.texCtx.getImageData(0, 0, outW, outH);
        rgba = new Uint8Array(im.data.buffer.slice(0));
      }
    } catch {
      return null;
    }

    const bytes = rgba.byteLength;
    const prevBytes = cached ? cached.bytes : 0;
    if (this.texBytes - prevBytes + bytes > MAX_TEX_BYTES) return null;
    this.texBytes = this.texBytes - prevBytes + bytes;
    this.texCache.set(tex.id, { version: tex.version, bytes });
    this.worker.postMessage({ type: 'texture', id: tex.id, w: outW, h: outH, data: rgba }, [rgba.buffer]);

    tex.updateMatrix();
    return {
      id: tex.id,
      wrapS: tex.wrapS,
      wrapT: tex.wrapT,
      flipY: tex.flipY,
      srgb: tex.colorSpace === THREE.SRGBColorSpace,
      m: Array.from(tex.matrix.elements),
    };
  }

  serializeMaterial(from, isDisc, usedTexIds) {
    let to = this.materials.get(from);
    if (!to) this.materials.set(from, to = convert(from, undefined, isDisc));
    else convert(from, to, isDisc);

    const side = to.side === THREE.BackSide ? 1 : to.side === THREE.DoubleSide ? 2 : 0;
    const ref = t => {
      const r = this.ensureTexture(t);
      if (r) usedTexIds.add(r.id);
      return r;
    };
    const isBasic = !!from.isMeshBasicMaterial;
    return {
      color: [to.color.r, to.color.g, to.color.b],
      emissive: [to.emissive.r, to.emissive.g, to.emissive.b],
      emissiveIntensity: to.emissiveIntensity ?? 1,
      roughness: to.roughness ?? 0.5,
      metalness: to.metalness ?? 0,
      clearcoat: to.clearcoat ?? 0,
      clearcoatRoughness: to.clearcoatRoughness ?? 0.1,
      specularIntensity: to.specularIntensity ?? 1,
      ior: to.ior ?? 1.5,
      transmission: to.transmission ?? 0,
      thickness: to.thickness ?? 0,
      attenuationColor: [to.attenuationColor?.r ?? 1, to.attenuationColor?.g ?? 1, to.attenuationColor?.b ?? 1],
      attenuationDistance: Number.isFinite(to.attenuationDistance) ? to.attenuationDistance : 0,
      transparent: !!to.transparent,
      opacity: to.opacity ?? 1,
      alphaTest: to.alphaTest ?? 0,
      side,
      isBasic,
      isDisc,
      noShadow: isDisc || isBasic,
      map: ref(to.map),
      emissiveMap: ref(to.emissiveMap),
      roughnessMap: ref(to.roughnessMap),
      metalnessMap: ref(to.metalnessMap),
      bumpMap: ref(from.bumpMap),
      bumpScale: from.bumpScale ?? 0,
    };
  }

  collectLights() {
    const room = getRoom();
    const leds = [];
    const partIdOf = obj => {
      let cur = obj;
      while (cur && cur.parent && cur.parent !== this.stage.world) cur = cur.parent;
      return cur ? (this.partIds.get(cur) ?? -1) : -1;
    };
    for (const l of this.found.leds) {
      if (!(l.intensity > 0) || l.userData.ringQuad || (l.userData.isRing && l.userData.discs?.length)) continue;
      l.getWorldPosition(V);
      const entry = {
        pos: [V.x, V.y, V.z],
        color: [l.color.r, l.color.g, l.color.b],
        intensity: l.intensity,
        radius: l.isSpotLight ? 1.0 : 1.4,
        spot: !!l.isSpotLight,
        skipPartId: partIdOf(l),
      };
      if (l.isSpotLight) {
        l.target.getWorldPosition(_target).sub(V).normalize();
        entry.dir = [_target.x, _target.y, _target.z];
        entry.cosOuter = Math.cos(l.angle);
        entry.cosInner = Math.cos(l.angle * (1 - l.penumbra));
      }
      leds.push(entry);
    }
    for (const disc of this.found.discs) {
      const info = ringLedInfo(disc);
      if (!info) continue;
      const unit = info.cd * RING_CANDELA / Math.max(0.35, 0.2126 * info.color.r + 0.7152 * info.color.g + 0.0722 * info.color.b);
      _up.set(0, 1, 0).transformDirection(disc.parent.matrixWorld);
      disc.getWorldPosition(V).addScaledVector(_up, 0.8);
      leds.push({
        pos: [V.x, V.y, V.z],
        color: [info.color.r, info.color.g, info.color.b],
        intensity: unit,
        radius: 0.9,
        spot: true,
        dir: [_up.x, _up.y, _up.z],
        cosOuter: RING_COS_OUTER,
        cosInner: 1,
        skipPartId: partIdOf(disc),
      });
    }
    if (leds.length > MAX_DIRECT_LEDS) {
      leds.sort((a, b) => b.intensity - a.intensity);
      leds.length = MAX_DIRECT_LEDS;
    }
    const bg = this.stage.world.background;
    return {
      daylight: room.daylight,
      lamp: room.lamp,
      fullWindow: FULL.window,
      fullLamp: FULL.lamp,
      luxPerUnit: LUX_PER_UNIT,
      dayColor: [dayColor.r, dayColor.g, dayColor.b],
      lampColor: [lampColor.r, lampColor.g, lampColor.b],
      windowDir: [WINDOW.x, WINDOW.y, WINDOW.z],
      winU: [WIN_U.x, WIN_U.y, WIN_U.z],
      winV: [WIN_V.x, WIN_V.y, WIN_V.z],
      winHalf: WIN_HALF,
      lampPos: [LAMP.position.x, LAMP.position.y, LAMP.position.z],
      lampAxis: [LAMP.axis.x, LAMP.axis.y, LAMP.axis.z],
      lampAngle: LAMP.angle,
      lampPenumbra: LAMP.penumbra,
      lampRadius: LAMP.radius,
      lampCandela: LAMP.candela,
      leds,
      background: [bg?.r ?? 0.5, bg?.g ?? 0.5, bg?.b ?? 0.5],
    };
  }

  sendRoomEnv(force = false) {
    const v = getRoom().version;
    if (!force && this.roomSeen === v) return false;
    this.roomSeen = v;
    const tFull = environment(1);
    const tNoWin = environment(0);
    const full = tFull.image.data;
    const noWin = tNoWin.image.data;
    const w = tFull.image.width;
    const h = tFull.image.height;
    this.worker.postMessage({ type: 'env', w, h, full, noWin }, [full.buffer, noWin.buffer]);
    tFull.dispose();
    tNoWin.dispose();
    return true;
  }

  rebuild() {
    this.cancelActiveJob();
    const items = [];
    const materials = [];
    const at = new Map();
    const usedShapes = new Set();
    const usedTexIds = new Set();
    this.partIds = new Map();
    let nextPartId = 1;

    const getPartId = obj => {
      let cur = obj;
      while (cur && cur.parent && cur.parent !== this.stage.world) cur = cur.parent;
      if (!cur) return 0;
      let id = this.partIds.get(cur);
      if (id === undefined) this.partIds.set(cur, id = (nextPartId++ & 0xFFFF));
      return id;
    };

    const slot = (m, isDisc = false) => {
      let i = at.get(m);
      if (i === undefined) {
        at.set(m, i = materials.length);
        materials.push(this.serializeMaterial(m, isDisc, usedTexIds));
      }
      return i;
    };

    for (const o of this.found.meshes) {
      const g = o.geometry;
      const P = g.attributes.position;
      if (!P) continue;
      const version = P.version;
      const uvVer = g.attributes.uv?.version ?? 0;
      const idxVer = g.index?.version ?? 0;
      let k = this.shapeKeys.get(g);
      if (!k || k.version !== version || k.uvVer !== uvVer || k.idxVer !== idxVer) {
        this.shapeKeys.set(g, k = { key: this.nextShapeKey++, version, uvVer, idxVer });
      }
      usedShapes.add(k.key);
      if (!this.shapes.has(k.key)) {
        this.shapes.set(k.key, true);
        const copy = (a, size) => {
          const out = new Float32Array(P.count * size);
          if (a) for (let i = 0; i < P.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = a.getComponent(i, c);
          return out;
        };
        const index = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: P.count }, (_, i) => i);
        if (!g.attributes.normal) g.computeVertexNormals();
        const shape = { position: copy(P, 3), normal: copy(g.attributes.normal, 3), uv: copy(g.attributes.uv, 2), index };
        this.worker.postMessage({ type: 'shape', key: k.key, shape }, [shape.position.buffer, shape.normal.buffer, shape.uv.buffer, shape.index.buffer]);
      }
      const all = g.index ? g.index.count : P.count;
      const disc = isRingDisc(o);
      const groups = Array.isArray(o.material)
        ? g.groups.map(gr => [gr.start, Math.min(gr.count, all - gr.start), slot(o.material[gr.materialIndex])])
        : [[0, all, slot(o.material, disc)]];
      const lift = !Array.isArray(o.material) && o.material.polygonOffset ? LABEL_LIFT : 0;
      const partId = getPartId(o);
      if (o.isInstancedMesh) {
        for (let i = 0; i < o.count; i++) {
          o.getMatrixAt(i, M);
          items.push({ key: k.key, matrix: M.premultiply(o.matrixWorld).toArray(), lift, groups, partId });
        }
      } else {
        items.push({ key: k.key, matrix: o.matrixWorld.toArray(), lift, groups, partId });
      }
    }

    const dropShapes = [...this.shapes.keys()].filter(k => !usedShapes.has(k));
    for (const k of dropShapes) this.shapes.delete(k);
    if (dropShapes.length) this.worker.postMessage({ type: 'dropShapes', keys: dropShapes });

    const dropTex = [];
    for (const [id, info] of this.texCache) {
      if (!usedTexIds.has(id)) { this.texBytes -= info.bytes; dropTex.push(id); this.texCache.delete(id); }
    }
    if (dropTex.length) this.worker.postMessage({ type: 'dropTextures', keys: dropTex });

    this.lit = false;
    this.building = {
      id: ++this.buildId,
      geom: this.sig.geom,
      light: this.sig.light,
      sources: [...at.keys()],
      discSources: new Set(this.found.discs.map(d => d.material)),
      materialsCount: materials.length,
      texCount: usedTexIds.size,
      started: performance.now(),
    };
    this.worker.postMessage({ type: 'build', buildId: this.buildId, geom: this.sig.geom, items, materials });
  }

  relight() {
    this.cancelActiveJob();
    const usedTexIds = new Set();
    const materials = this.sources.map(src => this.serializeMaterial(src, this.discSources.has(src), usedTexIds));
    this.worker.postMessage({ type: 'materials', materials });
    this.sendRoomEnv(false);
    this.worker.postMessage({ type: 'lights', lights: this.collectLights() });
    this.lit = false;
    this.choose(this.sig.light);
  }

  ensureResolution() {
    const { w, h } = this.computeSize();
    if (this.traceW === w && this.traceH === h && this.tracedTex) return false;
    this.traceW = w;
    this.traceH = h;
    this.stats.width = w;
    this.stats.height = h;
    this.tracedBuf = new Float32Array(w * h * 4);
    this.tracedTex?.dispose();
    this.tracedTex = new THREE.DataTexture(this.tracedBuf, w, h, THREE.RGBAFormat, THREE.FloatType);
    this.tracedTex.minFilter = THREE.NearestFilter;
    this.tracedTex.magFilter = THREE.NearestFilter;
    this.tracedTex.wrapS = THREE.ClampToEdgeWrapping;
    this.tracedTex.wrapT = THREE.ClampToEdgeWrapping;
    this.tracedTex.flipY = false;
    this.tracedTex.generateMipmaps = false;
    this.tracedTex.needsUpdate = true;
    this.mixer.uniforms.tracedSize.value.set(w, h);
    this.forget();
    return true;
  }

  totalStateBytes() {
    let bytes = 0;
    for (const s of this.states.values()) bytes += s.sum.byteLength + s.count.byteLength;
    return bytes;
  }

  choose(light) {
    this.ensureResolution();
    const w = this.traceW, h = this.traceH, n = w * h;
    const perStateBytes = n * 16; // Float32Array(3*n) + Uint32Array(n)
    const maxStates = Math.max(1, Math.min(MAX_STATES, Math.floor(MAX_STATE_BYTES / perStateBytes)));
    let s = this.states.get(light);
    if (!s) {
      while (this.states.size >= maxStates) {
        const victim = [...this.states].sort((a, b) => a[1].seen - b[1].seen)[0];
        if (!victim) break;
        this.states.delete(victim[0]);
      }
      this.states.set(light, s = {
        key: light,
        sum: new Float32Array(n * 3),
        count: new Uint32Array(n),
        totalSamples: 0,
        completedSamples: 0,
        progress: 0,
        nextSample: 0,
        nextCursor: 0,
        seen: performance.now(),
        seed: (light ^ 0x5bd1e995) >>> 0,
      });
    }
    this.state = s;
    this.stateKey = light;
    s.seen = performance.now();
    this.captured = false;
    this.dirtyTex = true;
    this.stats.stateBytes = this.totalStateBytes();
  }

  forget() {
    this.cancelActiveJob();
    this.gen++;
    this.states.clear();
    this.state = null;
    this.stateKey = null;
    this.stats.stateBytes = 0;
    this.captured = false;
    this.dirtyTex = false;
  }

  fade() {
    if (!this.state) return 0;
    const now = performance.now();
    this.state.seen = now;
    let least = Infinity;
    for (const s of this.states.values()) {
      if (now - s.seen < RECENT_MS) least = Math.min(least, s.progress);
    }
    if (!Number.isFinite(least) || least < 0.25) return 0;
    if (least >= 1) return 1;
    const f = Math.min(1, (least - 0.25) / 0.75);
    return f * f * (3 - 2 * f);
  }

  handleWorker(data) {
    if (this.dead) return;
    if (data.type === 'error') {
      if (data.buildId !== null && data.buildId !== this.buildId) return;
      if (data.jobId !== null && data.jobId !== this.activeJobId) return;
      this.fail(`CPU ray tracing stopped: ${data.error}`);
      return;
    }
    if (data.type === 'built') {
      const job = this.building;
      if (!job || data.buildId !== job.id) return;
      this.building = null;
      if (job.geom !== this.sig.geom) return; // stale build; next step() rebuilds latest geometry
      const live = new Set(job.sources);
      for (const [src, mat] of this.materials) {
        if (live.has(src)) continue;
        mat.dispose();
        this.materials.delete(src);
      }
      this.sources = job.sources;
      this.discSources = job.discSources;
      this.stats.triangles = data.triCount;
      this.stats.materials = job.materialsCount;
      this.stats.textures = job.texCount;
      this.stats.buildMs = +(performance.now() - job.started).toFixed(1);
      // Pre-adjust bounded resolution immediately if the scene turned out to be heavy
      this.ensureResolution();
      this.ready = true;
      this.geomSeen = job.geom;
      this.looked = this.outdated = false;
      this.captured = false;
      this.sendRoomEnv(true);
      this.worker.postMessage({ type: 'lights', lights: this.collectLights() });
      this.forget();
      this.choose(job.light);
      this.firstJobAt = 0;
      return;
    }
    if (data.type === 'chunk') {
      // Drop stale chunks strictly if job, build, generation, or state no longer matches
      if (data.jobId !== this.activeJobId || data.buildId !== this.buildId || data.gen !== this.gen || data.stateKey !== this.stateKey) return;
      const st = this.state;
      if (!st) return;
      const { indices, rgb, nextSample, nextCursor } = data;
      const sum = st.sum, count = st.count;
      const n = count.length;
      for (let i = 0; i < indices.length; i++) {
        const p = indices[i];
        if (p >= n) continue;
        const p3 = p * 3;
        const i3 = i * 3;
        sum[p3] += rgb[i3];
        sum[p3 + 1] += rgb[i3 + 1];
        sum[p3 + 2] += rgb[i3 + 2];
        count[p]++;
        st.totalSamples++;
      }
      st.nextSample = nextSample;
      st.nextCursor = nextCursor;
      st.progress = st.totalSamples / n;
      // Compute completed full-frame samples (every pixel independently traced at least k times)
      let minC = st.completedSamples + 1;
      if (st.nextSample > st.completedSamples) {
        minC = st.nextSample;
      } else {
        minC = st.completedSamples;
      }
      st.completedSamples = minC;
      this.dirtyTex = true;
      this.firstJobAt = 0;
      if (this.ready && this.sig.geom === this.geomSeen && !this.outdated && !this.lit) {
        this.show(!this.captured);
      }
      return;
    }
    if (data.type === 'done') {
      if (data.jobId !== this.activeJobId || data.buildId !== this.buildId || data.gen !== this.gen) return;
      this.jobRunning = false;
      this.activeJobId = 0;
      if (this.state && data.stateKey === this.stateKey) {
        this.state.completedSamples = Math.max(this.state.completedSamples, this.state.nextSample);
        this.dirtyTex = true;
        this.show(!this.captured);
      }
    }
  }

  uploadStateTexture() {
    if (!this.state || !this.tracedTex || !this.dirtyTex) return;
    const w = this.traceW, h = this.traceH, n = w * h;
    const sum = this.state.sum, count = this.state.count, out = this.tracedBuf;
    const fillMissing = this.state.completedSamples === 0;
    for (let i = 0; i < n; i++) {
      let src = i;
      let c = count[i];
      if (c === 0 && fillMissing) {
        // Preview-only nearest-traced neighbor inside the 2x2 interleaved block; never modifies state.sum/count.
        const x = i % w, y = (i - x) / w;
        const evenX = x & ~1, evenY = y & ~1;
        const c0 = evenY * w + evenX;
        if (count[c0] > 0) { src = c0; c = count[c0]; }
        else if (x > 0 && count[i - 1] > 0) { src = i - 1; c = count[i - 1]; }
        else if (y > 0 && count[i - w] > 0) { src = i - w; c = count[i - w]; }
      }
      const o4 = i * 4;
      if (c > 0) {
        const s3 = src * 3, inv = 1 / c;
        out[o4] = sum[s3] * inv;
        out[o4 + 1] = sum[s3 + 1] * inv;
        out[o4 + 2] = sum[s3 + 2] * inv;
        out[o4 + 3] = 1;
      } else {
        out[o4] = out[o4 + 1] = out[o4 + 2] = 0;
        out[o4 + 3] = 1;
      }
    }
    this.tracedTex.needsUpdate = true;
    this.dirtyTex = false;
  }

  startJob() {
    if (!this.ready || !this.state || this.jobRunning || this.state.nextSample >= MAX_SAMPLES) return;
    const cam = this.stage.camera;
    cam.updateMatrixWorld();
    const jid = ++this.jobId;
    this.activeJobId = jid;
    this.jobRunning = true;
    if (!this.firstJobAt && this.state.totalSamples === 0) this.firstJobAt = performance.now();
    this.worker.postMessage({
      type: 'trace',
      jobId: jid,
      buildId: this.buildId,
      stateKey: this.stateKey,
      gen: this.gen,
      width: this.traceW,
      height: this.traceH,
      startSample: this.state.nextSample,
      startCursor: this.state.nextCursor,
      maxSamples: MAX_SAMPLES,
      seed: this.state.seed,
      camWorld: Array.from(cam.matrixWorld.elements),
      camProjInv: Array.from(cam.projectionMatrixInverse.elements),
    });
  }

  tick() {
    if (this.dead) return;
    this.raf = requestAnimationFrame(this.tick);
    try { this.step(); }
    catch (e) { console.error(e); this.fail(`CPU ray tracing stopped: ${e.message}`); }
  }

  step() {
    const now = performance.now();
    if (this.building && now - this.building.started > BUILD_TIMEOUT_MS) {
      this.fail('CPU ray tracing stopped: building the scene took too long.');
      return;
    }
    if (this.jobRunning && this.firstJobAt && now - this.firstJobAt > FIRST_SAMPLE_TIMEOUT_MS) {
      this.fail('CPU ray tracing stopped: tracing the first sample took too long.');
      return;
    }
    if (this.ready && this.presenting && this.state && this.state.nextSample >= MAX_SAMPLES && now - this.checkedAt < 200) {
      return;
    }
    this.checkedAt = now;
    this.check(false);
    if (now - this.changedAt < STILL_MS) return;
    if (!this.ready || this.sig.geom !== this.geomSeen) {
      if (!this.building) this.rebuild();
      return;
    }
    if (this.outdated) {
      this.forget();
      this.sendRoomEnv(false);
      this.worker.postMessage({ type: 'lights', lights: this.collectLights() });
      this.choose(this.sig.light);
      this.outdated = false;
      this.looked = false;
    } else if (this.looked) {
      this.forget();
      this.choose(this.sig.light);
      this.looked = false;
    }
    if (this.lit) {
      if (now - this.litAt < BLINK_MS) {
        if (this.presenting && now - this.litSince > 4 * BLINK_MS) {
          this.presenting = false;
          this.stage.stale = 3;
        }
        return;
      }
      this.relight();
    }
    if (!this.state) this.choose(this.sig.light);
    if (this.state.nextSample >= MAX_SAMPLES) {
      if (this.lastFade !== this.fade() || !this.captured) this.show(!this.captured);
      return;
    }
    if (!this.jobRunning) this.startJob();
    if (!this.captured && this.state.progress >= 0.25) this.show(true);
  }

  show(changed) {
    const f = this.lastFade = this.fade();
    if (changed) {
      this.capture();
      this.captured = true;
    }
    if (f > 0) {
      this.uploadStateTexture();
      this.present(f);
      this.presenting = true;
    } else if (this.presenting) {
      this.presenting = false;
      this.stage.stale = 3;
    }
  }

  capture() {
    const s = this.stage;
    const size = this.renderer.getDrawingBufferSize(S);
    if (this.raster.width !== size.x || this.raster.height !== size.y || !this.composer) {
      this.raster.setSize(size.x, size.y);
      this.output.setSize(size.x, size.y);
      this.composer?.dispose();
      this.composer = new EffectComposer(this.renderer, this.output);
      this.composer.setPixelRatio(1);
      this.composer.setSize(size.x, size.y);
    }
    s.capture(this.raster);
  }

  present(fade) {
    if (!this.tracedTex) return;
    if (!this.composer) this.capture();
    const r = this.renderer, s = this.stage, read = this.composer.readBuffer, u = this.mixer.uniforms;
    u.raster.value = this.raster.texture;
    u.traced.value = this.tracedTex;
    u.tracedSize.value.set(this.traceW, this.traceH);
    u.fade.value = fade;
    r.setRenderTarget(read);
    this.quad.render(r);
    this.drawOverlays();
    s.bloom.renderToScreen = false;
    s.bloom.render(r, null, read);
    s.out.renderToScreen = true;
    s.out.render(r, null, read);
    r.setRenderTarget(null);
  }

  drawOverlays() {
    const r = this.renderer, auto = r.autoClear;
    r.autoClear = false;
    try {
      r.clearDepth();
      for (const o of this.found?.overlays || []) {
        const m = o.material, lit = !m.isMeshBasicMaterial && !m.isSpriteMaterial, before = o.onBeforeRender;
        if (lit) o.material = o.userData.plain ||= new THREE.MeshBasicMaterial({ map: m.map, transparent: true, depthWrite: false });
        r.render(o, this.stage.camera);
        o.material = m;
        o.onBeforeRender = before;
      }
    } finally {
      r.autoClear = auto;
    }
  }

  dispose() {
    if (this.dead) return;
    this.dead = true;
    this.presenting = false;
    cancelAnimationFrame(this.raf);
    this.cancelActiveJob();
    this.worker.terminate();
    this.renderer.domElement.removeEventListener('webglcontextlost', this.lost);
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
    this.shapes.clear();
    this.texCache.clear();
    this.texBytes = 0;
    this.states.clear();
    this.state = null;
    this.tracedTex?.dispose();
    this.tracedTex = null;
    this.tracedBuf = new Float32Array(0);
    this.raster.dispose();
    this.output.dispose();
    this.composer?.dispose();
    this.quad.dispose();
    this.mixer.dispose();
    this.stage.stale = 3;
  }
}
