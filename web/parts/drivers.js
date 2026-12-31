// Power drivers and switching parts: S8050 NPN (TO-92), IRLZ44N MOSFET (TO-220),
// L298N motor driver module (HW-095), 28BYJ-48 stepper with ULN2003 board, and 74HC595 (DIP-16).
import * as THREE from 'three';
import { M, mat, plastic, clear, mesh, box, rbox, cyl, lathe, slab, tube, roundRect, drill, label, ink, print, pcb, tracks, route, joint, smd, live, turn } from './kit.js';

const IN = -5.5; // leg depth into a breadboard hole
const plug = (name, text, x, z = 0) => ({ name, label: text, at: [x, 0.5, z], fit: 'leg', probe: 1.6 });
const stand = (g, spec, lift = 5.5) => {
  if (spec.pose.y > 0) return 0;
  for (const k of g.children) k.position.y += lift;
  return lift;
};
const lifted = (pins, y) => pins.map(p => ({ ...p, at: [p.at[0], p.at[1] + y, p.at[2]] }));

/// Repeatable pseudo-random generator for procedural epoxy, metal and powder grain.
const rng = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function canvasTex(w, h, draw, srgb = false) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 16;
  return t;
}

/// Neutral studio-tent reflection map tuned for realistic metallic contrast on the pale bench finish.
let sharedTent;
function driverEnv() {
  if (sharedTent) return sharedTent;
  const t = canvasTex(512, 256, g => {
    const sky = g.createLinearGradient(0, 0, 0, 256);
    for (const [at, c] of [
      [0.0, '#f8fafc'], [0.2, '#cfd5db'], [0.36, '#8d949c'],
      [0.45, '#eef2f6'], [0.5, '#596068'], [0.55, '#c4cbd0'],
      [0.76, '#aeb5ba'], [1.0, '#8e959a'],
    ]) sky.addColorStop(at, c);
    g.fillStyle = sky; g.fillRect(0, 0, 512, 256);
    g.filter = 'blur(3px)';
    for (const [x, y, w, h, c] of [
      [24, 14, 138, 74, '#ffffff'], [204, 12, 128, 78, '#ffffff'], [364, 22, 118, 70, '#fafcff'],
      [0, 106, 512, 14, '#ffffff'],
      [158, 88, 22, 68, '#2d333b'], [334, 84, 24, 72, '#353c45'], [476, 90, 24, 62, '#3b424a'],
      [44, 152, 140, 26, '#e7ecef'], [286, 148, 150, 30, '#e7ecef'],
    ]) { g.fillStyle = c; g.fillRect(x, y, w, h); }
  }, true);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
  return sharedTent = t;
}

/// Fine molded-epoxy micro-grain bump texture.
let sharedEpoxyBump;
function epoxyBump() {
  return sharedEpoxyBump ||= canvasTex(256, 256, c => {
    const r = rng(101);
    for (let y = 0; y < 256; y += 2) for (let x = 0; x < 256; x += 2) {
      const v = Math.round(112 + r() * 40); c.fillStyle = `rgb(${v},${v},${v})`; c.fillRect(x, y, 2, 2);
    }
  });
}

/// Fine directional brushed-metal bump map.
function brushedTex(seed, vertical = true, base = 120, amp = 44) {
  const r = rng(seed);
  return canvasTex(256, 256, c => {
    c.fillStyle = `rgb(${base},${base},${base})`; c.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 256; i++) {
      const v = Math.round(base + (r() - 0.5) * amp + Math.sin(i * 0.17) * (amp * 0.18));
      c.fillStyle = `rgb(${v},${v},${v})`;
      if (vertical) c.fillRect(i, 0, 1, 256); else c.fillRect(0, i, 256, 1);
    }
  });
}

/// Shiny brushed metals using our bright neutral studio tent map.
const mkMetal = (color, rough, extra = {}) => new THREE.MeshPhysicalMaterial({ color, roughness: rough, metalness: 0.96, envMap: driverEnv(), envMapIntensity: 0.92, ...extra });
const tinLead = () => mkMetal('#e0e4e7', 0.25, { envMapIntensity: 0.95 });
const solderShiny = () => mkMetal('#eaedf0', 0.16, { envMapIntensity: 1.05 });

/// Transparent laser-etched marking drawn directly onto the bumped epoxy body (zero sticker border!).
function etchedLabel(w, d, x, y, z, scale, draw, { rx = 0, ry = 0, rz = 0, rough = 0.62 } = {}) {
  const colorTex = print(w, d, scale, c => { c.clearRect(0, 0, w, d); draw(c, '#bcc2c7'); });
  const o = mesh(new THREE.PlaneGeometry(w, d), mat('#ffffff', rough, 0, {
    map: colorTex, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2,
  }), x, y, z);
  o.rotation.set(rx, ry, rz); o.castShadow = false; o.receiveShadow = false;
  return o;
}

/// A lofted solid through horizontal rings of [x, z] points (CCW looking down, i.e. increasing atan2(-z, x)).
function loftRings(rings, closeBottom = true, closeTop = true) {
  const M_ = rings[0].pts.length, S = rings.length;
  const verts = [], uvs = [], idx = [];
  for (let s = 0; s < S; s++) {
    const { pts, y } = rings[s];
    for (let i = 0; i < M_; i++) {
      verts.push(pts[i][0], y, pts[i][1]);
      uvs.push(i / M_, s / (S - 1));
    }
  }
  for (let s = 0; s < S - 1; s++) for (let i = 0; i < M_; i++) {
    const n = (i + 1) % M_, a = s * M_ + i, b = s * M_ + n, c = (s + 1) * M_ + i, d = (s + 1) * M_ + n;
    idx.push(a, b, d, a, d, c);
  }
  if (closeBottom) {
    let cx = 0, cz = 0; for (const [x, z] of rings[0].pts) { cx += x; cz += z; }
    const ci = verts.length / 3; verts.push(cx / M_, rings[0].y, cz / M_); uvs.push(0.5, 0.5);
    for (let i = 0; i < M_; i++) idx.push(ci, (i + 1) % M_, i);
  }
  if (closeTop) {
    const base = (S - 1) * M_;
    let cx = 0, cz = 0; for (const [x, z] of rings[S - 1].pts) { cx += x; cz += z; }
    const ci = verts.length / 3; verts.push(cx / M_, rings[S - 1].y, cz / M_); uvs.push(0.5, 0.5);
    for (let i = 0; i < M_; i++) idx.push(ci, base + i, base + (i + 1) % M_);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(idx); geo.computeVertexNormals();
  return geo;
}

/// Slim metallic pan-head Phillips screw along +y starting at y = 0 (real recessed cross slot, no harsh black sticker).
function phillipsScrew(r, h, m, slotMat, x, y, z, turnY = 0) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = turnY;
  // Smooth rounded dome skirt + top face with crisp slim cross recess
  const s = new THREE.Shape(); s.absarc(0, 0, r * 0.94, 0, Math.PI * 2);
  const cw = r * 0.11, cl = r * 0.56;
  const cross = new THREE.Path([[-cw, -cl], [cw, -cl], [cw, -cw], [cl, -cw], [cl, cw], [cw, cw], [cw, cl], [-cw, cl], [-cw, cw], [-cl, cw], [-cl, -cw], [-cw, -cw]].map(p => new THREE.Vector2(...p)));
  s.holes.push(cross);
  g.add(lathe([[r, 0], [r, h * 0.56], [r * 0.88, h * 0.88], [r * 0.72, h]], m, 0, 0, 0, 20));
  g.add(slab(s, h * 0.28, m, 0, h * 0.73, 0, r * 0.03, 16));
  g.add(cyl(r * 0.58, h * 0.14, slotMat, 0, h * 0.72, 0, r * 0.58, 14));
  return g;
}

/// Upright extrusion of a 2D (x, y) shape along z from z to z + d.
const upright = (shape, d, m, x, y, z, bevel = 0, curve = 12) => turn(slab(shape, d, m, x, y, z, bevel, curve), Math.PI / 2);

/// Printed bottom face looking downward (-y), for modules turned upside down.
function underFace(w, d, y, material, holes = []) {
  const shape = roundRect(w, d, 0.2); for (const [x, z, r] of holes) drill(shape, x, -z, r);
  const geo = new THREE.ShapeGeometry(shape, 10), p = geo.attributes.position, uv = geo.attributes.uv;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / w + 0.5, 0.5 - p.getY(i) / d);
  return turn(mesh(geo, material, 0, y, 0), Math.PI / 2);
}

/// A black 2-pin jumper cap (2.54 mm pitch) with chamfered rim, side grip grooves, and hollow top exposing gold tips.
function jumperCap(x, y, z, along = 'z', bodyMat, goldMat) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  if (along === 'x') g.rotation.y = Math.PI / 2;
  const W = 2.54, D = 5.04, H = 6.0;
  g.add(rbox(W, H - 0.6, D, 0.18, bodyMat, 0, (H - 0.6) / 2, 0, 2));
  const rim = roundRect(W, D, 0.18);
  for (const sz of [-1.27, 1.27]) {
    const hole = roundRect(1.15, 1.15, 0.08).getPoints(4).reverse().map(p => new THREE.Vector2(p.x, p.y - sz));
    rim.holes.push(new THREE.Path(hole));
  }
  g.add(slab(rim, 0.85, bodyMat, 0, H - 0.8, 0, 0.08, 6));
  g.add(box(1.15, 0.15, 1.15, M.hole, 0, H - 0.45, -1.27), box(1.15, 0.15, 1.15, M.hole, 0, H - 0.45, 1.27));
  for (const sz of [-1.27, 1.27]) {
    g.add(box(0.62, 0.65, 0.62, goldMat, 0, H - 0.35, sz));
    g.add(turn(cyl(0.42, 0.35, goldMat, 0, H + 0.06, sz, 0.18, 4), 0, Math.PI / 4, 0));
  }
  for (const s of [-1, 1]) g.add(rbox(W + 0.28, 0.7, 0.9, 0.1, bodyMat, 0, H - 0.55, s * 2.15, 1));
  return g;
}

/// Exact twist-free rectangular metallic ribbon swept along a smooth spline in either the (x,y) or (y,z) plane.
function ribbonLead(pts, th, w, m, segs = 14, plane = 'yz') {
  const curve = new THREE.CatmullRomCurve3(pts.map(p => new THREE.Vector3(...p)), false, 'catmullrom', 0.2);
  const samples = curve.getPoints(segs);
  const hw = w / 2, ht = th / 2;
  const side = plane === 'xy' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const ch = Math.min(hw, ht) * 0.22;
  const sec = [
    [-hw + ch, -ht], [hw - ch, -ht], [hw, -ht + ch], [hw, ht - ch],
    [hw - ch, ht], [-hw + ch, ht], [-hw, ht - ch], [-hw, -ht + ch],
  ];
  const K = sec.length, verts = [], uvs = [], idx = [];
  const t = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i <= segs; i++) {
    if (i === 0) t.subVectors(samples[1], samples[0]);
    else if (i === segs) t.subVectors(samples[segs], samples[segs - 1]);
    else t.subVectors(samples[i + 1], samples[i - 1]);
    t.normalize();
    n.crossVectors(side, t).normalize();
    const p = samples[i];
    for (let j = 0; j < K; j++) {
      const [u, v] = sec[j];
      verts.push(p.x + side.x * u + n.x * v, p.y + side.y * u + n.y * v, p.z + side.z * u + n.z * v);
      uvs.push(j / K, i / segs);
    }
  }
  for (let i = 0; i < segs; i++) for (let j = 0; j < K; j++) {
    const nj = (j + 1) % K, a = i * K + j, b = i * K + nj, c = (i + 1) * K + j, d = (i + 1) * K + nj;
    idx.push(a, d, b, a, c, d);
  }
  const c0 = verts.length / 3; verts.push(samples[0].x, samples[0].y, samples[0].z); uvs.push(0.5, 0);
  const c1 = verts.length / 3; verts.push(samples[segs].x, samples[segs].y, samples[segs].z); uvs.push(0.5, 1);
  for (let j = 0; j < K; j++) { const nj = (j + 1) % K; idx.push(c0, j, nj, c1, segs * K + nj, segs * K + j); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(idx); geo.computeVertexNormals();
  return mesh(geo, m);
}

// =========================================================================
// 1. npn — S8050 in TO-92
// =========================================================================

/// Smooth JEDEC TO-92 half-round body outline: flat face at +z = zFront, curved back to -z = -rBack.
function to92Profile(hw, zFront, rBack, corner = 0.24, segBack = 28) {
  const pts = [];
  const zC = zFront - rBack * 0.55;
  pts.push([hw - corner, zFront], [hw - corner * 0.3, zFront - corner * 0.2], [hw, zFront - corner]);
  const aStart = Math.atan2(-(zFront - corner - zC), hw);
  const aEnd = Math.PI - aStart;
  const rz = zC + rBack;
  for (let i = 1; i < segBack; i++) {
    const a = aStart + (aEnd - aStart) * (i / segBack);
    pts.push([Math.cos(a) * hw, zC - Math.sin(a) * rz]);
  }
  pts.push([-hw, zFront - corner], [-hw + corner * 0.3, zFront - corner * 0.2], [-hw + corner, zFront]);
  return pts;
}

export function npn(g, spec) {
  const epoxy = plastic('#1d2023', 0.4, { bumpMap: epoxyBump(), bumpScale: 0.024, clearcoat: 0.26, clearcoatRoughness: 0.34, envMap: driverEnv(), envMapIntensity: 0.45 });
  const leadMat = tinLead();
  const yBot = 3.9, H = 4.65;

  // Drafted half-round TO-92 body: wider at lower parting plane, tapers gently upward & downward with bevels
  const levels = [
    [0.0, 0.90, 0.90],
    [0.14, 0.96, 0.96],
    [0.35, 1.00, 1.00],
    [H * 0.48, 0.99, 0.99],
    [H - 0.32, 0.955, 0.94],
    [H - 0.1, 0.915, 0.89],
    [H, 0.86, 0.83],
  ];
  const rings = levels.map(([dy, kx, kz]) => ({
    y: yBot + dy,
    pts: to92Profile(2.3 * kx, 1.32 * kz, 2.38 * kz, 0.22, 28),
  }));
  g.add(mesh(loftRings(rings, true, true), epoxy));
  g.add(box(2.6, 0.05, 0.3, mat('#101113', 0.8), 0, yBot + 0.01, -0.5));

  // Crisp laser-etched flat face aligned with upper draft slope
  const draftZ = (1.32 * (0.94 - 1.0)) / (H - 0.67);
  const tiltX = Math.atan(draftZ);
  g.add(etchedLabel(3.85, 3.65, 0, yBot + H * 0.52, 1.318, 150, (c, inkCol) => {
    ink(c, 'S8050', 1.925, 1.25, 0.98, { color: inkCol, weight: 600 });
    ink(c, 'D 331', 1.925, 2.52, 0.92, { color: inkCol, weight: 500 });
  }, { rx: tiltX, rough: 0.42, bg: '#1d2023', coat: 0.22 }));

  // Three formed tin-plated rectangular leads (0.46 x 0.38 mm), smoothly S-bent from ±1.27 to ±2.54 pitch
  const down = spec.pose.y > 0;
  const legEnd = down ? IN : -5.5;
  [-1.27, 0, 1.27].forEach((x0, idx) => {
    const x1 = (idx - 1) * 2.54;
    if (x0 === 0) {
      g.add(rbox(0.46, yBot + 0.3 - (legEnd + 0.35), 0.38, 0.06, leadMat, 0, (yBot + 0.3 + legEnd + 0.35) / 2, 0, 1));
    } else {
      g.add(ribbonLead([
        [x0, yBot + 0.3, 0],
        [x0, yBot - 0.35, 0],
        [x0 * 1.15, yBot - 0.95, 0],
        [x1 * 0.88, yBot - 1.9, 0],
        [x1, yBot - 2.65, 0],
        [x1, legEnd + 0.35, 0],
      ], 0.46, 0.38, leadMat, 20, 'xy'));
    }
    g.add(turn(cyl(0.24, 0.36, leadMat, x1, legEnd + 0.17, 0, 0.08, 4), Math.PI, Math.PI / 4, 0));
  });
  for (const x0 of [-1.27, 0, 1.27]) g.add(rbox(0.75, 0.14, 0.6, 0.06, mat('#0f1012', 0.85), x0, yBot + 0.05, 0, 1));

  const h = stand(g, spec, 5.5);
  return {
    pins: lifted([plug('E', 'emitter', -2.54), plug('B', 'base', 0), plug('C', 'collector', 2.54)], h),
    legs: true,
    hull: [[5.4, 8.6, 4.0, 0, 4.3 + h, -0.3]],
    update() {},
  };
}

// =========================================================================
// 2. mosfet — IRLZ44N in TO-220AB
// =========================================================================

export function mosfet(g, spec) {
  const epoxy = plastic('#1d2023', 0.4, { bumpMap: epoxyBump(), bumpScale: 0.024, clearcoat: 0.26, clearcoatRoughness: 0.34, envMap: driverEnv(), envMapIntensity: 0.45 });
  const leadMat = tinLead();
  const tabMat = mkMetal('#dde2e5', 0.24, { bumpMap: brushedTex(202, true, 120, 42), bumpScale: 0.02, envMapIntensity: 0.96 });

  const W = 10.16, yBodyBot = 5.2, bodyH = 9.15, yBodyTop = yBodyBot + bodyH;
  const tabThick = 1.3, zTabBack = -2.25, zTabFront = zTabBack + tabThick;
  const tabH = 15.55, yTabTop = yBodyBot + tabH;

  // Metal heatsink tab (full back plate with Ø 3.6 mm hole, chamfered top corners and side shear ears)
  const tabShape = new THREE.Shape();
  const hw = W / 2, ch = 0.85, earY = bodyH - 0.15;
  tabShape.moveTo(-hw + 0.15, 0);
  tabShape.lineTo(hw - 0.15, 0);
  tabShape.lineTo(hw - 0.15, earY - 0.7);
  tabShape.lineTo(hw + 0.18, earY - 0.35);
  tabShape.lineTo(hw + 0.18, earY + 0.85);
  tabShape.lineTo(hw, earY + 1.15);
  tabShape.lineTo(hw, tabH - ch);
  tabShape.lineTo(hw - ch, tabH);
  tabShape.lineTo(-hw + ch, tabH);
  tabShape.lineTo(-hw, tabH - ch);
  tabShape.lineTo(-hw, earY + 1.15);
  tabShape.lineTo(-hw - 0.18, earY + 0.85);
  tabShape.lineTo(-hw - 0.18, earY - 0.35);
  tabShape.lineTo(-hw + 0.15, earY - 0.7);
  tabShape.closePath();
  const hole = new THREE.Path(); hole.absarc(0, tabH - 2.74, 1.8, 0, Math.PI * 2, true);
  tabShape.holes.push(hole);
  const tabGeo = new THREE.ExtrudeGeometry(tabShape, {
    depth: tabThick - 0.12, bevelEnabled: true, bevelSize: 0.06, bevelThickness: 0.06, bevelSegments: 2, curveSegments: 24,
  });
  tabGeo.translate(0, yBodyBot, zTabBack + 0.06);
  g.add(mesh(tabGeo, tabMat));
  // Bright stamped inner bore edge for the mounting hole
  g.add(turn(lathe([[1.82, 0], [1.79, 0.45], [1.82, tabThick]], mkMetal('#bcc2c7', 0.32), 0, yTabTop - 2.74, zTabBack, 24), Math.PI / 2));

  // Molded epoxy body in front of the metal tab with real draft angles & upper horizontal step
  const rectRing = (x0, x1, z0, z1, r = 0.2) => {
    const p = [], c = (cx, cz, a0, a1) => { for (let i = 0; i <= 2; i++) { const a = a0 + (a1 - a0) * (i / 2); p.push([cx + Math.cos(a) * r, cz - Math.sin(a) * r]); } };
    c(x1 - r, z1 - r, -Math.PI / 2, 0);
    c(x1 - r, z0 + r, 0, Math.PI / 2);
    c(x0 + r, z0 + r, Math.PI / 2, Math.PI);
    c(x0 + r, z1 - r, Math.PI, Math.PI * 1.5);
    return p;
  };
  const bodyRings = [
    { y: yBodyBot, pts: rectRing(-hw + 0.22, hw - 0.22, zTabFront, 2.02, 0.16) },
    { y: yBodyBot + 0.22, pts: rectRing(-hw + 0.05, hw - 0.05, zTabFront, 2.22, 0.18) },
    { y: yBodyBot + bodyH * 0.52, pts: rectRing(-hw, hw, zTabFront, 2.28, 0.18) },
    { y: yBodyTop - 1.65, pts: rectRing(-hw + 0.12, hw - 0.12, zTabFront, 2.18, 0.18) },
    { y: yBodyTop - 1.25, pts: rectRing(-hw + 0.22, hw - 0.22, zTabFront, 1.92, 0.18) },
    { y: yBodyTop - 0.2, pts: rectRing(-hw + 0.28, hw - 0.28, zTabFront, 1.84, 0.18) },
    { y: yBodyTop, pts: rectRing(-hw + 0.4, hw - 0.4, zTabFront, 1.66, 0.16) },
  ];
  g.add(mesh(loftRings(bodyRings, true, true), epoxy));

  // Two subtle recessed circular mold ejector marks flanking the lower front face
  const pitMat = mat('#131517', 0.58);
  for (const sx of [-2.4, 2.4]) {
    g.add(turn(cyl(0.68, 0.06, pitMat, sx, yBodyBot + 2.0, 2.23, 0.62, 20), Math.PI / 2));
    g.add(turn(mesh(new THREE.TorusGeometry(0.66, 0.055, 6, 20), epoxy, sx, yBodyBot + 2.0, 2.24)));
  }

  // Crisp laser-etched marking sitting cleanly proud of the drafted front face (no clipping!)
  const slopeZ = (2.18 - 2.28) / ((yBodyTop - 1.65) - (yBodyBot + bodyH * 0.52));
  g.add(etchedLabel(8.6, 4.3, 0, yBodyBot + 5.15, 2.295, 100, (c, inkCol) => {
    ink(c, 'IRLZ44N', 4.3, 1.2, 1.5, { color: inkCol, weight: 700 });
    ink(c, 'P324H', 4.3, 2.52, 1.08, { color: inkCol, weight: 500 });
    ink(c, '27  5L', 4.3, 3.65, 0.92, { color: inkCol, weight: 500 });
  }, { rx: Math.atan(slopeZ) * 0.65, rough: 0.42, bg: '#1d2023', coat: 0.22 }));

  // Classic TO-220AB wide-shoulder stamped leads tapering cleanly to narrow breadboard pins
  const down = spec.pose.y > 0;
  const legEnd = down ? IN : -5.5;
  const leadProfile = new THREE.Shape();
  leadProfile.moveTo(-0.68, yBodyBot + 0.35);
  leadProfile.lineTo(0.68, yBodyBot + 0.35);
  leadProfile.lineTo(0.68, yBodyBot - 2.65);
  leadProfile.lineTo(0.41, yBodyBot - 3.35);
  leadProfile.lineTo(0.41, legEnd + 0.42);
  leadProfile.lineTo(0.14, legEnd);
  leadProfile.lineTo(-0.14, legEnd);
  leadProfile.lineTo(-0.41, legEnd + 0.42);
  leadProfile.lineTo(-0.41, yBodyBot - 3.35);
  leadProfile.lineTo(-0.68, yBodyBot - 2.65);
  leadProfile.closePath();
  const leadGeo = new THREE.ExtrudeGeometry(leadProfile, {
    depth: 0.38, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.04, bevelSegments: 1,
  });
  leadGeo.translate(0, 0, -0.19);
  for (const x of [-2.54, 0, 2.54]) {
    g.add(mesh(leadGeo, leadMat, x, 0, 0.05));
    g.add(rbox(1.56, 0.25, 0.65, 0.06, epoxy, x, yBodyBot + 0.02, 0.05, 1));
  }

  const h = stand(g, spec, 5.5);
  return {
    pins: lifted([plug('G', 'gate', -2.54), plug('D', 'drain (same as tab)', 0), plug('S', 'source', 2.54)], h),
    legs: true,
    hull: [[W + 0.4, bodyH + 0.5, 4.6, 0, yBodyBot + bodyH / 2 + h, 0], [W + 0.4, tabH - bodyH + 0.2, tabThick + 0.2, 0, yBodyTop + (tabH - bodyH) / 2 + h, zTabBack + tabThick / 2]],
    update() {},
  };
}

// =========================================================================
// 3. l298n — Red L298N Dual H-Bridge Module (HW-095), 43 x 43 mm
// =========================================================================

/// Unified n-pin 5.08 mm pitch blue KF301 screw terminal (H = 10.0 mm, exact match across all three terminals!).
/// Openings face -z in local coordinates; rotate around y to orient.
function screwTerminal(n, blueMat, screwMat, slotMat, cageMat, screwAngles = []) {
  const g = new THREE.Group();
  const W = n * 5.08, D = 7.6, H = 10.0;
  // Front slotted face plate (1.8 mm thick) with real recessed wire entry openings
  const front = new THREE.Shape();
  front.moveTo(-W / 2, 0); front.lineTo(W / 2, 0); front.lineTo(W / 2, H - 0.6);
  front.lineTo(W / 2 - 0.45, H); front.lineTo(-W / 2 + 0.45, H); front.lineTo(-W / 2, H - 0.6); front.closePath();
  for (let i = 0; i < n; i++) {
    const sx = (i - (n - 1) / 2) * 5.08;
    const cave = new THREE.Path();
    cave.moveTo(sx - 1.65, 1.35); cave.lineTo(sx + 1.65, 1.35); cave.lineTo(sx + 1.65, 5.15);
    cave.lineTo(sx + 1.15, 5.6); cave.lineTo(sx - 1.15, 5.6); cave.lineTo(sx - 1.65, 5.15); cave.closePath();
    front.holes.push(cave);
  }
  g.add(upright(front, 1.8, blueMat, 0, 0, -D / 2, 0.08, 6));
  // Lower solid main block up to y = 8.4 (leaves completely open space above y = 8.4 for screw wells!)
  g.add(rbox(W, 8.5, D - 1.7, 0.22, blueMat, 0, 4.25, 0.85, 2));
  // Rear upper step ledge (strictly behind screw wells: z = 1.8 .. 3.8)
  g.add(rbox(W - 0.1, 1.9, 2.0, 0.18, blueMat, 0, 9.05, 2.75, 1));
  // Upper flat blue deck spanning z = -3.8 .. +2.0 with cleanly drilled round screw wells
  const deck = roundRect(W, 5.8, 0.2);
  for (let i = 0; i < n; i++) {
    const sx = (i - (n - 1) / 2) * 5.08;
    drill(deck, sx, 0.45, 2.06); // hole at z = -0.45
  }
  g.add(slab(deck, 1.7, blueMat, 0, 8.35, -0.9, 0.1, 14));

  const wellMat = mat('#0d3162', 0.82);
  for (let i = 0; i < n; i++) {
    const sx = (i - (n - 1) / 2) * 5.08;
    // Wire entry dark interior, deep shadow backing & silver rising clamp jaws
    g.add(box(3.3, 4.2, 0.18, M.hole, sx, 3.4, -D / 2 + 1.88));
    g.add(cyl(1.1, 1.4, mat('#151719', 0.85), sx, 3.4, -D / 2 + 1.4, 1.1, 10));
    g.add(box(2.85, 0.58, 1.5, cageMat, sx, 2.15, -D / 2 + 1.12));
    g.add(box(2.85, 0.48, 1.25, cageMat, sx, 4.55, -D / 2 + 1.0));
    // Clean cylindrical well lining + bright chrome Phillips screw seated wholly inside well (zero overlap!)
    g.add(lathe([[2.04, 0], [2.04, 1.5]], wellMat, sx, 8.45, -0.45, 18));
    g.add(cyl(1.9, 0.2, cageMat, sx, 8.45, -0.45, 1.9, 14));
    g.add(phillipsScrew(1.82, 1.25, screwMat, slotMat, sx, 8.65, -0.45, screwAngles[i] ?? (i * 0.65 + 0.3)));
    // Bottom PCB solder pin
    g.add(box(0.85, 3.3, 0.55, screwMat, sx, -1.65, 0));
  }
  // Side dovetail locking tabs matching modular KF301 terminal blocks
  g.add(rbox(0.65, 6.2, 1.7, 0.1, blueMat, W / 2 + 0.3, 4.1, -0.8, 1));
  g.add(box(0.16, 6.2, 1.8, mat('#0e3d7c', 0.65), -W / 2 - 0.02, 4.1, -0.8));
  return g;
}

/// Black anodized extruded aluminum U-channel heatsink with 5 real thin vertical fins and flush rounded fin tips.
function l298nHeatsink(hsMat) {
  const g = new THREE.Group();
  const hs = new THREE.Shape();
  const s = (x, z) => [x, -z];
  const W2 = 12.5, zFront = -6.0, zBack = -21.0, webT = 2.6, outerT = 1.65, innerT = 1.15;
  const finXs = [-5.9, 0.0, 5.9];
  const zLip = -4.2;

  const pts = [
    s(-W2, zLip), s(-W2 + outerT, zLip), s(-W2 + outerT, zFront),
    s(W2 - outerT, zFront), s(W2 - outerT, zLip), s(W2, zLip),
    s(W2, zBack), s(W2 - outerT, zBack), s(W2 - outerT, zFront - webT),
  ];
  for (let i = finXs.length - 1; i >= 0; i--) {
    const fx = finXs[i];
    pts.push(
      s(fx + innerT / 2, zFront - webT), s(fx + innerT / 2, zBack + 0.15),
      s(fx - innerT / 2, zBack + 0.15), s(fx - innerT / 2, zFront - webT),
    );
  }
  pts.push(s(-W2 + outerT, zFront - webT), s(-W2 + outerT, zBack), s(-W2, zBack));
  hs.moveTo(...pts[0]);
  for (let i = 1; i < pts.length; i++) hs.lineTo(...pts[i]);
  hs.closePath();

  const hsH = 22.8;
  const geo = new THREE.ExtrudeGeometry(hs, {
    depth: hsH - 0.5, bevelEnabled: true, bevelSize: 0.22, bevelThickness: 0.25, bevelSegments: 2,
  });
  geo.rotateX(-Math.PI / 2); geo.translate(0, 0.25, 0);
  g.add(mesh(geo, hsMat));
  // Lower base flange ledge under the L298N chip
  g.add(rbox(W2 * 2 - 0.2, 4.4, 2.1, 0.25, hsMat, 0, 2.2, zFront + 0.8, 2));
  // Smooth flush half-round top fin tips (exact same width as fin blade — zero mushroom lip!)
  const finLen = (zFront - webT) - (zBack + 0.15);
  const finMidZ = (zFront - webT + zBack + 0.15) / 2;
  for (const fx of finXs) {
    g.add(turn(cyl(innerT / 2, finLen - 0.3, hsMat, fx, hsH - 0.05, finMidZ, innerT / 2, 12), Math.PI / 2));
  }
  // Two stamped mounting tabs plunging through PCB for underside solder joints
  for (const sx of [-9.5, 9.5]) g.add(box(2.2, 3.0, 1.0, hsMat, sx, -1.5, -13.5));
  return g;
}

/// SMD Aluminum Electrolytic Capacitor (220 uF 35V VT, 8 x 10.2 mm).
function smdCap(x, y, z, turnY, blackMat, alumMat, leadMat, sMat) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = turnY;
  const b = 4.15, ch = 1.1;
  g.add(slab([[-b + ch, -b], [b, -b], [b, b], [-b + ch, b], [-b, b - ch], [-b, -b + ch]], 1.15, blackMat, 0, 0, 0, 0.1));
  for (const s of [-1, 1]) {
    g.add(rbox(2.1, 0.26, 1.05, 0.06, leadMat, s * 3.85, 0.12, 0, 1));
    g.add(rbox(1.3, 0.18, 1.35, 0.06, sMat, s * 4.45, 0.08, 0, 1));
  }
  g.add(lathe([
    [3.88, 0.85], [3.98, 1.15], [3.98, 1.9], [3.72, 2.25], [3.98, 2.6],
    [3.98, 9.55], [3.85, 9.9], [3.62, 10.15], [3.3, 10.15], [3.2, 9.95], [0, 9.95],
  ], alumMat, 0, 0, 0, 32));
  const topDisc = mesh(new THREE.CircleGeometry(3.52, 32), mat('#ffffff', 0.24, 0.72, {
    map: print(7.4, 7.4, 80, c => {
      const gr = c.createRadialGradient(3.2, 3.2, 0.2, 3.7, 3.7, 3.8);
      gr.addColorStop(0, '#f3f6f8'); gr.addColorStop(0.65, '#d6dade'); gr.addColorStop(1, '#babfc3');
      c.fillStyle = gr; c.fillRect(0, 0, 7.4, 7.4);
      c.fillStyle = '#151719'; c.fillRect(0, 0, 2.05, 7.4);
      ink(c, '220', 4.45, 2.15, 1.65, { color: '#1a1c1e', weight: 700 });
      ink(c, '35V', 4.45, 3.9, 1.6, { color: '#1a1c1e', weight: 700 });
      ink(c, 'VT', 4.45, 5.55, 1.48, { color: '#1a1c1e', weight: 700 });
    }),
    envMap: driverEnv(), envMapIntensity: 0.75, polygonOffset: true, polygonOffsetFactor: -2,
  }), 0, 10.17, 0);
  topDisc.rotation.x = -Math.PI / 2; topDisc.castShadow = false;
  g.add(topDisc);
  return g;
}

/// DPAK (TO-252) 78M05 voltage regulator: wide right-hand exposed tin tab, 2 bent left leads + cut stub.
function dpak78m05(x, y, z, epoxyMat, leadMat, sMat) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  g.add(rbox(4.0, 0.52, 5.7, 0.08, leadMat, 2.4, 0.26, 0, 1));
  g.add(rbox(4.4, 0.24, 6.2, 0.08, sMat, 2.6, 0.1, 0, 1));
  const rings = [
    { y: 0.15, pts: [[-3.15, 3.1], [2.25, 3.1], [2.25, -3.1], [-3.15, -3.1]] },
    { y: 0.9, pts: [[-3.25, 3.22], [2.35, 3.22], [2.35, -3.22], [-3.25, -3.22]] },
    { y: 2.05, pts: [[-3.05, 3.0], [2.15, 3.0], [2.15, -3.0], [-3.05, -3.0]] },
    { y: 2.32, pts: [[-2.85, 2.8], [1.95, 2.8], [1.95, -2.8], [-2.85, -2.8]] },
  ];
  g.add(mesh(loftRings(rings, true, true), epoxyMat));
  for (const lz of [-2.28, 2.28]) {
    g.add(ribbonLead([[-3.0, 0.72, lz], [-3.65, 0.68, lz], [-4.15, 0.22, lz], [-5.2, 0.2, lz]], 0.3, 0.72, leadMat, 10, 'xy'));
    g.add(rbox(1.5, 0.24, 1.05, 0.06, sMat, -4.9, 0.12, lz, 1));
  }
  g.add(rbox(0.85, 0.42, 0.9, 0.06, leadMat, -3.35, 0.52, 0, 1));
  g.add(etchedLabel(4.4, 5.2, -0.45, 2.34, 0, 80, (c, inkCol) => {
    ink(c, '78M05', 2.2, 1.85, 1.25, { color: inkCol, weight: 700 });
    ink(c, 'A1918', 2.2, 3.55, 1.08, { color: inkCol, weight: 500 });
  }, { rx: -Math.PI / 2, rough: 0.44, bg: '#1d2023', coat: 0.18 }));
  return g;
}

export function l298n(g, spec) {
  const W = 43, D = 43, y = 2.2, top = y + 1.6;
  const cornerHoles = [[-18.5, -18.5, 1.6], [18.5, -18.5, 1.6], [-18.5, 18.5, 1.6], [18.5, 18.5, 1.6]];
  const leadMat = tinLead();
  const sMat = solderShiny();
  const slotMat = mat('#3c4147', 0.46, 0.65, { envMap: driverEnv() });
  const blackPlastic = plastic('#1c1e21', 0.4, { clearcoat: 0.26, envMap: driverEnv(), envMapIntensity: 0.4 });
  const epoxyMat = plastic('#1c1e21', 0.44, { bumpMap: epoxyBump(), bumpScale: 0.025, clearcoat: 0.22, envMap: driverEnv(), envMapIntensity: 0.42 });
  const hsMat = mkMetal('#282d34', 0.28, { metalness: 0.78, bumpMap: brushedTex(303, true, 120, 38), bumpScale: 0.022, envMapIntensity: 0.9 });
  const alumMat = mkMetal('#e1e5e8', 0.22, { bumpMap: brushedTex(404, false, 120, 26), bumpScale: 0.014, envMapIntensity: 0.95 });
  const blueTerm = plastic('#176ad0', 0.24, { clearcoat: 0.62, clearcoatRoughness: 0.18, envMap: driverEnv(), envMapIntensity: 0.45 });
  const cageMat = mkMetal('#969ca2', 0.32);

  const mwPads = Array.from({ length: 15 }, (_, i) => [(i - 7) * 1.27, i % 2 === 0 ? 1.1 : -1.55]);
  const termPads = [
    [-16.2, 6.26], [-16.2, 11.34],
    [16.2, 6.26], [16.2, 11.34],
    [-13.58, 16.8], [-8.5, 16.8], [-3.42, 16.8],
  ];
  const hdrXs = [1.5, 4.04, 6.58, 9.12, 11.66, 14.2];
  const hdrPads = [
    ...hdrXs.map(x => [x, 19.0]),
    [hdrXs[0], 16.46], [hdrXs[5], 16.46],
    [-10.6, 12.1], [-8.06, 12.1],
  ];
  const allPads = [...mwPads, ...termPads, ...hdrPads];
  const hsMountPads = [[-9.5, -13.5], [9.5, -13.5]];

  const copperArt = (c, col) => {
    const lines = [];
    for (let i = 0; i < 4; i++) {
      lines.push(route([-16.2, 6.26], [-16.2, -13.5 + i * 3.5], 0.3));
      lines.push(route([16.2, 6.26], [16.2, -13.5 + i * 3.5], 0.3));
    }
    for (let i = 0; i < 15; i++) lines.push(route(mwPads[i], [mwPads[i][0], 4.2], 0.5));
    lines.push(
      route([-13.58, 16.8], [-6.5, 6.5], 0.4),
      route([-8.5, 16.8], [-10.6, 12.1], 0.5),
      route([-3.42, 16.8], [5.8, 13.0], 0.5),
      route([5.8, 13.0], [5.4, 5.0], 0.5),
    );
    hdrXs.forEach((x, i) => lines.push(route([x, 19.0], [x - (i - 2.5) * 0.8, 12], 0.4)));
    tracks(c, col, 0.72, lines.slice(0, 8));
    tracks(c, col, 0.48, lines.slice(8));
    c.fillStyle = col;
    c.fillRect(-13.8, -1.2, 27.6, 4.0);
    c.fillRect(3.2, 2.5, 7.6, 6.2);
    for (let i = 0; i < 18; i++) { c.beginPath(); c.arc(-14 + (i % 6) * 5.6, -2 + Math.floor(i / 6) * 5.5, 0.32, 0, 7); c.fill(); }
  };

  // Glossy red solder-mask PCB
  const board = pcb({
    w: W, d: D, r: 0.7, y, scale: 34, color: '#bf1e15',
    holes: cornerHoles,
    pads: allPads.map(([px, pz]) => [px, pz, 0.48, 0.9]),
    draw: c => {
      copperArt(c, '#d73828');
      for (const [hx, hz, hr] of cornerHoles) {
        c.fillStyle = '#dde0e2'; c.beginPath(); c.arc(hx, hz, hr + 1.05, 0, 7); c.fill();
        c.strokeStyle = '#f5f6f3'; c.lineWidth = 0.25; c.beginPath(); c.arc(hx, hz, hr + 1.35, 0, 7); c.stroke();
      }
      c.fillStyle = '#d8dce0';
      for (const sx of [-16.2, 16.2]) for (let i = 0; i < 4; i++) {
        const dz = -13.6 + i * 3.5;
        c.fillRect(sx - 3.05, dz - 0.9, 1.3, 1.8);
        c.fillRect(sx + 1.75, dz - 0.9, 1.3, 1.8);
      }
      const sk = { color: '#f6f7f4', weight: 700 };
      ink(c, 'HW-095', 14.3, 14.5, 1.4, sk);
      // Pin names clearly readable right along the front edge below the 6-pin header
      ['ENA', 'IN1', 'IN2', 'IN3', 'IN4', 'ENB'].forEach((n, i) => ink(c, n, hdrXs[i], 20.92, 0.78, sk));
      ink(c, '5V-EN', -9.3, 10.6, 1.05, sk);
      c.strokeStyle = '#f6f7f4'; c.lineWidth = 0.2;
      c.strokeRect(-12.2, 10.9, 5.7, 2.4);
      c.strokeRect(2.1, 1.8, 6.2, 6.8);
      for (const sx of [-16.2, 16.2]) for (let i = 0; i < 4; i++) c.strokeRect(sx - 2.6, -13.6 + i * 3.5 - 1.45, 5.2, 2.9);
      c.strokeRect(-5.3, 11.3, 2.4, 1.8);
      c.strokeRect(-2.5, 11.0, 1.8, 2.7);
      ink(c, '+', -1.6, 10.2, 1.0, sk);
    },
  });
  Object.assign(board.material[0], { roughness: 0.22, clearcoat: 0.78, clearcoatRoughness: 0.14, envMap: driverEnv(), envMapIntensity: 0.45 });
  board.material = [board.material[0], mat('#a6a06e', 0.72)];
  g.add(board);

  // Underside glossy red mask with copper tracks, silkscreen & shiny solder cones
  const botTex = canvasTex(Math.round(W * 20), Math.round(D * 20), c => {
    c.scale(20, 20); c.fillStyle = '#b41b13'; c.fillRect(0, 0, W, D); c.translate(W / 2, D / 2);
    copperArt(c, '#cf3122');
    for (const [hx, hz, hr] of cornerHoles) { c.fillStyle = '#dde0e2'; c.beginPath(); c.arc(hx, hz, hr + 1.05, 0, 7); c.fill(); }
    c.fillStyle = '#e0e3e6';
    for (const [px, pz] of [...allPads, ...hsMountPads]) { c.beginPath(); c.arc(px, pz, 1.05, 0, 7); c.fill(); }
    // Mirror text on underside canvas so it reads left-to-right when the board is flipped over
    c.save(); c.scale(-1, 1);
    ink(c, 'L298N MOTOR DRIVER', 0, -8.5, 2.2, { color: '#f2f3ee', weight: 700, turn: Math.PI });
    ink(c, 'OUT4  OUT3', -16.2, 15.0, 1.2, { color: '#f2f3ee', weight: 600, turn: Math.PI });
    ink(c, 'OUT1  OUT2', 16.2, 15.0, 1.2, { color: '#f2f3ee', weight: 600, turn: Math.PI });
    ink(c, '12V   GND   5V', 8.5, 19.6, 1.2, { color: '#f2f3ee', weight: 600 });
    c.restore();
  }, true);
  g.add(underFace(W, D, y - 0.02, mat('#ffffff', 0.24, 0, { map: botTex, clearcoat: 0.72, clearcoatRoughness: 0.16, envMap: driverEnv(), envMapIntensity: 0.4 }), cornerHoles));

  for (const [px, pz] of allPads) {
    g.add(turn(lathe([[0.92, 0], [0.72, 0.24], [0.44, 0.65], [0.34, 1.05], [0, 1.12]], sMat, px, y, pz, 10), Math.PI));
    g.add(box(0.48, 1.25, 0.48, leadMat, px, y - 0.72, pz));
  }
  for (const [px, pz] of hsMountPads) g.add(turn(lathe([[1.75, 0], [1.4, 0.45], [0.9, 1.1], [0, 1.25]], sMat, px, y, pz, 12), Math.PI));

  // Black finned heatsink
  const hs = l298nHeatsink(hsMat); hs.position.y = top; g.add(hs);

  // L298N Multiwatt-15 IC bolted onto +z face of heatsink web
  const mw = new THREE.Group(); mw.position.set(0, top, 0); g.add(mw);
  const mwZ = -5.75;
  const mwTab = new THREE.Shape();
  mwTab.moveTo(-9.8, 4.9); mwTab.lineTo(9.8, 4.9); mwTab.lineTo(9.8, 17.8);
  mwTab.lineTo(7.4, 20.1); mwTab.lineTo(-7.4, 20.1); mwTab.lineTo(-9.8, 17.8); mwTab.closePath();
  const mwHole = new THREE.Path(); mwHole.absarc(0, 17.4, 1.85, 0, Math.PI * 2, true); mwTab.holes.push(mwHole);
  mw.add(upright(mwTab, 1.4, mkMetal('#dce1e5', 0.24, { bumpMap: brushedTex(505, true, 120, 32), bumpScale: 0.018 }), 0, 0, mwZ - 0.15, 0.08, 14));
  mw.add(turn(cyl(3.2, 0.45, leadMat, 0, 17.4, mwZ + 1.35, 3.2, 20), Math.PI / 2));
  mw.add(turn(phillipsScrew(2.2, 1.75, sMat, slotMat, 0, 17.4, mwZ + 1.55, 0.5), Math.PI / 2));
  const mwRings = [
    { y: 5.0, pts: [[-9.65, mwZ + 4.35], [9.65, mwZ + 4.35], [9.65, mwZ + 0.2], [-9.65, mwZ + 0.2]] },
    { y: 7.5, pts: [[-9.85, mwZ + 4.6], [9.85, mwZ + 4.6], [9.85, mwZ + 0.1], [-9.85, mwZ + 0.1]] },
    { y: 14.9, pts: [[-9.85, mwZ + 4.6], [9.85, mwZ + 4.6], [9.85, mwZ + 0.1], [-9.85, mwZ + 0.1]] },
    { y: 15.2, pts: [[-9.55, mwZ + 4.3], [9.55, mwZ + 4.3], [9.55, mwZ + 0.2], [-9.55, mwZ + 0.2]] },
  ];
  mw.add(mesh(loftRings(mwRings, true, true), epoxyMat));
  mw.add(etchedLabel(15.5, 7.2, 0, 10.1, mwZ + 4.62, 68, (c, inkCol) => {
    ink(c, 'L298N', 7.75, 2.0, 2.35, { color: inkCol, weight: 700 });
    ink(c, 'HN0A8094', 7.75, 4.3, 1.45, { color: inkCol, weight: 500 });
    ink(c, 'VW 22418', 7.75, 5.95, 1.25, { color: inkCol, weight: 500 });
  }, { rough: 0.44, bg: '#1c1e21', coat: 0.2 }));
  mwPads.forEach(([px, pz], i) => {
    const front = i % 2 === 0;
    const midZ = front ? pz - 0.15 : pz + 0.2;
    const leadPts = front
      ? [[px, 5.3, mwZ + 2.55], [px, 4.4, mwZ + 3.0], [px, 3.1, midZ], [px, 1.2, pz], [px, -0.3, pz]]
      : [[px, 5.3, mwZ + 1.8], [px, 3.9, mwZ + 2.1], [px, 2.4, midZ], [px, 0.9, pz], [px, -0.3, pz]];
    mw.add(ribbonLead(leadPts, 0.36, 0.68, leadMat, 12, 'yz'));
    mw.add(joint(px, 0, pz, 0.86, 0.82));
  });

  // 8 flyback diodes (M7, SMA package)
  for (const sx of [-16.2, 16.2]) for (let i = 0; i < 4; i++) {
    const dz = -13.6 + i * 3.5;
    g.add(smd.diode(sx, top, dz, (i % 2 === 0) ? 0 : Math.PI, 'M7'));
    for (const s of [-1, 1]) g.add(rbox(0.8, 0.28, 1.6, 0.08, sMat, sx + s * 2.4, top + 0.12, dz, 1));
  }

  // Two 220 uF 35V SMD electrolytic capacitors
  g.add(smdCap(-6.4, top, 6.2, -Math.PI * 0.48, blackPlastic, alumMat, leadMat, sMat));
  g.add(smdCap(6.2, top, 12.9, Math.PI * 0.52, blackPlastic, alumMat, leadMat, sMat));

  // 78M05 voltage regulator IC (DPAK / TO-252)
  g.add(dpak78m05(5.4, top, 5.0, epoxyMat, leadMat, sMat));

  // Three matched 10.0 mm tall blue screw terminals (2-pin left, 2-pin right, 3-pin front)
  const termL = screwTerminal(2, blueTerm, sMat, slotMat, cageMat, [0.45, -0.5]);
  termL.position.set(-16.2, top, 8.8); termL.rotation.y = Math.PI / 2; g.add(termL);
  const termR = screwTerminal(2, blueTerm, sMat, slotMat, cageMat, [-0.3, 0.85]);
  termR.position.set(16.2, top, 8.8); termR.rotation.y = -Math.PI / 2; g.add(termR);
  const termF = screwTerminal(3, blueTerm, sMat, slotMat, cageMat, [0.25, -0.75, 0.6]);
  termF.position.set(-8.5, top, 16.8); termF.rotation.y = Math.PI; g.add(termF);

  // Front 6-pin male header + companion rear jumper pins
  const addPin = (px, pz, up = 8.4) => {
    g.add(slab([[-1.27, -0.75], [-0.75, -1.27], [0.75, -1.27], [1.27, -0.75], [1.27, 0.75], [0.75, 1.27], [-0.75, 1.27], [-1.27, 0.75]], 2.5, M.housing, px, top, pz));
    g.add(box(0.64, up + 2.5, 0.64, M.gold, px, top + (up - 2.5) / 2, pz));
    g.add(turn(cyl(0.44, 0.45, M.gold, px, top + up, pz, 0.18, 4), 0, Math.PI / 4, 0));
  };
  hdrXs.forEach(x => addPin(x, 19.0, 8.5));
  addPin(hdrXs[0], 16.46, 8.5);
  addPin(hdrXs[5], 16.46, 8.5);
  if (spec.props.ena_jumper !== false) g.add(jumperCap(hdrXs[0], top + 2.5, 17.73, 'z', blackPlastic, M.gold));
  if (spec.props.enb_jumper !== false) g.add(jumperCap(hdrXs[5], top + 2.5, 17.73, 'z', blackPlastic, M.gold));

  // 5V Regulator Enable Jumper
  addPin(-10.6, 12.1, 8.5);
  addPin(-8.06, 12.1, 8.5);
  if (spec.props.regulator_jumper !== false) g.add(jumperCap(-9.33, top + 2.5, 12.1, 'x', blackPlastic, M.gold));

  // SMD '102' resistor + live red power LED
  g.add(smd.chip(-4.1, top, 12.2, 0, 'r', [2.0, 1.25], '102'));
  const ledMat = new THREE.MeshPhysicalMaterial({ color: '#f5eae8', emissive: '#ff1e14', emissiveIntensity: 0, roughness: 0.25, clearcoat: 0.7 });
  g.add(rbox(1.25, 0.25, 2.3, 0.08, sMat, -1.6, top + 0.12, 12.35, 1));
  g.add(live(rbox(1.25, 0.72, 1.6, 0.22, ledMat, -1.6, top + 0.45, 12.35, 2)));
  const ledGlow = new THREE.PointLight('#ff2014', 0, 45, 1.8); ledGlow.position.set(-1.6, top + 3.2, 12.35); g.add(live(ledGlow));

  const pins = [
    { name: 'OUT1', label: 'motor A out 1', at: [-20.0, top + 3.55, 6.26], dir: [-1, 0, 0], fit: 'screw', probe: 2.4 },
    { name: 'OUT2', label: 'motor A out 2', at: [-20.0, top + 3.55, 11.34], dir: [-1, 0, 0], fit: 'screw', probe: 2.4 },
    { name: 'OUT3', label: 'motor B out 1', at: [20.0, top + 3.55, 11.34], dir: [1, 0, 0], fit: 'screw', probe: 2.4 },
    { name: 'OUT4', label: 'motor B out 2', at: [20.0, top + 3.55, 6.26], dir: [1, 0, 0], fit: 'screw', probe: 2.4 },
    { name: '12V', label: 'motor supply 5-35 V', at: [-13.58, top + 3.55, 20.6], dir: [0, 0, 1], fit: 'screw', probe: 2.4 },
    { name: 'GND', label: 'ground', at: [-8.5, top + 3.55, 20.6], dir: [0, 0, 1], fit: 'screw', probe: 2.4 },
    { name: '5V', label: '5 V logic', at: [-3.42, top + 3.55, 20.6], dir: [0, 0, 1], fit: 'screw', probe: 2.4 },
    { name: 'ENA', label: 'enable A', at: [hdrXs[0], top + 2.55, 19.0], fit: 'male', probe: 5 },
    { name: 'IN1', label: 'input 1', at: [hdrXs[1], top + 2.55, 19.0], fit: 'male', probe: 5 },
    { name: 'IN2', label: 'input 2', at: [hdrXs[2], top + 2.55, 19.0], fit: 'male', probe: 5 },
    { name: 'IN3', label: 'input 3', at: [hdrXs[3], top + 2.55, 19.0], fit: 'male', probe: 5 },
    { name: 'IN4', label: 'input 4', at: [hdrXs[4], top + 2.55, 19.0], fit: 'male', probe: 5 },
    { name: 'ENB', label: 'enable B', at: [hdrXs[5], top + 2.55, 19.0], fit: 'male', probe: 5 },
  ];
  let lit = -1;
  return {
    pins,
    hull: [
      [W, top, D, 0, top / 2, 0],
      [25.6, 23.2, 17.5, 0, top + 11.6, -12.6],
      [16.2, 10.6, 8.2, -8.5, top + 5.3, 16.8],
      [8.2, 10.6, 10.4, -16.2, top + 5.3, 8.8],
      [8.2, 10.6, 10.4, 16.2, top + 5.3, 8.8],
    ],
    update(s) {
      const on = s.on ? 1 : 0; if (lit === on) return; lit = on;
      ledMat.emissiveIntensity = on * 6.5; ledGlow.intensity = on * 220;
    },
  };
}

// =========================================================================
// 4. shift — 74HC595 in DIP-16
// =========================================================================

function dipLeg(x, s, yExit, zBody, zPin, legEnd, side, leadMat) {
  const g = new THREE.Group();
  const hwL = side === -1 ? 0.34 : 0.72;
  const hwR = side === 1 ? 0.34 : 0.72;
  const pinHW = 0.25, th = 0.26;
  const bendZ = zPin - s * 0.22;
  g.add(ribbonLead([
    [x, yExit, s * (zBody - 0.15)],
    [x, yExit, s * (zBody + 0.18)],
    [x, yExit - 0.15, s * (bendZ + 0.14)],
    [x, yExit - 0.72, s * zPin],
  ], th, hwL + hwR, leadMat, 10, 'yz'));
  if (side !== 0) g.children[g.children.length - 1].position.x += (hwR - hwL) / 2;

  const sh = new THREE.Shape();
  sh.moveTo(-hwL, yExit - 0.58);
  sh.lineTo(hwR, yExit - 0.58);
  sh.lineTo(hwR, 0.75);
  sh.lineTo(pinHW, 0.22);
  sh.lineTo(pinHW, legEnd + 0.38);
  sh.lineTo(0.08, legEnd);
  sh.lineTo(-0.08, legEnd);
  sh.lineTo(-pinHW, legEnd + 0.38);
  sh.lineTo(-pinHW, 0.22);
  sh.lineTo(-hwL, 0.75);
  sh.closePath();
  const geo = new THREE.ExtrudeGeometry(sh, { depth: th - 0.04, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 1 });
  geo.translate(x, 0, s * zPin - (th - 0.04) / 2);
  g.add(mesh(geo, leadMat));
  return g;
}

export function shift(g, spec) {
  const epoxy = plastic('#1d2023', 0.4, { bumpMap: epoxyBump(), bumpScale: 0.026, clearcoat: 0.25, clearcoatRoughness: 0.34, envMap: driverEnv(), envMapIntensity: 0.45 });
  const leadMat = tinLead();
  const W = 19.3, D = 6.35, yBot = 1.0, H = 3.4, yTop = yBot + H;
  const yPart = yBot + 1.55;
  const zPin = 3.81;

  // Drafted DIP-16 body (trapezoidal sides narrowing toward top & bottom, smooth beveled corners)
  const dipRing = (dx, dz, r = 0.16) => {
    const hw = W / 2 - dx, hd = D / 2 - dz, p = [];
    const c = (cx, cz, a0, a1) => { for (let i = 0; i <= 2; i++) { const a = a0 + (a1 - a0) * (i / 2); p.push([cx + Math.cos(a) * r, cz - Math.sin(a) * r]); } };
    c(hw - r, hd - r, -Math.PI / 2, 0);
    c(hw - r, -hd + r, 0, Math.PI / 2);
    c(-hw + r, -hd + r, Math.PI / 2, Math.PI);
    c(-hw + r, hd - r, Math.PI, Math.PI * 1.5);
    return p;
  };
  const bodyRings = [
    { y: yBot, pts: dipRing(0.32, 0.3, 0.14) },
    { y: yBot + 0.16, pts: dipRing(0.18, 0.18, 0.16) },
    { y: yPart - 0.1, pts: dipRing(0.02, 0.02, 0.16) },
    { y: yPart + 0.12, pts: dipRing(0.0, 0.0, 0.16) },
    { y: yTop - 0.22, pts: dipRing(0.28, 0.28, 0.16) },
    { y: yTop, pts: dipRing(0.46, 0.44, 0.14) },
  ];
  g.add(mesh(loftRings(bodyRings, true, true), epoxy));

  // Flush semicircular recessed notch inside the top-left (-x) face (zero protrusion!)
  const notchMat = mat('#101214', 0.8);
  const notch = new THREE.Shape();
  notch.absarc(-W / 2 + 0.56, 0, 0.9, -Math.PI / 2, Math.PI / 2);
  notch.closePath();
  g.add(slab(notch, 0.16, notchMat, 0, yTop - 0.14, 0, 0.01, 16));
  const rim = mesh(new THREE.TorusGeometry(0.9, 0.045, 6, 16, Math.PI), epoxy, -W / 2 + 0.56, yTop + 0.01, 0);
  rim.rotation.set(-Math.PI / 2, 0, -Math.PI / 2); g.add(rim);

  // Pin-1 recessed circular dimple (front-left) + shallow ejector circle (right end)
  g.add(cyl(0.42, 0.05, notchMat, -W / 2 + 1.95, yTop - 0.015, D / 2 - 1.35, 0.38, 18));
  g.add(turn(mesh(new THREE.TorusGeometry(0.42, 0.04, 6, 18), epoxy, -W / 2 + 1.95, yTop + 0.005, D / 2 - 1.35), Math.PI / 2));
  g.add(cyl(1.02, 0.03, mat('#151719', 0.5), W / 2 - 2.35, yTop - 0.008, 0.02, 0.98, 22));
  g.add(turn(mesh(new THREE.TorusGeometry(1.02, 0.035, 6, 22), epoxy, W / 2 - 2.35, yTop + 0.005, 0.02), Math.PI / 2));

  // Crisp laser-etched marking clearly inset from both notch and right ejector circle
  g.add(etchedLabel(11.6, 4.4, -0.35, yTop + 0.015, 0, 125, (c, inkCol) => {
    ink(c, '1538HXL  E4', 5.8, 1.35, 1.25, { color: inkCol, weight: 500 });
    ink(c, 'SN74HC595N', 5.8, 3.0, 1.5, { color: inkCol, weight: 600 });
  }, { rx: -Math.PI / 2, rough: 0.42, bg: '#1d2023', coat: 0.22 }));

  // 16 bent, shouldered and tapered tin legs straddling the breadboard center groove
  const down = spec.pose.y > 0;
  const legEnd = down ? -3.6 : -3.4;
  for (let i = 0; i < 8; i++) {
    const px = (i - 3.5) * 2.54;
    const side = i === 0 ? -1 : i === 7 ? 1 : 0;
    g.add(dipLeg(px, 1, yPart, D / 2, zPin, legEnd, side, leadMat));
    g.add(dipLeg(px, -1, yPart, D / 2, zPin, legEnd, side, leadMat));
  }

  const h = stand(g, spec, 3.4);
  const frontNames = [['Q1', 'output 1'], ['Q2', 'output 2'], ['Q3', 'output 3'], ['Q4', 'output 4'], ['Q5', 'output 5'], ['Q6', 'output 6'], ['Q7', 'output 7'], ['GND', 'ground']];
  const backNames = [['Q7S', 'serial out (pin 9)'], ['MR', 'master reset, active low'], ['SH', 'shift clock'], ['ST', 'latch clock'], ['OE', 'output enable, active low'], ['DS', 'serial data in'], ['Q0', 'output 0'], ['V+', 'power 2-6 V']];
  const pins = [
    ...frontNames.map(([n, t], i) => plug(n, t, (i - 3.5) * 2.54, zPin)),
    ...backNames.map(([n, t], i) => plug(n, t, (3.5 - i) * 2.54, -zPin)),
  ];
  return {
    pins: lifted(pins, h),
    legs: true,
    hull: [[W + 0.4, H + 1.2, 8.2, 0, yBot + H / 2 + h - 0.3, 0]],
    update() {},
  };
}

// =========================================================================
// 5. stepper — 28BYJ-48 motor + ULN2003 driver board on clear acrylic plate
// =========================================================================

function motor28byj48(steelMat, brassMat, blueMat) {
  const g = new THREE.Group();
  const R = 14.0, H = 19.0;

  // Drawn zinc-plated steel can with rolled bottom edge & crimped top rim
  g.add(lathe([
    [0, 0], [R - 0.9, 0], [R - 0.3, 0.25], [R, 0.85],
    [R, H - 0.8], [R - 0.05, H - 0.15], [R - 0.2, H], [R - 0.55, H],
    [R - 0.6, H - 0.22], [R - 0.72, H - 0.22], [0, H - 0.22],
  ], steelMat, 0, 0, 0, 48));

  // Two stamped steel mounting ears along ±z (35 mm center spacing, oval stadium slots)
  const earShape = new THREE.Shape();
  earShape.moveTo(-3.6, 12.2); earShape.lineTo(3.6, 12.2); earShape.lineTo(3.6, 17.5);
  earShape.absarc(0, 17.5, 3.6, 0, Math.PI); earShape.lineTo(-3.6, 12.2); earShape.closePath();
  const slot = new THREE.Path();
  slot.setFromPoints(roundRect(3.6, 4.4, 1.79).getPoints(12).reverse().map(p => new THREE.Vector2(p.x, p.y + 17.5)));
  earShape.holes.push(slot);
  const earGeo = new THREE.ExtrudeGeometry(earShape, { depth: 0.9, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.08, bevelSegments: 2, curveSegments: 18 });
  earGeo.rotateX(-Math.PI / 2);
  for (const s of [-1, 1]) {
    const o = mesh(earGeo, steelMat, 0, H - 0.95, 0);
    o.rotation.y = s > 0 ? Math.PI : 0;
    g.add(o);
  }

  // Subtle staked crimped seam notches integrated flush with the top steel rim (no stark black boxes!)
  const pocketMat = mat('#6e747a', 0.5, 0.8, { envMap: driverEnv() });
  for (const deg of [42, 95, 138, 198, 222, 265, 318]) {
    const a = deg * Math.PI / 180;
    const n = box(0.75, 0.22, 1.45, pocketMat, Math.cos(a) * (R - 0.42), H - 0.14, -Math.sin(a) * (R - 0.42));
    n.rotation.y = a; g.add(n);
    const tab = rbox(0.45, 0.36, 1.15, 0.08, steelMat, Math.cos(a) * (R - 0.58), H - 0.08, -Math.sin(a) * (R - 0.58), 1);
    tab.rotation.y = a; g.add(tab);
  }

  // Three subtle punched gear-pinion rivet dimples on the top lid
  for (const [rx, rz] of [[-1.2, -1.8], [2.4, -2.5], [1.6, 2.2]]) {
    g.add(cyl(0.48, 0.06, mat('#9aa0a6', 0.4, 0.85, { envMap: driverEnv() }), rx, H - 0.2, rz, 0.44, 14));
  }

  // Off-centre bearing boss (offset 8 mm toward -x, opposite the blue wire cover)
  const sx = -8.0;
  g.add(lathe([
    [4.6, 0], [4.5, 0.25], [4.45, 1.3], [4.15, 1.65], [2.85, 1.65], [2.65, 1.4], [2.5, 0.8], [0, 0.8],
  ], steelMat, sx, H - 0.22, 0, 28));
  g.add(cyl(2.68, 0.1, mat('#34393f', 0.72), sx, H + 1.25, 0, 2.68, 20));

  // Blue plastic lead cover hugging the +x side of the can
  const cover = new THREE.Group(); g.add(cover);
  const cTop = H - 0.25, cBot = 2.6, cH = cTop - cBot, zW = 7.3;
  const cvShape = new THREE.Shape();
  cvShape.moveTo(10.0, -zW); cvShape.lineTo(18.6, -zW);
  cvShape.quadraticCurveTo(19.8, -zW, 19.8, -zW + 1.4);
  cvShape.lineTo(19.8, zW - 1.4);
  cvShape.quadraticCurveTo(19.8, zW, 18.6, zW);
  cvShape.lineTo(10.0, zW); cvShape.closePath();
  cover.add(slab(cvShape, cH, blueMat, 0, cBot, 0, 0.55, 10));
  for (const s of [-1, 1]) {
    cover.add(rbox(4.4, 1.15, 2.2, 0.22, blueMat, 12.2, cTop - 0.25, s * 6.4, 1));
    cover.add(rbox(1.4, cH - 1.6, 1.5, 0.18, blueMat, 13.8, cBot + cH / 2, s * 7.6, 1));
  }
  cover.add(rbox(1.6, 2.7, 6.0, 0.35, mat('#0b1830', 0.85), 19.2, cTop - 3.6, 0, 1));

  // Rotating brass double-D shaft (Ø 5 mm, 3 mm across parallel flats) + sleek pointer flag
  const rotor = live(new THREE.Group()); rotor.position.set(sx, H + 1.2, 0); g.add(rotor);
  const shShape = new THREE.Shape();
  const sr = 2.5, flat = 1.5, aF = Math.acos(flat / sr);
  shShape.absarc(0, 0, sr, aF, Math.PI - aF);
  shShape.absarc(0, 0, sr, Math.PI + aF, Math.PI * 2 - aF);
  shShape.closePath();
  const shaftH = 8.8;
  const shaftGeo = new THREE.ExtrudeGeometry(shShape, { depth: shaftH - 0.4, bevelEnabled: true, bevelSize: 0.18, bevelThickness: 0.2, bevelSegments: 2, curveSegments: 20 });
  shaftGeo.rotateX(-Math.PI / 2); shaftGeo.translate(0, 0.2, 0);
  rotor.add(mesh(shaftGeo, brassMat));
  rotor.add(cyl(0.55, 0.14, mat('#6a511e', 0.62, 0.8), 0, shaftH + 0.01, 0, 0.3, 14));

  const ptrWhite = plastic('#f2f3f0', 0.34, { clearcoat: 0.4 });
  const ptrRed = plastic('#e0461e', 0.3, { clearcoat: 0.5 });
  const hub = new THREE.Shape(); hub.absarc(0, 0, 3.35, 0, Math.PI * 2);
  hub.moveTo(0, -1.4); hub.lineTo(10.5, -0.68); hub.absarc(10.5, 0, 0.68, -Math.PI / 2, Math.PI / 2); hub.lineTo(0, 1.4);
  const ptrGeo = new THREE.ExtrudeGeometry(hub, { depth: 1.4, bevelEnabled: true, bevelSize: 0.15, bevelThickness: 0.15, bevelSegments: 2, curveSegments: 32 });
  ptrGeo.rotateX(-Math.PI / 2);
  rotor.add(mesh(ptrGeo, ptrWhite, 0, 2.25, 0));
  rotor.add(cyl(0.82, 0.42, ptrRed, 10.3, 3.75, 0, 0.7, 16));
  rotor.add(box(6.2, 0.28, 0.5, ptrRed, 6.2, 3.72, 0));

  return { group: g, rotor };
}

function jstSocket5(x, y, z, nylonMat, tinMat) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  const L = 14.9, W = 5.75, H = 7.0;
  const wall = roundRect(W, L, 0.25);
  wall.holes.push(new THREE.Path(roundRect(W - 1.5, L - 1.8, 0.12).getPoints(4).reverse()));
  g.add(slab(wall, H, nylonMat, 0, 0.8, 0, 0.08, 6));
  g.add(rbox(W, 0.9, L, 0.15, nylonMat, 0, 0.45, 0, 1));
  for (const sz of [-3.4, 3.4]) g.add(box(0.8, 3.2, 1.3, mat('#c5c3ba', 0.6), -W / 2 + 0.3, H - 1.4, sz));
  for (let i = 0; i < 5; i++) {
    const pz = (i - 2) * 2.5;
    g.add(box(0.6, H - 1.2, 0.6, tinMat, 0.2, 3.8, pz));
    g.add(box(0.6, 2.8, 0.6, tinMat, 0.2, -1.4, pz));
  }
  return g;
}

function jstPlug5(x, y, z, nylonMat, tinMat) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  const L = 13.0, W = 4.0, H = 6.2;
  g.add(rbox(W, H, L, 0.18, nylonMat, 0, H / 2, 0, 1));
  g.add(rbox(W + 1.1, 0.9, L + 0.9, 0.15, nylonMat, 0, H - 0.3, 0, 1));
  for (let i = 0; i < 5; i++) {
    const pz = (i - 2) * 2.5;
    g.add(box(0.25, 1.55, 1.35, mat('#50524e', 0.8), -W / 2 - 0.02, H - 2.3, pz));
    g.add(box(0.18, 0.85, 0.75, tinMat, -W / 2 - 0.04, H - 2.35, pz));
    // Dark recessed wire-entry mouth on top of the plug
    g.add(cyl(0.62, 0.16, mat('#343634', 0.8), 0, H + 0.1, pz, 0.62, 10));
  }
  return g;
}

export function stepper(g) {
  const plateW = 110, plateD = 48, plateT = 3.0;
  const acrylicTop = clear('#dfeff5', 0.28, { roughness: 0.07, clearcoat: 1, clearcoatRoughness: 0.04 });
  const acrylicEdge = clear('#9dc4d4', 0.56, { roughness: 0.18 });
  const steelMat = mkMetal('#ced3d7', 0.34, { metalness: 0.82, bumpMap: brushedTex(606, false, 120, 30), bumpScale: 0.015, envMapIntensity: 0.88 });
  const brassMat = mkMetal('#e2bc5a', 0.26, { metalness: 0.92, bumpMap: brushedTex(707, false, 120, 24), bumpScale: 0.014, envMapIntensity: 0.95 });
  const brassHex = mkMetal('#dbb452', 0.3, { metalness: 0.92, envMapIntensity: 0.92 });
  const leadMat = tinLead();
  const sMat = solderShiny();
  const slotMat = mat('#3c4147', 0.46, 0.65, { envMap: driverEnv() });
  const blueMat = plastic('#1a59b0', 0.34, { clearcoat: 0.4, envMap: driverEnv(), envMapIntensity: 0.42 });
  const nylonMat = plastic('#f2f0e6', 0.42, { clearcoat: 0.25 });
  const epoxyMat = plastic('#1d2023', 0.4, { bumpMap: epoxyBump(), bumpScale: 0.024, clearcoat: 0.24, envMap: driverEnv(), envMapIntensity: 0.42 });
  const blackPlastic = plastic('#1c1e21', 0.4, { clearcoat: 0.26 });

  // Single clean ExtrudeGeometry for clear laser-cut acrylic base plate (top & tinted cut edges, zero double-rim!)
  const plateGeo = new THREE.ExtrudeGeometry(roundRect(plateW, plateD, 4.0), {
    depth: plateT - 0.24, bevelEnabled: true, bevelSize: 0.12, bevelThickness: 0.12, bevelSegments: 2, curveSegments: 14,
  });
  plateGeo.rotateX(-Math.PI / 2); plateGeo.translate(0, 1.12, 0);
  g.add(mesh(plateGeo, [acrylicTop, acrylicEdge]));
  for (const sx of [-48, 48]) for (const sz of [-18, 18]) {
    g.add(lathe([[2.7, 0], [2.9, 0.4], [2.9, 1.02]], mat('#1d2023', 0.78), sx, 0, sz, 16));
  }

  // ---- 28BYJ-48 stepper motor on left half ----
  const mx = -30, mz = 0, pTop = plateT + 1.0;
  const { group: mot, rotor } = motor28byj48(steelMat, brassMat, blueMat);
  mot.position.set(mx, pTop, mz); g.add(mot);
  // Tall gleaming brass M3 hex standoffs + silver flat washers + slim M3 pan-head screws
  for (const sz of [-17.5, 17.5]) {
    g.add(cyl(2.6, 18.05, brassHex, mx, pTop + 9.025, mz + sz, 2.6, 6));
    g.add(cyl(3.0, 0.35, leadMat, mx, pTop + 19.12, mz + sz, 3.0, 18)); // washer
    g.add(phillipsScrew(2.15, 1.35, sMat, slotMat, mx, pTop + 19.3, mz + sz, sz * 0.1));
    g.add(cyl(2.5, 1.0, brassHex, mx, 0.5, mz + sz, 2.5, 6));
  }

  // ---- ULN2003 driver board on right half (41 x 34 mm gives full room for A B C D LEDs & silkscreen!) ----
  const bx = 28.5, bz = 0, bW = 41, bD = 34, by = pTop + 4.5, bTop = by + 1.6;
  const bHoles = [[-17.5, -14.0, 1.55], [17.5, -14.0, 1.55], [-17.5, 14.0, 1.55], [17.5, 14.0, 1.55]];
  for (const [hx, hz] of bHoles) {
    g.add(cyl(2.25, 4.5, brassHex, bx + hx, pTop + 2.25, bz + hz, 2.25, 6));
    g.add(phillipsScrew(2.0, 1.15, sMat, slotMat, bx + hx, bTop, bz + hz, hx * 0.08));
    g.add(cyl(2.25, 1.0, brassHex, bx + hx, 0.5, bz + hz, 2.25, 6));
  }

  const sockX = -2.2, sockZ = -5.4;
  const dipPads = [];
  for (let i = 0; i < 8; i++) {
    const px = sockX + (i - 3.5) * 2.54;
    dipPads.push([px, sockZ + 3.81], [px, sockZ - 3.81]);
  }
  const jstPads = Array.from({ length: 5 }, (_, i) => [-16.2, (i - 2) * 2.5]);
  const inXs = [-11.5, -8.96, -6.42, -3.88];
  const pwrXs = [2.2, 4.74, 7.28, 9.82];
  const hdrPads = [...inXs.map(x => [x, 13.0]), ...pwrXs.map(x => [x, 13.0])];
  const allUlnPads = [...dipPads, ...jstPads, ...hdrPads];
  const ledXs = [10.4, 13.0, 15.6, 18.2]; // cleanly clear of the DIP-16 socket!

  const greenArt = (c, col) => {
    const lines = [];
    for (let i = 0; i < 4; i++) {
      lines.push(route([inXs[i], 13.0], [sockX + (i - 3.5) * 2.54, sockZ + 3.81], 0.45));
      lines.push(route([sockX + (3.5 - i) * 2.54, sockZ - 3.81], [ledXs[i], -6.5], 0.5));
      lines.push(route([sockX + (3.5 - i) * 2.54, sockZ - 3.81], [-16.2, (i - 1.5) * 2.5], 0.5));
    }
    tracks(c, col, 0.36, lines);
    c.fillStyle = col;
    for (let i = 0; i < 12; i++) { c.beginPath(); c.arc(-9 + (i % 4) * 5.6, 2 + Math.floor(i / 4) * 3.2, 0.25, 0, 7); c.fill(); }
  };

  const board = pcb({
    w: bW, d: bD, r: 0.9, y: by, scale: 34, color: '#1b6e35',
    holes: bHoles,
    pads: allUlnPads.map(([px, pz]) => [px, pz, 0.44, 0.82]),
    draw: c => {
      greenArt(c, '#2d914b');
      for (const [hx, hz, hr] of bHoles) { c.fillStyle = '#d8dce0'; c.beginPath(); c.arc(hx, hz, hr + 0.85, 0, 7); c.fill(); }
      const sk = { color: '#f3f6f1', weight: 700 };
      ink(c, 'ULN2003', -2.2, -14.2, 1.85, sk);
      ['A', 'B', 'C', 'D'].forEach((ch, i) => ink(c, ch, ledXs[i], -9.3, 1.35, sk));
      ['IN1', 'IN2', 'IN3', 'IN4'].forEach((ch, i) => ink(c, ch, inXs[i], 10.1, 0.95, { ...sk, turn: -Math.PI / 2 }));
      ink(c, '−', pwrXs[0], 10.4, 1.4, sk);
      ink(c, '+', pwrXs[1], 10.4, 1.4, sk);
      ink(c, '5-12V', (pwrXs[0] + pwrXs[1]) / 2, 7.9, 1.05, sk);
      ink(c, '28BYJ-48', 13.8, 3.0, 1.1, sk);
      c.strokeStyle = '#f3f6f1'; c.lineWidth = 0.16;
      c.strokeRect(-12.3, -10.3, 20.3, 9.8);
      c.strokeRect(-19.1, -7.6, 5.8, 15.2);
      c.strokeRect(9.2, -7.8, 10.2, 6.2);
    },
  });
  board.position.set(bx, by, bz);
  Object.assign(board.material[0], { roughness: 0.28, clearcoat: 0.65, clearcoatRoughness: 0.18, envMap: driverEnv(), envMapIntensity: 0.4 });
  board.material = [board.material[0], mat('#a6a06e', 0.72)];
  g.add(board);

  const uBotTex = canvasTex(Math.round(bW * 20), Math.round(bD * 20), c => {
    c.scale(20, 20); c.fillStyle = '#175e2d'; c.fillRect(0, 0, bW, bD); c.translate(bW / 2, bD / 2);
    greenArt(c, '#298344');
    for (const [hx, hz, hr] of bHoles) { c.fillStyle = '#d8dce0'; c.beginPath(); c.arc(hx, hz, hr + 0.85, 0, 7); c.fill(); }
    c.fillStyle = '#e0e3e6';
    for (const [px, pz] of allUlnPads) { c.beginPath(); c.arc(px, pz, 0.9, 0, 7); c.fill(); }
  }, true);
  const uBot = underFace(bW, bD, by - 0.02, mat('#ffffff', 0.3, 0, { map: uBotTex, clearcoat: 0.6, envMap: driverEnv(), envMapIntensity: 0.35 }), bHoles);
  uBot.position.set(bx, by - 0.02, bz); g.add(uBot);
  for (const [px, pz] of allUlnPads) {
    g.add(turn(lathe([[0.8, 0], [0.6, 0.2], [0.36, 0.6], [0, 0.9]], sMat, bx + px, by, bz + pz, 10), Math.PI));
  }

  // 16-pin DIP socket + ULN2003A chip seated inside it
  const sock = new THREE.Group(); sock.position.set(bx + sockX, bTop, bz + sockZ); g.add(sock);
  sock.add(rbox(20.6, 2.8, 10.0, 0.2, blackPlastic, 0, 1.4, 0, 1));
  sock.add(box(17.8, 0.9, 5.2, mat('#0f1112', 0.8), 0, 2.45, 0));
  sock.add(cyl(1.05, 0.25, mat('#0a0b0c', 0.9), -10.3, 2.68, 0, 0.95, 14));
  for (let i = 0; i < 8; i++) for (const side of [-1, 1]) {
    sock.add(box(0.8, 0.35, 0.9, leadMat, (i - 3.5) * 2.54, 2.82, side * 3.81));
  }
  const icTop = 5.9, icRings = [
    { y: 2.75, pts: [[-9.35, 2.95], [9.35, 2.95], [9.35, -2.95], [-9.35, -2.95]] },
    { y: 2.92, pts: [[-9.55, 3.1], [9.55, 3.1], [9.55, -3.1], [-9.55, -3.1]] },
    { y: 4.18, pts: [[-9.65, 3.18], [9.65, 3.18], [9.65, -3.18], [-9.65, -3.18]] },
    { y: 4.38, pts: [[-9.65, 3.18], [9.65, 3.18], [9.65, -3.18], [-9.65, -3.18]] },
    { y: 5.72, pts: [[-9.38, 2.96], [9.38, 2.96], [9.38, -2.96], [-9.38, -2.96]] },
    { y: icTop, pts: [[-9.2, 2.82], [9.2, 2.82], [9.2, -2.82], [-9.2, -2.82]] },
  ];
  sock.add(mesh(loftRings(icRings, true, true), epoxyMat));
  sock.add(cyl(0.9, 0.12, mat('#0f1113', 0.85), -9.2, icTop - 0.08, 0, 0.85, 16));
  sock.add(cyl(0.42, 0.05, mat('#0f1113', 0.85), -7.9, icTop, 1.8, 0.38, 14));
  sock.add(etchedLabel(14.0, 4.6, 0.2, icTop + 0.015, 0, 100, (c, inkCol) => {
    ink(c, 'ULN2003APG', 7.0, 1.6, 1.55, { color: inkCol, weight: 600 });
    ink(c, '2342  M', 7.0, 3.2, 1.15, { color: inkCol, weight: 500 });
  }, { rx: -Math.PI / 2, rough: 0.42, bg: '#1d2023', coat: 0.22 }));
  for (let i = 0; i < 8; i++) for (const side of [-1, 1]) {
    const px = (i - 3.5) * 2.54;
    sock.add(ribbonLead([[px, 4.2, side * 3.1], [px, 4.15, side * 3.55], [px, 3.5, side * 3.81], [px, 2.6, side * 3.81]], 0.28, 1.25, leadMat, 8, 'yz'));
  }

  // Four live red LEDs (A, B, C, D) + four 102 SMD resistors clearly separated from the IC socket
  const ledMats = ['A', 'B', 'C', 'D'].map((_, i) => {
    const m = new THREE.MeshPhysicalMaterial({ color: '#f2e4e4', emissive: '#ff1f14', emissiveIntensity: 0, roughness: 0.24, clearcoat: 0.72 });
    const lx = bx + ledXs[i], lz = bz - 6.3;
    g.add(rbox(1.3, 0.22, 2.3, 0.08, sMat, lx, bTop + 0.1, lz, 1));
    g.add(live(rbox(1.25, 0.72, 1.6, 0.22, m, lx, bTop + 0.45, lz, 1)));
    g.add(smd.chip(lx, bTop, lz + 3.4, Math.PI / 2, 'r', [2.0, 1.25], '102'));
    return m;
  });

  // Ceramic capacitor near power header
  g.add(turn(lathe([[2.2, 0], [2.4, 0.6], [2.4, 1.4], [2.0, 1.9], [0, 2.0]], plastic('#d46a22', 0.36, { clearcoat: 0.4 }), bx + 5.0, bTop + 2.4, bz + 4.8, 16), Math.PI / 2));
  for (const s of [-1, 1]) g.add(cyl(0.24, 2.0, leadMat, bx + 5.0 + s * 1.25, bTop + 0.9, bz + 4.8, 0.24, 8));

  // Front headers: IN1..IN4 (4 pins) + (-, +, jumper pair) (4 pins)
  const addHdr = (xList, zPos) => xList.forEach(ox => {
    const px = bx + ox, pz = bz + zPos;
    g.add(slab([[-1.27, -0.75], [-0.75, -1.27], [0.75, -1.27], [1.27, -0.75], [1.27, 0.75], [0.75, 1.27], [-0.75, 1.27], [-1.27, 0.75]], 2.5, M.housing, px, bTop, pz));
    g.add(box(0.64, 11.0, 0.64, M.gold, px, bTop + 3.0, pz));
    g.add(turn(cyl(0.44, 0.45, M.gold, px, bTop + 8.5, pz, 0.18, 4), 0, Math.PI / 4, 0));
  });
  addHdr(inXs, 13.0);
  addHdr(pwrXs, 13.0);
  g.add(jumperCap(bx + (pwrXs[2] + pwrXs[3]) / 2, bTop + 2.5, bz + 13.0, 'x', blackPlastic, M.gold));

  // White JST-XH 5-pin socket + mated plug on the left edge of the ULN2003 board
  const jstX = bx - 16.2, jstZ = bz;
  g.add(jstSocket5(jstX, bTop, jstZ, nylonMat, leadMat));
  g.add(jstPlug5(jstX, bTop + 3.8, jstZ, nylonMat, leadMat));

  // Five coloured wires (Blue, Pink, Yellow, Orange, Red) curving from the blue cover to the white JST plug
  const wireCols = ['#245ec9', '#e28ea4', '#f0c824', '#ec7824', '#d92820'];
  wireCols.forEach((col, i) => {
    const wm = plastic(col, 0.36, { clearcoat: 0.28, sheen: 0.35, sheenRoughness: 0.5 });
    const zExit = mz + (i - 2) * 0.95;
    const zEnd = jstZ + (i - 2) * 2.5;
    g.add(tube([
      [mx + 19.0, pTop + 14.9, zExit],
      [mx + 22.8, pTop + 14.95 + (i - 2) * 0.16, zExit * 1.1],
      [mx + 29.0, pTop + 16.4 + (i - 2) * 0.45, zEnd * 0.65],
      [jstX - 5.2, bTop + 13.8, zEnd * 0.95],
      [jstX - 0.6, bTop + 12.2, zEnd],
      [jstX, bTop + 9.2, zEnd],
    ], 0.44, wm, 18, 6));
  });
  const tie = mesh(new THREE.TorusGeometry(2.15, 0.44, 6, 16), mat('#1b1d1f', 0.6), mx + 23.0, pTop + 14.95, mz);
  tie.rotation.y = Math.PI / 2; tie.scale.set(1.25, 0.58, 1.0); g.add(tie);

  const pins = [
    ...['IN1', 'IN2', 'IN3', 'IN4'].map((n, i) => ({ name: n, label: `coil input ${i + 1}`, at: [bx + inXs[i], bTop + 2.55, bz + 13.0], fit: 'male', probe: 5 })),
    { name: '-', label: 'ground', at: [bx + pwrXs[0], bTop + 2.55, bz + 13.0], fit: 'male', probe: 5 },
    { name: '+', label: '5 V supply', at: [bx + pwrXs[1], bTop + 2.55, bz + 13.0], fit: 'male', probe: 5 },
  ];
  return {
    pins,
    hull: [
      [plateW, plateT + 1.0, plateD, 0, (plateT + 1.0) / 2, 0],
      [30, 21, 38, mx, pTop + 10.5, mz],
      [bW, bTop - pTop + 10, bD, bx, pTop + (bTop - pTop + 10) / 2, bz],
    ],
    update(s) {
      rotor.rotation.y = -((s.angle || 0) * Math.PI / 180);
      const coils = s.coils || [0, 0, 0, 0];
      for (let i = 0; i < 4; i++) ledMats[i].emissiveIntensity = Math.max(0, Math.min(1, coils[i] || 0)) * 6.5;
    },
  };
}
