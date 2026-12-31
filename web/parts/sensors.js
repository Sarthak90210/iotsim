// Sensor modules: distance, temperature and humidity, movement, tilt.
import * as THREE from 'three';
import { M, mat, plastic, studio, mesh, box, rbox, cyl, lathe, slab, group, label, ink, print, pcb, tracks, header, joint, smd, live, grip, turn } from './kit.js';
import { real } from './models.js';

const R = Math.PI / 2;

/// A moulded plate: an (x, y) outline, `d` thick from z = `z` towards the viewer, edges rounded by `b`.
function s_plate(shape, z, d, b, m, curve = 14, bseg = 3) {
  const g = new THREE.ExtrudeGeometry(shape, { depth: d - 2 * b, bevelEnabled: b > 0, bevelSize: b, bevelThickness: b, bevelOffset: -b, bevelSegments: bseg, curveSegments: curve });
  g.translate(0, 0, b);
  return mesh(g, m, 0, 0, z);
}
const s_hole = (shape, x, y, r) => { const p = new THREE.Path(); p.absarc(x, y, r, 0, Math.PI * 2, true); shape.holes.push(p); return shape; };

/// Bare FR4 at a board's cut edges: cool pale greenish tan (resists warming into yellow under bench light).
const s_fr4 = mat('#aeb8a7', 0.78);
const s_silver = mat('#e3e7eb', 0.23, 0.9, { envMap: studio, envMapIntensity: 1.35 });
const s_gold = mat('#ecc86e', 0.22, 0.94, { envMap: studio, envMapIntensity: 1.4 });
/// Subtle rippled solder bump and roughness maps so domes catch uneven molten highlights.
const s_solderBump = print(64, 64, 1, c => {
  const g = c.createRadialGradient(32, 32, 2, 32, 32, 32);
  g.addColorStop(0, '#888'); g.addColorStop(0.25, '#a0a0a0'); g.addColorStop(0.45, '#727272'); g.addColorStop(0.68, '#989898'); g.addColorStop(0.88, '#787878'); g.addColorStop(1, '#848484');
  c.fillStyle = g; c.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 65; i++) { const x = (i * 19.3) % 64, y = (i * 37.7) % 64; c.fillStyle = i % 2 ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)'; c.beginPath(); c.arc(x, y, 2.5 + (i % 4), 0, 7); c.fill(); }
}, false);
const s_solderRough = print(64, 64, 1, c => {
  c.fillStyle = '#242424'; c.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 40; i++) { c.fillStyle = i % 3 ? 'rgba(95,95,95,0.28)' : 'rgba(20,20,20,0.35)'; c.beginPath(); c.arc((i * 23.1) % 64, (i * 17.9) % 64, 3 + (i % 5), 0, 7); c.fill(); }
}, false);
const s_solder = mat('#edf1f4', 0.14, 0.94, { envMap: studio, envMapIntensity: 1.55, bumpMap: s_solderBump, bumpScale: 0.055, roughnessMap: s_solderRough });
const s_joint = (x, y, z, r = 0.95, h = 0.9) => lathe([[r, 0], [r * 0.72, h * 0.22], [r * 0.48, h * 0.6], [r * 0.4, h], [0, h]], s_solder, x, y, z, 14);
/// Fine horizontal layer-line / polymer grain texture for 3D-printed or moulded brackets.
const s_printTex = (() => {
  const t = print(64, 64, 1, c => {
    for (let y = 0; y < 64; y++) {
      const band = 112 + Math.sin(y * 1.45) * 32 + ((y * 17) % 9) - 4;
      c.fillStyle = `rgb(${band},${band},${band})`; c.fillRect(0, y, 64, 1);
    }
    for (let i = 0; i < 220; i++) { c.fillStyle = i % 2 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'; c.fillRect((i * 29) % 64, (i * 41) % 64, 2, 1); }
  }, false);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(0.35, 0.35);
  return t;
})();
const s_bracket = mat('#464b52', 0.56, 0.02, { clearcoat: 0.08, clearcoatRoughness: 0.52, bumpMap: s_printTex, bumpScale: 0.12 });

const s_board = o => { const board = pcb(o), [face] = board.material; face.clearcoat = 0.22; face.roughness = 0.46; board.material = [face, s_fr4]; return board; };
/// The printed underside of a board: silk, pads and whatever `draw` adds, with the holes cut out.
function s_back(w, d, r, y, color, holes, draw, scale = 30) {
  const map = print(w, d, scale, c => {
    c.fillStyle = color; c.beginPath(); c.roundRect(0, 0, w, d, r); c.fill(); c.translate(w / 2, d / 2);
    draw(c);
    c.globalCompositeOperation = 'destination-out';
    for (const [x, z, hr] of holes) { c.beginPath(); c.arc(x, -z, hr, 0, 7); c.fill(); }
  });
  return turn(mesh(new THREE.PlaneGeometry(w, d), mat('#ffffff', 0.46, 0, { map, alphaTest: 0.5, clearcoat: 0.22, clearcoatRoughness: 0.3 }), 0, y, 0), R);
}
/// A lean breakaway pin-header housing block (chamfered octagon per pin, matching kit.js).
const s_headerCell = (m, x, y, z, w = 2.5) => slab([[-1.25, -0.75], [-0.75, -1.25], [0.75, -1.25], [1.25, -0.75], [1.25, 0.75], [0.75, 1.25], [-0.75, 1.25], [-1.25, 0.75]], w, m, x, y, z);

/// A chip part with tinned ends and shiny solder fillets, long side along x before turning by `a`.
function s_chip(x, y, z, a, body, text = '', l = 2.3, w = 1.15, h = 0.62, topHex = '#141517') {
  const g = group(rbox(l - 0.74, h, w, 0.08, body, 0, h / 2 + 0.04, 0, 1));
  for (const s of [-1, 1]) g.add(
    rbox(0.48, h + 0.06, w + 0.06, 0.1, s_silver, s * (l / 2 - 0.24), h / 2 + 0.04, 0, 1),
    rbox(0.62, 0.28, w + 0.16, 0.12, s_solder, s * (l / 2 - 0.02), 0.13, 0, 1),
  );
  if (text) g.add(label(l - 0.94, w * 0.92, 0, h + 0.045, 0, 120, c => { c.fillStyle = topHex; c.fillRect(0, 0, l, w); ink(c, text, (l - 0.94) / 2, w * 0.46, w * 0.56); }));
  g.position.set(x, y, z); g.rotation.y = a;
  return g;
}

/// Low-poly dense SMD passive for crowded PCB backs, with oversized bright solder fillets.
function s_densePart(x, z, a, kind, l, w, mRes, mCap, mBlueRes, text = '') {
  const h = kind === 'c' ? w * 0.72 : 0.42;
  const body = kind === 'c' ? mCap : kind === 'b' ? mBlueRes : mRes;
  const g = group(box(l - 0.5, h, w, body, 0, h / 2 + 0.04, 0));
  for (const s of [-1, 1]) g.add(
    box(0.32, h + 0.04, w + 0.04, s_silver, s * (l / 2 - 0.16), h / 2 + 0.04, 0),
    rbox(0.46, 0.26, w + 0.18, 0.1, s_solder, s * (l / 2 - 0.03), 0.12, 0, 1),
  );
  if (text) g.add(label(l - 0.58, w * 0.9, 0, h + 0.046, 0, 90, c => {
    c.fillStyle = kind === 'b' ? '#2c5a6c' : '#181a1c'; c.fillRect(0, 0, l, w);
    ink(c, text, (l - 0.58) / 2, w * 0.46, w * 0.52, { color: '#d7dde0' });
  }));
  g.position.set(x, 0, z); g.rotation.y = a;
  return g;
}

/// Gull-wing SOIC with sharp body bevels and printed markings (n legs per side).
function s_soic(x, z, a, n, w, l, lines, { pitch = 1.27, inkColor = '#989ea2', size = 0.72, textTurn = 0 } = {}) {
  const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = a;
  g.add(rbox(w, 1.38, l, 0.1, mat('#23262a', 0.66), 0, 0.9, 0, 1), cyl(0.32, 0.02, mat('#3e4347', 0.55), -w / 2 + 0.7, 1.6, -l / 2 + 0.7, 0.32, 12));
  for (let i = 0; i < n; i++) for (const s of [-1, 1]) {
    const pz = (i - (n - 1) / 2) * pitch;
    g.add(box(0.45, 0.18, 0.42, s_silver, s * (w / 2 + 0.18), 0.72, pz), box(0.18, 0.68, 0.42, s_silver, s * (w / 2 + 0.4), 0.44, pz), box(0.68, 0.18, 0.44, s_silver, s * (w / 2 + 0.72), 0.15, pz), box(0.75, 0.16, 0.54, s_solder, s * (w / 2 + 0.74), 0.08, pz));
  }
  const lw = w * 0.78, ld = l * 0.8;
  g.add(label(lw, ld, 0, 1.6, 0, 90, c => {
    c.fillStyle = '#1b1c1e'; c.fillRect(0, 0, lw, ld);
    c.translate(lw / 2, ld / 2); c.rotate(textTurn);
    lines.forEach((t, i) => ink(c, t, 0, (i - (lines.length - 1) / 2) * size * 1.28, size, { color: inkColor, weight: 500 }));
  }));
  return g;
}

export function sonar(g, spec) {
  const names = [['V+', '5 V'], ['TRIG', 'trigger input'], ['ECHO', 'echo output, 5 V'], ['GND', 'ground']], cy = 11.2, W = 45.4, D = 20.4;
  const zb = 1.85, zf = zb + 0.6, back = zb - 0.6;
  const holes = [[-21.2, -8.6, 0.9], [21.2, -8.6, 0.9], [-21.2, 8.6, 0.9], [21.2, 8.6, 0.9]];
  const xs = names.map((_, i) => (i - 1.5) * 2.54);
  const board = s_board({ w: W, d: D, t: 1.2, r: 1, y: -0.6, color: '#186694', holes: [...holes, ...xs.map(x => [x, 8.1, 0.45])], draw: c => {
    for (const side of [-1, 1]) tracks(c, '#2d8cc0', 0.45, [[[side * 3.8, 8.1], [side * 3.8, 1], [side * 5.6, -0.8], [side * 5.6, -5]], [[side * 1.3, 1.6], [side * 1.3, -2], [side * 4.4, -5], [side * 9, -5]], [[side * 20, -5], [side * 20, 5], [side * 17, 8]]]);
    for (const [x, z] of holes) { c.strokeStyle = '#d3d8da'; c.lineWidth = 0.45; c.beginPath(); c.arc(x, z, 1.15, 0, 7); c.stroke(); }
    for (const x of xs) { c.fillStyle = '#d3d8da'; c.beginPath(); c.arc(x, 8.1, 0.98, 0, 7); c.fill(); }
    ink(c, 'HC-SR04', 0, -3.1, 1.78, { weight: 700, color: '#ffffff' });
    ['Vcc', 'Trig', 'Echo', 'Gnd'].forEach((n, i) => ink(c, n, xs[i], 6.95, 1.24, { turn: -R, align: 'left', weight: 700, color: '#ffffff' }));
    ink(c, 'T', -18.4, 8.3, 3, { weight: 500, color: '#ffffff' }); ink(c, 'R', 18.4, 8.3, 3, { weight: 500, color: '#ffffff' });
  } });
  const tilt = group(board); tilt.rotation.x = R; tilt.position.set(0, cy, zb); g.add(tilt);

  // two transducers: spun aluminium can, bright silvery-champagne cone clearly visible behind fine wire mesh
  const alu = mat('#e5e8ec', 0.24, 0.88, { envMap: studio, envMapIntensity: 1.35 }), inside = mat('#232528', 0.72, 0.35, { side: THREE.DoubleSide });
  const cone = mat('#e2dcd0', 0.22, 0.8, { envMap: studio, envMapIntensity: 1.25, side: THREE.DoubleSide, emissive: '#948d80', emissiveIntensity: 0.22 });
  const dustCap = mat('#f2efe8', 0.18, 0.85, { envMap: studio, envMapIntensity: 1.35, side: THREE.DoubleSide, emissive: '#a29c90', emissiveIntensity: 0.2 });
  const mesh2d = print(12.6, 12.6, 48, c => {
    c.strokeStyle = 'rgba(14,16,18,0.92)'; c.lineWidth = 0.135;
    c.translate(6.3, 6.3); c.rotate(0.55); c.translate(-6.3, -6.3);
    for (let i = -20; i <= 20; i++) { const o = 6.3 + i * 0.78; c.beginPath(); c.moveTo(o, 0); c.lineTo(o, 12.6); c.moveTo(0, o); c.lineTo(12.6, o); c.stroke(); }
  });
  const net = mat('#222426', 0.4, 0.45, { map: mesh2d, transparent: true, depthWrite: false });
  for (const x of [-13.2, 13.2]) {
    const screen = turn(mesh(new THREE.CircleGeometry(6.28, 48), net, 0, 10.9, 0), -R);
    screen.castShadow = false; // otherwise the opaque disc quad casts a solid black shadow over the cone
    const can = group(
      lathe([[0, 0], [8, 0], [8, 10.9], [7.92, 11.5], [7.6, 11.9], [7.1, 12], [6.6, 11.85], [6.32, 11.45], [6.25, 10.8]], alu, 0, 0, 0, 64),
      lathe([[6.25, 10.8], [6.2, 2.2], [0, 2.2]], inside, 0, 0, 0, 48),
      lathe([[0.9, 4.4], [2.4, 5.2], [4.2, 7.1], [5.65, 9.6], [6.05, 9.7]], cone, 0, 0, 0, 40),
      lathe([[1.55, 4.45], [1.32, 5.2], [0.78, 5.95], [0, 6.25]], dustCap, 0, 0, 0, 28),
      screen);
    can.position.set(x, cy, zf); can.rotation.x = R; g.add(can);
  }
  // oval HC-49S crystal above the HC-SR04 silkscreen with laser marking
  const xtal = group(real('crystal', { '42,42,42': mat('#f5f7f8', 0.24, 0.82, { envMap: studio, envMapIntensity: 1.35 }), else: null }, -2.45));
  xtal.scale.setScalar(0.88); xtal.rotation.x = R; xtal.position.set(0, cy + 7.3, zf); g.add(xtal);
  const xtalMark = label(6.4, 2.5, 0, cy + 7.3, zf + 3.63, 80, c => ink(c, '4.000', 3.2, 1.28, 1.85, { color: '#4f555a', weight: 600 }), { transparent: true });
  xtalMark.rotation.x = 0; g.add(xtalMark);

  // rear component layout matched to sonar_back.jpg (rear local x = -world x, local y = -world z, local z = +world y)
  const parts = [
    // top row across the entire board
    [20.2, 8.2, R, 'b', 1.6, 0.85], [18.4, 8.2, R, 'c', 1.6, 0.85], [16.5, 8.2, R, 'b', 1.6, 0.85], [14.7, 8.2, R, 'c', 1.6, 0.85],
    [13.0, 8.2, R, 'b', 1.6, 0.85], [8.5, 8.2, R, 'b', 1.6, 0.85], [6.8, 8.2, R, 'b', 1.6, 0.85], [4.9, 8.2, R, 'c', 1.6, 0.85],
    [2.7, 8.2, R, 'r', 1.6, 0.85, '103'], [-1.1, 8.2, R, 'c', 1.6, 0.85], [-3.8, 8.2, R, 'c', 1.6, 0.85], [-6.1, 8.2, R, 'b', 1.6, 0.85],
    [-8.9, 8.2, 0, 'r', 1.6, 0.85, '103'], [-19.4, 8.2, R, 'c', 1.8, 0.95], [-21.1, 8.2, R, 'c', 1.8, 0.95],
    // left strip above U3 (R7, R18, R13, C13)
    [20.8, 4.9, 0, 'b', 1.6, 0.82], [18.4, 4.9, 0, 'b', 1.6, 0.82], [15.8, 4.9, 0, 'b', 1.6, 0.82], [13.5, 4.8, R, 'b', 1.6, 0.82],
    // dense vertical cluster between U3 and U1
    [10.2, 3.3, R, 'c', 1.6, 0.85], [10.2, 0.6, R, 'c', 1.6, 0.85], [8.4, 3.3, R, 'r', 1.6, 0.82, '472'], [8.4, 0.6, R, 'r', 1.6, 0.82, '103'],
    [7.2, 5.2, 0, 'b', 1.6, 0.82], [7.2, -1.8, 0, 'b', 1.6, 0.82], [9.2, -3.5, 0, 'c', 1.6, 0.85], [6.8, -3.5, R, 'r', 1.6, 0.82, '104'],
    // bottom-left strip under U3 (R19, C11, C12, R21, R8, C14, C16)
    [21.0, -7.2, R, 'c', 1.6, 0.85], [19.2, -7.2, R, 'c', 1.6, 0.85], [17.4, -7.2, R, 'b', 1.6, 0.82], [15.6, -7.2, R, 'r', 1.6, 0.82, '103'],
    [12.4, -7.4, R, 'c', 1.6, 0.85], [10.4, -7.4, 0, 'c', 1.6, 0.85], [8.4, -7.6, R, 'b', 1.6, 0.82], [6.6, -7.6, R, 'b', 1.6, 0.82],
    // between U1 and U2 (C8, C5, C2) and below U2 (C3)
    [-6.0, 2.0, R, 'c', 1.6, 0.85], [-8.8, 1.4, 0, 'c', 1.8, 0.95], [-8.8, -0.8, 0, 'c', 1.8, 0.95], [-13.6, -7.4, 0, 'c', 1.8, 0.95],
    // above the 4-pin header (R1, R2)
    [0.0, -5.6, 0, 'b', 1.9, 0.95, '472'], [-3.4, -5.6, 0, 'b', 1.9, 0.95, '472'],
    // extra passives near Q2 / U1 top edge
    [1.8, 5.2, 0, 'b', 1.5, 0.8], [-1.0, 5.2, R, 'c', 1.5, 0.8], [4.6, 5.1, R, 'c', 1.5, 0.8], [-13.2, 4.9, 0, 'c', 1.6, 0.85],
  ];
  const vias = [[-20.5, 4.5], [-11, -5.5], [-4.5, -3.5], [-6, 5], [5, 3.5], [-4, -8.5], [8, -4], [14.5, -2.5], [8.5, 0.5], [14, 3.5], [21, -4], [-8, -7], [7, -7], [-18, -5], [3, 8.6], [-9, 4.6], [6.5, -1], [-19, -5], [16, 5.6], [-1.8, -3.0], [11.2, 6.2], [11.8, -1.8], [-11.8, 5.8], [-11.6, -4.4], [19.0, 2.2], [-4.2, 6.2]];
  const designators = [
    ['U1', -5.9, -4.4, 1.15], ['U2', -14.8, -9.2, 1.15], ['U3', 11.4, -1.6, 1.2], ['Q1', -12.4, 7.2, 1.0], ['Q2', 11.6, 5.4, 0.82],
    ['R1', 0.0, -4.0, 1.1], ['R2', -3.4, -4.0, 1.1], ['R3', -5.0, 9.45, 0.76], ['R4', 4.9, 9.45, 0.76], ['R5', -5.4, 6.9, 0.9],
    ['R6', 14.3, 2.2, 0.95], ['R7', 20.6, 6.4, 1.0], ['R8', 7.2, -9.2, 0.95], ['R10', 4.6, 6.55, 0.78], ['R11', 5.8, -1.2, 0.88],
    ['R12', 9.8, 5.7, 0.88], ['R13', 15.8, 3.5, 0.95], ['R14', 6.9, 6.55, 0.78], ['R16', 5.6, 1.4, 0.95], ['R18', 18.4, 3.5, 0.95],
    ['R19', 20.8, -5.4, 0.78], ['R20', 11.4, -2.5, 0.82], ['R21', 15.6, -5.35, 0.8], ['C1', -15.8, 9.3, 0.95], ['C2', -8.8, -2.6, 1.0],
    ['C3', -16.2, -6.2, 0.95], ['C4', -14.8, 5.8, 0.95], ['C5', -8.8, 3.1, 1.0], ['C6', -0.9, 6.5, 0.9], ['C7', 1.1, 6.5, 0.9],
    ['C8', -6.0, 3.8, 1.0], ['C9', 9.2, -5.2, 0.95], ['C10', 11.8, 0.6, 0.95], ['C11', 18.3, -5.4, 0.78], ['C12', 12.4, -5.9, 0.95],
    ['C13', 13.7, 6.2, 0.9], ['C14', 8.4, -6.1, 0.95], ['C16', 6.6, -6.1, 0.95], ['HC-SR04', -8.8, -9.2, 1.25],
  ];
  const silk = print(W, D, 34, c => {
    c.fillStyle = '#1e7cb4'; c.beginPath(); c.roundRect(0, 0, W, D, 1); c.fill(); c.translate(W / 2, D / 2);
    // broad copper ground islands slightly darker under the solder mask
    tracks(c, '#14618e', 2.4, [[[-21, 5], [-14, 5], [-14, -4], [-21, -4]], [[12, -5], [21, -5], [21, 1], [12, 1]], [[-6, 7], [6, 7]], [[-12, -7], [-5, -7]]]);
    tracks(c, '#3fb0ea', 0.34, [[[-22, 1], [-20.5, 1], [-20.5, 4.5], [-18, 6], [-14, 6]], [[-15, -5.5], [-11, -5.5], [-9, -3.5], [-4.5, -3.5], [-3, -2], [3, -2]], [[-14, 3], [-8, 3], [-6, 5], [-1, 5], [1, 3.5], [5, 3.5]], [[-12, -6.5], [-6, -6.5], [-4, -8.5]],
      [[2, -6], [6, -6], [8, -4], [13, -4], [14.5, -2.5]], [[4, 2], [7, 2], [8.5, 0.5], [12, 0.5]], [[6, 5.5], [12, 5.5], [14, 3.5], [19, 3.5], [21, 1.5], [21, -4]], [[-1.3, -8.1], [-1.3, -5.5], [-2.5, -4.5]], [[1.3, -8.1], [1.3, -5], [3, -3.5], [6, -3.5]], [[-3.8, -8.1], [-5.5, -7], [-8, -7]], [[3.8, -8.1], [5.5, -7], [7, -7]],
      [[12.6, 3.5], [16, 3.5]], [[12.6, -7.7], [9, -7.7]], [[-13.2, 6.8], [-9, 6.8], [-7, 8.6], [3, 8.6]], [[-13.2, -6.9], [-16, -6.9], [-18, -5]],
      [[19, 8.2], [19, 5], [17, 3.5], [14, 3.5]], [[7, 8.2], [7, 6], [4, 4.5], [0, 4.5]], [[-6, 8.2], [-6, 6], [-10, 4], [-13, 4]], [[-15, 8], [-19, 8], [-20, 4]]]);
    for (const [vx, vz] of vias) { c.fillStyle = '#9fd0e8'; c.beginPath(); c.arc(vx, -vz, 0.34, 0, 7); c.fill(); c.fillStyle = '#09344e'; c.beginPath(); c.arc(vx, -vz, 0.15, 0, 7); c.fill(); }
    // courtyard boxes and silver land pads beneath every SMD passive (negated x matches rear's -x orientation)
    for (const [px, pz, a, , l, w] of parts) {
      c.save(); c.translate(-px, -pz); c.rotate(a);
      c.fillStyle = '#c8cfd2'; c.fillRect(-l / 2 - 0.12, -w / 2, 0.42, w); c.fillRect(l / 2 - 0.3, -w / 2, 0.42, w);
      c.strokeStyle = '#eef3f5'; c.lineWidth = 0.14; c.strokeRect(-l / 2 - 0.2, -w / 2 - 0.18, l + 0.4, w + 0.36);
      c.restore();
    }
    for (const [s, lx, lz, sz] of designators) ink(c, s, -lx, -lz, sz, { color: '#f3f6f8', weight: 600 });
    for (const [hx, hz] of holes) { c.strokeStyle = '#cfd5d8'; c.lineWidth = 0.45; c.beginPath(); c.arc(hx, hz, 1.15, 0, 7); c.stroke(); c.globalCompositeOperation = 'destination-out'; c.beginPath(); c.arc(hx, hz, 0.9, 0, 7); c.fill(); c.globalCompositeOperation = 'source-over'; }
  });
  const rear = new THREE.Group(); rear.position.set(0, cy, back); rear.rotation.x = -R; g.add(rear);
  const face = mesh(new THREE.PlaneGeometry(W, D), mat('#ffffff', 0.44, 0, { map: silk, alphaTest: 0.5, clearcoat: 0.2, clearcoatRoughness: 0.38 }), 0, 0.02, 0);
  face.rotation.set(-R, 0, Math.PI); rear.add(face);
  rear.add(
    s_soic(17.1, -1.3, R, 7, 3.9, 8.7, ['LM324'], { inkColor: '#bac0c4', size: 0.85, textTurn: -R }),
    s_soic(-0.2, 0.1, R, 7, 3.9, 8.7, ['EM78'], { inkColor: '#a8afb4', size: 0.82, textTurn: -R }),
    s_soic(-16.8, -0.3, 0, 8, 3.9, 9.9, ['MAX232', 'ESE +1201'], { inkColor: '#cfd5d8', size: 0.72, textTurn: -R }),
  );
  const mRes = mat('#1d2023', 0.5), mCap = mat('#b67d3d', 0.46), mBlueRes = mat('#3c7d94', 0.4);
  for (const [px, pz, a, k, l, w, t] of parts) rear.add(s_densePart(px, pz, a, k, l, w, mRes, mCap, mBlueRes, t));
  rear.add(smd.sot23(10.8, 0, 7.6, 0, 'J3Y'), smd.sot23(-14.6, 0, 7.6, 0, 'J3Y'));
  for (const [jx, jz] of [[12.6, 3.5], [12.6, -7.7], [-12.2, 4.6], [-12.2, -5.8], [-2.4, 7.4], [2.4, 7.4]]) {
    rear.add(lathe([[0.86, 0], [0.78, 0.25], [0.5, 0.56], [0.34, 0.78], [0, 0.78]], s_solder, jx, 0, jz, 18), cyl(0.26, 0.52, s_silver, jx, 0.85, jz, 0.2, 10));
  }
  for (const x of xs) rear.add(s_joint(x, 0, -8.1, 1.0, 0.78));

  // right-angle header: chamfered breakaway strip behind, pins soldered through from the front
  for (const x of xs) g.add(
    turn(s_headerCell(M.housing, x, cy - 8.1, back, 2.4), -R),
    turn(s_joint(x, cy - 8.1, zf, 0.92, 0.85), R),
    box(0.64, 0.64, zf + 1.5, s_silver, x, cy - 8.1, (zf + 1.1 - 0.32) / 2),
    box(0.64, cy - 8.1 + 6.2, 0.64, s_silver, x, (cy - 8.1 - 5.9) / 2, 0),
    turn(cyl(0.2, 0.5, s_silver, x, -6.15, 0, 0.45, 4), 0, Math.PI / 4),
  );

  const beam = live(mesh(new THREE.ConeGeometry(1, 1, 40, 1, true), new THREE.MeshBasicMaterial({ color: '#7fd0ff', transparent: true, opacity: 0.13, depthWrite: false, side: THREE.DoubleSide }))); beam.castShadow = false; beam.visible = false;
  const target = live(group(rbox(26, 26, 2, 0.6, mat('#c9b08a', 0.85), 0, 13, 0))); g.add(beam, target);

  // off the breadboard: a 3D-printed/moulded bracket with mounting slots, triangular relief cutouts, gussets and ribbed rail
  const lifted = spec.pose.y > 0 ? 0 : 21;
  if (lifted) {
    for (const k of g.children) if (k !== target) k.position.y += lifted;
    const foot = lifted + cy - 10.2;
    for (const s of [-1, 1]) {
      const side = new THREE.Shape();
      side.moveTo(-12.6, 0); side.lineTo(12.6, 0); side.lineTo(12.6, 2.8);
      side.bezierCurveTo(6.2, 4.4, 4.4, 8.8, 4.4, 15);
      side.lineTo(4.4, foot + 8.6); side.quadraticCurveTo(4.4, foot + 10.4, 2.4, foot + 10.4);
      side.lineTo(-1.0, foot + 10.4); side.quadraticCurveTo(-3.0, foot + 10.4, -3.0, foot + 8.6);
      side.lineTo(-3.0, 15); side.bezierCurveTo(-3.2, 8.8, -5.8, 4.4, -12.6, 2.8); side.closePath();
      // triangular lightening cutout in the upright web
      const cutout = new THREE.Path();
      cutout.moveTo(-1.2, 6.2); cutout.lineTo(2.7, 6.2); cutout.lineTo(2.7, foot - 4.0); cutout.lineTo(-1.2, foot - 6.0); cutout.closePath();
      side.holes.push(cutout);
      const cheek = s_plate(side, 0, 2.8, 0.42, s_bracket, 30, 2);
      cheek.rotation.y = -R; cheek.position.x = s * 24.4 + 1.4; g.add(cheek);
      // outboard mounting ears with screw slots completely clear of the upright cheeks
      for (const zToe of [-9.2, 9.2]) {
        const toe = new THREE.Shape();
        toe.moveTo(-2.6, -2.8); toe.lineTo(2.6, -2.8); toe.quadraticCurveTo(3.4, -2.8, 3.4, -2.0);
        toe.lineTo(3.4, 2.0); toe.quadraticCurveTo(3.4, 2.8, 2.6, 2.8);
        toe.lineTo(-2.6, 2.8); toe.quadraticCurveTo(-3.4, 2.8, -3.4, 2.0);
        toe.lineTo(-3.4, -2.0); toe.quadraticCurveTo(-3.4, -2.8, -2.6, -2.8);
        const slot = new THREE.Path(); slot.absellipse(0.6 * s, 0, 1.15, 1.65, 0, Math.PI * 2, true); toe.holes.push(slot);
        g.add(slab(toe, 2.2, s_bracket, s * 26.8, 0, zToe, 0.25, 14));
      }
      // slim board-edge grip lips clamping only outer 1 mm (leaving LM324 / MAX232 clear)
      for (const z of [back - 0.65, zf + 0.65]) g.add(rbox(1.15, 9.2, 1.1, 0.28, s_bracket, s * 22.8, foot + 4.8, z, 2));
      g.add(rbox(2.6, 1.5, 4.0, 0.32, s_bracket, s * 22.5, foot - 0.72, zb, 2));
      // angled triangular stiffening gusset welded flush into upright cheek inner face and cross rail top
      const gus = new THREE.Shape();
      gus.moveTo(s * 23.1, 2.2); gus.lineTo(s * 19.6, 2.2); gus.lineTo(s * 23.1, 8.8); gus.closePath();
      g.add(s_plate(gus, -3.2, 2.0, 0.16, s_bracket, 6, 2));
    }
    // ribbed cross rail tying both feet together behind the hanging header pins
    g.add(rbox(50.0, 2.6, 8.6, 0.65, s_bracket, 0, 1.3, -5.4, 2));
    for (const rx of [-15, -5, 5, 15]) g.add(rbox(1.2, 3.1, 7.6, 0.22, s_bracket, rx, 1.8, -5.4, 1));
  }

  const place = v => { const d = 30 + v * 170; target.position.set(0, -(spec.pose.y || 0), 16 + d); beam.scale.set(d * 0.13 + 8, d, d * 0.13 + 8); beam.rotation.x = -R; beam.position.set(0, cy + lifted, 14.5 + d / 2); }; place(0.25);
  const hold = grip(28, 28, 10, 0, 13, 0); target.add(hold);
  const hull = [[46, 20.4, 13.5, 0, cy + lifted, 8]], post = lifted + cy;
  if (lifted) hull.push([52, 2.8, 9, 0, 1.4, -6.0], [3.0, post, 8.5, -24.4, post / 2, 0.8], [3.0, post, 8.5, 24.4, post / 2, 0.8]);
  return {
    pins: names.map(([n, t], i) => ({ name: n, label: t, at: [xs[i], lifted ? lifted + 1.85 : 1, 0], dir: lifted ? [0, -1, 0] : [0, 1, 0], fit: lifted ? 'male' : 'leg', probe: lifted ? 4 : 1.8 })), legs: true, hull,
    control: { mesh: hold, kind: 'slide', text: v => `${(2 + v * 398).toFixed(0)} cm` }, update(s) { place(s.value ?? 0.25); beam.visible = !!s.busy; },
  };
}

export function dht(g, spec) {
  // DHT22: slightly glossy off-white ABS case, smooth drafted hanging-hole pocket, non-overlapping walls to avoid z-fighting
  const white = mat('#fcfbf8', 0.23, 0, { clearcoat: 0.62, clearcoatRoughness: 0.16, emissive: '#fffcf7', emissiveIntensity: 0.09 });
  const names = [['V+', '3.3 to 5 V'], ['DAT', 'data, needs a 10 kohm pull-up'], ['NC', 'not connected'], ['GND', 'ground']];
  const W = 7.55, H = 25.1, y = 1, rows = [3.7, 6.55, 9.4, 12.25, 15.1, 17.95];
  const c = new THREE.Group(); c.position.y = y; g.add(c);

  const outline = (from, { slots = false, recess = false } = {}) => {
    const s = new THREE.Shape(), r = from ? 0 : 1.25, a = Math.asin(0.42 / 0.7), e = 0.7 * Math.cos(a), x = 5.0;
    s.moveTo(-W + r, from); s.lineTo(W - r, from); s.quadraticCurveTo(W, from, W, from + r);
    if (slots) for (const h of rows) { s.lineTo(W, h - 0.42); s.lineTo(x + e, h - 0.42); s.absarc(x, h, 0.7, -a, a, true); s.lineTo(W, h + 0.42); }
    s.lineTo(W, H - 2.8); s.quadraticCurveTo(W, H, W - 2.8, H);
    if (recess) {
      // generous soft-shouldered U pocket around the hanging hole matching dht22.jpg
      s.lineTo(4.7, H); s.quadraticCurveTo(3.9, H, 3.85, H - 0.8);
      s.lineTo(3.85, 22.0); s.quadraticCurveTo(3.85, 19.9, 1.75, 19.9);
      s.lineTo(-1.75, 19.9); s.quadraticCurveTo(-3.85, 19.9, -3.85, 22.0);
      s.lineTo(-3.85, H - 0.8); s.quadraticCurveTo(-3.9, H, -4.7, H);
    }
    s.lineTo(-W + 2.8, H); s.quadraticCurveTo(-W, H, -W, H - 2.8);
    if (slots) for (const h of [...rows].reverse()) { s.lineTo(-W, h + 0.42); s.lineTo(-x - e, h + 0.42); s.absarc(-x, h, 0.7, Math.PI - a, Math.PI + a, true); s.lineTo(-W, h - 0.42); }
    s.lineTo(-W, from + r); s.quadraticCurveTo(-W, from, -W + r, from);
    return s;
  };
  const front = outline(0, { slots: true, recess: true });
  for (const h of rows) for (const x of [-1.72, 1.72]) s_hole(front, x, h, 0.68);
  c.add(s_plate(front, 2.48, 1.37, 0.42, white, 16, 5));                                  // front shell: z 2.48..3.85
  c.add(s_plate(s_hole(outline(0), 0, 22.55, 1.55), -3.85, 1.37, 0.46, white, 16, 5));     // back shell:  z -3.85..-2.48
  // solid outer side walls connecting front and back shells cleanly around the upper tab (no gap or protruding fins)
  c.add(s_plate(s_hole(outline(19.55), 0, 22.55, 1.55), -2.47, 3.74, 0.16, white, 16, 4));
  // recessed U-pocket inner wall sits cleanly inside front shell (z 1.25..2.44)
  const pocketRing = new THREE.Shape();
  pocketRing.moveTo(-3.92, 24.94); pocketRing.lineTo(-3.92, 21.88); pocketRing.quadraticCurveTo(-3.92, 19.78, -1.75, 19.78);
  pocketRing.lineTo(1.75, 19.78); pocketRing.quadraticCurveTo(3.92, 19.78, 3.92, 21.88); pocketRing.lineTo(3.92, 24.94);
  pocketRing.lineTo(3.78, 24.94); pocketRing.lineTo(3.78, 22.0); pocketRing.quadraticCurveTo(3.78, 20.02, 1.75, 20.02);
  pocketRing.lineTo(-1.75, 20.02); pocketRing.quadraticCurveTo(-3.78, 20.02, -3.78, 22.0); pocketRing.lineTo(-3.78, 24.94);
  pocketRing.closePath();
  c.add(s_plate(pocketRing, 1.25, 1.19, 0.06, white, 16, 2));
  // side walls bridge back (-2.48) to front (2.48) cleanly, including the upper hanging-tab shoulders
  const wall = new THREE.Shape(); wall.moveTo(-2.46, 0.25); wall.lineTo(2.46, 0.25);
  for (const h of rows) { wall.lineTo(2.46, h - 0.42); wall.lineTo(1.05, h - 0.42); wall.absarc(0.7, h, 0.56, -0.85, 0.85, true); wall.lineTo(2.46, h + 0.42); }
  wall.lineTo(2.46, H - 2.8); wall.quadraticCurveTo(2.46, H - 0.4, 0, H - 0.4); wall.lineTo(-2.46, H - 0.4);
  for (const s of [-1, 1]) { const w = s_plate(wall, 0, 1.15, 0.08, white, 16, 2); w.rotation.y = -R; w.position.x = s < 0 ? -W + 1.16 : W - 0.01; c.add(w); }
  c.add(box(12.7, 1.15, 4.9, white, 0, 0.82, 0), box(12.7, 1.05, 4.9, white, 0, 19.05, 0));

  // dark interior cavity carrying a green PCB with silver pads and the blue capacitive sensor element
  const circuit = print(12.4, 17.6, 28, k => {
    k.fillStyle = '#1c6b40'; k.fillRect(0, 0, 13, 18);
    tracks(k, '#2f925a', 0.42, [[[1.2, 17], [1.2, 2.5], [3.2, 1.2], [10.8, 1.2]], [[3.4, 17], [3.4, 11.5], [7, 8], [7, 2]], [[11.2, 3.8], [11.2, 14.5], [9, 17]], [[4.5, 6], [10.2, 6], [10.2, 12]]]);
    for (let i = 0; i < 40; i++) { k.fillStyle = i % 2 ? '#c7ced2' : '#d2b86d'; k.fillRect(0.6 + (i * 4.3) % 10.8, 0.8 + (i * 6.9) % 15.8, 0.9, 0.65); }
  });
  c.add(box(12.6, 18.0, 0.4, mat('#0f1215', 0.92), 0, 9.9, -2.0));
  const innerBoard = mesh(new THREE.PlaneGeometry(12.4, 17.6), mat('#ffffff', 0.5, 0.1, { map: circuit }), 0, 9.9, 1.15);
  innerBoard.receiveShadow = false; c.add(innerBoard);
  const blueSense = mat('#2474b0', 0.42, 0.12);
  c.add(
    rbox(5.8, 7.2, 0.95, 0.2, blueSense, 0, 12.2, 1.4, 2),
    rbox(3.4, 2.6, 0.65, 0.12, M.epoxy, -1.0, 5.6, 1.32, 1),
    rbox(1.9, 1.0, 0.6, 0.1, M.ceramic, 3.3, 4.3, 1.32, 1),
    rbox(1.9, 1.0, 0.6, 0.1, M.tin, -4.3, 15.8, 1.32, 1),
  );
  // silver electrode bars on the blue sensing element catching hints of light through the center holes
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) c.add(box(0.55, 0.72, 0.06, M.steel, -1.65 + i * 1.1, 10.2 + j * 1.35, 1.89));
  // subtle moulded markings on back only (clean glossy front matches dht22.jpg)
  const mark = label(9, 4, 0, 6, -3.86, 60, k => { ink(k, 'DHT22', 4.5, 1.2, 1.5, { color: '#d8d4ca' }); ink(k, '2302  1547', 4.5, 3, 1.15, { color: '#d8d4ca' }); }, { transparent: true, opacity: 0.72 });
  mark.rotation.set(0, Math.PI, 0); c.add(mark);

  names.forEach((_, i) => { const x = (i - 1.5) * 2.54; g.add(box(0.5, 6.6, 0.28, s_silver, x, -2.3, 0), box(0.9, 0.7, 0.32, s_silver, x, 0.7, 0)); });
  const lift = spec.pose.y > 0 ? 0 : 5.6; if (lift) for (const k of g.children) k.position.y += lift;
  const hold = grip(16, 25, 9, 0, y + 12.5 + lift, 0); g.add(hold);
  return { pins: names.map(([n, t], i) => ({ name: n, label: t, at: [(i - 1.5) * 2.54, 0.6 + lift, 0], fit: 'leg', probe: 1.6 })), legs: true, hull: [[15.4, 25.2, 7.8, 0, y + 12.55 + lift, 0]], control: { mesh: hold, kind: 'turn', text: v => `${(v * 120 - 40).toFixed(1)} °C` }, update() {} };
}

export function mpu(g) {
  const names = [['V+', '3.3 to 5 V'], ['GND', 'ground'], ['SCL', 'I2C clock'], ['SDA', 'I2C data'], ['XDA', 'not used'], ['XCL', 'not used'], ['AD0', 'address: low 0x68, high 0x69'], ['INT', 'interrupt']], y = 2.6, t = 1.4, top = y + t;
  const px = i => (3.5 - i) * 2.54, pz = -6.9, baseBlue = '#116da8', pourBlue = '#043868';
  const lean = live(new THREE.Group()); g.add(lean);
  const holes = [[-8.55, 6.15, 1.58], [8.55, 6.15, 1.58]];
  const P = (u, v) => [(u - 656) / 59, (v - 515) / 59];
  const pours = [[[275, 120], [275, 170]], [[430, 140], [430, 215], [505, 295], [505, 340], [565, 400], [610, 405]], [[570, 140], [570, 200], [560, 220]], [[420, 390], [480, 390], [555, 465], [520, 500]], [[720, 140], [720, 180], [770, 240], [770, 330], [800, 370], [860, 370]],
    [[865, 150], [970, 255], [975, 370]], [[1010, 130], [1060, 130], [1150, 200], [1150, 370]], [[295, 530], [295, 590], [400, 590]], [[400, 520], [480, 560], [480, 600]], [[890, 530], [890, 590], [830, 610], [800, 610]], [[990, 530], [990, 590]], [[1150, 440], [1090, 470]],
    [[1150, 640], [1150, 690]], [[1240, 420], [1262, 450], [1262, 800], [1180, 800]], [[400, 740], [460, 780], [540, 800]], [[750, 800], [830, 800], [880, 750]], [[610, 700], [610, 760]], [[190, 520], [190, 570], [250, 600], [250, 720], [295, 745]]];
  const vias = [[830, 185], [915, 200], [200, 262], [355, 262], [515, 265], [665, 262], [830, 335], [945, 333], [290, 543], [232, 630], [188, 577], [345, 845], [345, 912], [475, 815], [940, 885], [1025, 800], [720, 368], [975, 195]];
  lean.add(s_board({ w: 21.2, d: 16.4, t, r: 0.7, y, scale: 48, color: baseBlue, holes: [...holes, ...names.map((_, i) => [px(i), pz, 0.45])], draw: c => {
    // wide darker-blue copper pours under solder mask, etched apart by bright blue isolation channels
    tracks(c, '#167aba', 1.38, pours.map(l => l.map(p => P(...p))));
    tracks(c, pourBlue, 0.96, pours.map(l => l.map(p => P(...p))));
    for (const [u, v, w, h] of [[250, 365, 190, 165], [250, 590, 190, 165], [850, 365, 185, 165], [850, 595, 185, 165], [500, 735, 290, 140], [1075, 360, 180, 90], [1075, 665, 180, 90]]) {
      const [x, z] = P(u, v); c.fillStyle = pourBlue; c.beginPath(); c.roundRect(x, z, w / 59, h / 59, 0.35); c.fill();
      c.strokeStyle = '#167aba'; c.lineWidth = 0.22; c.stroke();
    }
    for (const v of vias) { const [x, z] = P(...v); c.fillStyle = '#5fa0cc'; c.beginPath(); c.arc(x, z, 0.26, 0, 7); c.fill(); c.fillStyle = '#072440'; c.beginPath(); c.arc(x, z, 0.14, 0, 7); c.fill(); }
    for (const [hx, hz] of holes) { c.strokeStyle = '#d3d8da'; c.lineWidth = 0.36; c.beginPath(); c.arc(hx, hz, 1.72, 0, 7); c.stroke(); }
    names.forEach((_, i) => { c.fillStyle = '#cfd5d8'; if (i) { c.beginPath(); c.arc(px(i), pz, 1.15, 0, 7); c.fill(); } else c.fillRect(px(i) - 1.15, pz - 1.15, 2.3, 2.3); });
    ['VCC', 'GND', 'SCL', 'SDA', 'XDA', 'XCL', 'AD0', 'INT'].forEach((n, i) => ink(c, n, px(i), pz + 1.55, 1.24, { turn: R, align: 'left', weight: 600 }));
    ink(c, 'ITG/MPU', -0.2, 7.15, 1.9, { weight: 600 });
    c.strokeStyle = '#e9ece8'; c.lineWidth = 0.22; c.lineCap = 'round';
    c.beginPath(); c.moveTo(-9.5, -2.3); c.lineTo(-9.5, 0.6); c.moveTo(-9.8, 0.2); c.lineTo(-9.5, 0.9); c.lineTo(-9.2, 0.2); c.stroke();
    c.beginPath(); c.arc(-9.3, -1, 0.75, -0.3, 2.6); c.stroke();
    c.beginPath(); c.moveTo(-10.1, 2.3); c.lineTo(-7.5, 2.3); c.moveTo(-7.9, 2); c.lineTo(-7.2, 2.3); c.lineTo(-7.9, 2.6); c.stroke();
    c.beginPath(); c.arc(-9, 2.3, 0.7, 0.9, 3.9); c.stroke();
    ink(c, 'X', -9.75, 1.1, 1.2, { turn: R }); ink(c, 'Y', -7.7, 3.65, 1.2, { turn: R });
  } }));
  lean.add(s_back(21.2, 16.4, 0.7, y - 0.01, baseBlue, holes, c => {
    tracks(c, '#167aba', 1.4, [[[-8.9, 5.2], [-8.9, 1], [-5, -2], [3, -2]], [[6.3, 5.2], [6.3, 0], [2, -3], [-4, -3]], [[1.3, 5.2], [1.3, 1], [8, -4]], [[-6, -6], [0, -5]]]);
    tracks(c, pourBlue, 1.0, [[[-8.9, 5.2], [-8.9, 1], [-5, -2], [3, -2]], [[6.3, 5.2], [6.3, 0], [2, -3], [-4, -3]], [[1.3, 5.2], [1.3, 1], [8, -4]], [[-6, -6], [0, -5]]]);
    for (const [hx, hz] of holes) { c.strokeStyle = '#d3d8da'; c.lineWidth = 0.36; c.beginPath(); c.arc(hx, -hz, 1.72, 0, 7); c.stroke(); }
    for (const [u, v] of vias) { const [x, z] = P(u, v); c.fillStyle = '#8ec3de'; c.beginPath(); c.arc(x, -z, 0.26, 0, 7); c.fill(); c.fillStyle = '#072440'; c.beginPath(); c.arc(x, -z, 0.13, 0, 7); c.fill(); }
    ink(c, 'GY-521', 0, -2.6, 2.1); ink(c, 'MPU-6050', 0, 0.2, 1.3);
  }));

  // MPU-6050 QFN-24 with matte epoxy and subtle laser-etched text
  lean.add(rbox(4.4, 0.95, 4.4, 0.12, mat('#1b1d20', 0.68), -0.25, top + 0.55, 0.75, 1), cyl(0.28, 0.02, mat('#3a3d40', 0.55), -1.9, top + 1.03, 2.4, 0.28, 12));
  for (let i = 0; i < 6; i++) for (const s of [-1, 1]) { const o = (i - 2.5) * 0.56; lean.add(rbox(0.62, 0.28, 0.3, 0.09, s_solder, -0.25 + s * 2.38, top + 0.13, 0.75 + o, 1), rbox(0.3, 0.28, 0.62, 0.09, s_solder, -0.25 + o, top + 0.13, 0.75 + s * 2.38, 1)); }
  const top6050 = label(3.8, 3.4, -0.25, top + 1.03, 0.75, 96, c => { c.fillStyle = '#1b1d20'; c.fillRect(0, 0, 4, 4); ['MPU-6050', 'D4R1J9', 'E 1544'].forEach((n, i) => ink(c, n, 1.9, 0.9 + i * 0.82, 0.64, { color: '#787c80', weight: 500 })); }); lean.add(top6050);
  const black = mat('#141517', 0.5), tan = mat('#b89a6c', 0.5), brown = mat('#96602e', 0.45);
  for (const [x, z, body, text] of [[-6.1, -1.1, black, '102'], [-6.1, 2.65, black, '472'], [-4.35, -1.1, tan], [-4.35, 2.65, brown], [3.95, -1.1, black, '472'], [5.7, -1.1, black, '472'], [3.95, 2.65, tan], [5.7, 2.65, brown]]) lean.add(s_chip(x, top, z, R, body, text));
  lean.add(s_chip(8.7, top, -1.9, 0, brown, '', 2.6, 1.15), s_chip(8.75, top, 3.35, 0, tan, '', 2.6, 1.15));
  // SOT-23-5 voltage regulator
  lean.add(rbox(2.9, 1.15, 1.65, 0.16, M.epoxy, 8.3, top + 0.72, 0.6, 1));
  for (const [x, s] of [[-0.95, -1], [0, -1], [0.95, -1], [-0.95, 1], [0.95, 1]]) lean.add(rbox(0.5, 0.2, 0.75, 0.08, s_silver, 8.3 + x, top + 0.3, 0.6 + s * 1.1, 1), rbox(0.6, 0.26, 0.5, 0.1, s_solder, 8.3 + x, top + 0.12, 0.6 + s * 1.35, 1));
  const reg = label(2.3, 1, 8.3, top + 1.305, 0.6, 80, c => { c.fillStyle = '#1b1c1e'; c.fillRect(0, 0, 3, 2); ink(c, '4A2D', 1.15, 0.5, 0.82, { color: '#8d9193' }); }); reg.rotation.z = Math.PI; lean.add(reg);
  // tantalum capacitor, positive stripe marked (no brand logo)
  lean.add(rbox(3.4, 1.6, 1.9, 0.2, mat('#d99a20', 0.42), -0.2, top + 0.88, 4.9, 2));
  for (const s of [-1, 1]) lean.add(rbox(0.55, 0.8, 1.4, 0.12, s_silver, -0.2 + s * 1.95, top + 0.42, 4.9, 1), rbox(0.6, 0.3, 1.6, 0.12, s_solder, -0.2 + s * 2.2, top + 0.13, 4.9, 1));
  lean.add(label(3.1, 1.6, -0.2, top + 1.69, 4.9, 80, c => { c.fillStyle = '#d99a20'; c.fillRect(0, 0, 4, 2); c.fillStyle = '#b76a10'; c.fillRect(0, 0, 0.75, 2); ink(c, 'A 4u7', 1.9, 0.5, 0.62, { color: '#5b3a08' }); ink(c, '9R22', 1.9, 1.15, 0.62, { color: '#5b3a08' }); }));
  // power LED
  const lm = new THREE.MeshPhysicalMaterial({ color: '#f1efe2', emissive: '#2dff5b', emissiveIntensity: 0, roughness: 0.3 });
  lean.add(rbox(1.2, 0.35, 1.6, 0.08, M.white, -8, top + 0.2, -1.1, 1), live(rbox(0.95, 0.5, 1.05, 0.16, lm, -8, top + 0.55, -1.1, 1)));
  for (const s of [-1, 1]) lean.add(rbox(1.25, 0.42, 0.45, 0.12, s_silver, -8, top + 0.21, -1.1 + s * 0.95, 1));
  // header with bright gold pins and realistic rippled glossy solder domes (tips sit flush on shafts)
  for (let i = 0; i < 8; i++) lean.add(
    s_headerCell(M.housing, px(i), y - 2.5, pz, 2.5),
    box(0.64, 2.44 + t + 5.6, 0.64, s_gold, px(i), y - 2.44 + (2.44 + t + 5.6) / 2, pz),
    lathe([[1.08, 0], [1.04, 0.28], [0.9, 0.62], [0.66, 0.95], [0.49, 1.28], [0.38, 1.52], [0, 1.56]], s_solder, px(i), top, pz, 28),
    turn(cyl(0.45, 0.5, s_gold, px(i), top + 5.85, pz, 0.2, 4), 0, Math.PI / 4),
  );
  const hold = grip(20, 4, 11, 0, y + 2, 2); lean.add(hold);
  return {
    pins: names.map(([name, text], i) => ({ name, label: text, at: [px(i), top + 1.4, pz], fit: 'male', probe: 4.5 })),
    hull: [[21.2, 4.4, 16.4, 0, 2.2, 0], [21, 7, 3, 0, 7.5, pz]], control: { mesh: hold, kind: 'tilt' },
    update(s) { const [p, r] = s.tilt || [0, 0]; lean.rotation.set(p * Math.PI / 180, 0, -r * Math.PI / 180); lean.position.y = Math.abs(Math.sin(r * Math.PI / 180)) * 10 + Math.abs(Math.sin(p * Math.PI / 180)) * 8; lm.emissiveIntensity = s.on ? 5 : 0; },
  };
}

/// Fresnel dome: dual of a detail-3 icosahedron (~90 smaller hex cells on the upper hemisphere).
/// Each cell is gently curved with soft analytical normals and radial u stored in `uv.x` for milky groove shading.
function s_fresnel(radius, m) {
  const src = new THREE.IcosahedronGeometry(1, 3).attributes.position, cells = new Map();
  const at = i => new THREE.Vector3().fromBufferAttribute(src, i), key = v => v.toArray().map(n => Math.round(n * 1e4)).join();
  for (let i = 0; i < src.count; i += 3) {
    const corners = [at(i), at(i + 1), at(i + 2)], mid = corners[0].clone().add(corners[1]).add(corners[2]).normalize();
    for (const v of corners) { if (!cells.has(key(v))) cells.set(key(v), { v, ring: [] }); cells.get(key(v)).ring.push(mid); }
  }
  const P = [], N = [], U = [];
  const put = (dir, radial, cellN, t) => {
    const r = radius * (1 - 0.011 * t * t);                                 // subtle pillow curve into a soft hex groove
    P.push(dir.x * r, dir.y * r, dir.z * r);
    const n = radial.clone().lerp(cellN, 0.2 * (1 - t * 0.5)).normalize();  // soft milky lens normal, not flat cut glass
    N.push(n.x, n.y, n.z);
    U.push(t, Math.min(1, Math.max(0, dir.y)));
  };
  for (const { v, ring } of cells.values()) {
    if (v.y < -0.32) continue;
    const e = new THREE.Vector3(0, 1, 0).cross(v); if (e.lengthSq() < 1e-6) e.set(1, 0, 0); e.normalize();
    const f = v.clone().cross(e), angle = p => Math.atan2(p.dot(f), p.dot(e));
    ring.sort((a, b) => angle(a) - angle(b));
    const mid = ring.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(ring.length).normalize();
    const p1 = ring.map(p => mid.clone().lerp(p, 0.58).normalize());
    const p2 = ring.map(p => mid.clone().lerp(p, 0.86).normalize());
    ring.forEach((a, i) => {
      const j = (i + 1) % ring.length, b = ring[j];
      // inner fan
      put(mid, mid, v, 0); put(p1[i], p1[i], v, 0.55); put(p1[j], p1[j], v, 0.55);
      // mid band
      put(p1[i], p1[i], v, 0.55); put(p2[i], p2[i], v, 0.85); put(p2[j], p2[j], v, 0.85);
      put(p1[i], p1[i], v, 0.55); put(p2[j], p2[j], v, 0.85); put(p1[j], p1[j], v, 0.55);
      // soft groove border (normal falls back toward radial sphere normal for smooth silhouette)
      put(p2[i], p2[i], v, 0.85); put(a, a, a, 1.0); put(b, b, b, 1.0);
      put(p2[i], p2[i], v, 0.85); put(b, b, b, 1.0); put(p2[j], p2[j], v, 0.85);
    });
  }
  const g = new THREE.BufferGeometry();
  for (const [name, data, n] of [['position', P, 3], ['normal', N, 3], ['uv', U, 2]]) g.setAttribute(name, new THREE.Float32BufferAttribute(data, n));
  return mesh(g, m);
}

/// Cloudy milky polyethylene (like a milk bottle): brightens at its silhouette and hides sharp edges inside.
function s_milky(transmission, roughness, rim, map = null) {
  const m = new THREE.MeshPhysicalMaterial({
    color: '#f3f5f6', roughness, transmission, thickness: 3.4, ior: 1.46,
    attenuationColor: '#d8e2e8', attenuationDistance: 4.5,
    emissive: '#ffffff', emissiveIntensity: 0.2,
    clearcoat: 0.14, clearcoatRoughness: 0.48, envMapIntensity: 0.55,
    ...(map ? { map } : {}),
  });
  m.onBeforeCompile = s => { s.fragmentShader = s.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n  totalEmissiveRadiance += vec3(${rim.toFixed(2)}) * pow(1.0 - saturate(dot(normal, normalize(vViewPosition))), 1.75);`); };
  m.customProgramCacheKey = () => 's_milky' + rim;
  return m;
}

/// Radial milky shading texture keyed to `s_fresnel`'s uv (u = radial cell distance, v = height).
const s_fresnelMap = print(128, 64, 1, c => {
  const g = c.createLinearGradient(0, 0, 128, 0);
  g.addColorStop(0.0, '#f4f6f7'); g.addColorStop(0.58, '#ecf0f2'); g.addColorStop(0.84, '#d9e1e6'); g.addColorStop(1.0, '#cdd6dc');
  c.fillStyle = g; c.fillRect(0, 0, 128, 64);
  // brighten the base band where light scatters inside the skirt
  const base = c.createLinearGradient(0, 64, 0, 38);
  base.addColorStop(0, 'rgba(255,255,255,0.45)'); base.addColorStop(1, 'rgba(255,255,255,0)');
  c.fillStyle = base; c.fillRect(0, 38, 128, 26);
});

/// Electrolytic capacitor sleeve texture (crisp vertical text + negative stripe).
function s_capWrap(labelA, labelB) {
  return print(180, 96, 1, c => {
    c.fillStyle = '#141618'; c.fillRect(0, 0, 180, 96);
    c.fillStyle = '#a4a9ac'; c.fillRect(14, 0, 22, 96);
    for (let y = 10; y < 92; y += 22) { c.fillStyle = '#1b1d20'; c.fillRect(20, y, 10, 4); }
    for (const x of [76, 134]) {
      ink(c, labelA, x, 48, 15, { turn: -R, color: '#dce0e2', weight: 600 });
      ink(c, labelB, x + 22, 48, 11.5, { turn: -R, color: '#cfd4d6', weight: 500 });
    }
  });
}

/// Real recessed cross-slot orange dial for HC-SR501 trimmers.
function s_trimmerDial(mOrange, mSlotFloor) {
  const ring = new THREE.Shape(); ring.absarc(0, 0, 2.15, 0, Math.PI * 2, false);
  const cross = new THREE.Path(), w = 0.42, l = 1.38;
  cross.moveTo(-w, l); cross.lineTo(-w, w); cross.lineTo(-l, w); cross.lineTo(-l, -w); cross.lineTo(-w, -w); cross.lineTo(-w, -l);
  cross.lineTo(w, -l); cross.lineTo(w, -w); cross.lineTo(l, -w); cross.lineTo(l, w); cross.lineTo(w, w); cross.lineTo(w, l); cross.closePath();
  ring.holes.push(cross);
  return group(
    cyl(2.12, 0.72, mOrange, 0, 0, -0.36, 2.12, 32).rotateX(R),
    s_plate(ring, 0, 0.85, 0.14, mOrange, 24, 2),
    cyl(1.6, 0.15, mSlotFloor, 0, 0, 0.08, 1.6, 24).rotateX(R),
  );
}

export function pir(g) {
  const names = [['V+', '5 V'], ['OUT', 'high while it sees movement'], ['GND', 'ground']], y = 7.9, top = y + 1.4;
  const caps = [[12.6, -8.4, 'TLC 47µF', '10V CD11C', 2.05], [-10.6, -8.4, '47µF 10V', 'CD11C 105°', 3.4], [12.8, 7.8, '22µF 25V', '105°C', 1.8]];
  const jumper = [[-14.3, -4.5], [-14.3, -2], [-14.3, 0.5]], blue = '#1a568e';
  const holes = [[-14.4, 5.5, 1.2], [14.4, 0, 1.2]];
  const pads = [...caps.flatMap(([x, z]) => [[x - 1, z], [x + 1, z]]), ...jumper, [-2.54, 10.4], [0, 10.4], [2.54, 10.4]];
  const legs = [-4.1, 4.1].flatMap(x => [-2.4, 0, 2.4].map(o => [x + o, -6.3]));
  const paint = (c, f) => {
    tracks(c, '#2d72b3', 0.45, [[[-2.5, 10.4], [-6, 10.4], [-13.6, 3], [-13.6, 1.5]], [[2.5, 10.4], [8, 10.4], [13.6, 4.8], [13.6, 2.5]], [[-12, -2], [-12, -5], [-9, -8]], [[13.6, -2.5], [13.6, -5], [10, -8.4]], [[-6, -6], [-2, -2], [6, -2], [10, 2]], [[0, 9], [0, 4], [-5, -1], [-9, -1]]].map(l => l.map(([x, z]) => [x, z * f])));
    for (const [x, z] of [...pads, ...legs]) { c.fillStyle = '#d0d5d8'; c.beginPath(); c.arc(x, z * f, 0.78, 0, 7); c.fill(); }
    for (const [x, z, hr] of holes) { c.strokeStyle = '#d0d5d8'; c.lineWidth = 0.3; c.beginPath(); c.arc(x, z * f, hr + 0.25, 0, 7); c.stroke(); }
    c.strokeStyle = '#e3e8ea'; c.lineWidth = 0.55; c.strokeRect(-15.8, -11.7, 31.6, 23.4);
  };
  g.add(s_board({ w: 32.6, d: 24.4, t: 1.4, r: 0.8, y, color: blue, holes, draw: c => paint(c, 1) }));
  g.add(s_back(32.6, 24.4, 0.8, y - 0.01, blue, holes, c => {
    paint(c, -1);
    for (const [s, x, z] of [['BISS0001', 0, -5.6], ['VR1', -4.1, 4.4], ['VR2', 4.1, 4.4], ['delay', -4.1, 2.8], ['distance', 4.1, 2.8], ['D1', 8.5, 8.6], ['U1', -8, 8.6], ['H', -12.1, 3.0], ['L', -12.1, -1.6], ['VCC', -2.54, -8.5], ['OUT', 0, -8.5], ['GND', 2.54, -8.5]]) ink(c, s, x, z, 1.15);
  }));
  for (const [x, z] of [...pads, ...legs]) g.add(s_joint(x, top, z, 0.75, 0.75), cyl(0.26, 1.45, s_silver, x, top + 0.88, z, 0.24, 8));

  // internal pyroelectric infrared element: visible only as a vague shadow through the cloudy dome
  g.add(cyl(4.1, 1, M.tin, 0, top + 0.5, -0.4, 4.1, 24), cyl(3.6, 5.5, mat('#0b0c0e', 0.45, 0.2), 0, top + 3.75, -0.4, 3.6, 24), box(3, 0.2, 2.4, mat('#3b324a', 0.2, 0.5), 0, top + 6.6, -0.4));

  // cloudy milk-bottle polyethylene base tray (thin hollow tapered plate) and smaller-cell Fresnel dome
  const tray = s_milky(0.08, 0.62, 0.22);
  const dome = s_milky(0.28, 0.56, 0.36, s_fresnelMap);
  const outer = new THREE.Shape(), r = 0.85, s = 11.6;
  outer.moveTo(-s + r, -s); outer.lineTo(s - r, -s); outer.quadraticCurveTo(s, -s, s, -s + r);
  outer.lineTo(s, s - r); outer.quadraticCurveTo(s, s, s - r, s);
  outer.lineTo(-s + r, s); outer.quadraticCurveTo(-s, s, -s, s - r);
  outer.lineTo(-s, -s + r); outer.quadraticCurveTo(-s, -s, -s + r, -s);
  outer.holes.push(new THREE.Path().absarc(0, 0, 10.62, 0, Math.PI * 2, true));
  const trayMesh = s_plate(outer, 0, 3.25, 0.42, tray, 32, 4);
  trayMesh.rotation.x = -R; trayMesh.position.set(0, top, -0.4); g.add(trayMesh);
  // low smooth collar blending the dome into the hollow flange without a bulky lip
  const collar = lathe([[10.4, 0], [10.92, 0], [10.88, 0.55], [10.72, 1.05], [10.55, 1.12], [10.35, 0.85], [10.35, 0.1]], tray, 0, top + 2.85, -0.4, 64);
  g.add(collar);
  const d = s_fresnel(10.72, dome); d.position.set(0, top + 3.55, -0.4); g.add(d);

  // underneath (local y counts downwards from the PCB, local z = -world z)
  const under = new THREE.Group(); under.position.y = y; under.rotation.x = Math.PI; g.add(under);
  const white = plastic('#edebe3', 0.48), orange = plastic('#ec7116', 0.42), slotFloor = mat('#9e4206', 0.65);
  const metalFrame = mat('#e6eaee', 0.36, 0.72, { envMap: studio, envMapIntensity: 1.3 });
  for (const x of [-4.1, 4.1]) {
    for (const o of [-2.4, 0, 2.4]) under.add(box(0.68, 2.6, 0.25, s_silver, x + o, 1.3, 7.3));
    under.add(
      rbox(1.5, 1.3, 4.4, 0.16, metalFrame, x, 6.4, 9.7, 1),
      rbox(6.5, 6.2, 4.2, 0.3, white, x, 3.35, 9.5, 2),
      // stamped steel outer frame with dark side latch windows matching pir.png
      rbox(6.3, 5.9, 0.34, 0.12, metalFrame, x, 3.35, 11.72, 2),
      rbox(0.28, 5.6, 2.8, 0.08, metalFrame, x - 3.22, 3.35, 10.4, 1),
      rbox(0.28, 5.6, 2.8, 0.08, metalFrame, x + 3.22, 3.35, 10.4, 1),
      box(0.14, 1.7, 1.25, M.black, x - 3.31, 3.35, 10.35),
      box(0.14, 1.7, 1.25, M.black, x + 3.31, 3.35, 10.35),
    );
    const dial = s_trimmerDial(orange, slotFloor);
    dial.position.set(x, 3.45, 12.6); dial.rotation.z = x < 0 ? 0.22 : -0.18;
    under.add(dial);
  }
  // glossy black electrolytic capacitors with crisp rotated printing, rounded shoulder and scored vent cap
  const capBlack = plastic('#151719', 0.24, { clearcoat: 0.6, clearcoatRoughness: 0.24 });
  for (const [x, z, a, b, rotY] of caps) {
    const wrapMat = mat('#ffffff', 0.26, 0, { map: s_capWrap(a, b), clearcoat: 0.55, clearcoatRoughness: 0.24 });
    const cap = group(
      lathe([[0, 0], [1.9, 0], [2.22, 0.25], [2.25, 0.6], [2.25, 7.0], [2.15, 7.42], [1.82, 7.68], [1.8, 7.62]], capBlack, 0, 0, 0, 32),
      mesh(new THREE.CylinderGeometry(2.26, 2.26, 6.2, 32, 1, true), wrapMat, 0, 3.8, 0),
      cyl(1.86, 0.18, s_silver, 0, 7.62, 0, 1.86, 28),
      box(2.6, 0.05, 0.12, s_silver, 0, 7.72, 0), box(0.12, 0.05, 2.6, s_silver, 0, 7.72, 0),
    );
    cap.position.set(x, 0.05, -z); cap.rotation.y = rotY;
    under.add(cap);
  }
  // pale yellow trigger-mode jumper shunt over the outer two pins of the 3-pin header
  const shunt = plastic('#dfd06a', 0.44);
  for (const zPin of [-0.5, 2.0, 4.5]) under.add(turn(s_headerCell(M.housing, -14.3, 0, zPin, 2.4), 0));
  under.add(
    rbox(2.6, 5.1, 5.1, 0.35, shunt, -14.3, 4.55, 3.25, 2),
    rbox(3.15, 1.15, 5.2, 0.28, shunt, -14.3, 6.75, 3.25, 2), // flared pull skirt ridges
    box(2.75, 0.9, 0.9, M.hole, -14.3, 6.4, 3.25),            // center notch
    box(0.64, 3.4, 0.64, s_gold, -14.3, 3.9, -0.5),
  );
  under.add(
    s_soic(0, 0.5, R, 8, 3.9, 10, ['BISS0001'], { inkColor: '#989ea2', size: 0.85, textTurn: -R }),
    smd.sot23(-8, 0, -6, 0, '662K'), smd.diode(8.5, 0, -6, 0, 'M7'),
  );
  for (const [x, z, a, k, s] of [[-9, 0, R, 'c'], [-7, 0, R, 'r', '105'], [7.5, 0, R, 'r', '104'], [9.5, 0, R, 'c'], [-4, -4.5, 0, 'r', '223'], [0, -4.5, 0, 'c'], [4, -4.5, 0, 'r', '103'], [-4, 5, 0, 'c'], [0, 5, 0, 'r', '105'], [4, 5, 0, 'c']]) under.add(smd.chip(x, 0, z, a, k, [2, 1.25], s));

  // right-angle 3-pin breakaway header at the front edge
  const pins = names.map(([n, s], i) => {
    const x = (i - 1) * 2.54;
    g.add(turn(s_headerCell(M.housing, x, y - 1.3, 10.0, 2.5), R), box(0.64, 0.64, 8.6, s_gold, x, y - 1.3, 15), turn(cyl(0.45, 0.5, s_gold, x, y - 1.3, 19.55, 0.2, 4), R, Math.PI / 4), box(0.64, 1.8, 0.64, s_gold, x, y - 0.6, 10.4));
    return { name: n, label: s, at: [x, y - 1.3, 12.5], dir: [0, 0, 1], fit: 'male', probe: 4 };
  });
  const hold = grip(24, 16, 24, 0, top + 8, 0); g.add(hold);
  return { pins, hull: [[32.6, 9.3, 24.4, 0, 4.65, 0], [23.4, 15.2, 23.4, 0, top + 7.6, -0.4]], control: { mesh: hold, kind: 'press' }, update(s) { dome.emissive.set(s.on ? '#ff5a3c' : '#ffffff'); dome.emissiveIntensity = s.on ? 0.45 : 0.2; tray.emissive.copy(dome.emissive); tray.emissiveIntensity = s.on ? 0.32 : 0.2; } };
}
