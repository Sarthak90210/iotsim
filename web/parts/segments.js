// Segmented LED displays and colour TFT: single 5161AS digit, TM1637 4-digit clock module, 2.4" ILI9341 TFT.
import * as THREE from 'three';
import { M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, label, ink, print, pcb, tracks, route, header, joint, smd, pinRow, seat, roundRect, drill, live } from './kit.js';

const R = Math.PI / 2;
const IN = -5.5;                                                       // pin insertion depth into breadboard
const flat = o => { o.rotation.x = -R; o.castShadow = false; return o; };
const dot = (c, x, z, r, col) => { c.fillStyle = col; c.beginPath(); c.arc(x, z, r, 0, 7); c.fill(); };
const annulus = (r0, r1, m, x, y, z, down) => { const o = flat(mesh(new THREE.RingGeometry(r0, r1, 36), m, x, y, z)); if (down) o.rotation.x = R; return o; };
const rng = seed => { let s = seed; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; };
const viaDot = (c, x, z, rim, r = 0.28) => { dot(c, x, z, r, rim); dot(c, x, z, r * 0.44, '#07140d'); };
const vias = (c, n, seed, x0, z0, x1, z1, rim, r = 0.28) => {
  const next = rng(seed);
  for (let i = 0; i < n; i++) viaDot(c, x0 + next() * (x1 - x0), z0 + next() * (z1 - z0), rim, r);
};
/// Lifts breadboard parts when resting loose on the bench (`pose.y === 0`).
const stand = (g, spec, lift = 5.6) => {
  if ((spec.pose?.y || 0) > 0) return 0;
  for (const k of g.children) k.position.y += lift;
  return lift;
};
const lifted = (pins, y) => pins.map(p => ({ ...p, at: [p.at[0], p.at[1] + y, p.at[2]] }));
/// Caps specular reflection brightness so dark glass reflects the room without flaring into bloom.
const tame = (m, cap) => {
  m.onBeforeCompile = s => { s.fragmentShader = s.fragmentShader.replace('#include <opaque_fragment>', `outgoingLight = min( outgoingLight - totalEmissiveRadiance, vec3( ${cap.toFixed(3)} ) ) + totalEmissiveRadiance;\n#include <opaque_fragment>`); };
  m.customProgramCacheKey = () => 'tame' + cap;
  return m;
};
/// Soft studio environment for glass reflections and shiny solder/metal surfaces.
function studioEnv(mode = 'glass') {
  const env = print(256, 128, 1, c => {
    const f = c.createLinearGradient(0, 0, 0, 128);
    if (mode === 'metal') {
      f.addColorStop(0, '#f4f6f8'); f.addColorStop(0.35, '#c4beb2'); f.addColorStop(0.5, '#6a6358'); f.addColorStop(0.65, '#8f877a'); f.addColorStop(1, '#585249');
    } else {
      f.addColorStop(0, '#626a78'); f.addColorStop(0.42, '#22262e'); f.addColorStop(1, '#08090c');
    }
    c.fillStyle = f; c.fillRect(0, 0, 256, 128);
    const bars = mode === 'metal'
      ? [[12, 24, '#ffffff', 12, 98], [52, 24, '#605a50', 0, 128], [104, 20, '#fff8ea', 12, 96], [156, 26, '#5c554c', 0, 128], [206, 24, '#ffffff', 12, 96]]
      : [[26, 48, '#dfe7f2', 10, 42], [152, 42, '#a7b2c4', 18, 36]];
    for (const [x, w, col, y0, h] of bars) { c.filter = 'blur(4px)'; c.fillStyle = col; c.fillRect(x, y0, w, h); }
    c.filter = 'none';
  });
  env.mapping = THREE.EquirectangularReflectionMapping;
  return env;
}
/// Builds a subtly bevelled PCB mesh with separate top (0), edge/bevel (1) and bottom (2) material groups.
function bevelPcb({ w, d, t = 1.6, r = 1, y = 0, color, scale = 28, holes = [], pads = [], topDraw = () => {}, backDraw = () => {}, edge = '#3a3d3f', rough = 0.24, coat = 0.9, coatRough = 0.12, b = 0.08 }) {
  const shape = roundRect(w, d, r);
  for (const [x, z, hr] of [...holes, ...pads]) drill(shape, x, z, hr);
  const raw = new THREE.ExtrudeGeometry(shape, { depth: t - 2 * b, bevelEnabled: true, bevelSize: b, bevelThickness: b, bevelOffset: -b, bevelSegments: 2, curveSegments: 10 });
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
  const geo = new THREE.BufferGeometry();
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) {
    const src = g.attributes[name].array, arr = new Float32Array(order.length * size);
    for (let i = 0; i < order.length; i++) for (let c = 0; c < size; c++) arr[i * size + c] = src[order[i] * size + c];
    geo.setAttribute(name, new THREE.BufferAttribute(arr, size));
  }
  geo.addGroup(0, buckets[0].length, 0);
  geo.addGroup(buckets[0].length, buckets[1].length, 1);
  geo.addGroup(buckets[0].length + buckets[1].length, buckets[2].length, 2);

  const paint = (draw, mirror) => print(w, d, scale, c => {
    c.fillStyle = color; c.fillRect(0, 0, w, d); c.translate(w / 2, d / 2); if (mirror) c.scale(-1, 1);
    draw(c);
    for (const [x, z, , ring] of pads) dot(c, mirror ? -x : x, z, ring || 0.95, '#dfd7b2');
  });
  const bump = (draw, mirror) => print(w, d, scale, c => {
    c.fillStyle = '#505050'; c.fillRect(0, 0, w, d); c.translate(w / 2, d / 2); if (mirror) c.scale(-1, 1);
    c.filter = 'blur(0.4px)'; draw(c); c.filter = 'none';
  }, false);

  const top = mat('#ffffff', rough, 0, { map: paint(topDraw, false), bumpMap: bump(topDraw, false), bumpScale: 0.06, clearcoat: coat, clearcoatRoughness: coatRough });
  const side = mat(edge, 0.72);
  const bot = mat('#ffffff', rough, 0, { map: paint(backDraw, true), bumpMap: bump(backDraw, true), bumpScale: 0.06, clearcoat: coat, clearcoatRoughness: coatRough });
  return mesh(geo, [top, side, bot], 0, y, 0);
}
/// Draws an italic-slanted hexagonal 7-segment bar (`a..g`) as a Shape in [x, z] millimetres.
function segShape(cx, cz, len, thick, horizontal, slant = 0.14) {
  const h = len / 2, t = thick / 2, tip = Math.min(t * 0.92, len * 0.22);
  const raw = horizontal
    ? [[-h, 0], [-h + tip, -t], [h - tip, -t], [h, 0], [h - tip, t], [-h + tip, t]]
    : [[0, -h], [t, -h + tip], [t, h - tip], [0, h], [-t, h - tip], [-t, -h + tip]];
  return raw.map(([px, pz]) => [cx + px - (cz + pz) * slant, cz + pz]);
}
/// Builds a single 7-segment digit's 7 bevelled segment bars (a..g) centered at `(ox, topY, oz)`.
function makeDigitSegments(ox, topY, oz, w, h, thick, { slant = 0.14, gap = 0.22, dp = false, dpOff = [0, 0, 0.65] } = {}) {
  const hw = w / 2, hh = h / 2, hl = w - thick * 0.3 - gap * 2, vl = hh - thick * 0.25 - gap * 1.85;
  const defs = [
    [ox, oz - hh, hl, thick, true],               // a
    [ox + hw, oz - hh / 2, vl, thick, false],     // b
    [ox + hw, oz + hh / 2, vl, thick, false],     // c
    [ox, oz + hh, hl, thick, true],               // d
    [ox - hw, oz + hh / 2, vl, thick, false],     // e
    [ox - hw, oz - hh / 2, vl, thick, false],     // f
    [ox, oz, hl, thick, true],                    // g
  ];
  const offColor = new THREE.Color('#c9cccf'), litColor = new THREE.Color('#ff2216'), emitColor = new THREE.Color('#ff2c18');
  const segs = [];
  const makeMat = () => new THREE.MeshPhysicalMaterial({ color: '#c9cccf', roughness: 0.28, clearcoat: 0.78, clearcoatRoughness: 0.12, emissive: '#000000', emissiveIntensity: 0 });
  for (const [cx, cz, len, th, horiz] of defs) {
    const m = makeMat();
    const o = live(slab(segShape(cx, cz, len, th, horiz, slant), 0.14, m, 0, topY, 0, 0.03));
    o.castShadow = false;
    segs.push({ o, m });
  }
  if (dp) {
    const m = makeMat();
    const o = live(cyl(dpOff[2], 0.14, m, ox + dpOff[0], topY + 0.07, oz + dpOff[1], dpOff[2] * 0.96, 20));
    o.castShadow = false;
    segs.push({ o, m });
  }
  const apply = (segObj, level) => {
    const k = Math.min(1, Math.max(0, level));
    if (k <= 0.001) {
      segObj.m.color.copy(offColor); segObj.m.emissive.setRGB(0, 0, 0); segObj.m.emissiveIntensity = 0;
      return;
    }
    const p = k ** 0.52;
    segObj.m.color.copy(offColor).lerp(litColor, 0.4 + 0.6 * p);
    segObj.m.emissive.copy(emitColor);
    segObj.m.emissiveIntensity = 0.22 + 1.55 * p;
  };
  return { segs, apply, makeMat };
}
/// Subtle dot-matrix stamped housing text mimicking molded 7-segment part markings (`5161AS`).
function stampedText(c, text, x, y, size) {
  c.fillStyle = '#5c5458';
  c.font = `600 ${size}px monospace`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(text, x, y);
}

// ---- 1. Single 7-segment digit (5161AS, common cathode) ---------------------------------------

export function digit(g, spec) {
  // 5161AS dimensions: 12.6 mm wide x 19.0 mm deep x 8.0 mm tall, 10 pins on 2.54 mm pitch across 15.24 mm rows
  const W = 12.6, D = 19.0, H = 8.0, faceH = 0.45, rowZ = 7.62;
  const white = plastic('#ecebe6', 0.42, { clearcoat: 0.3, clearcoatRoughness: 0.42 });
  const face = mat('#1d1e20', 0.55, 0, { clearcoat: 0.28, clearcoatRoughness: 0.48 });

  // molded white body with the subtle stepped bottom notch between front & rear legs (matches 7_segment.png)
  g.add(rbox(W, H - faceH, D, 0.16, white, 0, (H - faceH) / 2, 0, 2));
  g.add(rbox(W - 0.12, faceH + 0.06, D - 0.12, 0.08, face, 0, H - faceH / 2 - 0.02, 0, 2));
  // recessed bottom notch shoulders tucked cleanly inside the wall footprint (zero Z-fighting)
  g.add(box(W - 0.6, 0.4, D - 6.0, mat('#d5d3cd', 0.6), 0, -0.1, 0));
  for (const s of [-1, 1]) g.add(box(0.5, 0.34, 2.0, white, s * (W / 2 - 0.55), 0.03, 0));
  // stamped "5161AS" part marking on the front white side wall (+z), matching 7_segment.png
  g.add(label(10.5, 4.2, 0, 3.8, D / 2 + 0.02, 48, c => {
    c.fillStyle = '#ecebe6'; c.fillRect(0, 0, 10.5, 4.2);
    stampedText(c, '5161AS', 5.25, 2.25, 1.8);
  }).rotateX(R));

  // 7 slanted hexagonal segments (a..g) + decimal point (dp), milky pale grey when unlit
  const { segs, apply } = makeDigitSegments(-0.6, H - 0.06, 0, 6.8, 12.6, 1.55, { slant: 0.14, gap: 0.22, dp: true, dpOff: [4.75, 6.1, 0.85] });
  segs.forEach(s => g.add(s.o));

  // 10 round tinned pins: front E D K1 C DP (+z), back G F K2 A B (-z), left to right
  const frontPins = ['E', 'D', 'K1', 'C', 'DP'], backPins = ['G', 'F', 'K2', 'A', 'B'];
  const pinTips = [];
  const addRow = (names, z, desc) => names.forEach((n, i) => {
    const x = (i - 2) * 2.54;
    g.add(cyl(0.24, 0.4 - IN, M.tin, x, (0.4 + IN) / 2, z, 0.24, 14));
    g.add(cyl(0.24, 0.22, M.tin, x, IN - 0.11, z, 0.12, 12));
    pinTips.push({ name: n, label: desc[i], at: [x, 0.5, z], fit: 'leg', probe: 1.6 });
  });
  addRow(frontPins, rowZ, ['segment E', 'segment D', 'common cathode 1', 'segment C', 'decimal point']);
  addRow(backPins, -rowZ, ['segment G', 'segment F', 'common cathode 2', 'segment A', 'segment B']);

  const glow = new THREE.PointLight('#ff2a18', 0, 48, 2); glow.position.set(0, H + 4, 0); glow.userData.candela = 0; g.add(live(glow));
  const lift = stand(g, spec);
  return {
    pins: lifted(pinTips, lift), legs: true, hull: [[W, H + 0.2, D, 0, H / 2 + lift, 0]],
    update(s) {
      const ma = s.ma || [];
      let sum = 0;
      for (let i = 0; i < 8; i++) { const lv = (ma[i] || 0) / 10; apply(segs[i], lv); sum += Math.min(1, Math.max(0, lv)); }
      glow.userData.candela = (sum / 8) * 0.006; glow.intensity = glow.userData.candela;
    },
  };
}

// ---- 2. TM1637 4-digit clock module (42 x 24 mm) ----------------------------------------------

export function clock4(g) {
  // No photo in .cache/photos/w2/; built to standard 42 x 24 mm TM1637 0.36" module dimensions.
  const W = 42, D = 24, y = 2.6, top = y + 1.6;
  const corners = [[-18.6, -9.6], [18.6, -9.6], [-18.6, 9.6], [18.6, 9.6]];
  const BLUE = '#0a4e8c', POUR = '#1060a6', TRACK = '#247cc4';
  const hdrNames = [['CLK', 'clock'], ['DIO', 'data'], ['V+', '3.3–5 V'], ['GND', 'ground']];
  const hdrX = -18.2, hdrZ = i => (i - 1.5) * 2.54;
  const hdrPads = hdrNames.map((_, i) => [hdrX, hdrZ(i), 0.5, 0.95]);
  // 12 through-hole LED module pins in two rows of 6 under the white digit block
  const modX0 = 3.0, modPads = [];
  for (let i = 0; i < 6; i++) {
    const px = modX0 + (i - 2.5) * 2.54;
    modPads.push([px, -5.08, 0.45, 0.85], [px, 5.08, 0.45, 0.85]);
  }
  const holes = corners.map(([x, z]) => [x, z, 1.1]);
  const allPads = [...hdrPads, ...modPads];

  // hollow nylon standoffs so M2 corner holes remain open and the back-side TM1637 clears the bench
  for (const [x, z] of corners) g.add(lathe([[1.1, 0], [1.75, 0], [1.82, 0.14], [1.82, y], [1.1, y], [1.1, 0]], M.nylon, x, 0, z, 24));

  const topCopper = c => {
    c.fillStyle = POUR; c.fillRect(-20.2, -11.2, 40.4, 22.4);
    for (const [x, z] of corners) dot(c, x, z, 2.75, BLUE);
    tracks(c, TRACK, 0.24, [
      ...hdrNames.map((_, i) => route([hdrX, hdrZ(i)], [-12.5, hdrZ(i) * 1.4], 0.45)),
      ...[0, 1, 2, 3, 4, 5].map(i => route([modX0 + (i - 2.5) * 2.54, -5.08], [modX0 + (i - 2.5) * 2.54, -8.5], 0.5)),
    ]);
    vias(c, 16, 41, -15, -9, 17, 9, TRACK, 0.24);
  };
  const backCopper = c => {
    c.fillStyle = POUR; c.fillRect(-20.2, -11.2, 40.4, 22.4);
    for (const [x, z] of corners) dot(c, -x, z, 2.75, BLUE);
    const lines = [];
    for (let i = 0; i < 6; i++) {
      const mx = -(modX0 + (i - 2.5) * 2.54);
      lines.push(route([mx, -5.08], [mx * 0.72 - 1.5, -2.9], 0.45));
      lines.push(route([mx, 5.08], [mx * 0.72 - 1.5, 2.9], 0.45));
    }
    hdrNames.forEach((_, i) => lines.push(route([-hdrX, hdrZ(i)], [10.5, hdrZ(i) * 0.8], 0.45)));
    tracks(c, TRACK, 0.22, lines);
    vias(c, 22, 53, -15, -9.2, 14, 9.2, TRACK, 0.24);
  };

  g.add(bevelPcb({
    w: W, d: D, t: 1.6, r: 1.0, y, color: BLUE, scale: 32, holes, pads: allPads, edge: '#243c52',
    topDraw: c => {
      topCopper(c);
      ['CLK', 'DIO', 'VCC', 'GND'].forEach((t, i) => ink(c, t, -15.4, hdrZ(i), 0.92, { align: 'left', weight: 700 }));
      c.strokeStyle = '#eef2f5'; c.lineWidth = 0.14; c.strokeRect(modX0 - 15.3, -7.2, 30.6, 14.4);
    },
    backDraw: c => {
      backCopper(c);
      ['CLK', 'DIO', 'VCC', 'GND'].forEach((t, i) => ink(c, t, 14.8, hdrZ(i), 1.05, { align: 'right', weight: 700 }));
      ink(c, 'TM1637', -modX0, -8.3, 1.45, { weight: 700 });
      ink(c, '4-DIGIT DISPLAY', -modX0, 8.6, 1.02);
      ink(c, 'U1', -modX0 - 7.8, 0, 0.95);
      for (const [x, z, t] of [[8.5, -5.2, 'R1'], [8.5, -2.5, 'R2'], [8.5, 2.5, 'C1'], [8.5, 5.2, 'C2']]) {
        c.fillStyle = '#dfd7b2'; c.fillRect(x - 1.3, z - 0.65, 0.85, 1.3); c.fillRect(x + 0.45, z - 0.65, 0.85, 1.3);
        c.strokeStyle = '#eef2f5'; c.lineWidth = 0.11; c.strokeRect(x - 1.55, z - 0.85, 3.1, 1.7);
        ink(c, t, x + 2.8, z, 0.85);
      }
    },
  }));

  const env = studioEnv('metal'), solderMat = mat('#d9dde0', 0.22, 1, { envMap: env, envMapIntensity: 1.2 });
  for (const [x, z] of corners) g.add(annulus(1.1, 2.05, solderMat, x, top + 0.02, z), annulus(1.1, 2.05, solderMat, x, y - 0.02, z, true));
  // 12 backside solder joints for the LED module + 4 solder joints for the right-angle header
  for (const [px, pz] of modPads) g.add(lathe([[0.82, 0], [0.64, 0.22], [0.42, 0.56], [0.24, 0.8], [0, 0.84]], solderMat, px, y, pz, 14).rotateX(Math.PI));
  for (const [px, pz] of hdrPads) {
    g.add(lathe([[0.9, 0], [0.7, 0.24], [0.46, 0.6], [0.26, 0.88], [0, 0.92]], solderMat, px, top, pz, 14));
    g.add(lathe([[0.9, 0], [0.7, 0.24], [0.46, 0.6], [0.26, 0.88], [0, 0.92]], solderMat, px, y, pz, 14).rotateX(Math.PI));
  }

  // back-side components: TM1637 SOP-20 chip sized so gull-wing legs stay clear of the z = +-5.08 solder rows
  const back = new THREE.Group(); back.position.y = y; back.rotation.z = Math.PI;
  back.add(smd.soic(-modX0, 0, 0, R, 10, 5.2, 12.2, ['TM1637']));
  for (const [x, z, k, t] of [[8.5, -5.2, 'r', '103'], [8.5, -2.5, 'r', '103'], [8.5, 2.5, 'c', ''], [8.5, 5.2, 'c', '']]) back.add(smd.chip(x, 0, z, 0, k, [1.6, 0.8], t));
  g.add(back);

  // front 4-digit 0.36" LED module (30.2 x 14.0 x 7.2 mm) with white walls and smoked dark face
  const MW = 30.2, MD = 14.0, MH = 7.2;
  const white = plastic('#ecebe6', 0.42, { clearcoat: 0.3, clearcoatRoughness: 0.42 });
  const face = mat('#18191c', 0.42, 0, { clearcoat: 0.88, clearcoatRoughness: 0.08, envMap: studioEnv('glass'), envMapIntensity: 0.6 });
  g.add(rbox(MW, MH - 0.5, MD, 0.16, white, modX0, top + (MH - 0.5) / 2, 0, 2));
  g.add(rbox(MW - 0.14, 0.55, MD - 0.14, 0.08, face, modX0, top + MH - 0.28, 0, 2));
  // subtle thin dark seam + side marking matching generic 0.36" clock displays
  g.add(label(11, 3.8, modX0, top + 3.4, MD / 2 + 0.02, 48, c => {
    c.fillStyle = '#ecebe6'; c.fillRect(0, 0, 11, 3.8);
    stampedText(c, '3461BS', 5.5, 2.0, 1.9);
  }).rotateX(R));

  // 4 slanted 7-segment digits + central 2-dot colon between digits 1 and 2
  const dXs = [-10.4, -3.9, 3.9, 10.4].map(dx => modX0 + dx);
  const digits = dXs.map(dx => makeDigitSegments(dx, top + MH - 0.02, 0, 4.45, 8.9, 1.05, { slant: 0.14, gap: 0.16, dp: false }));
  digits.forEach(d => d.segs.forEach(s => g.add(s.o)));
  const colonMat = digits[0].makeMat();
  const colonDots = [-1.95, 1.95].map(dz => {
    const o = live(cyl(0.56, 0.14, colonMat, modX0 - dz * 0.14, top + MH + 0.05, dz, 0.54, 20));
    o.castShadow = false; g.add(o); return o;
  });

  // right-angle 4-pin header protruding left (-x) matching catalog pin order CLK, DIO, V+, GND
  const pins = hdrNames.map(([name, text], i) => {
    const z = hdrZ(i), py = top + 1.27;
    g.add(box(2.5, 2.5, 2.45, M.housing, hdrX - 1.5, py, z));
    g.add(box(7.8, 0.64, 0.64, M.gold, hdrX - 3.6, py, z));
    g.add(box(0.64, 2.0, 0.64, M.gold, hdrX, py - 0.9, z));
    return { name, label: text, at: [hdrX - 7.5, py, z], dir: [-1, 0, 0], fit: 'male', probe: 4 };
  });

  const glow = new THREE.PointLight('#ff2a18', 0, 75, 2); glow.position.set(modX0, top + MH + 6, 0); glow.userData.candela = 0; g.add(live(glow));
  return {
    pins, hull: [[W, top + MH + 0.4, D, 0, (top + MH) / 2, 0], [8, 3, 11, hdrX - 4, top + 1.27, 0]],
    update(s) {
      const br = s.bright ?? 0, segArr = s.segs || [];
      let sum = 0;
      digits.forEach((d, di) => {
        const mask = segArr[di] || 0;
        for (let b = 0; b < 7; b++) { const lv = ((mask >> b) & 1) * br; d.apply(d.segs[b], lv); sum += lv; }
      });
      const colLv = ((segArr[1] || 0) & 0x80 ? 1 : 0) * br;
      if (colLv > 0.001) {
        const p = Math.min(1, colLv) ** 0.52;
        colonMat.color.set('#c9cccf').lerp(new THREE.Color('#ff2216'), 0.4 + 0.6 * p);
        colonMat.emissive.set('#ff2c18'); colonMat.emissiveIntensity = 0.22 + 1.55 * p;
      } else {
        colonMat.color.set('#c9cccf'); colonMat.emissive.set('#000000'); colonMat.emissiveIntensity = 0;
      }
      glow.userData.candela = ((sum + colLv * 2) / 30) * 0.014; glow.intensity = glow.userData.candela;
    },
  };
}

// ---- 3. 2.4" 240x320 ILI9341 SPI TFT module (red PCB) -----------------------------------------

export function tft(g) {
  // No photo in .cache/photos/w2/; built to real 2.4" red SPI ILI9341 PCB dimensions (42.7 x 77.2 mm).
  const W = 42.7, D = 77.2, y = 4.4, top = y + 1.6;
  const corners = [[-18.25, -35.5], [18.25, -35.5], [-18.25, 35.5], [18.25, 35.5]];
  const hdrNames = [['V+', '3.3–5 V'], ['GND', 'ground'], ['CS', 'chip select'], ['RST', 'reset'], ['DC', 'data/cmd'], ['MOSI', 'SPI in'], ['SCK', 'SPI clock'], ['LED', 'backlight'], ['MISO', 'SPI out']];
  const hdrLabels = ['VCC', 'GND', 'CS', 'RST', 'DC', 'MOSI', 'SCK', 'LED', 'MISO'];
  const hdrZ = -35.8, sdPads = [[-3.81, 35.6], [-1.27, 35.6], [1.27, 35.6], [3.81, 35.6]].map(([x, z]) => [x, z, 0.5, 0.92]);
  const hdrPads = seat(hdrNames.length, hdrZ), holes = corners.map(([x, z]) => [x, z, 1.55]);
  const RED = '#a8161a', POUR = '#bd1e22', TRACK = '#dc3c3e';
  const env = studioEnv('metal'), glassEnv = studioEnv('glass'), solderMat = mat('#d9dde0', 0.22, 1, { envMap: env, envMapIntensity: 1.2 });

  // hollow brass standoffs holding the backside SD card slot clear of the bench
  const brass = mat('#d9b866', 0.26, 1, { envMap: env, envMapIntensity: 1.35 });
  for (const [x, z] of corners) g.add(lathe([[1.55, 0], [2.25, 0], [2.35, 0.16], [2.35, y - 0.16], [2.25, y], [1.55, y], [1.55, 0]], brass, x, 0, z, 6));

  const topCopper = c => {
    c.fillStyle = POUR; c.fillRect(-20.4, -37.6, 40.8, 75.2);
    for (const [x, z] of corners) dot(c, x, z, 3.3, RED);
    tracks(c, TRACK, 0.28, hdrNames.map((_, i) => route([(i - 4) * 2.54, hdrZ], [(i - 4) * 1.9, -30.5], 0.5)));
    tracks(c, TRACK, 0.24, [0, 1, 2, 3].map(i => route([(i - 1.5) * 2.54, 35.6], [(i - 1.5) * 1.8, 31], 0.5)));
    vias(c, 24, 71, -18, -33, 18, -29.5, TRACK, 0.28);
    vias(c, 16, 73, -16, 30.5, 16, 34.5, TRACK, 0.28);
  };
  const backCopper = c => {
    c.fillStyle = POUR; c.fillRect(-20.4, -37.6, 40.8, 75.2);
    for (const [x, z] of corners) dot(c, -x, z, 3.3, RED);
    const lines = [];
    hdrNames.forEach((_, i) => {
      const px = (4 - i) * 2.54;
      lines.push(route([px, hdrZ], [px * 0.65, -24 + (i % 3) * 1.6], 0.48));
      lines.push(route([px * 0.65, -24 + (i % 3) * 1.6], [(i - 4) * 1.4, -15.5], 0.5));
    });
    for (let i = 0; i < 12; i++) lines.push(route([-10 + i * 1.8, -14.5], [-10 + i * 1.8, -2.5], 0.5));
    tracks(c, TRACK, 0.24, lines);
    vias(c, 42, 79, -18, -30, 18, 31, TRACK, 0.28);
  };

  g.add(bevelPcb({
    w: W, d: D, t: 1.6, r: 1.2, y, color: RED, scale: 26, holes, pads: [...hdrPads, ...sdPads], edge: '#6d3028',
    topDraw: c => {
      topCopper(c);
      c.fillStyle = '#dfd7b2'; c.fillRect(-4 * 2.54 - 0.92, hdrZ - 0.92, 1.84, 1.84);
      hdrLabels.forEach((t, i) => ink(c, t, (i - 4) * 2.54, hdrZ + 2.35, 0.85, { weight: 700, turn: -R }));
      ['SD_CS', 'MOSI', 'MISO', 'SCK'].forEach((t, i) => ink(c, t, (i - 1.5) * 2.54, 33.4, 0.72));
    },
    backDraw: c => {
      backCopper(c);
      c.fillStyle = '#dfd7b2'; c.fillRect(4 * 2.54 - 0.92, hdrZ - 0.92, 1.84, 1.84);
      hdrLabels.forEach((t, i) => ink(c, t, (4 - i) * 2.54, hdrZ + 2.6, 0.85, { weight: 700, turn: -R }));
      ink(c, '2.4" TFT  SPI', 0, -29.8, 1.45, { weight: 700 });
      ink(c, '240x320  ILI9341', 0, -27.2, 1.12);
      ink(c, 'U1', -9.2, -19.2, 1.1); ink(c, 'Q1', 9.8, -19.4, 1.05); ink(c, 'J1', 12.2, -23.8, 1.05);
      // J1 3.3V / 5V jumper pads
      c.fillStyle = '#dfd7b2'; c.fillRect(10.8, -22.5, 1.1, 1.1); c.fillRect(12.5, -22.5, 1.1, 1.1);
      // 37-pin soldered FPC ribbon fingers across the lower-mid back
      c.strokeStyle = '#eef2f5'; c.lineWidth = 0.14; c.strokeRect(-14.8, -7.2, 29.6, 2.8);
      for (let i = 0; i < 36; i++) {
        c.fillStyle = '#dfd7b2'; c.fillRect(-14.4 + i * 0.8, -6.9, 0.44, 2.2);
        c.fillStyle = '#bcc1c5'; c.fillRect(-14.4 + i * 0.8, -6.3, 0.44, 1.0);
      }
      ink(c, 'SD CARD', 0, 29.4, 1.15, { weight: 700 });
    },
  }));
  for (const [x, z] of corners) g.add(annulus(1.55, 2.65, M.gold, x, top + 0.02, z), annulus(1.55, 2.65, M.gold, x, y - 0.02, z, true));

  // back-side hardware: full-size steel SD slot, AMS1117 regulator, Q1 transistor, passives and amber FPC fold
  // stamped brushed stainless-steel SD card slot with lid cutout and stiffener ribs
  const steel = mat('#cfd4d8', 0.28, 1, { envMap: env, envMapIntensity: 1.25 });
  const rib = mat('#aeb4b9', 0.34, 0.95, { envMap: env, envMapIntensity: 1.1 });
  const back = new THREE.Group(); back.position.y = y; back.rotation.z = Math.PI;
  back.add(rbox(26.2, 2.75, 28.0, 0.25, steel, 0, 1.38, 12.2, 2));
  back.add(box(14, 0.14, 3.8, M.hole, 0, 2.75, 25.0), box(22, 0.08, 0.28, rib, 0, 2.76, 2.2), box(18, 0.07, 0.55, rib, 0, 2.76, 9.5), box(18, 0.07, 0.55, rib, 0, 2.76, 17.5));
  for (const s of [-1, 1]) for (const pz of [2.5, 19.5]) back.add(box(1.6, 0.45, 2.8, solderMat, s * 13.4, 0.22, pz));
  for (let i = 0; i < 9; i++) back.add(box(1.0, 0.36, 1.4, solderMat, (i - 4) * 2.2, 0.18, -2.1));
  back.add(smd.sot223(-9.2, 0, -21.8, 0, ['AMS1117', '3.3']), smd.sot23(9.8, 0, -21.2, 0, 'J3Y'));
  for (const [x, z, k, t] of [[-1.5, -21.8, 'c', ''], [2.0, -21.8, 'c', ''], [5.4, -21.8, 'r', '103'], [-1.5, -17.5, 'r', '103'], [2.0, -17.5, 'r', '3R3'], [5.4, -17.5, 'c', '']]) back.add(smd.chip(x, 0, z, 0, k, [1.6, 0.8], t));
  back.add(box(29.0, 0.12, 4.2, mat('#c98418', 0.42, 0.2), 0, 0.08, -9.2));
  g.add(back);

  // front LCD module: white plastic backlight carrier, glossy black border, tiny amber FPC chin, real TFT glass
  const MW = 42.2, MD = 59.6, MH = 3.2, mz = 0.5;
  const white = plastic('#efeee8', 0.38, { clearcoat: 0.32, clearcoatRoughness: 0.38 });
  const bezel = mat('#121417', 0.22, 0.1, { clearcoat: 0.9, clearcoatRoughness: 0.08, envMap: glassEnv, envMapIntensity: 0.9 });
  g.add(rbox(MW, MH, MD, 0.25, white, 0, top + MH / 2, mz, 2));
  g.add(rbox(MW - 1.2, 0.55, MD - 1.6, 0.15, bezel, 0, top + MH + 0.18, mz, 2));
  // subtle amber flex strip peeking under the bottom bezel edge
  g.add(box(22.0, 0.16, 1.4, mat('#c98418', 0.45, 0.25), 0, top + 0.08, mz + MD / 2 + 0.5));

  // exact 3:4 active display area (36.72 x 48.96 mm) for 240 x 320 RGB565 frame
  const cv = document.createElement('canvas'); cv.width = 240; cv.height = 320;
  const ctx = cv.getContext('2d'), imgData = ctx.createImageData(240, 320);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 240, 320);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 16;
  const offCol = new THREE.Color('#1d232b'), litCol = new THREE.Color('#27303d');
  const screenMat = tame(new THREE.MeshPhysicalMaterial({ color: '#20252d', roughness: 0.08, clearcoat: 1, clearcoatRoughness: 0.04, envMap: glassEnv, envMapIntensity: 0.85, emissive: '#000000', emissiveMap: tex, emissiveIntensity: 0 }), 0.14);
  const screen = live(flat(mesh(new THREE.PlaneGeometry(36.72, 48.96), screenMat, 0, top + MH + 0.47, mz - 1.4)));
  g.add(screen);

  // 9-pin male header pointing up along the top edge matching catalog order
  const pins = pinRow(g, hdrNames, hdrZ, top);
  let lastV;
  const drawFrame = b64 => {
    if (!b64) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 240, 320); tex.needsUpdate = true; return; }
    const raw = atob(b64), dst = imgData.data;
    const len = Math.min(240 * 320, raw.length >> 1);
    for (let i = 0; i < len; i++) {
      const o = i * 2, p = raw.charCodeAt(o) | (raw.charCodeAt(o + 1) << 8), d = i * 4;
      dst[d] = Math.round(((p >> 11) & 31) * 255 / 31);
      dst[d + 1] = Math.round(((p >> 5) & 63) * 255 / 63);
      dst[d + 2] = Math.round((p & 31) * 255 / 31);
      dst[d + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    tex.needsUpdate = true;
  };
  return {
    pins, hull: [[W, top + MH + 0.6, D, 0, (top + MH) / 2, 0], [26.2, 3, 28, 0, y - 1.4, 12.2]],
    update(s) {
      // redraw the 240x320 RGB565 frame ONLY when `v` changes
      if (s.v !== lastV) { lastV = s.v; if (s.frame !== undefined) drawFrame(s.frame); }
      const light = Math.min(1, Math.max(0, s.light ?? 0));
      screenMat.color.copy(offCol).lerp(litCol, light * 0.6);
      screenMat.emissive.setRGB(1, 1, 1);
      screenMat.emissiveIntensity = 1.15 * light;
    },
  };
}
