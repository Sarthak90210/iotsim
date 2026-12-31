// Camera, light, bench top and image finishing. The light itself is described in light.js; the
// ray-traced view is raytrace.js, loaded the first time it is asked for.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { addBulbs, adoptLeds, environment, getRoom, setRoom, onRoom, WINDOW_IN_ENV, windowIntensity, lampIntensity, lampColor, dayColor, WINDOW, LAMP } from './light.js';

/// The mat has a grid of 120 by 80 cm and a ruled border.
export const MAT_W = 1240, MAT_D = 840;

// Soft shadows: 12 looks at the map on a spiral that every pixel turns by its own angle. The grid of 17 looks
// that three.js takes shows as steps along every edge.
THREE.ShaderChunk.shadowmap_pars_fragment = THREE.ShaderChunk.shadowmap_pars_fragment.replace(/(#if defined\( SHADOWMAP_TYPE_PCF \))[\s\S]*?(#elif defined\( SHADOWMAP_TYPE_PCF_SOFT \))/, `$1
  float spin = 6.2831853 * fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) ); vec2 way = vec2( cos( spin ), sin( spin ) ), spread = shadowRadius / shadowMapSize; shadow = 0.0;
  for ( int i = 0; i < 12; i ++ ) { shadow += texture2DCompare( shadowMap, shadowCoord.xy + spread * sqrt( ( float( i ) + 0.5 ) / 12.0 ) * way, shadowCoord.z ); way = mat2( -0.7373688, 0.6754903, -0.6754903, -0.7373688 ) * way; }
  shadow /= 12.0;
$2`);

/// A canvas cut into `nx` by `ny` textures, each small enough to keep its sharpness everywhere.
function tiles(canvas, nx, ny) {
  const w = canvas.width / nx, h = canvas.height / ny;
  return Array.from({ length: nx * ny }, (_, k) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(canvas, -(k % nx) * w, -Math.floor(k / nx) * h);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 16; return t;
  });
}

/// Repeatable noise, so the bench looks the same every time.
function noise(seed) { let s = seed; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; }

/// The bench's finish: pale and almost seamless, so that parts, shadows and wire colors carry the picture.
const LOOK = {
  wood: [226, 228, 227], dark: '221,223,222', light: '231,233,232', pore: '220,222,221', gap: 'rgba(0,0,0,0)', edge: '#c4c8c7',
  mat: '#eceeed', cloud: ['224,228,228', '246,248,247'], line: '#93a0a5', text: '#7b888f', body: '#c2c8c8', cut: ['#cfd6d7', '#fafbfb'],
};

function desk() {
  // oak planks: long wavering grain lines, darker pores, a joint every 130 mm
  const c = document.createElement('canvas'); c.width = c.height = 2048; const g = c.getContext('2d'), r = noise(11), S = 2048 / 780;
  for (let k = 0; k < 6; k++) {
    const y0 = k * 130 * S, h = 130 * S, shade = 0.99 + r() * 0.02; g.save(); g.beginPath(); g.rect(0, y0, 2048, h); g.clip(); g.fillStyle = `rgb(${LOOK.wood.map(v => Math.min(255, v * shade)).join()})`; g.fillRect(0, y0, 2048, h);
    const ph = r() * 9, cy = y0 + h * (0.2 + r() * 0.6);
    for (let i = 0; i < 90; i++) { const o = (i - 45) * 7.5 * (0.7 + r() * 0.6); g.strokeStyle = `rgba(${r() < 0.5 ? LOOK.dark : LOOK.light},${0.05 + r() * 0.13})`; g.lineWidth = 0.6 + r() * 2.4; g.beginPath(); for (let x = 0; x <= 2048; x += 32) { const bulge = Math.exp(-(((x - 1000 - ph * 60) / 420) ** 2)) * 60 * Math.sign(o) * Math.exp(-Math.abs(o) / 90), y = cy + o + Math.sin(x / 260 + ph + i * 0.02) * 7 + bulge; if (x) g.lineTo(x, y); else g.moveTo(x, y); } g.stroke(); }
    for (let i = 0; i < 1500; i++) { g.fillStyle = `rgba(${LOOK.pore},${0.1 + r() * 0.2})`; g.fillRect(r() * 2048, y0 + r() * h, 6 + r() * 26, 0.7 + r() * 0.7); } g.restore(); g.fillStyle = LOOK.gap; g.fillRect(0, y0, 2048, 2);
  }
  // the drawing covers 780 mm; it is laid in quarters of 390 mm over a table of 3510 by 2730
  const quarters = tiles(c, 2, 2).map(map => new THREE.MeshPhysicalMaterial({ map, roughness: 0.5, clearcoat: 0.25, clearcoatRoughness: 0.42 }));
  const planes = quarters.map(() => []), T = 390;
  for (let i = 0; i < 9; i++) for (let j = 0; j < 7; j++) planes[i % 2 + 2 * (j % 2)].push(new THREE.PlaneGeometry(T, T).rotateX(-Math.PI / 2).translate((i - 4) * T, 0, (j - 3) * T));
  const top = new THREE.Group(); top.position.set(0, -3.05, 60);
  quarters.forEach((m, k) => top.add(new THREE.Mesh(mergeGeometries(planes[k]), m)));
  const edge = new THREE.Mesh(new THREE.BoxGeometry(9 * T, 28, 7 * T), new THREE.MeshPhysicalMaterial({ color: LOOK.edge, roughness: 0.55 })); edge.position.y = -14.25; top.add(edge);
  top.children.forEach(o => { o.receiveShadow = true; o.userData.bench = true; });
  return top;
}

/// A self-healing cutting mat with a real centimetre grid. The grid is one 5 cm square repeated, so it is as
/// sharp close up on a big mat as on a small one; the border with its rulers is drawn once for every side.
function cuttingMat() {
  const m = 20, W = MAT_W - 2 * m, D = MAT_D - 2 * m, r = noise(5), canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const paint = (w, h, s, draw) => { const c = canvas(w * s, h * s), g = c.getContext('2d'); g.scale(s, s); g.fillStyle = LOOK.mat; g.fillRect(0, 0, w, h); draw(g, (x1, y1, x2, y2, width, a) => { g.strokeStyle = LOOK.line; g.globalAlpha = a; g.lineWidth = width; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.globalAlpha = 1; }); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 16; return t; };
  const grain = canvas(512, 512), h = grain.getContext('2d'), im = h.createImageData(512, 512); for (let i = 0; i < 512 * 512; i++) { const v = 108 + r() * 60; im.data.set([v, v, v, 255], i * 4); } h.putImageData(im, 0, 0); h.filter = 'blur(1px)'; h.drawImage(grain, 0, 0);
  const skin = (map, u, v) => { const bump = new THREE.CanvasTexture(grain); bump.wrapS = bump.wrapT = THREE.RepeatWrapping; bump.repeat.set(u, v); bump.anisotropy = 8; return new THREE.MeshPhysicalMaterial({ map, roughness: 0.66, bumpMap: bump, bumpScale: 0.35, sheen: 0.2, sheenRoughness: 0.6 }); };
  const mat = new THREE.Group(), flat = (w, d, x, z, map, u, v) => { const g = new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2).translate(x, 0, z); mat.add(new THREE.Mesh(g, skin(map, u, v))); return g; };
  const grid = paint(50, 50, 20, (g, line) => { for (let i = 1; i < 5; i++) { line(i * 10, 0, i * 10, 50, 0.14, 0.34); line(0, i * 10, 50, i * 10, 0.14, 0.34); } for (const e of [0, 50]) { line(e, 0, e, 50, 0.34, 0.62); line(0, e, 50, e, 0.34, 0.62); } });
  grid.wrapS = grid.wrapT = THREE.RepeatWrapping; const uv = flat(W, D, 0, 0, grid, 1 / 2, 1 / 2).attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * W / 50, uv.getY(i) * D / 50);
  // rulers: millimetre ticks and a number every centimetre. Each is a strip whose lower edge meets the grid.
  const ruler = (length, pad, number, turn) => paint(length + 2 * pad, m, pad ? 3.3 : 5, (g, line) => {
    for (let i = 0; i <= length; i++) line(pad + i, m, pad + i, m - (i % 10 === 0 ? 3.4 : i % 5 === 0 ? 2.4 : 1.5), 0.16, 0.75); line(pad, m, pad + length, m, 0.34, 0.62);
    g.globalAlpha = 0.9; g.fillStyle = LOOK.text; g.font = '500 4.4px "Mona Sans", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    for (let i = 0; i <= length / 10; i++) { const n = number(i); if (n === null) continue; g.save(); g.translate(pad + i * 10, 12.4); g.rotate(turn); g.fillText(n, 0, 0); g.restore(); }
  });
  const strip = (length, turn, x, z, map) => mat.add(new THREE.Mesh(new THREE.PlaneGeometry(length, m).rotateX(-Math.PI / 2).rotateY(turn).translate(x, 0, z), skin(map, length / 100, 0.1))), inner = n => (n > 0 && n < D / 10 ? n : null), R4 = Math.PI / 2;
  strip(MAT_W, 0, 0, -D / 2 - m / 2, ruler(W, m, i => i, 0)); strip(MAT_W, Math.PI, 0, D / 2 + m / 2, ruler(W, m, i => W / 10 - i, Math.PI));
  strip(D, -R4, W / 2 + m / 2, 0, ruler(D, 0, i => inner(D / 10 - i), -R4)); strip(D, R4, -W / 2 - m / 2, 0, ruler(D, 0, inner, R4));
  const shape = new THREE.Shape(), x = MAT_W / 2, y = MAT_D / 2, R = 6; shape.moveTo(-x + R, -y); shape.lineTo(x - R, -y); shape.absarc(x - R, -y + R, R, -Math.PI / 2, 0); shape.lineTo(x, y - R); shape.absarc(x - R, y - R, R, 0, Math.PI / 2); shape.lineTo(-x + R, y); shape.absarc(-x + R, y - R, R, Math.PI / 2, Math.PI); shape.lineTo(-x, -y + R); shape.absarc(-x + R, -y + R, R, Math.PI, Math.PI * 1.5);
  const e = new THREE.ExtrudeGeometry(shape, { depth: 2.4, bevelEnabled: true, bevelSize: 0.3, bevelThickness: 0.3, bevelOffset: -0.3, bevelSegments: 2, curveSegments: 12 }); e.rotateX(-Math.PI / 2); e.translate(0, -2.85, 0);   // a hair closer and, seen from far away, it shows through the print
  mat.add(new THREE.Mesh(e, new THREE.MeshStandardMaterial({ color: LOOK.body, roughness: 0.8 })));
  mat.children.forEach(o => { o.receiveShadow = true; o.userData.bench = true; });
  return mat;
}

/// Draws the scene, with its edges smoothed only here: the effects after it get a plain picture, which costs
/// them a third of the time.
class ScenePass extends Pass {
  constructor(world, camera, samples) { super(); Object.assign(this, { world, camera, needsSwap: false }); this.target = samples ? new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType, samples }) : null; this.quad = new FullScreenQuad(new THREE.MeshBasicMaterial({ toneMapped: false, depthTest: false, depthWrite: false })); }
  setSize(w, h) { this.target?.setSize(w, h); }
  render(renderer, write, read) {
    renderer.setRenderTarget(this.target || read); renderer.render(this.world, this.camera); if (!this.target) return;
    this.quad.material.map = this.target.texture; renderer.setRenderTarget(read); this.quad.render(renderer);
  }
  dispose() { this.target?.dispose(); this.quad.material.dispose(); this.quad.dispose(); }
}

/// Keeps a copy of the picture as it is in linear light, for the ray-traced view to fade from.
class GrabPass extends Pass {
  constructor() { super(); this.needsSwap = false; this.enabled = false; this.target = null; this.quad = new FullScreenQuad(new THREE.MeshBasicMaterial({ toneMapped: false, depthTest: false, depthWrite: false })); }
  render(renderer, write, read) { this.quad.material.map = read.texture; renderer.setRenderTarget(this.target); this.quad.render(renderer); }
  dispose() { this.quad.material.dispose(); this.quad.dispose(); }
}

// Blur a smaller highlight buffer during interaction. The sharp pass keeps
// full detail for small LED dies and the ray-traced presentation.
class MotionBloom extends UnrealBloomPass {
  setSize(w, h) { super.setSize(Math.max(32, Math.ceil(w / 2)), Math.max(32, Math.ceil(h / 2))); }
}

export class Stage {
  constructor(canvas) {
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
    r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap; r.shadowMap.autoUpdate = false;
    r.toneMapping = THREE.NeutralToneMapping; r.toneMappingExposure = 1.09;  // keeps hues true (0.8 deg) and whites crisp at ~930 lux
    const w = this.world = new THREE.Scene(); w.background = new THREE.Color();
    this.pmrem = new THREE.PMREMGenerator(r);
    this.camera = new THREE.PerspectiveCamera(32, 1, 6, 4200); this.camera.position.set(0, 270, 250);
    const c = this.controls = new OrbitControls(this.camera, canvas); c.maxPolarAngle = 1.52; c.minDistance = 28; c.maxDistance = 1900; c.enableDamping = true; c.dampingFactor = 0.13; c.zoomToCursor = true;
    // The window, as two halves so that its shadows are soft, and the desk lamp.
    this.window = [-0.15, 0.15].map(turn => {
      const l = new THREE.DirectionalLight(dayColor); l.position.copy(WINDOW).applyAxisAngle(new THREE.Vector3(0, 1, 0), turn).multiplyScalar(420);
      l.castShadow = true; l.shadow.mapSize.set(2048, 2048); l.shadow.radius = 5; l.shadow.bias = -0.0004; l.shadow.normalBias = 0.35; l.userData.from = l.position.clone(); return l;
    });
    const lamp = this.lamp = new THREE.SpotLight(lampColor, 0, 0, LAMP.angle, LAMP.penumbra, 2); lamp.position.copy(LAMP.position); lamp.target.position.copy(LAMP.target);
    lamp.castShadow = true; lamp.shadow.mapSize.set(2048, 2048); lamp.shadow.radius = 6; lamp.shadow.bias = -0.0003; lamp.shadow.normalBias = 0.35; Object.assign(lamp.shadow.camera, { near: 120, far: 1100 });
    // three.js would spread the lamp's map over its whole cone; `reach` says which part of it matters
    lamp.shadow.updateMatrices = light => {
      const s = light.shadow, c = s.camera, v = this.lampView, n = v.near; c.position.copy(light.position); c.lookAt(v.mid); c.updateMatrixWorld();
      c.projectionMatrix.makePerspective(v.left * n, v.right * n, v.top * n, v.bottom * n, n, v.far); c.projectionMatrixInverse.copy(c.projectionMatrix).invert();
      const m = new THREE.Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse); s._frustum.setFromProjectionMatrix(m); s.matrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(m);
    };
    for (const l of [...this.window, lamp]) { l.userData.room = true; l.shadow.autoUpdate = false; }
    w.add(...this.window, ...this.window.map(l => l.target), lamp, lamp.target, desk(), cuttingMat()); addBulbs(w);
    // a graphics chip that shares the processor's memory draws a lighter picture while things move
    const gl = r.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info'); this.gpu = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    this.shared = /intel|uhd|iris|radeon\(tm\) graphics|vega|adreno|mali|apple|swiftshader|llvmpipe|basic render/i.test(this.gpu) && !/arc\(tm\) [ab]\d/i.test(this.gpu); this.quick = this.shared; this.scale = this.shared ? 0.85 : 1; this.sharp = true;
    this.reduced = window.benchReducedGraphics === true;
    if (this.reduced) this.reduceShadows();
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      this.contextLost = true;
      ++this.rayToken;
      this.wantRays = false;
      // Dispose objects while Three still owns the old context. Disposing
      // their buffers after restoration would use handles from a different GL.
      this.reduceShadows();
      this.releasePasses();
      this.surroundings?.dispose();
      this.surroundings = undefined;
      this.world.environment = null;
      this.pmrem.dispose();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      // Three restores its own state. Recreate our generated textures and
      // render targets without replacing the scene, controls or running CPU.
      this.contextLost = false;
      this.reduced = true;
      this.pmrem = new THREE.PMREMGenerator(r);
      r.shadowMap.enabled = true;
      r.shadowMap.type = THREE.PCFShadowMap;
      r.shadowMap.autoUpdate = false;
      this.compose();
      this.size();
      this.setLight();
      this.say('Graphics restored in reduced memory mode. Your circuit is still open.');
    });
    this.reach(); this.setLight(); onRoom(() => this.setLight());
    this.rt = null; this.wantRays = false; this.rayMessage = ''; this.onRayMessage = null; this.rayToken = 0;
    this.slow = 0; this.shadowSig = 0; this.turn = 0; this.compose();
    new ResizeObserver(() => this.size()).observe(canvas.parentElement); this.size();
  }
  /// The two ways to draw: `fine`, and `fast` for while things move on a graphics chip that needs it.
  reduceShadows() {
    for (const {shadow} of [...this.window, this.lamp]) {
      shadow.map?.dispose();
      shadow.map = null;
      shadow.mapSize.set(1024, 1024);
      shadow.needsUpdate = true;
    }
  }
  releasePasses() {
    for (const k of [this.fine, this.fast]) { k?.passes.forEach(p => p.dispose()); k?.dispose(); }
    this.fine = this.fast = this.ao = this.bloom = this.out = this.grab = null;
  }
  compose() {
    this.releasePasses();
    this.fine = this.chain(this.reduced ? 0 : 4); this.fast = this.quick && !this.reduced ? this.chain(0) : null; Object.assign(this, { ao: this.fine.ao, bloom: this.fine.bloom, out: this.fine.out, grab: this.fine.grab });
  }
  chain(samples) {
    const k = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType })), add = p => { k.addPass(p); return p; };
    add(new ScenePass(this.world, this.camera, samples));
    // The normal/depth prepass redraws every model. Keep contact shading for
    // the settled frame and use the cached directional shadows during motion.
    if (samples) {
      const ao = k.ao = add(new GTAOPass(this.world, this.camera, 8, 8));
      ao.blendIntensity = 0.86;
      ao.updateGtaoMaterial({ radius: 8, distanceExponent: 1.2, thickness: 6, scale: 1.3, samples: 8, distanceFallOff: 1, screenSpaceRadius: false });
      ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 5, rings: 2, samples: 8 });
    }
    k.grab = add(new GrabPass()); const Bloom = samples ? UnrealBloomPass : MotionBloom;
    k.bloom = add(new Bloom(new THREE.Vector2(8, 8), samples ? 0.22 : 0.17, 0.40, 1.75)); k.out = add(new OutputPass());
    if (!samples) add(new FXAAPass());
    return k;
  }
  size() {
    if (this.contextLost) return;
    const p = this.renderer.domElement.parentElement, w = Math.max(1, p.clientWidth), h = Math.max(1, p.clientHeight);
    const dpr = Math.min(devicePixelRatio, this.reduced ? 0.85 : this.shared ? 1.25 : 2);
    // Sliding a panel only changes the projection. Resizing the canvas here
    // would clear the drawing buffer and reallocate the AO targets every frame.
    if (this.dpr !== dpr || this.width !== w || this.height !== h) {
      this.dpr = dpr; this.width = w; this.height = h;
      this.renderer.setPixelRatio(dpr); this.renderer.setSize(w, h, false);
    }
    for (const [k, r] of [[this.fine, dpr], [this.fast, dpr * this.scale]]) if (k) {
      if (k.viewW === w && k.viewH === h && k.ratio === r) continue;
      k.viewW = w; k.viewH = h; k.ratio = r;
      k.setPixelRatio(r); k.setSize(w, h);
      // half-resolution AO is much faster on integrated GPUs and indistinguishable after bilateral blur
      k.ao?.setSize(Math.max(1, Math.ceil(w * r / 2)), Math.max(1, Math.ceil(h * r / 2)));
    }
    // panels over the picture move its middle to the middle of what they leave free
    const { left, right, top, bottom } = this.inset; this.camera.setViewOffset(w, h, (right - left) / 2, (bottom - top) / 2, w, h); this.stale = 3;
  }
  /// Lets every light's shadow map cover this box and where its shadows fall, in steps, so that shadows are as
  /// sharp as they can be. The coarser the map, the further a surface has to be from its own shadow.
  reach(box = new THREE.Box3(new THREE.Vector3(-150, 0, -100), new THREE.Vector3(150, 30, 100))) {
    const step = 40, lo = box.min.clone().divideScalar(step).floor().multiplyScalar(step), hi = box.max.clone().divideScalar(step).ceil().multiplyScalar(step), key = [...lo, ...hi].join(); if (key === this.reached) return; this.reached = key; lo.y = 0;
    const corners = Array.from({ length: 8 }, (_, i) => new THREE.Vector3(i & 1 ? hi.x : lo.x, i & 2 ? hi.y : lo.y, i & 4 ? hi.z : lo.z)), mid = lo.clone().add(hi).multiplyScalar(0.5), far = lo.distanceTo(hi) / 2;
    const cover = (l, fall) => {
      const cam = l.shadow.camera, view = new THREE.Matrix4().lookAt(l.position, mid, cam.up).setPosition(l.position).invert(), b = new THREE.Box3(), all = [...corners, ...corners.filter(c => c.y > 0).map(fall)].map(c => c.clone().applyMatrix4(view));
      if (cam.isPerspectiveCamera) for (const c of all) c.set(c.x / -c.z, c.y / -c.z, c.z); b.setFromPoints(all); return b;
    };
    const size = (l, wide) => { const texel = wide / l.shadow.mapSize.x; l.shadow.radius = Math.min(5, Math.max(1.5, 1.1 / texel)); l.shadow.normalBias = Math.max(0.3, texel * (l.shadow.radius * 0.8 + 1)); };
    for (const l of this.window) {
      l.target.position.copy(mid); l.position.copy(l.userData.from).setLength(far + 200).add(mid); l.updateMatrixWorld(); l.target.updateMatrixWorld();
      const down = mid.clone().sub(l.position).normalize(), b = cover(l, c => c.clone().addScaledVector(down, -c.y / down.y));
      Object.assign(l.shadow.camera, { left: b.min.x - 4, right: b.max.x + 4, bottom: b.min.y - 4, top: b.max.y + 4, near: Math.max(1, -b.max.z - 10), far: -b.min.z + 10 }); l.shadow.camera.updateProjectionMatrix(); size(l, Math.max(b.max.x - b.min.x, b.max.y - b.min.y));
    }
    // the lamp's map looks only at the part of its cone where the parts are
    const lamp = this.lamp, b = cover(lamp, c => c.clone().sub(lamp.position).multiplyScalar(lamp.position.y / Math.max(20, lamp.position.y - c.y)).add(lamp.position)), near = Math.max(20, -b.max.z - 20), edge = Math.tan(lamp.angle);
    this.lampView = { mid, near, far: -b.min.z + 20, left: Math.max(-2 * edge, b.min.x), right: Math.min(2 * edge, b.max.x), bottom: Math.max(-2 * edge, b.min.y), top: Math.min(2 * edge, b.max.y) }; size(lamp, Math.max(this.lampView.right - this.lampView.left, this.lampView.top - this.lampView.bottom) * lamp.position.distanceTo(mid));
    this.shadowSig = 0;
  }
  /// How much of each edge is covered by panels, in pixels.
  inset = { left: 0, right: 0, top: 0, bottom: 0 };
  /// Cheap hash of shadow-casting geometry transforms so orbiting never re-renders shadow maps.
  dirtyShadows() {
    let h = 0x811c9dc5;
    const mix = x => { h = Math.imul(h ^ ((x * 256) | 0), 0x01000193) | 0; };
    const visit = o => {
      if (!o.visible) return;
      if (o.isMesh && o.castShadow) { mix(o.id); mix(o.geometry.attributes.position.version); const e = o.matrixWorld.elements; for (let i = 0; i < 15; i++) if (i % 4 !== 3) mix(e[i]); }
      for (const k of o.children) visit(k);
    };
    visit(this.world);
    if (h !== this.shadowSig) { this.shadowSig = h; this.shade(); }
  }
  /// Asks for new shadows from every light that is on.
  shade() { for (const l of [...this.window, this.lamp]) l.userData.old = l.intensity > 0; }
  /// Draws the shadows that are out of date: one light a frame while a shared graphics chip is busy.
  castShadows(all) {
    const old = [...this.window, this.lamp].filter(l => l.userData.old); if (!old.length) return; this.renderer.shadowMap.needsUpdate = true;
    for (const l of all ? old : [old[this.turn++ % old.length]]) { l.userData.old = false; l.shadow.needsUpdate = true; }
  }
  /// Sets the room's desk lamp and daylight (each 0 to 1) for both views and `luxAt`.
  setRoom(next) { setRoom(next); }
  /// Reads the room's current lamp and daylight state.
  getRoom() { return getRoom(); }
  /// Sets the lights and the surroundings to the room's state.
  setLight() {
    if (this.contextLost) return;
    const room = getRoom(), w = this.world;
    // a little of the window stays in the environment, so that metal reflects it
    for (const l of this.window) l.intensity = windowIntensity() * (1 - WINDOW_IN_ENV) / this.window.length;
    this.lamp.intensity = lampIntensity();
    const map = environment(WINDOW_IN_ENV); this.surroundings = this.pmrem.fromEquirectangular(map, this.surroundings); w.environment = this.surroundings.texture; map.dispose();
    w.background.set('#9a9d9c').multiplyScalar(0.03 + 0.6 * room.daylight + 0.37 * room.lamp);
    this.dim(w); this.shade(); this.stale = 3;
  }
  /// Materials with reflections of their own follow the room's light.
  dim(o) {
    const { daylight, lamp } = getRoom(), level = 0.03 + 0.6 * daylight + 0.37 * lamp;
    o.traverse(k => { for (const m of [k.material].flat()) if (m?.envMap) { m.userData.shine ??= m.envMapIntensity; m.envMapIntensity = m.userData.shine * level; } });
  }

  /// Compiles what `o` needs in the background and shows it as soon as that is done: a new material takes a
  /// graphics driver up to half a second, and the page would stand still for it.
  prepare(o) {
    this.dim(o);
    if (this.contextLost) { o.visible = true; return Promise.resolve(); }
    const r = this.renderer, was = r.getRenderTarget(); o.visible = false; r.setRenderTarget(this.fine.passes[0].target); const used = r.compile(o, this.camera, this.world); r.setRenderTarget(was);
    // once compiled, a program is kept, also when the last part that uses it goes away
    for (const p of r.info.programs) if (!p.kept) { p.kept = true; p.usedTimes++; }
    const ready = () => this.contextLost || [...used].every(m => r.properties.get(m).currentProgram?.isReady() ?? true); if (ready()) { o.visible = true; return Promise.resolve(); }
    return new Promise(done => { const look = () => { if (!o.parent) { done(); return; } if (ready()) { o.visible = true; this.stale = 3; done(); } else setTimeout(look, 25); }; setTimeout(look, 25); });
  }

  get rayTracing() { return this.wantRays; }
  /// Samples per pixel traced so far in the picture on screen.
  get raySamples() { return this.rt?.samples ?? 0; }
  /// Turns the ray-traced view on or off. If it cannot run, `rayMessage` says why and
  /// `onRayMessage` is called with the same words. Resolves to whether it is on.
  async setRayTracing(on) {
    const token = ++this.rayToken;
    this.wantRays = !!on;
    if (!on) { this.rt?.dispose(); this.rt = null; this.say(''); return false; }
    if (this.rt) return true;
    if (this.contextLost) { this.wantRays = false; this.say('Ray tracing is unavailable while graphics are recovering.'); return false; }
    this.say('');
    let reason = '';
    try {
      const { RayTracer } = await import('./raytrace.js');
      if (!this.wantRays || token !== this.rayToken || this.contextLost) {
        if (this.contextLost && token === this.rayToken) { this.wantRays = false; this.say('Ray tracing is unavailable while graphics are recovering.'); }
        return false;
      }
      if (!this.rt) this.rt = new RayTracer(this, m => { this.rt = null; this.wantRays = false; this.say(m); });
    } catch (e) {
      if (!this.wantRays || token !== this.rayToken) return false;
      if (/^Ray tracing (needs|is not supported)/.test(e?.message || '')) reason = e.message;
      else { this.wantRays = false; this.say(e.message); return false; }
    }
    if (!this.rt && reason) {
      try {
        const { CpuRayTracer } = await import('./cpu-trace.js');
        if (!this.wantRays || token !== this.rayToken || this.contextLost) {
          if (this.contextLost && token === this.rayToken) { this.wantRays = false; this.say('Ray tracing is unavailable while graphics are recovering.'); }
          return false;
        }
        this.rt = new CpuRayTracer(this, reason, m => { this.rt = null; this.wantRays = false; this.say(m); });
      } catch (e) {
        if (token === this.rayToken) { this.wantRays = false; this.say(e.message || reason); }
      }
    }
    return this.wantRays;
  }
  say(message) { this.rayMessage = message; if (message) console.warn(message); this.onRayMessage?.(message); }
  /// Draws the normal picture and leaves a linear copy of it in `target`.
  capture(target) { this.grab.target = target; this.grab.enabled = true; this.fine.render(); this.grab.enabled = false; }

  /// Draws one frame. `moving` says it is one of many in a row, which a shared graphics chip draws faster.
  draw(ms, moving = false) {
    if (this.contextLost) return;
    // while the ray-traced picture is up and nothing has changed, it stays
    if (this.rt) { this.rt.check(moving); if (this.rt.presenting) return; } else adoptLeds(this.world);
    this.sharp = !(moving && this.fast); this.dirtyShadows(); this.castShadows(this.sharp);
    (this.sharp ? this.fine : this.fast).render();
    this.slow = moving && ms > 26 && ms < 400 ? this.slow + 1 : Math.max(0, this.slow - 2);
    if (this.reduced || this.slow <= 10) return;
    this.slow = 0;
    if (!this.quick) {
      this.quick = true;
      this.fast = this.chain(0);
      this.size();
    } else if (this.scale > 0.6) {
      this.scale = Math.max(0.6, this.scale - 0.125);
      this.size();
    }
  }
}
