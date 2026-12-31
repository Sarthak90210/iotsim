// The ray-traced view. While anything moves the normal renderer draws; once the bench is still a path
// tracer accumulates samples, tile by tile, and fades in over the normal picture.
//
// The path tracer gets its own copy of the scene: one merged mesh built in a worker (instances and
// material groups expanded), converted materials and its own lights. The originals are never changed.
// Flat overlays (selection halo, marker, protractor, NeoPixel glows) are drawn on top of the result.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { WebGLPathTracer } from './vendor/three-gpu-pathtracer/index.module.js';
import { MeshBVH } from './vendor/three-mesh-bvh/index.module.js';
import { adoptLeds, environment, getRoom, isRingDisc, ringLedInfo, LAMP, lampColor, lampIntensity } from './light.js';

const MAX_SAMPLES = 320, STILL_MS = 180, BUDGET = 26;
const BLINK_MS = 60, LIGHTS = 8, RECENT_MS = 4000;           // a light is steady after this long; pictures kept; how long one counts
export const LABEL_LIFT = 0.012;                                   // mm: what polygonOffset does for the normal renderer
export const RING_LOBE = 72 * Math.PI / 180, RING_CANDELA = 1e6 / 300;

// Reject isolated bright samples before bloom. Keep genuine highlights when
// either the live view or neighboring traced pixels support their brightness.
export const traceFilter = `
  vec3 filterTrace(vec3 sampleColor, vec3 liveColor, vec2 uv) {
    vec2 pixel = 1.0 / vec2(textureSize(traced, 0));
    vec3 total = vec3(0.0);
    float weight = 0.0;
    vec3 peak = vec3(0.0), second = vec3(0.0);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 at = uv + vec2(float(x), float(y)) * pixel;
        vec3 neighbor = max(texture2D(traced, at).rgb, 0.0);
        second = max(second, min(peak, neighbor));
        peak = max(peak, neighbor);
        vec3 delta = sqrt(max(texture2D(raster, at).rgb, 0.0)) - sqrt(max(liveColor, 0.0));
        float w = 1.0 / (1.0 + 110.0 * dot(delta, delta));
        total += w * min(neighbor, 3.0 * liveColor + 0.05);
        weight += w;
      }
    }
    vec3 limit = 1.6 * max(liveColor, second) + 0.008;
    vec3 filtered = mix(min(sampleColor, limit), total / max(weight, 0.001), 0.6);
    float lm = dot(filtered, vec3(0.2126, 0.7152, 0.0722));
    return filtered * min(1.0, 14.0 / max(lm, 0.001));
  }`;

const flat = () => new THREE.ShaderMaterial({
  uniforms: { raster: { value: null }, traced: { value: null }, fade: { value: 0 } }, depthTest: false, depthWrite: false,
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D raster, traced; uniform float fade; varying vec2 vUv;
    ${traceFilter}
    void main() {
      vec3 a = texture2D(raster, vUv).rgb;
      vec3 b = fade > 0.0 ? max(texture2D(traced, vUv).rgb, 0.0) : a;
      b = filterTrace(b, a, vUv);
      gl_FragColor = vec4(mix(a, b, fade), 1.0);
    }`,
});

/// What a mesh is to the path tracer: 'solid' is traced, 'overlay' is drawn on top, 'skip' is dropped.
export function roleOf(o) {
  const m = Array.isArray(o.material) ? o.material[0] : o.material;
  if (m.depthTest === false) return 'overlay';
  if (isRingDisc(o)) return 'solid';                                                  // 16 WS2812B LED faces glow in the trace
  if (m.blending === THREE.AdditiveBlending && m.transparent) return 'skip';          // servo gloss/rim and fake LED glow planes
  if (m.isMeshBasicMaterial && m.transparent) return 'overlay';
  if (m.transparent && m.map && !m.depthWrite && o.userData.live) return 'overlay';    // the protractor
  return 'solid';
}
export const isClear = m => m.transparent && m.opacity < 1 && !m.map && !m.isMeshBasicMaterial && !m.isShaderMaterial;
const white = new THREE.Color(1, 1, 1);
/// Copies a bench material into the one the path tracer reads.
export function convert(from, to = new THREE.MeshPhysicalMaterial(), isDisc = false) {
  if (from.isShaderMaterial && from.uniforms?.tint?.value) { // servo.js multiplicative clear polystyrene shell
    const t = from.uniforms.tint.value;
    to.color.copy(t); to.roughness = 0.07; to.metalness = 0;
    to.clearcoat = 0; to.specularIntensity = 0.8; to.ior = 1.59;
    to.transparent = false; to.opacity = 1; to.side = THREE.DoubleSide;
    to.transmission = 0.92; to.thickness = 0; to.attenuationDistance = Infinity;
    return to;
  }
  if (from.isMeshBasicMaterial) {                           // unlit: it only shines (cap tiny die spikes to avoid fireflies)
    const cap = isDisc ? 2.0 : 1.0, peak = Math.max(from.color.r, from.color.g, from.color.b) * cap;
    const scale = peak > 6 ? 6 / peak : cap;
    to.color.set(0); to.specularIntensity = 0; to.roughness = 1; to.emissive.copy(from.color); to.emissiveMap = from.map; to.emissiveIntensity = scale; to.side = from.side;
    return to;
  }
  for (const k of ['color', 'emissive', 'sheenColor', 'specularColor', 'attenuationColor']) if (from[k]) to[k].copy(from[k]);
  for (const k of ['roughness', 'metalness', 'map', 'emissiveMap', 'emissiveIntensity', 'roughnessMap', 'metalnessMap', 'normalMap', 'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenRoughness', 'specularIntensity', 'transparent', 'opacity', 'alphaTest', 'side', 'ior', 'transmission']) if (from[k] !== undefined) to[k] = from[k];
  // Selection and current highlighting are UI cues, not scene lights.
  if (from.userData.wireJacket) to.emissiveIntensity *= 0.14;
  if (isClear(from)) {
    to.transparent = false; to.opacity = 1; to.side = THREE.DoubleSide; to.ior = 1.53;
    const lens = from.opacity <= 0.55;                      // an LED's solid epoxy bends light; a thin shell does not
    to.transmission = lens ? 0.94 : 1 - from.opacity;
    to.roughness = lens ? 0.06 : 0.16;
    if (lens) { to.color.copy(from.color).lerp(white, 0.45); to.attenuationColor.copy(from.color).lerp(white, 0.2); to.attenuationDistance = 4; to.thickness = 4; }
    else { to.attenuationDistance = Infinity; to.thickness = 0; }
  }
  return to;
}

// a cheap running hash of numbers
let H = 0;
const mix = x => { H = (Math.imul(H ^ ((x * 4096) | 0), 0x01000193) + 0x9e37) | 0; };
const mixM = e => { for (let i = 0; i < 16; i++) mix(e[i]); };
/// Brightness in steps of a tenth: a supply that sags a little is no new light.
const mixL = (c, k) => { for (const x of [c.r, c.g, c.b]) mix(Math.round(8 * Math.log2(x * k + 0.02))); };

export class RayTracer {
  constructor(stage, say) {
    this.stage = stage; this.say = say; const r = this.renderer = stage.renderer;
    const gl = r.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
    this.gpu = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    if (/swiftshader|llvmpipe|basic render|software/i.test(this.gpu)) throw new Error(`Ray tracing needs a graphics card; this browser is drawing in software (${this.gpu}).`);
    if (stage.shared) throw new Error(`Ray tracing needs a separate graphics card. This browser is using ${this.gpu.match(/(Intel|AMD|Apple|Qualcomm)[^(,]*(\([RTM]+\))?[^(,]*/i)?.[0].trim() || 'the shared graphics chip'}, which would freeze.`);
    // Without float blending the vendor renderer ping-pongs two shared buffers,
    // so changing only the primary target would mix separate LED states.
    if (!gl.getExtension('EXT_float_blend') || !gl.getExtension('EXT_color_buffer_float') || r.capabilities.maxTextures < 16 || r.capabilities.maxTextureSize < 4096) throw new Error(`Ray tracing is not supported by this graphics card (${this.gpu}).`);
    r.debug.onShaderError = () => this.fail(`Ray tracing is switched off: its shader does not compile on this graphics card (${this.gpu}).`);
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2'); this.queries = [];

    const pt = this.pt = new WebGLPathTracer(r);
    Object.assign(pt, { renderDelay: 0, minSamples: 0, fadeDuration: 0, renderToCanvas: false, rasterizeScene: false, dynamicLowRes: false, bounces: 5, transmissiveBounces: 6, filterGlossyFactor: 0.6 });
    pt.textureSize.set(512, 512); pt._pathTracer.material.textures.type = THREE.HalfFloatType;   // 8 bits would crush dark prints; 512 keeps VRAM lean on iGPUs
    // It would prepare the shader for drawing to the screen and then draw into a buffer, which takes another
    // version of it: the browser then compiled that one on the spot, and stood still for half a minute.
    const tracer = pt._pathTracer; tracer.compileMaterial = () => { const was = r.getRenderTarget(); r.setRenderTarget(tracer._primaryTarget); const done = r.compileAsync(tracer._fsQuad._mesh); r.setRenderTarget(was); return done; };
    // preset stable defines upfront so onBeforeRender does not flip defines and recompile
    Object.assign(pt._pathTracer.material.defines, { FEATURE_DOF: 0, FEATURE_FOG: 0, FEATURE_BACKGROUND_MAP: 1, BVH_STACK_DEPTH: 36 });
    this.tiles = 6; pt.tiles.set(6, 6);

    this.scene = new THREE.Scene(); this.lamp = new THREE.SpotLight(lampColor, 0, 0, LAMP.angle, LAMP.penumbra, 2);
    this.lamp.position.copy(LAMP.position); this.lamp.target.position.copy(LAMP.target); this.lamp.radius = LAMP.radius; this.scene.add(this.lamp, this.lamp.target);
    this.leds = []; this.materials = new Map(); this.shapes = new Map(); this.keys = new WeakMap(); this.nextKey = 1;
    this.worker = new Worker(new URL('./raytrace.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => this.built(e.data);
    this.worker.onerror = e => this.fail(`Ray tracing is switched off: its worker failed (${e.message || 'could not load'}).`);

    this.mixer = flat(); this.quad = new FullScreenQuad(this.mixer);
    this.raster = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType, depthBuffer: false });
    this.output = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType });
    this.states = new Map(); this.state = null; this.outdated = false; this.found = null; this.overlays = []; this.sig = {}; this.changedAt = performance.now(); this.presenting = false; this.captured = false; this.dead = false;
    this.geomSeen = null; this.building = null; this.ready = false; this.buildId = 0; this.stats = {}; this.fullCheckAt = 0;
    this.lost = e => { e.preventDefault(); this.fail('Ray tracing is switched off: the graphics card gave up (context lost).'); };
    r.domElement.addEventListener('webglcontextlost', this.lost);
    this.tick = this.tick.bind(this); this.raf = requestAnimationFrame(this.tick);
  }
  get samples() { return this.ready && this.presenting ? Math.floor(this.pt.samples) : 0; }
  fail(message) { if (this.dead) return; this.dispose(); this.say(message); }

  /// Reads the bench and notes what changed since the last look.
  check() {
    const { world, camera } = this.stage, now = performance.now(), was = this.sig;
    camera.updateMatrixWorld();
    H = 3; mixM(camera.matrixWorld.elements); mixM(camera.projectionMatrix.elements); const s = this.renderer.getDrawingBufferSize(S); mix(s.x); mix(s.y); const cam = H;
    // fast path while camera/inset moves: zero scene traversal or adoptLeds overhead
    if (this.found && cam !== was.cam) {
      this.sig.cam = cam; this.changedAt = now; this.presenting = false; this.captured = false; this.looked = this.outdated = true;
      return;
    }
    // avoid traversing the scene twice in the same frame (stage.draw + rt.tick)
    if (this.found && now - this.fullCheckAt < 12) return;
    this.fullCheckAt = now;
    adoptLeds(world); world.updateMatrixWorld();
    const meshes = [], overlays = [], leds = [], discs = [], mats = new Set();
    let geom = 0x811c9dc5;
    const visit = o => {
      if (!o.visible) return;
      if (o.isMesh) {
        const role = roleOf(o);
        if (role === 'overlay') overlays.push(o);
        else if (role === 'solid') {
          if (isRingDisc(o)) discs.push(o);
          meshes.push(o); H = geom; mix(o.id); mix(o.geometry.id); mix(o.geometry.attributes.position.version); mixM(o.matrixWorld.elements); if (o.isInstancedMesh) mix(o.instanceMatrix.version); geom = H;
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) mats.add(m);
        }
      } else if (o.isSprite) {
        const m = o.material;
        if (m && !(m.blending === THREE.AdditiveBlending && m.transparent)) overlays.push(o);
      }
      else if ((o.isPointLight || o.isSpotLight) && o.parent !== world) leds.push(o);
      for (const k of o.children) visit(k);
    };
    visit(world);
    H = 1; for (const m of mats) {
      mix(m.id);
      if (m.isShaderMaterial && m.uniforms?.tint?.value) { const t = m.uniforms.tint.value; mix(t.r); mix(t.g); mix(t.b); }
      if (m.color && !m.isMeshBasicMaterial) { mix(m.color.r); mix(m.color.g); mix(m.color.b); }
      if (!m.userData.ledLens) mix(m.opacity);
      for (const k of ['roughness', 'metalness', 'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenRoughness', 'specularIntensity', 'ior', 'transmission', 'alphaTest', 'side']) if (m[k] !== undefined) mix(m[k]);
      if (m.transparent !== undefined) mix(m.transparent ? 1 : 0);
      for (const k of ['sheenColor', 'specularColor', 'attenuationColor']) if (m[k]) { mix(m[k].r); mix(m[k].g); mix(m[k].b); }
      for (const k of ['map', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'normalMap']) if (m[k]) { mix(m[k].id); mix(m[k].version); }
    } const look = H;
    H = 2; for (const m of mats) {
      if (m.isMeshBasicMaterial) mixL(m.color, 1); else if (m.emissive) mixL(m.emissive, m.emissiveIntensity);
      if (m.userData.ledLens) mix(m.opacity);
    }
    for (const l of leds) { mixL(l.color, l.intensity / 16); l.getWorldPosition(V); mix(V.x); mix(V.y); mix(V.z); } const light = H;
    const room = getRoom().version;
    this.found = { meshes, overlays, leds, discs };
    const changed = look !== was.look || room !== was.room;
    if (geom !== was.geom || cam !== was.cam || changed) { this.changedAt = now; this.presenting = false; this.captured = false; this.outdated = true; this.lit ||= changed; this.looked ||= cam !== was.cam; }
    // the picture stays up until the light is steady, unless that takes long
    if (light !== was.light) { if (!this.lit) this.litSince = now; this.lit = true; this.litAt = now; }
    this.sig = { geom, cam, look, light, room };
  }

  /// Sends what the worker does not have yet and asks for a new BVH.
  rebuild() {
    const items = [], materials = [], at = new Map(), used = new Set();
    const slot = (m, isDisc = false) => { let i = at.get(m); if (i === undefined) { let to = this.materials.get(m); if (!to) this.materials.set(m, to = convert(m, undefined, isDisc)); else convert(m, to, isDisc); at.set(m, i = materials.length); materials.push(to); } return i; };
    for (const o of this.found.meshes) {
      const g = o.geometry, P = g.attributes.position, version = P.version;
      let k = this.keys.get(g); if (!k || k.version !== version) this.keys.set(g, k = { key: this.nextKey++, version });
      used.add(k.key);
      if (!this.shapes.has(k.key)) {
        this.shapes.set(k.key, true);
        const copy = (a, size) => { const out = new Float32Array(P.count * size); if (a) for (let i = 0; i < P.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = a.getComponent(i, c); return out; };
        const index = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: P.count }, (_, i) => i);
        if (!g.attributes.normal) g.computeVertexNormals();
        const shape = { position: copy(P, 3), normal: copy(g.attributes.normal, 3), uv: copy(g.attributes.uv, 2), index };
        this.worker.postMessage({ key: k.key, shape }, [shape.position.buffer, shape.normal.buffer, shape.uv.buffer, shape.index.buffer]);
      }
      const all = g.index ? g.index.count : P.count;
      const disc = isRingDisc(o);
      const groups = Array.isArray(o.material) ? g.groups.map(gr => [gr.start, Math.min(gr.count, all - gr.start), slot(o.material[gr.materialIndex])]) : [[0, all, slot(o.material, disc)]];
      const lift = !Array.isArray(o.material) && o.material.polygonOffset ? LABEL_LIFT : 0;
      if (o.isInstancedMesh) for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, M); items.push({ key: k.key, matrix: M.premultiply(o.matrixWorld).toArray(), lift, groups }); }
      else items.push({ key: k.key, matrix: o.matrixWorld.toArray(), lift, groups });
    }
    const drop = [...this.shapes.keys()].filter(k => !used.has(k)); for (const k of drop) this.shapes.delete(k); if (drop.length) this.worker.postMessage({ drop });
    this.lit = false; this.building = { id: ++this.buildId, geom: this.sig.geom, light: this.sig.light, materials, sources: [...at.keys()], discSources: new Set(this.found.discs.map(d => d.material)), started: performance.now() };
    this.worker.postMessage({ id: this.buildId, items });
  }
  built(data) {
    const job = this.building; if (this.dead || !job || data.id !== job.id) return; this.building = null;
    if (data.error) return this.fail(`Ray tracing is switched off: ${data.error}.`);
    if (job.geom !== this.sig.geom) return;                          // it moved while we were building
    const t0 = performance.now(), count = data.position.length / 3;
    const g = new THREE.BufferGeometry(), set = (name, array, size) => g.setAttribute(name, new THREE.BufferAttribute(array, size));
    set('position', data.position, 3); set('normal', data.normals, 3); set('uv', data.uv, 2); set('materialIndex', data.material, 1); set('tangent', new Float32Array(count * 4), 4); set('color', new Float32Array(count * 4).fill(1), 4); g.setIndex(new THREE.BufferAttribute(data.index, 1));
    const bvh = MeshBVH.deserialize(data.bvh, g, { setIndex: false });
    const live = new Set(job.sources);
    for (const [source, converted] of this.materials) {
      if (live.has(source)) continue;
      converted.dispose();
      this.materials.delete(source);
    }
    this.materialList = job.materials; this.sources = job.sources; this.discSources = job.discSources; this.lights(); this.room();
    this.pt._updateFromResults(this.scene, this.stage.camera, { materials: job.materials, geometry: g, bvh, bvhChanged: true, needsMaterialIndexUpdate: true });
    this.ready = true; this.geomSeen = job.geom; this.looked = this.outdated = false; this.captured = false; this.forget(); this.choose(job.light);
    // prepare the shader in the background: drawing with it before that stops the page until it is done
    const tracer = this.pt._pathTracer; tracer.material.onBeforeRender(); if (!this.pt.isCompiling) tracer._compileFunction();
    this.asked = performance.now();
    this.stats = { triangles: data.index.length / 3, materials: job.materials.length, textures: this.pt._pathTracer.material.textures?.image?.depth ?? 0, buildMs: t0 - job.started, uploadMs: performance.now() - t0 };
  }
  /// Copies the LEDs' lights, individual lit ring LEDs, and the lamp.
  lights() {
    const startDist = LAMP.radius / Math.tan(LAMP.angle), d = LAMP.position.distanceTo(LAMP.target);
    this.lamp.intensity = lampIntensity() * ((d + startDist) / d) ** 2; // pathtracer offsets spot disk back by startDist
    this.lamp.visible = this.lamp.intensity > 0;
    for (const l of this.leds) this.scene.remove(l, ...(l.target ? [l.target] : []));
    this.leds = [];
    // skip the ring's quadrant/center helper lights when per-LED discs are present
    for (const l of this.found.leds) {
      if (!(l.intensity > 0) || l.userData.ringQuad || (l.userData.isRing && l.userData.discs?.length)) continue;
      const c = l.isSpotLight ? new THREE.SpotLight(l.color, l.intensity, 0, l.angle, l.penumbra, 2) : new THREE.PointLight(l.color, l.intensity, 0, 2);
      l.getWorldPosition(c.position); this.scene.add(c); if (l.isSpotLight) { l.target.getWorldPosition(c.target.position); this.scene.add(c.target); }
      this.leds.push(c);
    }
    // add one upward SpotLight per lit WS2812B LED around a ring
    for (const disc of this.found.discs) {
      const info = ringLedInfo(disc); if (!info) continue;
      const unit = info.cd * RING_CANDELA / Math.max(0.35, 0.2126 * info.color.r + 0.7152 * info.color.g + 0.0722 * info.color.b);
      const s = new THREE.SpotLight(info.color, unit, 0, RING_LOBE, 1, 2);
      const up = new THREE.Vector3(0, 1, 0).transformDirection(disc.parent.matrixWorld);
      disc.getWorldPosition(s.position).addScaledVector(up, 0.8);
      s.target.position.copy(s.position).addScaledVector(up, 100);
      this.scene.add(s, s.target); this.leds.push(s);
    }
    this.scene.updateMatrixWorld(true);
  }
  room() {
    const v = getRoom().version; if (this.roomSeen === v) return false; this.roomSeen = v;
    this.scene.environment?.dispose(); this.scene.environment = environment(1); this.scene.background = this.stage.world.background; return true;
  }
  /// Only materials, lights or the room changed: no new BVH needed.
  relight() {
    // The update methods zero samples immediately, even though clearing the target
    // waits for renderSample. Save the partial tile pass before any of them runs.
    const t = this.pt._pathTracer;
    if (this.state) Object.assign(this.state, { samples: t.samples, task: t._task, opacity: t.material.opacity });
    for (let i = 0; i < this.sources.length; i++) convert(this.sources[i], this.materialList[i], this.discSources?.has(this.sources[i]));
    this.lights(); if (this.room()) this.pt.updateEnvironment();
    this.pt.updateMaterials(); this.pt.updateLights(); this.lit = false; this.choose(this.sig.light);
  }
  /// Every way the LEDs shine has its own picture, so a blinking LED goes on with it instead of starting over.
  choose(light) {
    const t = this.pt._pathTracer, was = this.state;
    let s = this.states.get(light);
    if (!s) {
      let target = was ? null : t._primaryTarget;
      if (this.states.size >= LIGHTS) { const [key, old] = [...this.states].filter(([, o]) => o !== was).sort((a, b) => a[1].seen - b[1].seen)[0]; this.states.delete(key); target = old.target; }
      this.states.set(light, s = { target: target || t._primaryTarget.clone(), samples: 0, task: null, opacity: 1, seen: 0 });
    }
    this.state = s; s.seen = performance.now(); t._primaryTarget = s.target; t.samples = s.samples; t._task = s.task; t.material.opacity = s.opacity;
    this.pt._queueReset = !s.samples; this.captured = false;
  }
  /// The view or a part changed: every picture is out of date.
  forget() {
    for (const s of this.states.values()) if (s !== this.state) s.target.dispose();
    this.states.clear(); this.state = null; const t = this.pt._pathTracer; t.samples = 0; t._task = null;
  }
  /// How far the traced picture has faded in. All lights seen lately count, or the look would jump with every blink.
  fade() {
    const now = performance.now(); this.state.seen = now; this.state.samples = this.pt.samples; let least = Infinity;
    for (const s of this.states.values()) if (now - s.seen < RECENT_MS) least = Math.min(least, Math.floor(s.samples));
    const f = Math.min(1, Math.max(0, (least - 2) / 20)); return f * f * (3 - 2 * f);
  }

  tick() {
    if (this.dead) return; this.raf = requestAnimationFrame(this.tick);
    try { this.step(); } catch (e) { console.error(e); this.fail(`Ray tracing is switched off: ${e.message}`); }
  }
  step() {
    const now = performance.now();
    if (this.queries.length) this.readTimer();
    // once converged, throttle idle scene checks so the CPU sleeps; stage.draw() still checks instantly on motion
    if (this.ready && this.presenting && this.pt.samples >= MAX_SAMPLES && now - (this.checkedAt || 0) < 200) return;
    this.checkedAt = now;
    this.check();
    if (now - this.changedAt < STILL_MS) return;
    if (!this.ready || this.sig.geom !== this.geomSeen) { if (!this.building) this.rebuild(); return; }
    if (this.outdated) { this.forget(); this.choose(this.sig.light); this.outdated = false; }
    if (this.looked) { this.pt.updateCamera(); this.looked = false; }
    const pt = this.pt;
    if (pt.isCompiling) {
      if (!this.told) { this.told = true; this.stage.say('Preparing ray tracing. The first time takes up to half a minute, and you can go on working.'); }
      if (now - this.asked > 120000) this.fail(`Ray tracing is switched off: it never finished preparing on this graphics card (${this.gpu}).`);
      return;
    }
    if (this.told) { this.told = false; this.stage.say(''); }
    if (this.lit) {
      if (now - this.litAt < BLINK_MS) { if (this.presenting && now - this.litSince > 4 * BLINK_MS) { this.presenting = false; this.stage.stale = 3; } return; }
      this.relight();
    }
    // a high-density screen is traced below its full resolution
    pt.renderScale = Math.min(1, 1.25 / this.renderer.getPixelRatio());
    if (!this.captured) { this.started = performance.now(); this.firstMs = 0; this.stats.cleanAt = 0; this.show(true); }
    if (pt.samples >= MAX_SAMPLES) {
      // A dimmer state may have aged out since the final sample.
      if (this.lastFade !== this.fade()) this.show(false);
      if (!this.stats.cleanAt) this.stats.cleanAt = performance.now() - this.started;
      return;
    }
    if (this.busy()) return;
    if (Number.isInteger(pt.samples)) this.retile();
    const calls = Math.max(1, Math.min(this.tiles * this.tiles, Math.floor(BUDGET / Math.max(1, this.tileMs ?? BUDGET))));
    this.time(calls, () => { for (let i = 0; i < calls; i++) pt.renderSample(); });
    if (!this.firstMs && pt.samples >= 1) this.firstMs = performance.now() - this.changedAt;
    this.show(false);
  }
  /// Puts the traced picture on the screen, over the normal one while it is still coarse.
  show(changed) {
    const f = this.lastFade = this.fade();
    if (changed) { this.capture(); this.captured = true; }
    if (f > 0) { this.present(f); this.presenting = true; }
    else if (this.presenting) { this.presenting = false; this.stage.stale = 3; }
  }
  /// Waits until the graphics card has finished the last work, so frames never pile up.
  busy() {
    const gl = this.renderer.getContext();
    if (this.fence) { if (gl.getSyncParameter(this.fence, gl.SYNC_STATUS) !== gl.SIGNALED) return true; gl.deleteSync(this.fence); this.fence = null; }
    return false;
  }
  time(calls, work) {
    const gl = this.renderer.getContext(), T = this.timer, before = this.pt.samples, q = T && this.queries.length < 8 ? gl.createQuery() : null;
    if (q) gl.beginQuery(T.TIME_ELAPSED_EXT, q);
    work();
    if (q) { gl.endQuery(T.TIME_ELAPSED_EXT); if (this.pt.samples > before) this.queries.push({ q, tiles: (this.pt.samples - before) * this.tiles * this.tiles, n: this.tiles }); else gl.deleteQuery(q); }
    this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
  }
  readTimer() {
    const gl = this.renderer.getContext();
    while (this.queries.length && gl.getQueryParameter(this.queries[0].q, gl.QUERY_RESULT_AVAILABLE)) {
      const { q, tiles, n } = this.queries.shift(), ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; gl.deleteQuery(q);
      // Some Vulkan drivers report a saturated 64-bit duration for an invalid query.
      if (!(ms > 0 && ms < 60000)) continue;
      if (n !== this.tiles || !(tiles > 0) || gl.getParameter(this.timer.GPU_DISJOINT_EXT)) continue;
      const each = ms / tiles; this.tileMs = this.tileMs ? this.tileMs * 0.8 + each * 0.2 : each; this.gpuMs = ms;
    }
  }
  /// Keeps one tile short enough to leave the page responsive.
  retile() {
    if (!this.tileMs) return;
    const sample = this.tileMs * this.tiles * this.tiles, want = Math.min(16, Math.max(1, Math.ceil(Math.sqrt(sample / (BUDGET * 0.6)))));
    if (this.tiles >= 16 && this.tileMs > 150) return this.fail(`Ray tracing is switched off: this graphics card is too slow for it (${this.gpu}).`);
    if (want !== this.tiles && (want > this.tiles || want < this.tiles - 1)) { this.tileMs *= (this.tiles / want) ** 2; this.tiles = want; this.pt.tiles.set(want, want); }
  }

  /// Keeps the normal picture, in linear light, to fade from.
  capture() {
    const s = this.stage, size = this.renderer.getDrawingBufferSize(S);
    if (this.raster.width !== size.x || this.raster.height !== size.y || !this.composer) {
      this.raster.setSize(size.x, size.y); this.output.setSize(size.x, size.y);
      this.composer?.dispose(); this.composer = new EffectComposer(this.renderer, this.output);
      this.composer.setPixelRatio(1); this.composer.setSize(size.x, size.y);
    }
    s.capture(this.raster);
  }
  present(fade) {
    const r = this.renderer, s = this.stage, read = this.composer.readBuffer, u = this.mixer.uniforms;
    u.raster.value = this.raster.texture; u.traced.value = this.pt.target.texture; u.fade.value = fade;
    r.setRenderTarget(read); this.quad.render(r);
    this.drawOverlays();
    // the same bloom and tone mapping as the normal picture
    s.bloom.renderToScreen = false; s.bloom.render(r, null, read);
    s.out.renderToScreen = true; s.out.render(r, null, read);
    r.setRenderTarget(null);
  }
  drawOverlays() {
    const r = this.renderer, auto = r.autoClear; r.autoClear = false; r.clearDepth();
    for (const o of this.found.overlays) {
      const m = o.material, lit = !m.isMeshBasicMaterial && !m.isSpriteMaterial, before = o.onBeforeRender;
      if (lit) o.material = o.userData.plain ||= new THREE.MeshBasicMaterial({ map: m.map, transparent: true, depthWrite: false });
      r.render(o, this.stage.camera);
      o.material = m; o.onBeforeRender = before;
    }
    r.autoClear = auto;
  }

  dispose() {
    this.dead = true; this.presenting = false; cancelAnimationFrame(this.raf); this.worker.terminate();
    this.renderer.domElement.removeEventListener('webglcontextlost', this.lost);
    this.renderer.debug.onShaderError = null;
    if (this.fence) this.renderer.getContext().deleteSync(this.fence);
    for (const {q} of this.queries) this.renderer.getContext().deleteQuery(q);
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
    for (const s of this.states.values()) s.target.dispose();
    try { this.pt._pathTracer.dispose(); } catch { /* the context may be gone */ }
    this.scene.environment?.dispose(); this.raster.dispose(); this.output.dispose(); this.composer?.dispose(); this.quad.dispose(); this.mixer.dispose();
    this.stage.stale = 3; if (this.told) this.stage.say('');
  }
}
const V = new THREE.Vector3(), S = new THREE.Vector2(), M = new THREE.Matrix4();
