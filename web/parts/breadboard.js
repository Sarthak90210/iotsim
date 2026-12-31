// 400-point half-size solderless breadboard: 30 terminal columns (300 holes) and 4 grouped power rails (100 holes, 5 groups of 5).
import * as THREE from 'three';
import { mat, mesh, box, slab, ink, print, turn } from './kit.js';
import { studio } from './kit.js';

export const HOLE = 2.54, BOARD_TOP = 8.5;
const W = 82, D = 54, MOUTH = 0.72, SHAFT = 0.55;
const ROWS = { a: 13.97, b: 11.43, c: 8.89, d: 6.35, e: 3.81, f: -3.81, g: -6.35, h: -8.89, i: -11.43, j: -13.97, 'l+': 20.6, 'l-': 23.14, 'u+': -23.14, 'u-': -20.6 };
/// Five groups of five holes across 29 pitch slots (gaps at 5, 11, 17, 23), centered symmetrically along x.
const RAIL_SLOTS = Array.from({ length: 25 }, (_, i) => i + Math.floor(i / 5));
const railX = col => (RAIL_SLOTS[col - 1] - 14) * HOLE;
const termX = col => (col - 15.5) * HOLE;
const isRail = row => row.length > 1;
const nameOf = (row, c) => (isRail(row) ? `${row}.${c}` : row + c);

export const holes = () => Object.entries(ROWS).flatMap(([row, z]) => {
  const count = isRail(row) ? 25 : 30;
  return Array.from({ length: count }, (_, k) => ({ name: nameOf(row, k + 1), x: isRail(row) ? railX(k + 1) : termX(k + 1), z }));
});
export function nearestHole(x, z) {
  let best = null;
  for (const [row, rz] of Object.entries(ROWS)) {
    if (Math.abs(z - rz) > 6) continue;
    const count = isRail(row) ? 25 : 30;
    for (let c = 1; c <= count; c++) {
      const px = isRail(row) ? railX(c) : termX(c), d = Math.hypot(x - px, z - rz);
      if (!best || d < best.d) best = { d, name: nameOf(row, c), x: px, z: rz };
    }
  }
  return best;
}
export function holeAt(name) {
  const m = String(name ?? '').match(/^(.*?)\.?(\d+)$/);
  if (!m) return null;
  const row = m[1], col = +m[2];
  if (ROWS[row] === undefined || !Number.isInteger(col) || col < 1) return null;
  if (isRail(row)) return col <= 25 ? [railX(col), ROWS[row]] : null;
  return col <= 30 ? [termX(col), ROWS[row]] : null;
}

/// Repeatable noise for ABS micro-grain and kraft release paper texture.
const noise = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function canvasTex(w, h, draw, srgb = false) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
  return t;
}

/// The moulded blocks between the grooves, front to back: [z from, z to]. Their top edges are chamfered by EDGE.
const BLOCKS = [[17.35, 27], [1.35, 16.95], [-16.95, -1.35], [-27, -17.35]];
/// Cool, slightly grey white ABS so it reads accurately against the pale neutral bench mat.
const EDGE = 0.3, ABS = '#dce1e4';
let shared;
function build() {
  const map = print(W, D, 32, c => {
    c.fillStyle = ABS; c.fillRect(0, 0, W, D); c.translate(W / 2, D / 2);
    // power rail stripes and polarity marks matching ROWS (l+ inside red, l- outside blue, u+ outside red, u- inside blue)
    const rails = [
      [18.65, '#cf362d', '+', 20.6],
      [25.15, '#2a6bc2', '\u2212', 23.14],
      [-25.15, '#cf362d', '+', -23.14],
      [-18.65, '#2a6bc2', '\u2212', -20.6],
    ];
    for (const [z, col, sym, rz] of rails) {
      c.fillStyle = col; c.fillRect(-37.8, z - 0.23, 75.6, 0.46);
      for (const x of [-39.0, 39.0]) ink(c, sym, x, rz, 2.75, { color: col, weight: 700, turn: -Math.PI / 2 });
    }
    const grey = { color: '#454a4f', weight: 600, turn: -Math.PI / 2 };
    for (let i = 1; i <= 30; i++) for (const z of [15.85, -15.85]) ink(c, i, termX(i), z, 1.28, grey);
    for (const [r, z] of Object.entries(ROWS)) if (!isRail(r)) for (const x of [-39.25, 39.25]) ink(c, r, x, z, 1.85, grey);
  });
  const face = mat('#ffffff', 0.34, 0, { map, clearcoat: 0.44, clearcoatRoughness: 0.32 });
  const all = holes();
  const tops = BLOCKS.map(([a, b]) => {
    const x = W / 2 - EDGE, s = new THREE.Shape([[-x, -a - EDGE], [x, -a - EDGE], [x, -b + EDGE], [-x, -b + EDGE]].map(p => new THREE.Vector2(...p)));
    for (const h of all) if (h.z > a && h.z < b) s.holes.push(new THREE.Path([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([ox, oy]) => new THREE.Vector2(h.x + ox * MOUTH, -h.z + oy * MOUTH))));
    const g = new THREE.ShapeGeometry(s); g.rotateX(-Math.PI / 2);
    const p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / W + 0.5, 0.5 - p.getZ(i) / D);
    return g;
  });
  // square chamfered funnel mouth tapering to the straight socket shaft
  const ring = (r1, y1, r2, y2) => {
    const v = [], c = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (let i = 0; i < 4; i++) {
      const [a, b] = [c[i], c[(i + 1) % 4]];
      const A = [a[0] * r1, y1, a[1] * r1], B = [b[0] * r1, y1, b[1] * r1], C = [b[0] * r2, y2, b[1] * r2], E = [a[0] * r2, y2, a[1] * r2];
      v.push(...A, ...C, ...B, ...A, ...E, ...C);
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3)); g.computeVertexNormals(); return g;
  };
  // one thin curved spring-clip leaf (right side, mirrored for left) tucked inside the square shaft
  const leafShape = new THREE.Shape();
  leafShape.moveTo(0.47, -1.2);
  leafShape.quadraticCurveTo(0.18, -1.58, 0.11, -2.1);
  leafShape.lineTo(0.16, -3.05);
  leafShape.lineTo(0.24, -3.05);
  leafShape.lineTo(0.19, -2.1);
  leafShape.quadraticCurveTo(0.26, -1.6, 0.52, -1.24);
  leafShape.closePath();
  const leafGeo = new THREE.ExtrudeGeometry(leafShape, { depth: 0.86, bevelEnabled: false, curveSegments: 4 });
  leafGeo.translate(0, 0, -0.43);

  // foam core edge texture (cool closed-cell white PE foam)
  const frnd = noise(43);
  const foamEdge = canvasTex(256, 32, c => {
    c.fillStyle = '#dde0e2'; c.fillRect(0, 0, 256, 32);
    for (let i = 0; i < 650; i++) {
      const x = frnd() * 256, y = frnd() * 32, r = 0.6 + frnd() * 1.6;
      const v = Math.round(196 + frnd() * 48);
      c.fillStyle = `rgb(${v},${v + 1},${v + 2})`; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
    }
  }, true);
  // kraft release-liner backing paper with subtle fiber grain and two die-cut peel-split grooves
  const prnd = noise(91);
  const linerMap = canvasTex(Math.round(W * 16), Math.round(D * 16), c => {
    const cw = c.canvas.width, ch = c.canvas.height;
    c.fillStyle = '#d7c58f'; c.fillRect(0, 0, cw, ch);
    for (let i = 0; i < 9000; i++) {
      const x = prnd() * cw, y = prnd() * ch, v = Math.round(190 + prnd() * 36);
      c.fillStyle = `rgba(${v},${v - 18},${v - 58},0.22)`; c.fillRect(x, y, 2 + prnd() * 8, 1);
    }
    for (let i = 0; i < 16; i++) {
      const x = prnd() * cw, y = prnd() * ch, r = 120 + prnd() * 200;
      const gr = c.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, prnd() < 0.5 ? 'rgba(235,222,175,0.06)' : 'rgba(165,142,88,0.045)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      c.fillStyle = gr; c.fillRect(x - r, y - r, r * 2, r * 2);
    }
    c.scale(16, 16);
    for (const y of [17.8, 36.2]) {
      c.fillStyle = 'rgba(72,54,24,0.6)'; c.fillRect(0, y - 0.14, W, 0.28);
      c.fillStyle = 'rgba(255,244,210,0.45)'; c.fillRect(0, y + 0.14, W, 0.16);
    }
  }, true);
  linerMap.wrapS = linerMap.wrapT = THREE.ClampToEdgeWrapping;
  const linerBump = canvasTex(256, 256, c => {
    for (let y = 0; y < 256; y += 2) for (let x = 0; x < 256; x += 2) { const v = 114 + prnd() * 28; c.fillStyle = `rgb(${v},${v},${v})`; c.fillRect(x, y, 2, 2); }
  });
  linerBump.repeat.set(4, 3);

  return { face, tops, mouth: ring(MOUTH, 0, SHAFT, -0.38), shaft: ring(SHAFT, -0.38, SHAFT, -3.35), leaf: leafGeo, foamEdge, linerMap, linerBump };
}

export function breadboard(g) {
  shared ||= build();
  // smooth cool ABS side walls (no blocky tiled bump map so side faces stay free of banding)
  const abs = mat(ABS, 0.36, 0, { clearcoat: 0.42, clearcoatRoughness: 0.34 });
  const innerWall = mat('#c2c7ca', 0.56);
  const all = holes(), H = BOARD_TOP, BODY_BOT = 1.4, SPLIT_Y = 4.0;

  // underside self-adhesive stack: tan split release liner (0..0.16) + cool white closed-cell PE foam core (0.16..1.4)
  const foamMat = mat('#e4e7e9', 0.86, 0, { map: shared.foamEdge });
  g.add(box(W - 0.44, 1.24, D - 0.44, foamMat, 0, 0.16 + 0.62, 0));
  const linerMat = mat('#ffffff', 0.42, 0, { map: shared.linerMap, bumpMap: shared.linerBump, bumpScale: 0.05, clearcoat: 0.25, clearcoatRoughness: 0.36, polygonOffset: true, polygonOffsetFactor: -2 });
  g.add(box(W - 0.44, 0.16, D - 0.44, mat('#d2be86', 0.5), 0, 0.08, 0));
  g.add(turn(mesh(new THREE.PlaneGeometry(W - 0.44, D - 0.44), linerMat, 0, -0.004, 0), Math.PI / 2));

  // lower ABS body (1.4..4.0) with real recessed dovetail slots on the -z and -x edges
  const lower = new THREE.Shape();
  lower.moveTo(-W / 2, -D / 2);
  lower.lineTo(W / 2, -D / 2);
  lower.lineTo(W / 2, D / 2);
  for (const x of [26, -26]) {
    lower.lineTo(x + 1.72, D / 2);
    lower.lineTo(x + 2.42, D / 2 - 1.65);
    lower.lineTo(x - 2.42, D / 2 - 1.65);
    lower.lineTo(x - 1.72, D / 2);
  }
  lower.lineTo(-W / 2, D / 2);
  for (const z of [-12, 12]) {
    lower.lineTo(-W / 2, -z + 1.72);
    lower.lineTo(-W / 2 + 1.65, -z + 2.42);
    lower.lineTo(-W / 2 + 1.65, -z - 2.42);
    lower.lineTo(-W / 2, -z - 1.72);
  }
  lower.closePath();
  g.add(slab(lower, SPLIT_Y - BODY_BOT, abs, 0, BODY_BOT, 0));

  // four upper moulded blocks starting strictly at y = SPLIT_Y (4.0)
  BLOCKS.forEach(([a, b], i) => {
    const mid = (a + b) / 2, d = b - a, wall = H - EDGE - SPLIT_Y;
    g.add(box(0.4, wall, d, abs, W / 2 - 0.2, SPLIT_Y + wall / 2, mid));
    const xSlot = [12, -12].find(z => z > a && z < b);
    if (xSlot !== undefined) {
      const upperX = H - EDGE - 5.8;
      g.add(box(0.4, upperX, d, abs, -W / 2 + 0.2, 5.8 + upperX / 2, mid));
      for (const [z0, z1] of [[a, xSlot - 1.72], [xSlot + 1.72, b]]) {
        g.add(box(0.4, 5.8 - SPLIT_Y, z1 - z0, abs, -W / 2 + 0.2, (SPLIT_Y + 5.8) / 2, (z0 + z1) / 2));
      }
      g.add(box(0.2, 5.8 - SPLIT_Y, 4.9, innerWall, -W / 2 + 1.65, (SPLIT_Y + 5.8) / 2, xSlot));
      g.add(box(1.7, 0.2, 4.9, innerWall, -W / 2 + 0.85, 5.75, xSlot));
    } else {
      g.add(box(0.4, wall, d, abs, -W / 2 + 0.2, SPLIT_Y + wall / 2, mid));
    }
    g.add(box(W, wall, 0.3, abs, 0, SPLIT_Y + wall / 2, mid + d / 2 - 0.15));
    if (a === -27) {
      const upperZ = H - EDGE - 5.8;
      g.add(box(W, upperZ, 0.3, abs, 0, 5.8 + upperZ / 2, a + 0.15));
      for (const [x0, x1] of [[-W / 2, -27.72], [-24.28, 24.28], [27.72, W / 2]]) {
        g.add(box(x1 - x0, 5.8 - SPLIT_Y, 0.3, abs, (x0 + x1) / 2, (SPLIT_Y + 5.8) / 2, a + 0.15));
      }
      for (const x of [-26, 26]) g.add(box(4.9, 5.8 - SPLIT_Y, 0.2, innerWall, x, (SPLIT_Y + 5.8) / 2, a + 1.65));
    } else {
      g.add(box(W, wall, 0.3, abs, 0, SPLIT_Y + wall / 2, mid - d / 2 + 0.15));
    }
    const v = [], rim = (x, y, z0, z1) => [[-x, y, z1], [x, y, z1], [x, y, z0], [-x, y, z0]], low = rim(W / 2, H - EDGE, a, b), high = rim(W / 2 - EDGE, H, a + EDGE, b - EDGE);
    for (let k = 0; k < 4; k++) { const n = (k + 1) % 4; v.push(...low[k], ...low[n], ...high[n], ...low[k], ...high[n], ...high[k]); }
    const rimGeometry = new THREE.BufferGeometry(); rimGeometry.setAttribute('position', new THREE.Float32BufferAttribute(v, 3)); rimGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(48), 2)); rimGeometry.computeVertexNormals(); g.add(mesh(rimGeometry, abs));
    const t = mesh(shared.tops[i], shared.face, 0, H, 0); t.userData.live = true; t.castShadow = false; g.add(t);
  });

  // rear inner shadow backing for the lower recessed dovetail slots
  for (const z of [-12, 12]) g.add(box(0.18, SPLIT_Y - BODY_BOT, 4.9, mat('#696e72', 0.88), -W / 2 + 1.62, (SPLIT_Y + BODY_BOT) / 2, z));
  for (const x of [-26, 26]) {
    g.add(box(4.9, 0.2, 1.7, innerWall, x, 5.75, -D / 2 + 0.85));
    g.add(box(4.9, SPLIT_Y - BODY_BOT, 0.18, mat('#696e72', 0.88), x, (SPLIT_Y + BODY_BOT) / 2, -D / 2 + 1.62));
  }

  // dovetail pegs on the +z and +x edges
  const peg = [[-1.6, 0], [1.6, 0], [2.3, 1.5], [-2.3, 1.5]];
  const tab = (x, z, a) => { const o = slab(peg, 4.35, abs, x, BODY_BOT + 0.05, z, 0.2); o.rotation.y = a; g.add(o); };
  for (const x of [-26, 26]) tab(x, D / 2, 0);
  for (const z of [-12, 12]) tab(W / 2, z, Math.PI / 2);

  // instanced chamfered mouths, square shafts, dull brushed nickel spring leaves and dim cavity floor
  const m = new THREE.Matrix4(), many = (geometry, material, yOff = 0, rotY = 0) => {
    const o = new THREE.InstancedMesh(geometry, material, all.length);
    all.forEach((h, i) => { m.makeRotationY((Math.abs(h.z) > 17 ? Math.PI / 2 : 0) + rotY); m.setPosition(h.x, H + yOff, h.z); o.setMatrixAt(i, m); });
    o.receiveShadow = true; g.add(o);
  };
  many(shared.mouth, mat('#ced3d6', 0.42, 0, { side: THREE.DoubleSide }));
  many(shared.shaft, mat('#a2a9ae', 0.65, 0, { side: THREE.DoubleSide }));
  const clip = mat('#d6dad8', 0.42, 0.64, { envMap: studio, envMapIntensity: 0.9, emissive: '#2c3032', emissiveIntensity: 0.22 });
  many(shared.leaf, clip, 0, 0);
  many(shared.leaf, clip, 0, Math.PI);
  many(new THREE.BoxGeometry(1.06, 0.08, 1.06), mat('#2d3134', 0.92), -3.32);

  return { pins: [], board: true, hull: [[W, H, D, 0, H / 2, 0]], update() {} };
}
