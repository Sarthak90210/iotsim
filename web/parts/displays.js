// Things that show something: OLED, character LCD, addressable LED ring.
import * as THREE from 'three';
import { M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, tube, ink, print, pcb, tracks, route, header, joint, smd, pinRow, seat, roundRect, drill, live } from './kit.js';
import { real } from './models.js';

const R = Math.PI / 2;
const flat = o => { o.rotation.x = -R; o.castShadow = false; return o; };              // a plane laid face up
/// A plated ring lying on a board, face up, or face down with `down`.
const annulus = (r0, r1, m, x, y, z, down) => { const o = flat(mesh(new THREE.RingGeometry(r0, r1, 48), m, x, y, z)); if (down) o.rotation.x = R; return o; };
const dot = (c, x, z, r, color) => { c.fillStyle = color; c.beginPath(); c.arc(x, z, r, 0, 7); c.fill(); };
/// A canvas that becomes a screen's picture.
const screenCanvas = (w, h) => { const cv = document.createElement('canvas'); cv.width = w; cv.height = h; const c = cv.getContext('2d'), tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 16; return [c, tex]; };
/// A repeatable random number generator for deterministic board layouts.
const rng = seed => { let s = seed; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; };

/// Replaces an extruded PCB's sharp geometry with a subtly chamfered copy (`b` mm bevel).
/// Groups triangles by vertical normal: 0 = top mask, 1 = edge/chamfer, 2 = bottom mask.
function bevelBoard(board, shape, { w, d, t = 1.6, b = 0.08, seg = 2, curve = 12, holes = [], pads = [] }) {
  for (const [x, z, hr] of [...holes, ...pads]) drill(shape, x, z, hr);
  const raw = new THREE.ExtrudeGeometry(shape, { depth: t - 2 * b, bevelEnabled: true, bevelSize: b, bevelThickness: b, bevelOffset: -b, bevelSegments: seg, curveSegments: curve });
  raw.rotateX(-R); raw.translate(0, b, 0);
  const g = raw.index ? raw.toNonIndexed() : raw;
  g.computeVertexNormals();
  const pos = g.attributes.position, norm = g.attributes.normal, uv = g.attributes.uv;
  const buckets = [[], [], []];
  for (let i = 0; i < pos.count; i += 3) {
    const ny = (norm.getY(i) + norm.getY(i + 1) + norm.getY(i + 2)) / 3;
    const k = ny > 0.7 ? 0 : ny < -0.7 ? 2 : 1;
    for (let j = 0; j < 3; j++) { const v = i + j; uv.setXY(v, pos.getX(v) / w + 0.5, -pos.getZ(v) / d + 0.5); buckets[k].push(v); }
  }
  const order = [...buckets[0], ...buckets[1], ...buckets[2]];
  const out = new THREE.BufferGeometry();
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) {
    const src = g.attributes[name].array, arr = new Float32Array(order.length * size);
    for (let i = 0; i < order.length; i++) for (let c = 0; c < size; c++) arr[i * size + c] = src[order[i] * size + c];
    out.setAttribute(name, new THREE.BufferAttribute(arr, size));
  }
  out.addGroup(0, buckets[0].length, 0);
  out.addGroup(buckets[0].length, buckets[1].length, 1);
  out.addGroup(buckets[0].length + buckets[1].length, buckets[2].length, 2);
  board.geometry.dispose();
  board.geometry = out;
  return board;
}

/// Gives a `pcb` board glossy mask finish, optional chamfered bevel, copper relief bump maps, edge tint and its own underside print.
/// `draw` paints the bottom as seen from below (turned over left to right, so its x is the part's -x).
function finishBoard(board, { w, d, color, scale, draw, pads = [], edge = null, rough = 0.24, coat = 0.92, coatRough = 0.11, bump = null, topBump = null, bumpScale = 0.08, bevel = null }) {
  if (bevel) {
    bevelBoard(board, bevel.shape, { w, d, t: bevel.t ?? 1.6, b: bevel.b ?? 0.08, seg: bevel.seg ?? 2, curve: bevel.curve ?? 12, holes: bevel.holes ?? [], pads: bevel.pads ?? [] });
  } else {
    const geo = board.geometry, [caps, sides] = geo.groups, half = caps.count / 2;
    geo.clearGroups(); geo.addGroup(0, half, 2); geo.addGroup(half, half, 0); geo.addGroup(sides.start, sides.count, 1);
  }
  Object.assign(board.material[0], { roughness: rough, clearcoat: coat, clearcoatRoughness: coatRough });
  if (topBump) { board.material[0].bumpMap = topBump; board.material[0].bumpScale = bumpScale; }
  if (edge) board.material[1] = mat(edge, 0.72);
  const map = print(w, d, scale, c => {
    c.fillStyle = color; c.fillRect(0, 0, w, d); c.translate(w / 2, d / 2); c.scale(-1, 1);
    draw(c);
    for (const [x, z, , ring] of pads) dot(c, -x, z, ring || 0.95, '#dfd7b2');
  });
  const extra = { map, clearcoat: coat, clearcoatRoughness: coatRough };
  if (bump) { extra.bumpMap = bump; extra.bumpScale = bumpScale; }
  board.material.push(mat('#ffffff', rough, 0, extra));
  return board;
}
/// Builds a linear greyscale bump map matching `draw`'s coordinate space (centred, optionally mirrored on x).
const relief = (w, d, scale, draw, mirror = false) => print(w, d, scale, c => {
  c.fillStyle = '#505050'; c.fillRect(0, 0, w, d); c.translate(w / 2, d / 2); if (mirror) c.scale(-1, 1);
  c.filter = 'blur(0.4px)'; draw(c); c.filter = 'none';
}, false);
/// A printed footprint: two tinned pads, silkscreen outline and optional name.
const footprint = (c, x, z, name, { w = 2.6, h = 1.3, ly = -1.4, size = 1.1, turned = 0, box = true } = {}) => {
  c.fillStyle = '#dfd7b2'; c.fillRect(x - w / 2, z - h / 2, w * 0.33, h); c.fillRect(x + w * 0.17, z - h / 2, w * 0.33, h);
  if (box) { c.strokeStyle = '#eef1ed'; c.lineWidth = 0.13; c.strokeRect(x - w / 2 - 0.25, z - h / 2 - 0.25, w + 0.5, h + 0.5); }
  if (name) ink(c, name, x, z + ly, size, { turn: turned });
};
/// Small mask-covered vias along a line or scattered in a box.
const viaDot = (c, x, z, rim, r = 0.32) => { dot(c, x, z, r, rim); dot(c, x, z, r * 0.44, '#07140d'); };
const vias = (c, n, seed, x0, z0, x1, z1, rim, r = 0.32) => {
  const next = rng(seed);
  for (let i = 0; i < n; i++) viaDot(c, x0 + next() * (x1 - x0), z0 + next() * (z1 - z0), rim, r);
};
/// Parallel 45-degree-offset traces between two points, mimicking routed buses.
function bus(c, color, width, a, b, count, pitch, bias = 0.5) {
  const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz) || 1, nx = -dz / len, nz = dx / len;
  const lines = Array.from({ length: count }, (_, i) => {
    const o = (i - (count - 1) / 2) * pitch;
    return route([a[0] + nx * o, a[1] + nz * o], [b[0] + nx * o, b[1] + nz * o], bias);
  });
  tracks(c, color, width, lines);
}

/// Caps how bright a surface's reflections can get, so glass mirrors the room without flaring into the bloom.
/// What the surface emits itself is left alone.
const tame = (m, cap) => { m.onBeforeCompile = s => { s.fragmentShader = s.fragmentShader.replace('#include <opaque_fragment>', `outgoingLight = min( outgoingLight - totalEmissiveRadiance, vec3( ${cap.toFixed(3)} ) ) + totalEmissiveRadiance;\n#include <opaque_fragment>`); }; m.customProgramCacheKey = () => 'tame' + cap; return m; };

/// A dim room with a soft window and a lamp, for dark glass to mirror.
function gloom() {
  const env = print(256, 128, 1, c => {
    const f = c.createLinearGradient(0, 0, 0, 128); f.addColorStop(0, '#5d6470'); f.addColorStop(0.4, '#1d2026'); f.addColorStop(1, '#050506'); c.fillStyle = f; c.fillRect(0, 0, 256, 128);
    c.filter = 'blur(5px)'; c.fillStyle = '#e6ecf6'; c.fillRect(22, 6, 48, 40); c.fillStyle = '#aab4c6'; c.fillRect(150, 18, 46, 34); c.fillStyle = '#6d7480'; c.fillRect(96, 30, 16, 40);
  });
  env.mapping = THREE.EquirectangularReflectionMapping;
  return env;
}
/// High-contrast workshop lighting map for polished metal, shiny epoxy and HASL rings.
function studioEnv(mode = 'metal') {
  const env = print(256, 128, 1, c => {
    const f = c.createLinearGradient(0, 0, 0, 128);
    if (mode === 'bright') {
      f.addColorStop(0, '#ffffff'); f.addColorStop(0.48, '#d4d9de'); f.addColorStop(0.55, '#8a8e92'); f.addColorStop(1, '#c8cdd2');
    } else if (mode === 'epoxy') {
      f.addColorStop(0, '#eef2f6'); f.addColorStop(0.32, '#8b9096'); f.addColorStop(0.49, '#191a1e'); f.addColorStop(0.58, '#4a453b'); f.addColorStop(1, '#1e1c18');
    } else {
      // warm mid-tone workshop so flat brass hex flats and solder fillets stay bright metallic, never pitch-black
      f.addColorStop(0, '#f4f6f8'); f.addColorStop(0.35, '#c4beb2'); f.addColorStop(0.5, '#6a6358'); f.addColorStop(0.65, '#8f877a'); f.addColorStop(1, '#585249');
    }
    c.fillStyle = f; c.fillRect(0, 0, 256, 128);
    const bars = mode === 'bright'
      ? [[14, 46, '#ffffff', 12, 86], [108, 38, '#f0f4fa', 16, 78], [186, 44, '#ffffff', 10, 82]]
      : mode === 'epoxy'
      ? [[16, 26, '#e8eef5', 34, 48], [66, 24, '#0c0d10', 30, 88], [116, 22, '#fff7e8', 36, 44], [162, 26, '#101114', 32, 88], [212, 20, '#dde6f2', 36, 42]]
      : [[8, 22, '#ffffff', 10, 104], [46, 20, '#5a5348', 0, 128], [82, 16, '#fff8ea', 12, 100], [118, 26, '#645c50', 0, 128], [158, 24, '#ffffff', 10, 104], [198, 22, '#5c554b', 0, 128], [232, 16, '#f0f4fa', 14, 96]];
    for (const [x, w, col, y0, h] of bars) { c.filter = mode === 'epoxy' ? 'blur(6px)' : mode === 'bright' ? 'blur(4px)' : 'blur(3.5px)'; c.fillStyle = col; c.fillRect(x, y0, w, h); }
    if (mode === 'epoxy') { c.filter = 'blur(8px)'; c.fillStyle = '#202226'; c.fillRect(0, 0, 256, 24); }
    c.filter = 'none';
  });
  env.mapping = THREE.EquirectangularReflectionMapping;
  return env;
}

export function oled(g) {
  const names = [['GND', 'ground'], ['V+', '3.3 V'], ['SCL', 'I2C clock'], ['SDA', 'I2C data']], y = 3, top = y + 1.2, corners = [[-11.45, -11.3], [11.45, -11.3], [-11.45, 11.3], [11.45, 11.3]];
  // hollow nylon stand-offs kept slightly slimmer so the large white-silver mounting rings frame them cleanly
  for (const [x, z] of corners) g.add(lathe([[1.25, 0], [1.72, 0], [1.78, 0.14], [1.78, y], [1.25, y], [1.25, 0]], M.nylon, x, 0, z, 28));
  // board outline with the bottom notch for the flex cable (shape y is -z) and tight corners matching the photo
  const notched = new THREE.Shape(), bottom = -13.5, cr = 0.25;
  notched.moveTo(-4.6, bottom); notched.lineTo(-4.6, -11.2); notched.quadraticCurveTo(-4.6, -10.6, -4, -10.6); notched.lineTo(4.2, -10.6); notched.quadraticCurveTo(4.8, -10.6, 4.8, -11.2); notched.lineTo(4.8, bottom);
  notched.lineTo(13.65 - cr, bottom); notched.absarc(13.65 - cr, bottom + cr, cr, -R, 0);
  notched.absarc(13.65 - cr, 13.5 - cr, cr, 0, R);
  notched.absarc(-13.65 + cr, 13.5 - cr, cr, R, Math.PI);
  notched.absarc(-13.65 + cr, bottom + cr, cr, Math.PI, Math.PI * 1.5); notched.closePath();

  const BLUE = '#044870', POUR = '#085983', TRACK = '#187aa8', pads = seat(4, -12), W = 27.3, D = 27;
  const topLines = c => {
    c.fillStyle = POUR; c.fillRect(-13.1, -13.1, 26.2, 4.4); c.fillRect(-13.1, 8.6, 8.2, 4.4); c.fillRect(5.1, 8.6, 8.0, 4.4);
    tracks(c, BLUE, 0.26, [[[-9, -13], [-9, -8.5]], [[9, -13], [9, -8.5]], [[-8.6, 8.8], [-5, 12.6]], [[8.6, 8.8], [5, 12.6]]]);
    tracks(c, TRACK, 0.34, [
      [[-3.81, -12], [-5.2, -10.6], [-6.8, -10.6], [-7.7, -9.7], [-7.7, -8.4]],
      [[-1.27, -12], [-2.5, -10.8], [-2.5, -8.4]],
      [[1.27, -12], [2.5, -10.8], [2.5, -8.4]],
      [[3.81, -12], [5.4, -10.6], [6.8, -10.6], [7.8, -9.6], [7.8, -8.4]],
      [[-7.8, -12.9], [-6.5, -11.6], [-6.5, -9.8]],
      [[5.6, -9.2], [7.6, -11.8], [8.8, -11.8]],
      ...Array.from({ length: 5 }, (_, i) => route([-12.8, -6 + i * 0.72], [-10.2, 9 + i * 0.72], 0.4)),
      ...Array.from({ length: 4 }, (_, i) => route([12.8 - i * 0.55, -6], [9.2 - i * 0.55, 12.4], 0.55)),
    ]);
    vias(c, 16, 7, -9, 9.5, -5.2, 12.6, TRACK, 0.28); vias(c, 12, 9, 6.2, 9.5, 9.2, 12.6, TRACK, 0.28);
  };
  const backLines = c => {
    // copper pour islands with dark mask clearance gaps
    c.fillStyle = POUR; c.fillRect(-13.1, -13.1, 26.2, 26.2);
    c.fillStyle = BLUE; c.fillRect(-5.6, -13.2, 11.2, 2.8); c.fillRect(-4.8, 8.6, 9.6, 4.7); c.fillRect(-3.6, -6.4, 4.4, 3.8);
    // dense fan from the 24 FPC fingers up to the controller components, header and address jumpers
    const fpc = [];
    for (let i = 0; i < 22; i++) {
      const fx = -4.0 + i * 0.38, spread = (i - 10.5) * 0.75;
      fpc.push([[fx, 9.1], [fx, 7.6], [fx + spread * 0.45, 5.8 - Math.abs(i - 10.5) * 0.16], [Math.max(-9.8, Math.min(9.8, spread * 1.15)), -1.5 + (i % 3) * 1.2]]);
    }
    tracks(c, TRACK, 0.18, fpc);
    tracks(c, TRACK, 0.3, [
      ...names.map((_, i) => route([(1.5 - i) * 2.54, -12], [(1.5 - i) * 1.6, -5.1], 0.45)),
      route([-8, -6], [-8, 3.5], 0.5), route([-8, 0], [-4.8, 3.2], 0.5), route([-8, 0], [-3, 5.2], 0.5),
      route([8, -6], [8, 3], 0.5), route([8, 0], [4.8, 3.2], 0.5), route([3.5, -6], [1.2, -4.5], 0.5),
      route([-3, 5.2], [3, 5.2], 0.5), [[-9.6, -7.8], [-9.6, 7.8]], [[9.6, -7.8], [9.6, 7.8]],
      ...[-1, 1].map(s => route([s * 10.4, -7.5], [s * 7.2, -10.8], 0.5)),
    ]);
    vias(c, 38, 3, -9.2, -8.2, 9.2, 8.0, TRACK, 0.3);
  };
  const topBump = relief(W, D, 40, c => { topLines(c); c.fillStyle = '#cfcfcf'; for (const [x, z] of pads) dot(c, x, z, 0.92, '#cfcfcf'); });
  const backBump = relief(W, D, 40, c => { backLines(c); c.fillStyle = '#cfcfcf'; for (const [x, z] of pads) dot(c, -x, z, 0.92, '#cfcfcf'); }, true);

  const board = pcb({ w: W, d: D, t: 1.2, y, shape: notched.clone(), color: BLUE, scale: 40, holes: corners.map(([x, z]) => [x, z, 1.22]), pads, draw: c => {
    topLines(c);
    // crisp white-silver mounting ring pads painted right into the board face so they meet the edge cleanly
    for (const [x, z] of corners) dot(c, x, z, 2.26, '#f1f4f6');
    // square pin-1 GND pad with crisp silkscreen border matching the photo
    c.fillStyle = '#eceff0'; c.fillRect(-3.81 - 0.92, -12 - 0.92, 1.84, 1.84); dot(c, -3.81, -12, 0.5, '#07140d');
    c.strokeStyle = '#eef2f5'; c.lineWidth = 0.14; c.strokeRect(-3.81 - 1.08, -12 - 1.08, 2.16, 2.16);
    ['GND', 'VCC', 'SCL', 'SDA'].forEach((t, i) => ink(c, t, (i - 1.5) * 2.54, -10.32, 1.12, { weight: 700, color: '#f3f6f7' }));
  } });
  // the back: regulator, passives, address select and soldered FPC fingers
  g.add(finishBoard(board, { w: W, d: D, color: BLUE, scale: 40, edge: '#24414f', rough: 0.25, coat: 0.92, coatRough: 0.12, topBump, bump: backBump, bumpScale: 0.06, bevel: { shape: notched, t: 1.2, b: 0.08, holes: corners.map(([x, z]) => [x, z, 1.22]), pads }, pads: [...pads, ...corners.map(([x, z]) => [x, z, 0, 0.1])], draw: c => {
    backLines(c);
    for (const [x, z] of corners) dot(c, -x, z, 2.26, '#f1f4f6');
    // square pin-1 GND pad (mirrored on underside)
    c.fillStyle = '#eceff0'; c.fillRect(3.81 - 0.92, -12 - 0.92, 1.84, 1.84); dot(c, 3.81, -12, 0.5, '#07140d');
    ['SDA', 'SCL', 'VCC', 'GND'].forEach((t, i) => ink(c, t, (i - 1.5) * 2.54, -9.7, 1.1, { weight: 700, color: '#f3f6f7' }));
    ink(c, 'IIC ADDRESS SELECT', 0, 3.1, 1.02);
    footprint(c, -3, 5.2, '0x78', { ly: 1.8 }); footprint(c, 3, 5.2, '0x7A', { ly: 1.8 });
    ink(c, '0.96" OLED  SSD1306', 0, 8.15, 0.98, { weight: 700 });
    for (const [x, z, t] of [[-8, -6, 'C1'], [-8, -3, 'C2'], [-8, 0, 'R1'], [8, -6, 'C3'], [8, -3, 'R2'], [8, 0, 'R3'], [3.5, -6, 'C4']]) footprint(c, x, z, t, { ly: 1.45, size: 0.88 });
    ink(c, 'U2', -1.5, -2.4, 0.98);
    // soldered FPC fingers along the notch
    c.strokeStyle = '#eef2f5'; c.lineWidth = 0.1; c.strokeRect(-4.35, 8.85, 8.7, 1.65);
    for (let i = 0; i < 24; i++) {
      c.fillStyle = '#d8d0ae'; c.fillRect(-4.18 + i * 0.355, 9.0, 0.2, 1.35);
      c.fillStyle = '#b4b9bd'; c.fillRect(-4.18 + i * 0.355, 9.4, 0.2, 0.6);
    }
  } }));
  const back = new THREE.Group(); back.position.y = y; back.rotation.z = Math.PI;
  back.add(smd.sot23(-1.5, 0, -4.5, 0, '662K'), smd.chip(-3, 0, 5.2, 0, 'r', [1.6, 0.8], '0'));
  for (const [x, z, k] of [[-8, -6, 'c'], [-8, -3, 'c'], [-8, 0, 'r'], [8, -6, 'c'], [8, -3, 'r'], [8, 0, 'r'], [3.5, -6, 'c']]) back.add(smd.chip(x, 0, z, 0, k, [1.6, 0.8], k === 'r' ? '472' : ''));
  g.add(back);
  // larger, brighter HASL white-silver mounting rings matching the photo (flush inside board edges)
  const ringMat = mat('#f3f5f7', 0.2, 0.32, { envMap: studioEnv('bright'), envMapIntensity: 0.95, clearcoat: 0.55, clearcoatRoughness: 0.2 });
  for (const [x, z] of corners) g.add(annulus(1.22, 2.18, ringMat, x, top + 0.02, z), annulus(1.22, 2.18, ringMat, x, y - 0.02, z, true));
  // two glass sheets: the lower one carries the driver on a ledge, the upper one covers the pixels with a tinted polariser border
  const sheen = print(267, 149, 2, c => {
    const f = c.createLinearGradient(0, 0, 267, 149); f.addColorStop(0, '#181c23'); f.addColorStop(0.5, '#090b0f'); f.addColorStop(1, '#040507');
    c.fillStyle = f; c.fillRect(0, 0, 267, 149);
    // faint lighter silver-edge bevel lines and subtle tinted active-area recess matching oled.png
    c.fillStyle = '#1b1f27'; c.fillRect(24, 19, 219, 111);
    c.strokeStyle = '#5a6370'; c.lineWidth = 1.4; c.strokeRect(1.5, 1.5, 264, 146);
  });
  const room = gloom(), shine = { clearcoat: 1, clearcoatRoughness: 0.03, envMap: room, envMapIntensity: 1.1 }, glass = tame(mat('#ffffff', 0.06, 0, { ...shine, map: sheen }), 0.12), lower = tame(mat('#0a0d12', 0.09, 0, shine), 0.11);
  g.add(rbox(26.7, 0.75, 17.3, 0.12, lower, 0, top + 0.5, -0.75), rbox(26.7, 0.75, 14.9, 0.12, glass, 0, top + 1.25, -1.95));
  g.add(box(22.6, 0.02, 0.16, mat('#454c55', 0.3, 0.8), 0, top + 0.89, 6.6), flat(mesh(new THREE.RingGeometry(0.22, 0.34, 20), mat('#8d949c', 0.3, 0.8), -11.6, top + 0.885, 6.7)));
  // higher-resolution OLED canvas (10x10 per pixel) so thin dark gaps stay razor-sharp up close
  const [c, tex] = screenCanvas(1280, 640); c.fillStyle = '#000'; c.fillRect(0, 0, 1280, 640);
  const screen = live(flat(mesh(new THREE.PlaneGeometry(21.74, 10.86), tame(new THREE.MeshPhysicalMaterial({ color: '#1b1f27', roughness: 0.06, specularIntensity: 0.65, envMap: room, envMapIntensity: 1.25, emissive: '#ffffff', emissiveMap: tex, emissiveIntensity: 1.38 }), 0.12), 0, top + 1.64, -1.8))); g.add(screen);
  // black tape over the bonding ledge, then the flex cable folding down through the notch
  const film = mat('#0b0b0d', 0.38, 0.1), amber = mat('#c98418', 0.45, 0.25);
  g.add(slab([[-6.1, 5.9], [6.4, 5.9], [6.4, 9], [5.6, 9.4], [-5.3, 9.4], [-6.1, 9]], 0.18, film, 0, top + 0.88, 0));
  const fold = (x0, w, m, lift) => {
    const side = new THREE.Shape(), path = [[9, top + 1.04], [10, top + 0.98], [10.8, top + 0.7], [11.35, top + 0.25], [11.7, top - 0.45], [11.8, y - 1.2]];
    path.forEach(([z, h], i) => i ? side.lineTo(z, h + lift) : side.moveTo(z, h + lift)); for (let i = path.length - 1; i >= 0; i--) side.lineTo(path[i][0] - 0.14, path[i][1] + lift - 0.1);
    const geo = new THREE.ExtrudeGeometry(side, { depth: w, bevelEnabled: false }); geo.rotateY(-R); geo.translate(x0 + w, 0, 0); return mesh(geo, m);
  };
  g.add(fold(-4.4, 9, amber, 0), fold(-3.6, 7.4, film, 0.04), box(7.4, 0.02, 0.9, mat('#6d4a1c', 0.4, 0.5), 0.1, top + 1.07, 9.35));
  const pins = pinRow(g, names, -12, top);
  let version;
  return {
    pins, hull: [[27.3, 6, 27, 0, 3, 0], [11, 8, 3, 0, 8, -12]],
    update(s) {
      if (s.v === version) return; version = s.v; c.fillStyle = '#000'; c.fillRect(0, 0, 1280, 640);
      if (s.px) {
        const raw = atob(s.px); c.fillStyle = '#ddf2ff';
        for (let py = 0; py < 64; py++) for (let px = 0; px < 128; px++) {
          if (raw.charCodeAt((py >> 3) * 128 + px) >> (py & 7) & 1) c.fillRect(px * 10 + 1.0, py * 10 + 1.0, 8.0, 8.0);
        }
      }
      tex.needsUpdate = true;
    },
  };
}

// 5 x 7 character shapes of the HD44780 ROM, one string of column bytes per character from space on
const GLYPHS = '0000000000 00005f0000 0007000700 147f147f14 242a7f2a12 2313086462 3649552250 0005030000 001c224100 0041221c00 14083e0814 08083e0808 0050300000 0808080808 0060600000 2010080402 3e5149453e 00427f4000 4261514946 2141454b31 1814127f10 2745454539 3c4a494930 0171090503 3649494936 064949291e 0036360000 0056360000 0814224100 1414141414 0041221408 0201510906 324979413e 7e1111117e 7f49494936 3e41414122 7f4141221c 7f49494941 7f09090901 3e4149497a 7f0808087f 00417f4100 2040413f01 7f08142241 7f40404040 7f020c027f 7f0408107f 3e4141413e 7f09090906 3e4151215e 7f09192946 4649494931 01017f0101 3f4040403f 1f2040201f 3f4038403f 6314081463 0708700807 6151494543 007f414100 15167c1615 0041417f00 0402010204 4040404040 0001020400 2054545478 7f48444438 3844444420 384444487f 3854545418 087e090102 0c5252523e 7f08040478 00447d4000 2040443d00 7f10284400 00417f4000 7c04180478 7c08040478 3844444438 7c14141408 081414187c 7c08040408 4854545420 043f444020 3c4040207c 1c2040201c 3c4030403c 4428102844 0c5050503c 4464544c44 0008364100 00007f0000 0041360800 08082a1c08 081c2a0808'.split(' ').map(h => h.match(/../g).map(x => parseInt(x, 16)));
/// Slightly chamfered hex outline so vertical corners catch machined specular highlights.
function chamferHex(r, cut = 0.24) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3;
    pts.push([r * Math.cos(a - cut * 0.42), r * Math.sin(a - cut * 0.42)], [r * Math.cos(a + cut * 0.42), r * Math.sin(a + cut * 0.42)]);
  }
  return pts;
}
/// Machined hollow brass stand-off material with crisp high-contrast reflections.
function machinedBrass(env) {
  const brush = print(64, 128, 1, c => {
    const next = rng(19);
    c.fillStyle = '#303030'; c.fillRect(0, 0, 64, 128);
    for (let y = 0; y < 128; y++) { const v = Math.round(36 + next() * 24); c.fillStyle = `rgb(${v},${v},${v})`; c.fillRect(0, y, 64, 1); }
  }, false);
  brush.wrapS = brush.wrapT = THREE.RepeatWrapping;
  return mat('#e6c46d', 0.28, 1, { envMap: env, envMapIntensity: 1.35, roughnessMap: brush });
}
/// Sculpted chamfered hex brass stand-off with a hollow female-threaded bore at y = 0.
function standoff(y, metal, holeMat) {
  const g = new THREE.Group();
  const hex = new THREE.Shape(chamferHex(2.85, 0.28).map(([x, z]) => new THREE.Vector2(x, -z)));
  drill(hex, 0, 0, 1.48);
  g.add(slab(hex, y, metal, 0, 0, 0, 0.28, 4));
  // turned chamfered lip and recessed threaded bore visible from the underside
  const bore = [[1.48, 0.02], [1.26, 0.22], [1.26, 0.7], [1.14, 0.9], [1.26, 1.15], [1.14, 1.38], [1.26, 1.62], [1.14, 1.85], [1.26, 2.08], [1.14, 2.3], [1.26, 2.5], [0, 2.55]];
  g.add(lathe(bore, holeMat, 0, 0, 0, 24), lathe([[1.7, 0], [1.48, 0], [1.26, 0.24], [1.48, 0.24]], metal, 0, 0, 0, 24));
  // tiny machined collar groove near the top end where the body meets the board
  g.add(lathe([[2.42, y - 0.55], [2.42, y - 0.02], [2.0, y - 0.02]], metal, 0, 0, 0, 24));
  return g;
}

export function lcd(g) {
  const names = [['GND', 'ground'], ['V+', '5 V'], ['SDA', 'I2C data'], ['SCL', 'I2C clock']], y = 10, top = y + 1.6, face = top + 7, corners = [[-37.5, -15.5], [37.5, -15.5], [-37.5, 15.5], [37.5, 15.5]];
  const env = studioEnv('metal'), epoxyEnv = studioEnv('epoxy'), metal = machinedBrass(env), threadMat = mat('#3a2e16', 0.45, 0.85, { envMap: env, envMapIntensity: 0.9 });
  const steel = mat('#d6dade', 0.22, 1, { envMap: env, envMapIntensity: 1.2 }), solderMat = mat('#d9dde0', 0.22, 1, { envMap: env, envMapIntensity: 1.2 }), pin = i => -32 + i * 2.54;
  for (const [x, z] of corners) {
    g.add(standoff(y, metal, threadMat).translateX(x).translateZ(z));
    // keep mounting pad rings strictly inside the 80 x 36 mm board edges so corners never overhang
    g.add(annulus(1.6, 2.48, M.gold, x, top + 0.03, z), annulus(1.6, 2.48, M.gold, x, y - 0.03, z, true));
    g.add(cyl(2.36, 0.46, steel, x, top + 0.26, z, 2.36, 28), lathe([[2.36, 0], [2.08, 0.66], [1.28, 1.08], [0, 1.16]], steel, x, top + 0.46, z, 28));
    g.add(box(2.15, 0.06, 0.46, M.hole, x, top + 1.59, z), box(0.46, 0.06, 2.15, M.hole, x, top + 1.59, z));
  }

  const GREEN = '#177939', POUR = '#208c45', TRACK = '#34af5c', pads = Array.from({ length: 16 }, (_, i) => [pin(i), -15.5, 0.52, 1.02]), holes = corners.map(([x, z]) => [x, z, 1.6]);
  // dense top-side copper routing around all four strips of the bezel
  const frontCopper = c => {
    // copper pour ground-plane bands with dark isolation channels around the perimeter
    c.fillStyle = POUR;
    c.fillRect(-39.2, -17.3, 78.4, 5.4);
    c.fillRect(-39.2, 12.1, 78.4, 5.3);
    c.fillRect(-39.2, -12.0, 3.6, 24.2);
    c.fillRect(35.6, -12.0, 3.6, 24.2);
    c.fillStyle = GREEN;
    c.fillRect(-33.4, -17.0, 41.2, 3.0);
    c.fillRect(-30, 13.6, 60, 2.0);
    for (const [x, z] of corners) dot(c, x, z, 3.55, GREEN);
    // fans from all 16 top header pads downward and across the top strip
    for (let i = 0; i < 16; i++) {
      const px = pin(i);
      tracks(c, TRACK, 0.24, [route([px, -15.5], [px + (i < 8 ? -1.4 : 1.4), -12.1], 0.45)]);
      if (i < 15) tracks(c, TRACK, 0.18, [[[px + 1.27, -17.2], [px + 1.27, -12.2]]]);
    }
    bus(c, TRACK, 0.2, [8.5, -15.8], [33.8, -15.8], 6, 0.5, 0.4);
    bus(c, TRACK, 0.19, [37.4, -11.5], [37.4, 11.5], 6, 0.48, 0.5);
    bus(c, TRACK, 0.19, [-37.4, -11.5], [-37.4, 11.5], 6, 0.48, 0.5);
    // dense multi-lane horizontal and diagonal traces across the entire front bottom strip
    bus(c, TRACK, 0.2, [-33.2, 13.8], [33.2, 13.8], 5, 0.46, 0.5);
    bus(c, TRACK, 0.18, [-31, 16.5], [31, 16.5], 3, 0.44, 0.5);
    const diag = [];
    for (let k = 0; k < 22; k++) {
      const x = -31 + k * 2.85;
      diag.push(route([x, 12.1], [x + (k % 2 ? 2.4 : -2.2), 17.2], 0.5));
      diag.push(route([x + 1.3, 12.2], [x + 1.3 + (k % 3 - 1) * 1.8, 15.2], 0.45));
    }
    tracks(c, TRACK, 0.17, diag);
    // staggered rows of mask-covered vias around all visible strips
    for (let i = 0; i < 20; i++) viaDot(c, -29 + i * 3.05, 12.85, TRACK, 0.28);
    for (let i = 0; i < 16; i++) viaDot(c, -24 + i * 3.2, 16.95, TRACK, 0.26);
    vias(c, 26, 21, -33, 12.9, 33, 16.9, TRACK, 0.25);
    vias(c, 16, 5, 10, -17.1, 32, -12.6, TRACK, 0.25);
    vias(c, 10, 4, 36.2, -10.5, 39, 10.5, TRACK, 0.25);
    vias(c, 10, 8, -39, -10.5, -36.2, 10.5, TRACK, 0.25);
  };
  // finer, denser back-side routing modeled closely after lcd_back.jpg
  const backCopper = c => {
    // subtle solid copper ground pours with dark mask clearance moat around traces
    c.fillStyle = POUR;
    c.fillRect(-39.2, -17.2, 78.4, 34.4);
    c.fillStyle = GREEN;
    c.fillRect(-34.6, -16.8, 41.8, 2.8);
    for (const [x, z] of corners) dot(c, -x, z, 3.6, GREEN);
    // tight parallel border buses along top, left, right and bottom edges
    bus(c, TRACK, 0.16, [-37.6, -11.4], [-22, -11.4], 4, 0.42, 0.5);
    bus(c, TRACK, 0.16, [-38.2, -9.8], [-38.2, 9.8], 4, 0.42, 0.5);
    bus(c, TRACK, 0.16, [-31, 15.6], [31, 15.6], 5, 0.4, 0.5);
    bus(c, TRACK, 0.16, [-33, 12.6], [33, 12.6], 4, 0.38, 0.5);
    bus(c, TRACK, 0.16, [25, -10], [38.2, -10], 4, 0.42, 0.5);
    // fine dense curved bus fans radiating from both COB chips (U2 left, U1 right)
    const runs = [];
    for (const [bx, bz, count] of [[-16.4, 2.4, 56], [10.9, 4.4, 52]]) {
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2, r0 = 6.2, r1 = 8.4 + (i % 4) * 1.15;
        const x1 = bx + r0 * Math.cos(a), z1 = bz + r0 * Math.sin(a);
        const x2 = bx + r1 * Math.cos(a), z2 = bz + r1 * Math.sin(a);
        const dx = Math.cos(a) > 0 ? 3.2 + (i % 3) * 0.9 : -3.2 - (i % 3) * 0.9;
        const x3 = Math.max(-37.8, Math.min(37.8, x2 + dx));
        const z3 = Math.max(-16.2, Math.min(16.2, z2 + (Math.sin(a) > 0 ? 2.4 : -2.4)));
        runs.push([[x1, z1], [x2, z2], [x3, z3]]);
      }
    }
    // tidy parallel ribbons linking U2 -> U1 and U2 -> 16-pin header row
    for (let i = 0; i < 16; i++) {
      const px = -pin(i);
      runs.push(route([px, -15.5], [px * 0.72 - 4, -8.5 + (i % 3) * 0.6], 0.48));
      runs.push(route([px * 0.72 - 4, -8.5 + (i % 3) * 0.6], [-16.4 + (i - 7.5) * 0.72, -1.8], 0.5));
    }
    for (let i = 0; i < 8; i++) runs.push(route([-12.5, 4.2 + i * 0.46], [5.8, 4.2 + i * 0.46], 0.5));
    for (let i = 0; i < 6; i++) runs.push(route([-30.5, 3 + i * 0.44], [-22.6, 2.2 + i * 0.44], 0.5));
    for (let i = 0; i < 6; i++) runs.push(route([17.2, 2 + i * 0.44], [29.8, 2 + i * 0.44], 0.5));
    tracks(c, TRACK, 0.14, runs);
    // neat horizontal row of small vias along the lower middle just like lcd_back.jpg
    for (let i = 0; i < 18; i++) viaDot(c, -22 + i * 1.65, 13.9, TRACK, 0.3);
    for (let i = 0; i < 10; i++) viaDot(c, -10 + i * 1.4, -12.2, TRACK, 0.28);
    vias(c, 96, 13, -34, -10.5, 34, 13.2, TRACK, 0.24);
  };
  const topBump = relief(80, 36, 30, c => { frontCopper(c); c.fillStyle = '#d4d4d4'; for (const [x, z] of pads) dot(c, x, z, 1.0, '#d4d4d4'); });
  const backBump = relief(80, 36, 32, c => { backCopper(c); c.fillStyle = '#d4d4d4'; for (const [x, z] of pads) dot(c, -x, z, 1.0, '#d4d4d4'); }, true);

  const board = pcb({ w: 80, d: 36, t: 1.6, r: 1, y, scale: 30, color: GREEN, holes, pads, draw: c => {
    frontCopper(c);
    // square pin-1 pad highlight + white silkscreen outline framing all 16 header holes
    c.fillStyle = '#dfd7b2'; c.fillRect(pin(0) - 0.98, -15.5 - 0.98, 1.96, 1.96);
    c.strokeStyle = '#eef2ee'; c.lineWidth = 0.16; c.strokeRect(pin(0) - 1.32, -16.85, 15 * 2.54 + 2.64, 2.7);
    ink(c, '1', pin(0) - 2.35, -15.5, 1.85, { weight: 700 }); ink(c, '16', pin(15) + 2.5, -15.5, 1.85, { weight: 700 });
    ink(c, '1602A', 22.8, -14.7, 2.35, { weight: 700 }); ink(c, 'V2.0', 29.8, -14.6, 1.35);
    c.strokeStyle = '#eef2ee'; c.lineWidth = 0.12; c.strokeRect(16.6, -16.3, 15.8, 3.2);
    for (const [x, t] of [[-21.5, 'R4'], [-12, 'R7'], [-2.5, 'R5'], [6.5, 'C4'], [16, 'R6'], [24.5, 'C5']]) footprint(c, x, 14.4, t, { ly: 1.9, size: 0.96 });
    for (const [z, t] of [[-4.4, 'A'], [4.4, 'K']]) { c.fillStyle = '#dfd7b2'; c.fillRect(37.4, z - 1, 2.3, 2); ink(c, t, 38.5, z > 0 ? 2.15 : -2.15, 1.28, { weight: 700 }); }
    ink(c, 'LCD MODULE 16x2', -34.2, 16.85, 0.95, { align: 'left' });
    ink(c, '1602A', 32.0, 16.85, 1.22, { align: 'right', weight: 700 });
  } });
  g.add(finishBoard(board, { w: 80, d: 36, color: GREEN, scale: 32, edge: '#2e5134', rough: 0.21, coat: 0.96, coatRough: 0.08, topBump, bump: backBump, bumpScale: 0.09, bevel: { shape: roundRect(80, 36, 1), t: 1.6, b: 0.09, holes, pads }, pads: [...pads, ...holes.map(([x, z]) => [x, z, 0, 0.1])], draw: c => {
    backCopper(c);
    for (const [z, t] of [[-4.4, 'A'], [4.4, 'K']]) { c.fillStyle = '#dfd7b2'; c.fillRect(-39.8, z - 1.05, 2.5, 2.1); ink(c, t, -38.4, z - 2.45, 1.6, { weight: 700 }); }
    for (const [x, t] of [[-34, 'J1'], [-31.4, 'J2'], [-27.8, 'J3']]) { dot(c, x, -5.4, 0.85, '#dfd7b2'); dot(c, x, -5.4, 0.42, '#07140d'); ink(c, t, x, -7.25, 1.25); }
    // unpopulated SOIC-8 footprint (U3)
    for (let i = 0; i < 4; i++) for (const s of [-1, 1]) { c.fillStyle = '#dfd7b2'; c.fillRect(-30 + i * 1.27, -1.5 + s * 2.3 - 0.8, 0.62, 1.6); }
    c.strokeStyle = '#eef2ee'; c.lineWidth = 0.14; c.strokeRect(-30.3, -3, 4.8, 3); ink(c, 'U3', -23.5, -1.5, 1.3);
    footprint(c, -31, 3, 'C1', { w: 3.4, h: 2, ly: 0, size: 1.25 }); footprint(c, -31, 6.4, 'C2', { w: 3.4, h: 2, ly: 0, size: 1.25 }); ink(c, '+', -27.8, 3, 1.6); ink(c, '+', -27.8, 6.4, 1.6);
    footprint(c, -22, -13, null); ink(c, 'R8', -22, -15.25, 1.38);
    for (const [z, t] of [[2, 'R3'], [4.4, 'R2'], [7, 'R1']]) { footprint(c, 30.4, z, null); ink(c, t, 26.5, z, 1.4); }
    footprint(c, 24, 9.4, null); ink(c, 'C3', 20.5, 9.4, 1.4);
    ink(c, 'U2', -16.4, 11.1, 1.7, { weight: 700 }); ink(c, 'U1', 5, 12.6, 1.7, { weight: 700 }); ink(c, '1602A  V2.0', -1, 14.55, 1.95, { weight: 700 });
    ink(c, '16', -5.5, -12.8, 1.4, { weight: 700 }); ink(c, '1', 34.4, -15.5, 1.65, { weight: 700 });
    // broad copper/brass backing pads and dark slots for the six bent frame tabs (matching lcd_back.jpg)
    for (const x of [-29, 0, 29]) for (const s of [-1, 1]) {
      c.fillStyle = '#c5ae6d'; c.fillRect(x - 3.6, s * 11.6 - 1.9, 7.2, 3.8);
      c.fillStyle = '#07110b'; c.fillRect(x - 2.9, s * 11.6 - 0.58, 5.8, 1.16);
    }
    // subtle glossy dark collar ring under each COB epoxy blob where wirebonds terminate
    for (const [bx, bz] of [[-16.4, 2.4], [10.9, 4.4]]) {
      dot(c, bx, bz, 6.75, '#0c1610');
      for (let i = 0; i < 24; i++) { const a = (i / 24) * Math.PI * 2; dot(c, bx + 6.35 * Math.cos(a), bz + 6.35 * Math.sin(a), 0.14, '#c4b887'); }
    }
  } }));
  // slim stamped dark-steel bezel twist tabs protruding cleanly through their slots
  const tabSteel = mat('#52565a', 0.24, 0.92, { envMap: env, envMapIntensity: 1.25 });
  for (const x of [-29, 0, 29]) for (const s of [-1, 1]) {
    g.add(rbox(4.8, 0.32, 0.72, 0.12, tabSteel, -x, y - 0.18, s * 11.6, 1));
    const twist = rbox(4.4, 0.32, 0.78, 0.12, tabSteel, -x, y - 0.42, s * 11.2, 1); twist.rotation.y = s * 0.26; g.add(twist);
  }
  // fuller gleaming solder fillets on all 16 top header pads
  for (let i = 0; i < 16; i++) g.add(lathe([[0.96, 0], [0.84, 0.26], [0.58, 0.66], [0.42, 1.05], [0.32, 1.24], [0, 1.26]], solderMat, pin(i), top, -15.5, 18));
  // shiny obsidian COB epoxy blobs using smooth flattened hemispheres (zero pole pinwheel pinch)
  const under = new THREE.Group(); under.position.y = y; under.rotation.x = Math.PI;
  const glob = mat('#040506', 0.04, 0, { clearcoat: 1, clearcoatRoughness: 0.02, envMap: epoxyEnv, envMapIntensity: 1.55 });
  for (const [bx, bz] of [[-16.4, 2.4], [10.9, 4.4]]) {
    const dome = mesh(new THREE.SphereGeometry(6.55, 56, 24, 0, Math.PI * 2, 0, R), glob, -bx, 0, -bz);
    dome.scale.set(1, 0.285, 1); under.add(dome);
  }
  for (const [bx, bz, k, t] of [[-22, -13, 'r', '101'], [30.4, 2, 'r', '222'], [30.4, 4.4, 'r', '222'], [30.4, 7, 'r', '222'], [24, 9.4, 'c', '']]) under.add(smd.chip(-bx, 0, -bz, 0, k, [2, 1.2], t));
  g.add(under);
  // glossy stamped black metal bezel + subtle white diffuser edges peeking on either side
  const frame = mat('#1d2024', 0.26, 0.5, { clearcoat: 0.68, clearcoatRoughness: 0.25, envMap: env, envMapIntensity: 1.05 });
  const shell = real('lcd1602', { '15,15,15': frame, else: null }, -32, top - 6 * 7 / 9, -15.5 * 0.96); shell.scale.set(1, 7 / 9, 0.96); g.add(shell);
  g.add(rbox(0.65, 2.0, 15.2, 0.15, M.white, -35.4, top + 1.25, 0), rbox(0.65, 2.0, 15.2, 0.15, M.white, 35.4, top + 1.25, 0));
  // bevelled window frame and glossy glass active screen plane
  const lip = roundRect(67.4, 17, 0.7); lip.holes.push(new THREE.Path(roundRect(64.5, 14.5, 0.3).getPoints(6).reverse())); g.add(slab(lip, 0.7, frame, 0, face - 0.1, 0, 0.3));
  const [c, tex] = screenCanvas(1032, 232), lcdRoom = gloom();
  g.add(live(flat(mesh(new THREE.PlaneGeometry(64.5, 14.5), tame(new THREE.MeshPhysicalMaterial({ color: '#080c14', roughness: 0.08, clearcoat: 0.85, clearcoatRoughness: 0.06, envMap: lcdRoom, envMapIntensity: 0.65, specularIntensity: 0.55, emissive: '#ffffff', emissiveMap: tex, emissiveIntensity: 1 }), 0.12), 0, face + 0.02, 0))));

  // the PCF8574 backpack hangs under the left end, parts facing down
  const bx0 = -14, bz0 = -7.2, pack = new THREE.Group(), bottom = y - 4.1; pack.position.set(bx0, bottom, bz0); pack.rotation.x = Math.PI;
  const at = (bx, bz) => [-bx - bx0, -bz + bz0];
  const packCopper = k => tracks(k, '#283036', 0.24, Array.from({ length: 8 }, (_, i) => route(at(8 + i, -13), at(-2 + i * 2.4, -3.5), 0.4)));
  const packBoard = pcb({ w: 42, d: 19, t: 1.6, y: -1.6, color: '#0e1013', scale: 28, draw: k => {
    const say = (t, bx, bz, size = 1.2) => ink(k, t, ...at(bx, bz), size, { turn: Math.PI }), pad = (bx, bz, w, h) => { const [x, z] = at(bx, bz); k.fillStyle = '#dfd7b2'; k.fillRect(x - w / 2, z - h / 2, w, h); };
    packCopper(k);
    say('LED', -4.4, -13.2, 1.4); say('POWER', -2.2, -1.4, 1.4);
    ['GND', 'VCC', 'SDA', 'SCL'].forEach((t, i) => say(t, 30.6, -11.4 + i * 2.54, 1.4));
    ['A0', 'A1', 'A2'].forEach((t, i) => { say(t, 20 + i * 2.5, 1.2, 1.1); pad(20 + i * 2.5, -1.4, 1.1, 0.9); pad(20 + i * 2.5, -0.1, 1.1, 0.9); });
    say('1', 18.4, -6.4, 1.1); say('3', 27.6, -6.4, 1.1); say('U1', 10.4, -1.2, 1.1);
  } });
  bevelBoard(packBoard, roundRect(42, 19, 0.8), { w: 42, d: 19, t: 1.6, b: 0.08, seg: 1 });
  Object.assign(packBoard.material[0], { roughness: 0.24, clearcoat: 0.9, clearcoatRoughness: 0.12, bumpMap: relief(42, 19, 28, packCopper), bumpScale: 0.05 });
  packBoard.material[1] = mat('#2a2d2f', 0.72);
  packBoard.material[2] = packBoard.material[0];
  pack.add(packBoard);
  const chipAt = (bx, bz, kind, text = '', turned = R) => { const [x, z] = at(bx, bz); return smd.chip(x, 0, z, turned, kind, [1.6, 0.8], text); };
  { const [x, z] = at(10.4, -8.4); pack.add(smd.soic(x, 0, z, R * 2, 8, 7.4, 10.2, ['PCF8574'])); }
  const blue = plastic('#2366d1', 0.32, { clearcoat: 0.5, clearcoatRoughness: 0.28 }), [tx, tz] = at(23, -10);
  // realistic 3362-style blue trimpot with notched dial face and steel cross-slot wiper
  const dialFace = print(6.6, 6.6, 48, k => {
    k.fillStyle = '#2366d1'; k.fillRect(0, 0, 6.6, 6.6);
    k.strokeStyle = '#154494'; k.lineWidth = 0.2; k.beginPath(); k.arc(3.3, 3.3, 2.45, 0, 7); k.stroke();
    k.fillStyle = '#3379eb'; for (let i = 0; i < 12; i++) { const a = (i / 12) * Math.PI * 2; k.beginPath(); k.arc(3.3 + 2.15 * Math.cos(a), 3.3 + 2.15 * Math.sin(a), 0.28, 0, 7); k.fill(); }
    k.fillStyle = '#d3d7da'; k.beginPath(); k.arc(3.3, 3.3, 1.35, 0, 7); k.fill();
    k.fillStyle = '#34383b'; k.fillRect(2.3, 3.02, 2.0, 0.56); k.fillRect(3.02, 2.3, 0.56, 2.0);
    ink(k, '3362', 3.3, 5.75, 0.85, { color: '#dce8fc', turn: Math.PI });
  });
  pack.add(rbox(6.6, 4.6, 6.6, 0.35, blue, tx, 2.3, tz), flat(mesh(new THREE.PlaneGeometry(6.2, 6.2), mat('#ffffff', 0.32, 0, { map: dialFace }), tx, 4.62, tz)));
  // jumper on its two pins, the red power LED and the small passives
  const [jx, jz] = at(-4.2, -9);
  pack.add(rbox(5.2, 3.6, 2.6, 0.3, M.housing, jx, 2.6, jz), box(5, 0.9, 2.4, M.black, jx, 0.45, jz), box(1.6, 0.05, 1.2, M.hole, jx - 1.2, 4.43, jz), box(1.6, 0.05, 1.2, M.hole, jx + 1.3, 4.43, jz));
  { const [x, z] = at(-2.6, -4); pack.add(box(0.9, 0.5, 1.7, mat('#f2e9e4', 0.4), x, 0.25, z), rbox(0.7, 0.35, 0.9, 0.12, mat('#d3342a', 0.15, 0, { clearcoat: 1, emissive: '#3a0503' }), x, 0.6, z)); }
  for (const [bx, bz, k] of [[0.2, -4, 'r'], [2.3, -4, 'r'], [4.4, -4, 'r'], [1, -12, 'r'], [3.6, -12, 'c'], [-1.4, -11.6, 'r']]) pack.add(chipAt(bx, bz, k, k === 'r' ? '472' : ''));
  for (const [bx, bz, k] of [[3, -0.2, 'c'], [9, -0.2, 'r'], [15, -0.2, 'r']]) pack.add(chipAt(bx, bz, k, k === 'r' ? '103' : '', 0));
  g.add(pack);
  // 16-pin header joining backpack to LCD and right-angle 4-pin I2C header
  g.add(header(16, -32, bottom + 1.6, -15.5, { along: 'x', up: y - bottom + 0.8, down: 2.4, strip: y - bottom - 1.6, tips: false }));
  for (let i = 0; i < 16; i++) g.add(joint(pin(i), bottom, -15.5, 0.82, 0.72).rotateX(Math.PI));
  const px = -33.2, py = bottom - 1.3, pz = i => -11.4 + i * 2.54;
  names.forEach((_, i) => g.add(box(2.5, 2.5, 2.45, M.housing, px, py, pz(i)), box(8.2, 0.64, 0.64, M.gold, px - 3.7, py, pz(i)), box(0.64, 2.6, 0.64, M.gold, px + 0.7, py + 1.3, pz(i))));
  const pins = names.map(([name, text], i) => ({ name, label: text, at: [-41, py, pz(i)], dir: [-1, 0, 0], fit: 'male', probe: 4 }));

  let stateKey;
  const draw = s => {
    const lit = s.light, on = lit ? '#f1f7ff' : '#22375f', off = lit ? 'rgba(10,35,150,0.28)' : 'rgba(0,4,18,0.3)';
    const cur = Number.isInteger(s.cursor) && s.cursor >= 0 && s.cursor < 32 ? s.cursor : null;
    const blk = Number.isInteger(s.blink) && s.blink >= 0 && s.blink < 32 ? s.blink : null;
    // backlight glows slightly brighter towards the edges, most at the LED end
    const back = c.createRadialGradient(560, 116, 80, 516, 116, 620);
    back.addColorStop(0, lit ? '#1746d0' : '#0b1832'); back.addColorStop(0.7, lit ? '#1d55e0' : '#0c1b38'); back.addColorStop(1, lit ? '#4b8cff' : '#10223f');
    c.fillStyle = back; c.fillRect(0, 0, 1032, 232);
    const pw = 9.6, ph = 11.2, cw = 56.8, x0 = 66, y0 = 21;
    for (let r = 0; r < 2; r++) for (let k = 0; k < 16; k++) {
      const idx = r * 16 + k, code = s.text?.[idx] ?? 32, own = code < 16 && s.cgram, cols = own ? null : GLYPHS[code - 32] || GLYPHS[0];
      const isBlink = s.on && blk === idx, isCursor = s.on && cur === idx;
      for (let i = 0; i < 5; i++) for (let j = 0; j < 8; j++) {
        const bit = s.on && (isBlink || (isCursor && j === 7) || (own ? s.cgram[(code & 7) * 8 + j] >> (4 - i) & 1 : cols[i] >> j & 1));
        c.fillStyle = bit ? on : off; c.shadowColor = '#9cc4ff'; c.shadowBlur = bit && lit ? 6 : 0;
        c.fillRect(x0 + k * cw + i * pw, y0 + r * 100 + j * ph, pw - 0.9, ph - 0.9);
      }
    }
    c.shadowBlur = 0; tex.needsUpdate = true;
  };
  draw({});
  return {
    pins, hull: [[80, 9, 36, 0, 14.5, 0], [42, 9, 19, -14, 5.5, -7.2], [8, 3, 11, -37, py, -7.6]],
    update(s) {
      const nextKey = `${s.v ?? ''}|${s.on ? 1 : 0}|${s.light ? 1 : 0}|${s.cursor ?? ''}|${s.blink ?? ''}`;
      if (s.v !== undefined && nextKey === stateKey) return;
      stateKey = nextKey; draw(s);
    },
  };
}

/// Soft radial glow texture, bright in the centre and fading smoothly to black.
const radialTex = (stops, size = 128) => print(size, size, 1, c => {
  const half = size / 2, f = c.createRadialGradient(half, half, 0, half, half, half);
  for (const [t, col] of stops) f.addColorStop(t, col);
  c.fillStyle = f; c.fillRect(0, 0, size, size);
});
/// Radial disc alpha texture that cleanly lights the circular window inside the white package.
const windowGlowTex = () => print(128, 128, 1, c => {
  const f = c.createRadialGradient(64, 64, 0, 64, 64, 64);
  f.addColorStop(0, 'rgba(255,255,255,1)'); f.addColorStop(0.68, 'rgba(255,255,255,0.96)');
  f.addColorStop(0.9, 'rgba(215,215,215,0.9)'); f.addColorStop(0.97, 'rgba(160,160,160,0.6)');
  f.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = f; c.fillRect(0, 0, 128, 128);
});
/// Annular rim texture: bright right at the circular hole lip, fading to zero before the square edges of the package.
const rimGlowTex = () => print(128, 128, 1, c => {
  c.fillStyle = '#000'; c.fillRect(0, 0, 128, 128);
  const f = c.createRadialGradient(64, 64, 34, 64, 64, 62);
  f.addColorStop(0, '#000'); f.addColorStop(0.24, '#000'); f.addColorStop(0.38, '#fff');
  f.addColorStop(0.62, '#626262'); f.addColorStop(0.88, '#141414'); f.addColorStop(1, '#000');
  c.fillStyle = f; c.fillRect(0, 0, 128, 128);
});
/// Soft upward-and-inward bounce glow for the white side walls facing a lit neighbour.
const wallGlowTex = () => print(64, 64, 1, c => {
  const f = c.createRadialGradient(32, 22, 0, 32, 28, 34);
  f.addColorStop(0, '#fff'); f.addColorStop(0.42, '#6c6c6c'); f.addColorStop(0.82, '#181818'); f.addColorStop(1, '#000');
  c.fillStyle = f; c.fillRect(0, 0, 64, 64);
});
/// Arc-shaped geometry lying on the black PCB ring (`r = 15.9..22.2`) so board glow never floats into the empty centre.
function arcWashGeometry(a) {
  const g = new THREE.RingGeometry(15.92, 22.2, 18, 2, a - 0.56, 1.12);
  g.rotateX(-R);
  const pos = g.attributes.position, uv = g.attributes.uv, cx = 19.05 * Math.cos(a), cz = -19.05 * Math.sin(a);
  for (let i = 0; i < pos.count; i++) uv.setXY(i, 0.5 + (pos.getX(i) - cx) / 14, 0.5 + (pos.getZ(i) - cz) / 14);
  return g;
}
/// Keeps a see-through glow out of the ambient-occlusion pass, which would shade it as if it were solid.
const noShade = o => { o.castShadow = o.receiveShadow = false; o.onBeforeRender = (r, s, cam, geometry, material) => geometry.setDrawRange(0, material.isMeshNormalMaterial ? 0 : Infinity); };
/// What shows through an unlit WS2812B's recessed round window (matches ring.jpg):
/// concave white reflector wall, metallic silver lead-frame islands, tiny black IC die, three micro dies and gold bond wires.
const window2812 = () => print(3.4, 3.4, 64, c => {
  // concave white-grey reflector wall shading
  const well = c.createRadialGradient(1.62, 1.62, 0.55, 1.7, 1.7, 1.72);
  well.addColorStop(0, '#dcdfe0'); well.addColorStop(0.74, '#cfd3d6'); well.addColorStop(0.9, '#b8bcc0'); well.addColorStop(1, '#e8eaec');
  c.fillStyle = well; c.fillRect(0, 0, 3.4, 3.4);
  // subtle 4-island metallic lead frame recessed at the bottom of the cup
  const frame = '#a9adb0', lit = '#d5d8da', gap = '#7a7e82';
  c.save(); c.beginPath(); c.arc(1.7, 1.7, 1.44, 0, 7); c.clip();
  c.fillStyle = '#e2e4e5'; c.fillRect(0, 0, 3.4, 3.4);
  c.fillStyle = frame;
  c.fillRect(0.35, 0.35, 1.18, 1.12); c.fillRect(1.86, 0.35, 1.18, 1.12);
  c.fillRect(0.35, 1.76, 1.18, 1.24); c.fillRect(1.86, 1.76, 1.18, 1.24);
  // bright bevel highlights inside each lead-frame island
  c.fillStyle = lit;
  c.fillRect(0.45, 0.45, 0.98, 0.92); c.fillRect(1.96, 0.45, 0.98, 0.92);
  c.fillRect(0.45, 1.86, 0.98, 1.04); c.fillRect(1.96, 1.86, 0.98, 1.04);
  // central T-bar mounting bridge holding the three tiny LED dies
  c.fillStyle = '#8b8f94'; c.fillRect(1.52, 0.6, 0.34, 2.2);
  c.fillStyle = '#6c7074'; c.fillRect(1.4, 0.72, 0.58, 0.6);
  // narrow gaps separating lead-frame islands
  c.strokeStyle = gap; c.lineWidth = 0.06;
  c.strokeRect(0.35, 0.35, 1.18, 1.12); c.strokeRect(1.86, 0.35, 1.18, 1.12);
  c.strokeRect(0.35, 1.76, 1.18, 1.24); c.strokeRect(1.86, 1.76, 1.18, 1.24);
  // tiny dark-charcoal WS2811 driver IC die on the lower-left island
  c.fillStyle = '#242528'; c.fillRect(0.76, 1.98, 0.5, 0.54);
  c.fillStyle = '#484a50'; c.fillRect(0.84, 2.06, 0.34, 0.38);
  // three tiny dark-metallic RGB semiconductor dies (subtle tint, never bright cartoon squares)
  c.fillStyle = '#5c3c36'; c.fillRect(1.57, 1.04, 0.24, 0.22);
  c.fillStyle = '#3b523e'; c.fillRect(1.57, 1.48, 0.24, 0.22);
  c.fillStyle = '#36405a'; c.fillRect(1.57, 1.94, 0.24, 0.22);
  // micro-fine golden bond wires radiating from the IC and dies to the bond pads
  c.strokeStyle = '#9f8249'; c.lineWidth = 0.036; c.beginPath();
  c.moveTo(0.82, 2.05); c.quadraticCurveTo(0.7, 1.45, 0.95, 1.02);
  c.moveTo(1.18, 2.04); c.quadraticCurveTo(1.42, 1.65, 1.62, 1.15);
  c.moveTo(1.22, 2.2); c.quadraticCurveTo(1.45, 1.9, 1.62, 1.59);
  c.moveTo(1.22, 2.38); c.quadraticCurveTo(1.45, 2.24, 1.62, 2.05);
  c.moveTo(1.78, 1.15); c.quadraticCurveTo(2.15, 0.95, 2.42, 0.95);
  c.moveTo(1.78, 1.59); c.quadraticCurveTo(2.15, 1.52, 2.42, 1.18);
  c.moveTo(1.78, 2.05); c.quadraticCurveTo(2.15, 2.1, 2.42, 2.22);
  c.stroke();
  // tiny gold bond-pad dots on the outer islands
  for (const [bx, by] of [[0.95, 1.02], [2.42, 0.95], [2.42, 1.18], [2.42, 2.22]]) dot(c, bx, by, 0.075, '#bfa060');
  c.restore();
  // outer soft inner-shadow lip giving crisp concave depth to the round reflector cup
  const lip = c.createRadialGradient(1.7, 1.7, 1.38, 1.7, 1.7, 1.7);
  lip.addColorStop(0, 'rgba(0,0,0,0)'); lip.addColorStop(0.55, 'rgba(0,0,0,0.08)'); lip.addColorStop(0.88, 'rgba(0,0,0,0.22)'); lip.addColorStop(1, 'rgba(255,255,255,0.4)');
  c.fillStyle = lip; c.beginPath(); c.arc(1.7, 1.7, 1.7, 0, 7); c.fill();
});

export function ring(g) {
  const N = 16, y = 0.5, top = y + 1.6, step = Math.PI * 2 / N, names = [['V+', '5 V'], ['GND', 'ground'], ['DIN', 'data in']], WIRE = ['#c4281f', '#1d1e20', '#1f9a48'];
  const at = (a, r) => [r * Math.cos(a), r * Math.sin(a)];                                 // angles run from +x towards +z
  // three soldered feed pads at the front plus an open plated OUT pad opposite them (matching ring.jpg)
  const feed = [R + step, R, R - step], outAngle = -R, padSpecs = [...feed.map(a => [...at(a, 20.65), 0.54, 1.25]), [...at(outAngle, 20.5), 0.54, 1.22]];
  const circle = r => Array.from({ length: 80 }, (_, i) => new THREE.Vector2(...at(i * Math.PI / 40, r)));
  const shape = new THREE.Shape(circle(22.25)); shape.holes.push(new THREE.Path(circle(15.85).reverse()));
  const BLACK = '#0d1013', COPPER = '#232a31', POUR = '#171c21';
  const topDraw = c => {
    c.strokeStyle = COPPER; c.lineWidth = 0.85; for (const r of [16.7, 21.45]) { c.beginPath(); c.arc(0, 0, r, 0, 7); c.stroke(); }
    for (let i = 0; i < N; i++) {
      const a = -R + (i + 0.5) * step;
      tracks(c, COPPER, 0.24, [[at(a + 0.08, 17.8), at(a + step / 2, 19.3), at(a + step - 0.08, 20.1)]]);
      viaDot(c, ...at(a + step / 2, 17.15), '#38414a', 0.26);
    }
  };
  const backDraw = c => {
    const flip = a => Math.PI - a;
    c.strokeStyle = POUR; c.lineWidth = 1.9; for (const r of [17.15, 20.9]) { c.beginPath(); c.arc(0, 0, r, 0, 7); c.stroke(); }
    c.strokeStyle = COPPER; c.lineWidth = 0.72; for (const r of [16.65, 17.65, 20.4, 21.35]) { c.beginPath(); c.arc(0, 0, r, 0, 7); c.stroke(); }
    for (let i = 0; i < N; i++) {
      const a = flip(-R + (i + 0.5) * step);
      tracks(c, COPPER, 0.28, [[at(a + 0.06, 18.2), at(a - step / 2, 19.2), at(a - step + 0.06, 20.0)], [at(a - 0.04, 17.2), at(a - 0.04, 18.4)]]);
      for (const [da, r] of [[0.11, 17.4], [-0.09, 20.5], [0.02, 19.0]]) viaDot(c, ...at(a + da, r), '#3f4952', 0.34);
    }
  };
  const board = pcb({ w: 44.5, d: 44.5, t: 1.6, y, shape: shape.clone(), color: BLACK, scale: 32, pads: padSpecs, draw: c => {
    topDraw(c);
    // labels printed cleanly inside each empty feed/out gap (no capacitor blocking them)
    feed.forEach((a, i) => ink(c, ['5V', 'GND', 'IN'][i], ...at(a, i === 1 ? 17.65 : 17.8), i === 1 ? 0.84 : 0.96, { weight: 700, turn: a - R }));
    ink(c, 'OUT', ...at(outAngle, 17.55), 0.82, { weight: 700, turn: outAngle + R });
  } });
  // glossy black solder mask, subtle chamfered edge, dark routed FR-4 edge and copper relief bumps on both sides
  g.add(finishBoard(board, { w: 44.5, d: 44.5, color: BLACK, scale: 32, edge: '#34383a', rough: 0.24, coat: 0.9, coatRough: 0.12, topBump: relief(44.5, 44.5, 32, topDraw), bump: relief(44.5, 44.5, 32, backDraw, true), bumpScale: 0.07, bevel: { shape, t: 1.6, b: 0.08, seg: 1, curve: 1, pads: padSpecs }, pads: [...padSpecs, ...[[-R + step, 20.4], [-R - step, 20.4]].map(([a, r]) => [...at(a, r), 0, 1.05])], draw: c => {
    const flip = a => Math.PI - a;
    backDraw(c);
    [...feed.map((f, i) => [f, ['5V', 'GND', 'IN'][i]]), [outAngle, 'OUT'], [-R + step, '5V'], [-R - step, 'GND']].forEach(([f, t]) => {
      const a = flip(f), [x, z] = at(a, 20.5); dot(c, x, z, 1.2, '#dfd7b2'); dot(c, x, z, 0.45, '#090b0c'); ink(c, t, ...at(a, 17.5), 1.15, { weight: 700, turn: a - R });
    });
    ink(c, 'WS2812B  x16', -19.1, 0, 1.32, { weight: 700, turn: -R });
    ink(c, '5V DC', 19.1, 0, 1.2, { weight: 700, turn: R });
    // tiny data direction chevron arrows
    ink(c, '→', ...at(flip(R + step * 0.5), 19.05), 1.4, { turn: flip(R + step * 0.5) - R });
  } }));
  const env = studioEnv('metal');
  const solderMat = mat('#d9dde0', 0.22, 1, { envMap: env, envMapIntensity: 1.2 });
  // backside solder cones poking through the three soldered feed holes
  for (const a of feed) {
    const [sx, sz] = at(a, 20.65);
    g.add(lathe([[0.92, 0], [0.7, 0.24], [0.46, 0.52], [0.3, 0.72], [0, 0.76]], solderMat, sx, y, sz, 18).rotateX(Math.PI));
  }
  const body = plastic('#f5f4ee', 0.38, { clearcoat: 0.35, clearcoatRoughness: 0.36 });
  const die = mat('#ffffff', 0.14, 0, { map: window2812(), clearcoat: 1, clearcoatRoughness: 0.04, envMap: env, envMapIntensity: 0.75 });
  const skins = { '198,196,160': body, '4,34,124': body, '165,163,146': M.tin, else: body };
  const coreTex = radialTex([[0, '#fff'], [0.34, '#fafafa'], [0.58, '#666'], [0.82, '#151515'], [1, '#000']]);
  const spillTex = radialTex([[0, '#fff'], [0.28, '#8f8f8f'], [0.62, '#2a2a2a'], [1, '#000']]);
  const matSpillTex = radialTex([[0, 'rgba(255,255,255,0.95)'], [0.22, 'rgba(255,255,255,0.52)'], [0.46, 'rgba(255,255,255,0.18)'], [0.72, 'rgba(255,255,255,0.04)'], [1, 'rgba(255,255,255,0)']]);
  const winTex = windowGlowTex(), rimTex = rimGlowTex(), wallTex = wallGlowTex();
  const lights = [];

  for (let i = 0; i < N; i++) {
    const a = -R + (i + 0.5) * step, [x, z] = at(a, 19.05);
    // white 5050 housing with recessed-looking circular reflector window sitting flush on its top face
    g.add(real('ws2812', skins, x, top, z, -a - R), flat(mesh(new THREE.CircleGeometry(1.69, 32), die, x, top + 1.608, z)));
    for (const [px, pz] of [[2.35, 1.65], [-2.35, 1.65], [2.35, -1.65], [-2.35, -1.65]]) {
      const ca = Math.cos(a + R), sa = Math.sin(a + R);
      g.add(box(0.92, 0.14, 1.32, solderMat, x + px * ca - pz * sa, top + 0.07, z + px * sa + pz * ca).rotateY(-a - R));
    }
    // omit decoupling caps inside the three feed gaps and the OUT gap (matches ring.jpg)
    const g0 = a - step / 2, isGap = [...feed, outAngle].some(f => Math.abs(Math.sin((f - g0) / 2)) < 0.01);
    if (!isGap) { const [cx, cz] = at(g0, 19.3); g.add(smd.chip(cx, top, cz, -g0, 'c')); }

    // optical lit stack: the outer white plastic stays white; light blazes inside the round window and falls on rim, neighbours, board and mat
    const glaze = (order, map, extra = {}) => ({ order, m: new THREE.MeshBasicMaterial({ color: '#000', map, transparent: true, depthWrite: false, ...extra }) });
    const add = { blending: THREE.AdditiveBlending };
    const matSpill = glaze(1, matSpillTex);
    const boardWash = glaze(2, spillTex, add);
    const leftWall = glaze(3, wallTex, add), rightWall = glaze(3, wallTex, add);
    const disc = glaze(4, winTex), rim = glaze(5, rimTex, add), core = glaze(6, coreTex, add);
    const place = (geo, layer, px, py, pz, rx = -R, ry = 0) => {
      const o = mesh(geo, layer.m, px, py, pz); o.rotation.set(rx, ry, 0); o.renderOrder = layer.order; return o;
    };
    const [mx, mz] = at(a, 19.6);
    const mSpill = place(new THREE.PlaneGeometry(24, 24), matSpill, mx, 0.04, mz);
    const bWash = place(arcWashGeometry(a), boardWash, 0, top + 0.035, 0, 0, 0);
    // side bounce planes kept strictly below the top face (1.49 < 1.60) facing each LED's neighbours
    const ca = Math.cos(a + R), sa = Math.sin(a + R);
    const wGeo = new THREE.PlaneGeometry(4.92, 1.42);
    const lw = place(wGeo, leftWall, x - 2.53 * ca, top + 0.78, z - 2.53 * sa, 0, -a - R - R);
    const rw = place(wGeo, rightWall, x + 2.53 * ca, top + 0.78, z + 2.53 * sa, 0, -a - R + R);
    const dMesh = place(new THREE.CircleGeometry(1.7, 32), disc, x, top + 1.62, z);
    const rMesh = place(new THREE.PlaneGeometry(5.02, 5.02), rim, x, top + 1.625, z, -R, 0); rMesh.rotation.order = 'YXZ'; rMesh.rotation.y = -a - R;
    const cMesh = place(new THREE.PlaneGeometry(2.7, 2.7), core, x, top + 1.64, z);
    const flare = new THREE.Sprite(new THREE.SpriteMaterial({ map: spillTex, color: '#000', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    flare.position.set(x, top + 2.1, z); flare.scale.set(8.5, 8.5, 1); flare.geometry = flare.geometry.clone(); flare.renderOrder = 7;

    const own = [mSpill, bWash, dMesh, rMesh, cMesh, flare];
    for (const o of [...own, lw, rw]) { noShade(o); o.visible = false; g.add(live(o)); }
    lights.push({ own, lw, rw, matSpill: matSpill.m, boardWash: boardWash.m, leftWall: leftWall.m, rightWall: rightWall.m, disc: disc.m, rim: rim.m, core: core.m, flare: flare.material });
  }

  // three feed wires: exposed pad ring, sculpted concave solder fillet, tinned core, then lying neatly side by side into the socket
  const pins = [];
  names.forEach(([name, text], i) => {
    const a = feed[i], o = i - 1, cx = o * 2.54, rx = o * 1.24, [px, pz] = at(a, 20.65), [tx, tz] = at(a, 21.85), [ex, ez] = at(a, 22.95);
    g.add(annulus(0.55, 1.3, solderMat, px, top + 0.025, pz));
    g.add(lathe([[1.08, 0], [0.85, 0.18], [0.6, 0.48], [0.42, 0.78], [0.34, 0.94], [0, 0.98]], solderMat, px, top, pz, 20));
    g.add(tube([[px, top + 0.56, pz], [tx, top + 0.62, tz], [ex, top + 0.34, ez]], 0.28, M.tin, 8, 8));
    // smoothly sweep into a tight parallel 3-wire ribbon (centre spacing 1.24 mm for radius 0.62 mm) along the mat
    g.add(tube([
      [ex, top + 0.34, ez],
      [ex * 0.78 + rx * 0.22, 0.92, ez + 1.9],
      [ex * 0.35 + rx * 0.65, 0.66, 25.0],
      [rx, 0.63, 26.8],
      [rx, 0.63, 30.2],
      [cx * 0.72 + rx * 0.28, 1.15, 31.6],
      [cx, 1.45, 32.8],
      [cx, 1.45, 33.4],
    ], 0.62, mat(WIRE[i], 0.36, 0, { clearcoat: 0.3, clearcoatRoughness: 0.35 }), 64, 12));
    pins.push({ name, label: text, at: [cx, 1.45, 46.1], dir: [0, 0, 1], fit: 'socket' });
  });
  g.add(rbox(7.72, 2.6, 14, 0.18, M.housing, 0, 1.4, 39));
  for (let i = 0; i < 3; i++) {
    const cx = (i - 1) * 2.54;
    g.add(box(1.2, 1.2, 0.3, M.hole, cx, 1.45, 45.92), box(1.5, 0.16, 6.2, M.hole, cx, 2.65, 40.2), box(1.1, 0.12, 5, mat('#8f9396', 0.4, 0.9), cx, 2.66, 40.3), box(1.5, 0.16, 6.2, M.hole, cx, 0.15, 40.2));
    if (i) g.add(box(0.12, 0.3, 13.8, M.hole, cx - 1.27, 2.62, 39));
  }
  // single PointLight kept at decay 1.6 so light.js adopts it to the expected NeoPixel candela
  const glow = new THREE.PointLight('#fff', 0, 200, 1.6); glow.position.set(0, 14, 0); g.add(live(glow));
  const c = new THREE.Color(), sum = new THREE.Color(), hue = new THREE.Color(), white = new THREE.Color('#fff');
  const read = v => {
    const raw = v || [0, 0, 0], k = Math.max(raw[0], raw[1], raw[2]) / 255;
    if (k <= 0) return { k: 0, p: 0, r: 0, g: 0, b: 0 };
    return { k, p: k ** 0.42, r: (raw[0] / 255 / k) ** 2, g: (raw[1] / 255 / k) ** 2, b: (raw[2] / 255 / k) ** 2 };
  };
  return {
    pins, hull: [[44.5, 4, 44.5, 0, 2, 0], [19, 2.4, 10, 0, 1.2, 27], [8.6, 3, 15, 0, 1.4, 39]],
    update(s) {
      sum.set(0);
      const states = lights.map((_, i) => read(s.leds?.[i]));
      lights.forEach((L, i) => {
        const st = states[i], prev = states[(i - 1 + N) % N], next = states[(i + 1) % N];
        L.own.forEach(o => { o.visible = st.k > 0; });
        L.lw.visible = prev.k > 0; if (prev.k > 0) L.leftWall.color.setRGB(prev.r, prev.g, prev.b).multiplyScalar(0.85 * prev.p ** 1.1);
        L.rw.visible = next.k > 0; if (next.k > 0) L.rightWall.color.setRGB(next.r, next.g, next.b).multiplyScalar(0.85 * next.p ** 1.1);
        if (!st.k) return;
        hue.setRGB(st.r, st.g, st.b);
        c.setRGB((s.leds[i][0] / 255) ** 0.75, (s.leds[i][1] / 255) ** 0.75, (s.leds[i][2] / 255) ** 0.75); sum.add(c);
        // keep window, rim, board and mat strictly saturated hue; only a tight hot core bends toward white at high brightness
        L.disc.color.copy(hue).multiplyScalar(0.76 + 1.9 * st.p); L.disc.opacity = Math.min(1, 0.62 + 0.48 * st.p);
        const whiteMix = Math.max(0, (st.k - 0.14) / 0.86) ** 1.3 * 0.28;
        L.core.color.copy(hue).lerp(white, whiteMix);
        const coreLum = Math.max(0.28, 0.2126 * L.core.color.r + 0.7152 * L.core.color.g + 0.0722 * L.core.color.b);
        L.core.color.multiplyScalar((0.45 + 2.3 / coreLum) * st.p ** 1.55);
        L.rim.color.copy(hue).multiplyScalar(1.05 * st.p ** 1.1);
        L.boardWash.color.copy(hue).multiplyScalar(1.05 * st.p ** 1.1);
        // ultra-soft Gaussian tint on the pale neutral mat so light reads vividly without hard edges or clipping
        L.matSpill.color.copy(hue).multiplyScalar(0.92); L.matSpill.opacity = 0.16 * st.p ** 1.3;
        L.flare.color.copy(hue).multiplyScalar(0.24 * st.p ** 1.45);
      });
      const peak = Math.max(sum.r, sum.g, sum.b); if (peak) glow.color.copy(sum).multiplyScalar(1 / peak); glow.intensity = Math.min(peak, 16) * 4.2;
    },
  };
}
