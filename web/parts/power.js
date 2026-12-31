// Bench power: an adjustable lab supply with a live display, a DC motor and a relay module.
import * as THREE from 'three';
import { studio, M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, tube, roundRect, drill, label, ink, pcb, tracks, joint, smd, live, turn } from './kit.js';
import { real, piece } from './models.js';

const SEG = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g', ' ': '' };
/// Draws a seven-segment number; unlit segments stay faintly visible as they do on real ones.
export function digits(c, text, x, y, h, on, off) {
  const w = h * 0.52, t = h * 0.125; let px = x;
  for (const ch of text) {
    if (ch === '.') {
      c.save(); c.fillStyle = on; c.shadowColor = on; c.shadowBlur = h * 0.08;
      c.beginPath(); c.arc(px - h * 0.155, y + h - t * 0.5, t * 0.48, 0, 7); c.fill(); c.restore();
      px += h * 0.04; continue;
    }
    const bar = (id, bx, by, vertical, len) => {
      const lit = SEG[ch]?.includes(id); c.save(); c.fillStyle = lit ? on : off;
      if (lit) { c.shadowColor = on; c.shadowBlur = h * 0.07; }
      c.beginPath(); const e = t / 2;
      if (vertical) { c.moveTo(bx, by + e * 0.3); c.lineTo(bx + e, by + e); c.lineTo(bx + e, by + len - e); c.lineTo(bx, by + len - e * 0.3); c.lineTo(bx - e, by + len - e); c.lineTo(bx - e, by + e); }
      else { c.moveTo(bx + e * 0.3, by); c.lineTo(bx + e, by - e); c.lineTo(bx + len - e, by - e); c.lineTo(bx + len - e * 0.3, by); c.lineTo(bx + len - e, by + e); c.lineTo(bx + e, by + e); }
      c.fill(); c.restore();
    };
    c.save(); c.transform(1, 0, -0.09, 1, y * 0.09 + h * 0.05, 0);
    bar('a', px, y + t / 2, false, w); bar('g', px, y + h / 2, false, w); bar('d', px, y + h - t / 2, false, w);
    bar('f', px, y + t / 2, true, h / 2 - t / 2); bar('b', px + w, y + t / 2, true, h / 2 - t / 2);
    bar('e', px, y + h / 2, true, h / 2 - t / 2); bar('c', px + w, y + h / 2, true, h / 2 - t / 2);
    c.restore(); px += w + h * 0.3;
  }
}

/// Repeatable noise between 0 and 1.
const noise = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function canvasMap(w, h, draw, srgb = false) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
  return t;
}

const metal = (color, rough, extra = {}) => new THREE.MeshPhysicalMaterial({ color, roughness: rough, metalness: 1, envMap: studio, envMapIntensity: 0.95, ...extra });
const plated = metal('#d4d6d2', 0.24, { envMapIntensity: 0.95 });
const shinySolder = metal('#e2e5e8', 0.14, { envMapIntensity: 1.15 });
const copper = metal('#e29b68', 0.24, { envMapIntensity: 1.15 });
const brass = metal('#e4bf62', 0.22, { envMapIntensity: 0.95 });

/// A smooth fluted cylinder profile (rounded sinusoidal ribs instead of sharp gear teeth).
function flutedShape(ribs, outer, inner) {
  const s = new THREE.Shape(), steps = ribs * 4;
  for (let i = 0; i < steps; i++) {
    const a = i / steps * Math.PI * 2, w = 0.5 + 0.5 * Math.cos(ribs * a);
    const r = inner + (outer - inner) * Math.pow(w, 0.72);
    const x = Math.cos(a) * r, y = Math.sin(a) * r;
    if (i) s.lineTo(x, y); else s.moveTo(x, y);
  }
  s.closePath(); return s;
}

/// Bright photo-tent environment map for drawn tin-plated steel and glossy plastics: soft smooth light-to-dark studio wrap with zero harsh stripes or bloom hotspots.
const motorEnv = canvasMap(512, 256, g => {
  const sky = g.createLinearGradient(0, 0, 0, 256);
  for (const [at, c] of [[0, '#e0e4e8'], [0.22, '#cfd4da'], [0.42, '#e6eaee'], [0.52, '#a8b0b8'], [0.64, '#c8ced4'], [0.84, '#889098'], [1, '#9fa6ae']]) sky.addColorStop(at, c);
  g.fillStyle = sky; g.fillRect(0, 0, 512, 256); g.filter = 'blur(12px)';
  for (const [x, y, w, h, c] of [[24, 14, 145, 78, '#edf1f4'], [210, 6, 110, 88, '#eef2f5'], [360, 22, 130, 74, '#e6ecf0'], [0, 108, 512, 24, '#e8ecf0'], [138, 102, 34, 62, '#5c6269'], [312, 92, 38, 72, '#656c74']]) { g.fillStyle = c; g.fillRect(x, y, w, h); }
}, true);
motorEnv.mapping = THREE.EquirectangularReflectionMapping;

/// Exact C1 fillet-blended 130-size motor cross-section: flat walls at ±a joined to radius-R circular arcs by four radius-r fillets, evenly sampled by arc length.
function motorContour(a, R, r, count = 128) {
  const cx = a - r, cy = Math.sqrt(Math.max(0, (R - r) ** 2 - cx * cx));
  const ang = Math.atan2(cy, cx);
  // build a dense polyline of the exact contour, then resample uniformly by arc length
  const raw = [];
  const pushArc = (ox, oy, rad, t0, t1, n) => { for (let i = 0; i <= n; i++) { const t = t0 + (t1 - t0) * i / n; raw.push([ox + Math.cos(t) * rad, oy + Math.sin(t) * rad]); } };
  pushArc(cx, cy, r, 0, ang, 16);                 // right-top fillet
  pushArc(0, 0, R, ang, Math.PI - ang, 40);       // top circular arc
  pushArc(-cx, cy, r, Math.PI - ang, Math.PI, 16);// left-top fillet
  pushArc(-cx, -cy, r, Math.PI, Math.PI + ang, 16); // left-bottom fillet (straight flat between)
  pushArc(0, 0, R, Math.PI + ang, Math.PI * 2 - ang, 40); // bottom circular arc
  pushArc(cx, -cy, r, -ang, 0, 16);               // right-bottom fillet
  const cum = [0];
  for (let i = 1; i < raw.length; i++) cum.push(cum[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
  const total = cum[cum.length - 1], out = [];
  let k = 0;
  for (let i = 0; i < count; i++) {
    const target = i / count * total;
    while (k < cum.length - 2 && cum[k + 1] < target) k++;
    const seg = (cum[k + 1] - cum[k]) || 1, f = (target - cum[k]) / seg;
    out.push([raw[k][0] + (raw[k + 1][0] - raw[k][0]) * f, raw[k][1] + (raw[k + 1][1] - raw[k][1]) * f]);
  }
  return out;
}

/// Seamless lofted geometry from axial rings of `[contourPoints, z]` with duplicated UV seam column so no seam ever wraps backwards.
function loftContour(contour, rings, closeBack = false, closeFrontHole = 0) {
  const N = contour.length, cols = N + 1, verts = [], uvs = [], idx = [];
  const profile = rings.map(([s, z]) => [s, z]);
  if (closeFrontHole > 0) {
    // radially pull the last ring cleanly onto the circular boss rim (no pole pinching)
    const last = profile[profile.length - 1];
    profile.push([closeFrontHole, last[1]]);
  }
  const R = profile.length;
  for (let r = 0; r < R; r++) {
    const [inset, z] = profile[r];
    const isCircleHole = closeFrontHole > 0 && r === R - 1;
    for (let i = 0; i < cols; i++) {
      const [ox, oy] = contour[i % N], len = Math.hypot(ox, oy) || 1;
      let px, py;
      if (isCircleHole) { px = ox / len * closeFrontHole; py = oy / len * closeFrontHole; }
      else { const sc = Math.max(0.01, 1 - inset / len); px = ox * sc; py = oy * sc; }
      verts.push(px, py, z);
      uvs.push(i / N, r / (R - 1));
    }
  }
  for (let r = 0; r < R - 1; r++) for (let i = 0; i < N; i++) {
    const a = r * cols + i, b = a + 1, c = a + cols, d = c + 1;
    idx.push(a, c, d, a, d, b);
  }
  if (closeBack) {
    const base = (R - 1) * cols, cIdx = verts.length / 3;
    verts.push(0, 0, profile[R - 1][1]); uvs.push(0.5, 1);
    for (let i = 0; i < N; i++) idx.push(base + i, base + i + 1, cIdx);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  // ensure seam column (i === N) shares exact averaged normal with column 0
  const nor = geo.attributes.normal;
  for (let r = 0; r < R; r++) {
    const i0 = r * cols, iN = i0 + N;
    const nx = (nor.getX(i0) + nor.getX(iN)) / 2, ny = (nor.getY(i0) + nor.getY(iN)) / 2, nz = (nor.getZ(i0) + nor.getZ(iN)) / 2;
    const l = Math.hypot(nx, ny, nz) || 1;
    nor.setXYZ(i0, nx / l, ny / l, nz / l); nor.setXYZ(iN, nx / l, ny / l, nz / l);
  }
  nor.needsUpdate = true;
  return geo;
}

/// Flips triangle winding when a loft runs along +z instead of -z, keeping seam normals averaged.
function flipWinding(geo, cols, rows) {
  const ix = geo.index.array;
  for (let i = 0; i < ix.length; i += 3) { const tmp = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = tmp; }
  geo.index.needsUpdate = true;
  geo.computeVertexNormals();
  const nor = geo.attributes.normal, N = cols - 1;
  for (let r = 0; r < rows; r++) {
    const i0 = r * cols, iN = i0 + N;
    const nx = (nor.getX(i0) + nor.getX(iN)) / 2, ny = (nor.getY(i0) + nor.getY(iN)) / 2, nz = (nor.getZ(i0) + nor.getZ(iN)) / 2;
    const l = Math.hypot(nx, ny, nz) || 1;
    nor.setXYZ(i0, nx / l, ny / l, nz / l); nor.setXYZ(iN, nx / l, ny / l, nz / l);
  }
  nor.needsUpdate = true;
  return geo;
}

/// Deep-drawn 130 steel can with continuous front shoulder radius, rolled rear lip, and zero UV seam.
function deepDrawnCan(contour, length, frontR = 1.4, lipR = 0.35, holeR = 2.9) {
  const rings = [];
  // subtle rolled rear lip tucking inside around the nylon cap (+z -> -z gives outward normals directly)
  for (let i = 0; i <= 4; i++) { const t = i / 4 * Math.PI / 2; rings.push([lipR * (1 - Math.sin(t)), lipR * (1 - Math.cos(t))]); }
  rings.push([0, -0.35]);
  for (let i = 1; i <= 4; i++) rings.push([0, -0.35 + (-length + frontR + 0.35) * i / 4]);
  for (let i = 1; i <= 8; i++) { const t = i / 8 * Math.PI / 2; rings.push([frontR * (1 - Math.cos(t)), -length + frontR - frontR * Math.sin(t)]); }
  return loftContour(contour, rings, false, holeR);
}

/// Smooth parametric stadium end cap along +z (0 .. depth) with rounded shoulder and outward flat rear face.
function smoothStadiumCap(contour, depth, shoulder = 1.75, rings = 10) {
  const rs = [[0, -0.7], [0, 0]];
  for (let r = 0; r <= rings; r++) {
    const th = r / rings * Math.PI / 2;
    rs.push([shoulder * (1 - Math.cos(th)), depth - shoulder + shoulder * Math.sin(th)]);
  }
  const N = contour.length, cols = N + 1;
  const geo = flipWinding(loftContour(contour, rs, false, 0), cols, rs.length);
  // Append a flat rear face with dedicated outward (0, 0, +1) normals so it never culls or smears shoulder shading.
  const pos = geo.attributes.position, uv = geo.attributes.uv, nor = geo.attributes.normal;
  const pArr = Array.from(pos.array), uArr = Array.from(uv.array), nArr = Array.from(nor.array);
  const ix = Array.from(geo.index.array);
  const lastRow = (rs.length - 1) * cols, start = pArr.length / 3;
  for (let i = 0; i < N; i++) {
    const src = (lastRow + i) * 3;
    pArr.push(pArr[src], pArr[src + 1], depth);
    uArr.push(0.5 + pArr[src] * 0.05, 0.5 + pArr[src + 1] * 0.05);
    nArr.push(0, 0, 1);
  }
  const cIdx = pArr.length / 3;
  pArr.push(0, 0, depth); uArr.push(0.5, 0.5); nArr.push(0, 0, 1);
  for (let i = 0; i < N; i++) ix.push(start + i, start + (i + 1) % N, cIdx);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pArr, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uArr, 2));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nArr, 3));
  geo.setIndex(ix);
  return geo;
}

/// Outward-wound pan-head Phillips screw along +y starting at y = 0.
const screwHead = (r, h, m, x, y, z, seg = 24) => lathe([[r, 0], [r * 0.95, h * 0.35], [r * 0.72, h * 0.78], [r * 0.35, h * 0.97], [0, h]], m, x, y, z, seg);

/// A printed or bare face looking down, for the side of a part that shows when it is turned over.
function under(w, d, y, material, holes = []) {
  const shape = roundRect(w, d, 0.1); for (const [x, z, r] of holes) drill(shape, x, -z, r);
  const geometry = new THREE.ShapeGeometry(shape, 16), p = geometry.attributes.position, uv = geometry.attributes.uv;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / w + 0.5, 0.5 - p.getY(i) / d);
  return turn(mesh(geometry, material, 0, y, 0), Math.PI / 2);
}

/// A flat shape standing upright (x, y), `d` deep towards the viewer from depth z, with rounded edges.
const upright = (shape, d, m, x, y, z, bevel = 0, curve = 16) => turn(slab(shape, d, m, x, y, z, bevel, curve), Math.PI / 2);

/// Stadium cross-section: radius `R` on x sides, clipped flat at `±flat` along y (130-size motor).
function stadium(R, flat, seg = 28) {
  const s = new THREE.Shape(), a = Math.asin(Math.min(0.999, flat / R));
  const arc = (start, end, first) => { for (let i = 0; i <= seg; i++) { const t = start + (end - start) * i / seg, x = Math.cos(t) * R, y = Math.sin(t) * R; if (first && !i) s.moveTo(x, y); else s.lineTo(x, y); } };
  arc(-a, a, true);
  arc(Math.PI - a, Math.PI + a, false);
  s.closePath(); return s;
}

export function supply(g, spec) {
  const { volts, amps } = spec.params, set = {};
  const W = 84, H = 52, D = 60, F = D / 2, yc = H / 2 + 2.8, PW = W - 7, PH = H - 7;
  const rnd = noise(7), powder = canvasMap(256, 256, g => { for (let y = 0; y < 256; y += 2) for (let x = 0; x < 256; x += 2) { const v = 96 + rnd() * 120; g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x, y, 2, 2); } }); powder.repeat.set(1 / 6, 1 / 6);
  const cover = mat('#606468', 0.44, 0.28, { bumpMap: powder, bumpScale: 0.16, envMap: studio, envMapIntensity: 0.55 });
  const backMat = mat('#4e5256', 0.48, 0.28, { bumpMap: powder, bumpScale: 0.15, envMap: studio, envMapIntensity: 0.5 });
  const frame = plastic('#2c3135', 0.4, { clearcoat: 0.4, clearcoatRoughness: 0.34, envMap: studio, envMapIntensity: 0.5 });
  const slot = mat('#0a0c0e', 0.88);
  const black = plastic('#22262a', 0.38, { clearcoat: 0.45, clearcoatRoughness: 0.32, envMap: studio, envMapIntensity: 0.5 });
  const red = plastic('#c92920', 0.32, { clearcoat: 0.55, clearcoatRoughness: 0.24, envMap: studio, envMapIntensity: 0.45 });

  // folded sheet-metal cover, its seam, screws, vents and rubber feet
  g.add(upright(roundRect(W, H, 3.2), D - 1, cover, 0, yc, -F, 0.8));
  g.add(upright(roundRect(W - 6, H - 6, 2), 1.2, backMat, 0, yc, -F - 1, 0.4));
  const lip = mat('#72767a', 0.36, 0.55, { envMap: studio, envMapIntensity: 0.55 });
  for (const s of [-1, 1]) {
    // the joint between cover and base, outward-wound screws, and pressed louvres
    g.add(box(0.14, 0.55, D - 3, slot, s * (W / 2 + 0.01), 14, -0.5), box(0.22, 0.24, D - 3, lip, s * (W / 2 + 0.02), 14.4, -0.5));
    for (const [y, z] of [[9, -23], [9, 21], [47, -23], [47, 21]]) g.add(
      turn(screwHead(1.7, 0.7, plated, s * W / 2, y, z, 20), 0, 0, -s * Math.PI / 2),
      box(0.14, 1.85, 0.38, slot, s * (W / 2 + 0.67), y, z), box(0.14, 0.38, 1.85, slot, s * (W / 2 + 0.67), y, z),
    );
    for (let i = 0; i < 8; i++) g.add(turn(slab(roundRect(20, 1.7, 0.84), 0.16, slot, s * (W / 2 - 0.06), yc + 3, -17 + i * 3.9), 0, 0, -s * Math.PI / 2), rbox(0.75, 19, 0.62, 0.28, cover, s * (W / 2 + 0.06), yc + 3, -15.9 + i * 3.9));
  }
  g.add(box(W - 6, 0.55, 0.14, slot, 0, 14, -F - 1.01), box(W - 6, 0.24, 0.2, lip, 0, 14.4, -F - 1.02));
  for (let i = 0; i < 13; i++) g.add(slab(roundRect(1.7, 25, 0.85), 0.16, slot, -24 + i * 4, yc + H / 2 - 0.08, -5));
  for (const x of [-33, 33]) for (const z of [-22, 21]) g.add(lathe([[0, 0], [3.6, 0], [4.2, 0.6], [4.6, 3]], M.black, x, 0, z, 28), cyl(1.3, 0.12, M.hole, x, 0.02, z));
  // base plate: vent slots and properly wound screws holding the chassis
  for (let i = 0; i < 9; i++) g.add(slab(roundRect(1.6, 22, 0.8), 0.16, slot, -16 + i * 4, 2.72, -2));
  for (const x of [-26, 26]) for (const z of [-16, 14]) g.add(
    turn(screwHead(1.7, 0.62, plated, x, 2.8, z, 20), Math.PI),
    box(1.85, 0.12, 0.38, slot, x, 2.2, z), box(0.38, 0.12, 1.85, slot, x, 2.2, z),
  );

  // back panel: fan behind a wire guard
  const back = -F - 1, fan = [-18, yc];
  g.add(upright(roundRect(33, 33, 16.4), 0.1, slot, ...fan, back - 0.08));
  for (let i = 0; i < 7; i++) { const a = i / 7 * Math.PI * 2, vane = new THREE.Shape(); vane.moveTo(2, 0); vane.quadraticCurveTo(9, -5, 15, -2.4); vane.quadraticCurveTo(15, 3, 13, 5); vane.quadraticCurveTo(7, 1.5, 2, 2.4); g.add(turn(mesh(new THREE.ShapeGeometry(vane), mat('#6c7178', 0.36, 0.12, { side: THREE.DoubleSide }), ...fan, back - 0.2), 0, 0, a)); }
  g.add(turn(lathe([[4.4, 0], [3.6, 0.8], [0, 1]], plastic('#26292e', 0.35), ...fan, back - 0.2, 28), -Math.PI / 2));
  for (const r of [5.5, 9, 12.5, 16]) g.add(mesh(new THREE.TorusGeometry(r, 0.36, 10, 64), plated, ...fan, back - 1.5));
  for (let i = 0; i < 4; i++) g.add(turn(box(33, 0.72, 0.56, plated, ...fan, back - 1.85), 0, 0, i * Math.PI / 4 + Math.PI / 8));
  for (const x of [-16, 16]) for (const y of [-16, 16]) g.add(
    turn(screwHead(1.8, 0.95, plated, fan[0] + x, fan[1] + y, back - 0.1, 20), -Math.PI / 2),
    box(1.9, 0.4, 0.12, slot, fan[0] + x, fan[1] + y, back - 1.03), box(0.4, 1.9, 0.12, slot, fan[0] + x, fan[1] + y, back - 1.03),
  );
  // mains inlet with its three blades, fuse cap and the rating label
  const socket = () => { const s = new THREE.Shape(); [[-10.5, -7.5], [10.5, -7.5], [10.5, 3], [6.5, 7.5], [-6.5, 7.5], [-10.5, 3]].forEach(([x, y], i) => i ? s.lineTo(x, y) : s.moveTo(x, y)); s.closePath(); return s; };
  const bezel = roundRect(29, 20, 2.5); bezel.holes.push(new THREE.Path(socket().getPoints().reverse()));
  g.add(upright(bezel, 2.2, black, 19, yc - 10, back - 2.2, 0.5), upright(socket(), 0.1, slot, 19, yc - 10, back - 0.1));
  for (const [x, y] of [[-5.5, -1.5], [5.5, -1.5], [0, 2.5]]) g.add(box(1.4, 3.6, 1.7, brass, 19 + x, yc - 10 + y, back - 0.9));
  g.add(turn(lathe([[0, 0], [2.9, 0], [2.9, 1.4], [2.4, 2], [0, 2]], black, 36, yc - 10, back, 28), -Math.PI / 2), box(3.2, 0.7, 0.12, slot, 36, yc - 10, back - 2.02));
  g.add(turn(label(32, 17, 19, yc + 12, back - 0.06, 30, c => {
    c.fillStyle = '#d9dbd6'; c.fillRect(0, 0, 32, 17); const k = { color: '#17191b', align: 'left', weight: 600 };
    ink(c, `DC POWER SUPPLY   MODEL ${volts.max}${String(amps.max).padStart(2, '0')}`, 1.5, 2.3, 1.7, { ...k, weight: 700 }); c.fillStyle = '#17191b'; c.fillRect(1.5, 3.8, 29, 0.25);
    ['INPUT   220-240 V ~  50/60 Hz', `OUTPUT  0-${volts.max} V DC   0-${amps.max} A`, 'FUSE    T 2 A  250 V'].forEach((t, i) => ink(c, t, 1.5, 5.8 + i * 2.3, 1.55, k));
    c.lineWidth = 0.3; c.strokeStyle = '#17191b'; c.beginPath(); c.moveTo(3.4, 12.2); c.lineTo(5.4, 15.6); c.lineTo(1.4, 15.6); c.closePath(); c.stroke(); ink(c, '!', 3.4, 14.4, 1.8, { color: '#17191b' });
    ink(c, 'Unplug before opening the case', 6.6, 14.4, 1.35, k);
  }), 0, Math.PI, 0));

  // moulded front frame around a recessed brushed panel
  const ring = roundRect(W + 1.6, H + 1.6, 4); ring.holes.push(new THREE.Path(roundRect(PW, PH, 2).getPoints(8).reverse()));
  g.add(upright(ring, 4.4, frame, 0, yc, F - 1.4, 1), box(PW + 1, PH + 1, 0.6, mat('#d5d8d6', 0.45, 0.2), 0, yc, F - 0.2));
  const knobs = [[13, 7], [29.5, 7]], prnd = noise(19);
  g.add(turn(label(PW, PH, 0, yc, F + 0.14, 36, c => {
    c.fillStyle = '#d8dbd9'; c.fillRect(0, 0, PW, PH);
    for (let y = 0; y < PH; y += 0.16) { const v = Math.round(211 + (prnd() - 0.5) * 14); c.fillStyle = `rgb(${v},${v + 2},${v + 1})`; c.fillRect(0, y, PW, 0.16); }
    c.translate(PW / 2, PH / 2);
    const k = { color: '#22272b', weight: 600 }, text = (t, x, y, size, o = {}) => ink(c, t, x, -y, size, { ...k, ...o });
    text('DC POWER SUPPLY', -36.5, 19.5, 2.8, { align: 'left', weight: 700 }); text(`0\u2013${volts.max} V   0\u2013${amps.max} A`, 36.5, 19.5, 2.4, { align: 'right', weight: 500 });
    text('VOLTAGE', 13, 16.3, 1.9); text('CURRENT', 29.5, 16.3, 1.9);
    c.strokeStyle = '#363d42'; c.lineWidth = 0.28;
    for (const [x, y] of knobs) for (let i = 0; i <= 10; i++) { const a = Math.PI * (1.25 - i * 0.15), r = i % 5 ? 7 : 7.6; c.beginPath(); c.moveTo(x + Math.cos(a) * 6.3, -y - Math.sin(a) * 6.3); c.lineTo(x + Math.cos(a) * r, -y - Math.sin(a) * r); c.stroke(); }
    text('\u2212', 10, -3.4, 4.2); text('+', 27, -3.4, 4.2, { color: '#b8251c' });
    text('OUTPUT', 18.5, -19.8, 1.9); text('POWER', -29.5, -21.2, 1.5); text('CV', -15, -20, 1.6); text('CC', -8, -20, 1.6);
    c.strokeStyle = '#8b9196'; c.lineWidth = 0.22; c.beginPath(); c.moveTo(3, -19); c.lineTo(3, 21); c.stroke();
  }, { polygonOffsetFactor: 0, polygonOffsetUnits: -1 })));

  // the meter window: a raised surround and the live display behind glossy glass
  const surround = roundRect(37, 27, 2); surround.holes.push(new THREE.Path(roundRect(33.2, 24.2, 0.8).getPoints(6).reverse()));
  g.add(upright(surround, 1.8, black, -18, yc + 3, F, 0.5));
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 372; const c = cv.getContext('2d'), tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  const screen = live(mesh(new THREE.PlaneGeometry(33.4, 24.4), new THREE.MeshPhysicalMaterial({ color: '#050405', roughness: 0.42, specularIntensity: 0.45, envMap: studio, envMapIntensity: 0.35, emissive: '#fff', emissiveMap: tex, emissiveIntensity: 0.98 }), -18, yc + 3, F + 0.5)); screen.castShadow = false; g.add(screen);

  // two knobs as separate live groups centered on their own turning axis (local z)
  const knobBody = plastic('#23272b', 0.44, { clearcoat: 0.25, envMap: studio, envMapIntensity: 0.45 });
  const knobCap = plastic('#2f3439', 0.34, { clearcoat: 0.32, envMap: studio, envMapIntensity: 0.5 });
  const knobGrip = flutedShape(30, 4.9, 4.62);
  // the pointer runs along the printed scale, which starts at the lower left
  const dial = (prop, label, knob) => { const { min, max, unit } = spec.params[prop], show = v => { knob.rotation.z = Math.PI * (0.75 - 1.5 * (v - min) / (max - min)); set[prop] = v; }; show(spec.props[prop]); return { kind: 'dial', prop, label, unit, min, max, step: 0.1, show, mesh: turn(cyl(6.4, 9, M.black, knob.position.x, knob.position.y, F + 4.5), Math.PI / 2) }; };
  const makeKnob = (x, y) => {
    const k = live(new THREE.Group()); k.position.set(x, yc + y, F);
    k.add(
      turn(lathe([[0, 0], [5.85, 0], [5.85, 0.95], [5.1, 1.85], [0, 1.85]], knobBody, 0, 0, 0, 48), Math.PI / 2),
      upright(knobGrip, 6.2, knobBody, 0, 0, 1.75, 0.35, 1),
      turn(lathe([[0, 0], [4.55, 0], [4.55, 0.22], [4.22, 0.65], [3.85, 0.72], [0, 0.72]], knobCap, 0, 0, 7.8, 48), Math.PI / 2),
      rbox(0.58, 3.05, 0.16, 0.06, M.white, 0, 2.0, 8.53, 1),
    );
    g.add(k); return k;
  };
  const voltsKnob = makeKnob(knobs[0][0], knobs[0][1]);
  const ampsKnob = makeKnob(knobs[1][0], knobs[1][1]);

  // rocker switch as a separate live group centered on its own turning axis (local y), with two real resting positions (±0.14 rad)
  const collar = roundRect(10.6, 7, 0.8); collar.holes.push(new THREE.Path(roundRect(8.6, 5.2, 0.4).getPoints(4).reverse()));
  g.add(upright(collar, 1.6, black, -29.5, yc - 16.5, F, 0.4), box(8.6, 5.2, 0.3, slot, -29.5, yc - 16.5, F + 0.2));
  const rocker = live(new THREE.Group()); rocker.position.set(-29.5, yc - 16.5, F + 1); const flip = on => { rocker.rotation.y = on ? -0.14 : 0.14; }; flip(spec.props.on);
  rocker.add(
    rbox(8.2, 4.8, 2.2, 0.55, red, 0, 0, 0),
    box(0.36, 1.9, 0.06, M.white, -1.9, 0, 1.12),
    mesh(new THREE.TorusGeometry(0.8, 0.16, 8, 24), M.white, 1.9, 0, 1.12),
  );
  g.add(rocker);
  const cvLamp = mat('#1d5a34', 0.25, 0, { emissive: '#1fd45a', emissiveIntensity: 0, clearcoat: 0.8 }), ccLamp = mat('#691c16', 0.22, 0, { emissive: '#ff2a18', emissiveIntensity: 0, clearcoat: 0.8 });
  for (const [x, m] of [[-15, cvLamp], [-8, ccLamp]]) g.add(
    turn(lathe([[0, 0], [1.75, 0], [1.75, 0.55], [1.25, 0.72]], plated, x, yc - 16.5, F, 28), Math.PI / 2),
    live(turn(lathe([[1.12, 0], [1.05, 0.78], [0.72, 1.25], [0, 1.45]], m, x, yc - 16.5, F + 0.2, 24), Math.PI / 2)),
  );

  // binding posts: insulator, chrome collar, smooth fluted screw cap and chamfered brass socket
  const postNut = flutedShape(18, 4.55, 4.22);
  const post = (x, m) => {
    const y = yc - 11, on = o => turn(o, Math.PI / 2);
    g.add(
      on(lathe([[0, 0], [4.9, 0], [4.9, 1.4], [4.2, 2.2], [0, 2.2]], m, x, y, F, 40)),
      on(lathe([[0, 0], [3.55, 0], [3.55, 1], [2.8, 1.3], [2.8, 2.6], [0, 2.6]], plated, x, y, F + 2.2, 32)),
      upright(postNut, 6, m, x, y, F + 4.4, 0.55, 1),
      on(lathe([[0, 0], [4.05, 0], [3.75, 0.95], [3.0, 1.5], [0, 1.5]], m, x, y, F + 10.2, 40)),
      on(lathe([[1.7, 0], [2.95, 0], [2.95, 0.8], [2.62, 1.25], [2.0, 1.25], [1.72, 0.9], [1.72, 0]], brass, x, y, F + 11.7, 36)),
      on(cyl(1.72, 0.1, M.hole, x, y, F + 12.2)),
    );
  };
  post(10, black); post(27, red);

  let shown; const controls = [dial('volts', 'Voltage', voltsKnob), dial('amps', 'Current limit', ampsKnob), { kind: 'switch', prop: 'on', label: 'Power', show: flip, mesh: box(10.6, 7, 5, M.black, -29.5, yc - 16.5, F + 2) }];
  for (const o of controls) g.add(live(o.mesh));
  const pins = [{ name: '+', label: 'positive', at: [27, yc - 11, F + 13], dir: [0, 0, 1], fit: 'post', probe: 4 }, { name: '-', label: 'negative', at: [10, yc - 11, F + 13], dir: [0, 0, 1], fit: 'post', probe: 4 }];
  return {
    pins,
    controls,
    hull: [[W + 2, H + 3.6, D + 7, 0, (H + 3.6) / 2, 0], [28, 10, 13, 18.5, yc - 11, F + 6.5]],
    update(s) {
      const on = !s.off, held = on && s.ma / 1000 > set.amps * 0.98 && s.volts < set.volts * 0.98; flip(on);
      const v = (s.volts ?? 0).toFixed(2).padStart(5, ' '), a = Math.max(0, (s.ma || 0) / 1000).toFixed(3), now = on ? v + a + held : ''; if (shown === now) return; shown = now;
      cvLamp.emissiveIntensity = on && !held ? 1.5 : 0; ccLamp.emissiveIntensity = held ? 1.5 : 0;
      c.fillStyle = '#090506'; c.fillRect(0, 0, 512, 372);
      digits(c, on ? v : '  .  ', 32, 36, 130, on ? '#ff2e18' : '#1a0807', on ? '#220b09' : '#0d0606'); digits(c, on ? a : ' .   ', 32, 206, 130, on ? '#2cf56a' : '#06140a', on ? '#071b0d' : '#050a06');
      if (on) { ink(c, 'V', 474, 134, 60, { color: '#ff2e18' }); ink(c, 'A', 474, 306, 60, { color: '#2cf56a' }); } tex.needsUpdate = true;
    },
  };
}

/// One slim propeller blade along +y: clean twisted airfoil tapering to a smooth rounded tip.
function blade(root, tip) {
  const R = 26, N = 22, v = [], idx = [];
  for (let i = 0; i <= R; i++) {
    const f = i / R, s = Math.sin(f * Math.PI / 2), end = Math.max(0, (s - 0.68) / 0.32);
    const chord = (2.2 + 4.4 * Math.sin(Math.min(1, s / 0.68) * Math.PI / 2)) * Math.max(0.05, Math.sqrt(1 - end * end));
    const thick = (0.95 * (1 - 0.65 * s)) * (end < 1 ? 1 : 0.35), a = (40 - 26 * s) * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    for (let j = 0; j < N; j++) {
      const t = j / N * Math.PI * 2, u = Math.cos(t), x = u * chord / 2;
      const camber = (1 - u * u) * chord * 0.045;
      const z = Math.sin(t) * thick / 2 * (0.7 + 0.3 * u) + camber;
      v.push(x * ca - z * sa - 0.55 * s * s, root + (tip - root) * s, x * sa + z * ca);
    }
  }
  for (let i = 0; i < R; i++) for (let j = 0; j < N; j++) { const a = i * N + j, b = i * N + (j + 1) % N; idx.push(a, b, a + N, b, b + N, a + N); }
  for (let j = 1; j < N - 1; j++) idx.push(0, j + 1, j, R * N, R * N + j, R * N + j + 1);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(v.length / 3 * 2), 2));
  geometry.setIndex(idx); geometry.computeVertexNormals();
  return geometry;
}

export function motor(g) {
  // 130-size hobby motor oriented matching ref/motor.jpeg: flats on left/right (±7.55), curved shoulders top/bottom (±10), thin copper strips top/bottom
  const Y = 27, Z0 = 10, CAN_LEN = 22.6;
  const stand = plastic('#353b41', 0.46, { envMap: studio, envMapIntensity: 0.42 });
  const orange = plastic('#e8672a', 0.28, { clearcoat: 0.45, clearcoatRoughness: 0.26, envMap: motorEnv, envMapIntensity: 0.4 });

  // soft satin drawn tin-plated steel: smooth light-to-dark gradient with whisper-fine rolling grain (no harsh stripes or bloom blowout)
  const rnd = noise(31);
  const grain = canvasMap(256, 256, c => {
    c.fillStyle = '#dfe2e5'; c.fillRect(0, 0, 256, 256);
    for (let x = 0; x < 256; x++) {
      const v = Math.round(222 + (rnd() - 0.5) * 7);
      c.fillStyle = `rgb(${v},${v + 1},${v + 2})`; c.fillRect(x, 0, 1, 256);
    }
    for (let i = 0; i < 2000; i++) {
      const v = Math.round(214 + rnd() * 20);
      c.fillStyle = `rgba(${v},${v},${v},0.3)`; c.fillRect(rnd() * 256, rnd() * 256, 1, 6 + rnd() * 18);
    }
  }, true);
  const roughMap = canvasMap(256, 128, c => {
    for (let x = 0; x < 256; x++) {
      const v = Math.round(104 + (rnd() - 0.5) * 14 + Math.sin(x / 256 * Math.PI * 2 * 2) * 8); // 0.38 .. 0.48 satin drawn tinplate (no bloom clipping)
      c.fillStyle = `rgb(${v},${v},${v})`; c.fillRect(x, 0, 1, 128);
    }
  });
  const steel = metal('#cdd2d7', 0.42, { metalness: 0.84, map: grain, roughnessMap: roughMap, envMap: motorEnv, envMapIntensity: 0.62 });

  const body = new THREE.Group(); body.position.set(0, Y, Z0); g.add(body);
  const outerContour = motorContour(7.55, 10.0, 2.0, 128);
  const capContour = motorContour(7.32, 9.78, 1.9, 128);
  body.add(mesh(deepDrawnCan(outerContour, CAN_LEN, 1.45, 0.32, 2.85), steel, 0, 0, 0));

  // subtle stamped crimp indents along the lower edge seam where steel folds over the cap (matching ref/motor.jpeg)
  const crimpRim = metal('#5c6168', 0.48, { envMap: motorEnv, envMapIntensity: 0.45 });
  const crimpDark = mat('#2a2f35', 0.78);
  for (const s of [-1, 1]) {
    for (const [cz, len, h] of [[-1.6, 1.9, 1.15], [-CAN_LEN + 3.4, 1.7, 1.05]]) {
      body.add(
        rbox(0.16, h, len, 0.22, crimpRim, s * 7.46, -6.95, cz, 2),
        rbox(0.14, h * 0.58, len * 0.62, 0.12, crimpDark, s * 7.50, -7.02, cz, 1),
      );
    }
  }
  // front turned satin steel bearing boss nestled tightly over the can opening + shaft ending safely inside spinner nose
  body.add(turn(lathe([[3.6, -0.45], [3.52, 0.7], [3.2, 1.65], [2.4, 1.95], [1.05, 1.95], [1.05, -0.3]], steel, 0, 0, -CAN_LEN, 48), -Math.PI / 2));
  body.add(turn(cyl(1.0, 5.4, metal('#d0d4d8', 0.24, { envMap: motorEnv, envMapIntensity: 0.7 }), 0, 0, -CAN_LEN - 2.7, 1.0, 32), -Math.PI / 2));

  // smooth creamy translucent nylon end cap (128 segments, seated inside rolled steel rim)
  const capMat = new THREE.MeshPhysicalMaterial({
    color: '#efeae0', roughness: 0.34, metalness: 0,
    clearcoat: 0.22, clearcoatRoughness: 0.4,
    sheen: 0.28, sheenRoughness: 0.52, sheenColor: '#f8f4ea',
    envMap: motorEnv, envMapIntensity: 0.34,
    emissive: '#383228', emissiveIntensity: 0.06,
  });
  body.add(mesh(smoothStadiumCap(capContour, 4.95, 1.75, 10), capMat, 0, 0, 0));
  // round moulded bearing boss protruding smoothly out the rear center
  body.add(turn(lathe([[4.15, -0.2], [3.85, 0.5], [3.6, 1.75], [3.25, 2.25], [1.75, 2.38], [1.05, 2.05], [1.0, 1.2], [0, 1.2]], capMat, 0, 0, 4.82, 48), Math.PI / 2));
  body.add(turn(cyl(0.95, 1.0, metal('#a8adb1', 0.28, { envMap: motorEnv, envMapIntensity: 0.65 }), 0, 0, 6.42, 0.95, 28), Math.PI / 2));

  // warm amber brush holders and thin 0.3 mm stamped copper strips lying flat against the nylon end cap (top & bottom, matching ref/motor.jpeg)
  const amber = plastic('#bd8636', 0.36, { envMap: motorEnv, envMapIntensity: 0.32 });
  const thinTab = new THREE.Shape();
  thinTab.moveTo(-1.45, 0); thinTab.lineTo(1.45, 0); thinTab.lineTo(1.45, 3.0); thinTab.absarc(0, 3.0, 1.45, 0, Math.PI); thinTab.closePath();
  drill(thinTab, 0, 3.05, 0.6);
  const tabGeo = new THREE.ExtrudeGeometry(thinTab, { depth: 0.3, bevelEnabled: true, bevelSize: 0.025, bevelThickness: 0.025, bevelSegments: 1, curveSegments: 24 });
  for (const s of [-1, 1]) {
    // warm translucent amber brush holder protruding slightly from the flat rear cap face (4.95 -> 5.5)
    body.add(rbox(5.6, 2.4, 1.3, 0.22, amber, 0, s * 6.0, 4.85, 2));
    // thin 0.3 mm copper strip lying flat across the brush holder face (5.55 -> 5.85), extending past shoulder with pierced hole
    body.add(turn(mesh(tabGeo, copper, 0, s * 6.4, s > 0 ? 5.55 : 5.85), 0, 0, s > 0 ? 0 : Math.PI));
    body.add(box(2.9, 1.5, 0.3, copper, 0, s * 5.75, 5.7));
  }

  // stand: chamfered base, waisted neck and a cradle that hugs the motor's flats (±7.55) and lower rounded belly
  const p = new THREE.Shape(), belly = x => Y - Math.sqrt(Math.max(0, 100 - x * x)) - 0.12;
  p.moveTo(-9, 2); p.lineTo(9, 2); p.quadraticCurveTo(4, 3.5, 4, 9); p.lineTo(4, 12.2);
  p.quadraticCurveTo(4.2, 16, 9.4, 17.6); p.lineTo(9.4, Y - 0.8); p.quadraticCurveTo(9.4, Y + 0.3, 8.6, Y + 0.3); p.lineTo(7.65, Y + 0.3);
  p.lineTo(7.65, belly(7.65));
  for (let x = 7.2; x >= -7.2; x -= 0.8) p.lineTo(x, belly(x));
  p.lineTo(-7.65, belly(-7.65)); p.lineTo(-7.65, Y + 0.3); p.lineTo(-8.6, Y + 0.3); p.quadraticCurveTo(-9.4, Y + 0.3, -9.4, Y - 0.8); p.lineTo(-9.4, 17.6);
  p.quadraticCurveTo(-4.2, 16, -4, 12.2); p.lineTo(-4, 9); p.quadraticCurveTo(-4, 3.5, -9, 2);
  g.add(upright(p, 7, stand, 0, 0, -3.5, 0.55), slab(roundRect(26, 28, 4), 3, stand, 0, 0, 1, 1));
  for (const x of [-9, 9]) for (const z of [-9, 11]) {
    g.add(
      cyl(2.3, 0.1, M.hole, x, -0.01, z),
      cyl(1.1, 0.12, mat('#2c3136', 0.6), x, -0.02, z),
      lathe([[2.2, 0], [1.9, 0.25], [1.25, 0.3], [1.1, -0.4]], stand, x, 3, z, 24),
      cyl(1.15, 0.1, M.hole, x, 3.02, z),
    );
  }
  g.add(turn(mesh(new THREE.RingGeometry(10.5, 11.2, 28), mat('#24282c', 0.65), 0, -0.01, 1), Math.PI / 2));
  g.add(turn(mesh(new THREE.CircleGeometry(1.5, 20), mat('#24282c', 0.6), 0, -0.01, 1), Math.PI / 2));

  // slim refined two-blade propeller with sleek tapered hub (no lump)
  const spin = live(new THREE.Group()); spin.position.set(0, Y, -16.8);
  spin.add(turn(lathe([[0, -0.4], [1.05, -0.4], [2.05, -0.1], [2.15, 1.4], [1.75, 2.8], [1.05, 3.7], [0.45, 4.05], [0, 4.15]], orange, 0, 0, 2.0, 40), -Math.PI / 2));
  for (const a of [0, Math.PI]) spin.add(turn(mesh(blade(1.75, 25.5), orange), 0, 0, a));
  g.add(spin);

  // leads soldered cleanly to top (+) and bottom (-) copper eyelet tabs, routed neatly down to the two 1-way sockets
  const red = mat('#c4281f', 0.44, 0, { clearcoat: 0.18, sheen: 0.65, sheenRoughness: 0.48, envMap: studio, envMapIntensity: 0.42 });
  const blk = mat('#202428', 0.46, 0, { clearcoat: 0.18, sheen: 0.55, sheenRoughness: 0.5, envMap: studio, envMapIntensity: 0.42 });
  g.add(
    tube([[0, Y + 9.45, 15.8], [-2.8, Y + 8.6, 19.2], [-5.2, Y + 1.0, 22.8], [-3.4, 8.5, 25.6], [-1.35, 1.6, 29.4], [-1.27, 1.45, 32]], 0.7, red, 48, 10),
    tube([[0, Y - 9.45, 15.8], [2.6, Y - 10.6, 19.4], [3.6, 11.5, 23.8], [2.1, 4.0, 26.8], [1.35, 1.55, 29.6], [1.27, 1.45, 32]], 0.7, blk, 48, 10),
  );
  for (const [s, ty] of [[-1, Y + 9.45], [1, Y - 9.45]]) {
    const x = s * 1.27;
    const blob = lathe([[0.75, 0], [0.55, 0.2], [0.35, 0.55], [0, 0.7]], shinySolder, 0, ty, 15.72, 16);
    blob.rotation.x = Math.PI / 2;
    g.add(blob, rbox(2.5, 2.5, 13.2, 0.26, M.housing, x, 1.4, 38.4, 2), box(1.3, 0.16, 2.6, M.hole, x, 2.66, 42), box(0.85, 0.14, 2.8, plated, x, 2.69, 38.8), box(1.2, 1.2, 0.1, M.hole, x, 1.45, 45.02));
  }

  let angle = 0, speed = 0, then = performance.now();
  return {
    pins: [{ name: '+', label: 'red wire', at: [-1.27, 1.45, 45.1], dir: [0, 0, 1], fit: 'socket' }, { name: '-', label: 'black wire', at: [1.27, 1.45, 45.1], dir: [0, 0, 1], fit: 'socket' }],
    hull: [[22, 36, 30, 0, 18, 2], [6, 3, 14, 0, 1.4, 38]],
    update(s) { speed = s.rpm || 0; },
    frame() { const now = performance.now(), dt = Math.min(0.05, (now - then) / 1000); then = now; if (!speed) return; angle += Math.sign(speed) * Math.min(Math.abs(speed) / 60 * Math.PI * 2, 34) * dt; spin.rotation.z = angle; },
  };
}

export function relay(g) {
  // match the real module aspect ratio (~1.45:1) so NO/COM/NC. sit clearly on the left edge and header sits neatly on the right
  const W = 26, D = 38.8, Z_OFF = -1.4, y = 2.2, top = y + 1.6, H = top + 1.27;
  const inPins = [['V+', '5 V'], ['GND', 'ground'], ['IN', 'signal, high switches it on']];
  const out = [['NC', 'normally closed'], ['COM', 'common'], ['NO', 'normally open']];
  const corners = [[-10.8, -17.4], [10.8, -17.4], [-10.8, 15.0], [10.8, 15.0]];
  const holes = corners.map(([x, z]) => [x, z, 1.6]);
  const solder = [[6.45, -2.85], [-5.65, -2.85], [0.4, -4.9], [-5.6, 9.3], [6.4, 9.3], [-5.08, -11], [0, -11], [5.08, -11], [-2.54, 12.5], [0, 12.5], [2.54, 12.5]];
  const copperRuns = [
    [[-5.08, -11], [-5.08, -5.2], [-5.65, -2.85]],
    [[0, -11], [0.4, -4.9]],
    [[5.08, -11], [6.45, -6.8], [6.45, -2.85]],
    [[-5.6, 9.3], [-10.2, 7], [-10.2, 4.7]],
    [[6.4, 9.3], [6.4, 2], [-10.2, -1.6]],
    [[-2.54, 12.5], [-2.54, 10.5], [6.4, 9.3]],
    [[0, 12.5], [0, 7], [-9, 3]],
    [[2.54, 12.5], [2.54, 9], [-10.2, 9]],
  ];
  const art = (c, run) => {
    tracks(c, run, 1.75, copperRuns.slice(0, 3));
    tracks(c, run, 0.65, copperRuns.slice(3));
    c.fillStyle = run;
    for (let i = 0; i < 24; i++) { c.beginPath(); c.arc(9.4 + (i % 3) * 0.9, -11 + i * 0.95, 0.28, 0, 7); c.fill(); }
  };
  const makeBump = () => canvasMap(Math.round(W * 24), Math.round(D * 24), c => {
    c.fillStyle = '#606060'; c.fillRect(0, 0, c.canvas.width, c.canvas.height);
    c.save(); c.scale(24, 24); c.translate(W / 2, D / 2 - Z_OFF);
    art(c, '#ffffff');
    c.restore();
  });
  const topBump = makeBump(), botBump = topBump;

  const board = pcb({
    w: W, d: D, r: 0.08, y, scale: 48, color: '#080a0c',
    holes: holes.map(([x, z, hr]) => [x, z - Z_OFF, hr]),
    draw: c => {
      c.save(); c.translate(0, -Z_OFF);
      art(c, '#20282c');
      // subtle unplated corner hole rim
      c.strokeStyle = '#5c6266'; c.lineWidth = 0.25;
      for (const [hx, hz, hr] of holes) { c.beginPath(); c.arc(hx, hz, hr + 0.14, 0, 7); c.stroke(); }
      const k = { color: '#f4f6f2', weight: 700 }, frame = (x, z, w, d) => { c.strokeStyle = '#f4f6f2'; c.lineWidth = 0.2; c.strokeRect(x - w / 2, z - d / 2, w, d); };
      // terminal names sit cleanly clear of the blue terminal block along the left edge
      ['NC.', 'COM', 'NO'].forEach((n, i) => ink(c, n, (i - 1) * 5.08, -18.3, 1.7, { ...k, turn: Math.PI }));
      ink(c, 'VCC GND IN', 6.4, 17.05, 1.15, k);
      ink(c, 'ON_led', -8.0, 14.3, 1.32, { ...k, turn: Math.PI / 2 });
      frame(-10.2, -1.6, 3.6, 7.4); frame(-10.2, 4.7, 3.8, 3.8); frame(-10.2, 9.2, 2.4, 4); frame(-5, 14.2, 2.8, 2);
      c.restore();
    },
  });
  board.position.z = Z_OFF;
  Object.assign(board.material[0], { roughness: 0.14, metalness: 0.0, clearcoat: 1.0, clearcoatRoughness: 0.06, envMap: studio, envMapIntensity: 0.65, bumpMap: topBump, bumpScale: 0.14 });
  board.material = [board.material[0], mat('#191b1c', 0.55, 0, { envMap: studio, envMapIntensity: 0.3 })];
  g.add(board);

  // underside: matching glossy jet-black mask (unflipped so pads sit dead-center under solder cones)
  const botMap = canvasMap(Math.round(W * 24), Math.round(D * 24), c => {
    c.scale(24, 24); c.fillStyle = '#090b0d'; c.fillRect(0, 0, W, D);
    c.translate(W / 2, D / 2 - Z_OFF);
    art(c, '#20282c');
    c.strokeStyle = '#5c6266'; c.lineWidth = 0.25;
    for (const [hx, hz, hr] of holes) { c.beginPath(); c.arc(hx, hz, hr + 0.14, 0, 7); c.stroke(); }
    c.fillStyle = '#e0e3e6'; for (const [x, z] of solder) { c.beginPath(); c.arc(x, z, 1.22, 0, 7); c.fill(); }
  }, true);
  const bot = under(W, D, y - 0.02, mat('#ffffff', 0.14, 0, { map: botMap, bumpMap: botBump, bumpScale: 0.14, clearcoat: 1.0, clearcoatRoughness: 0.06, envMap: studio, envMapIntensity: 0.65 }), holes.map(([x, z, hr]) => [x, z - Z_OFF, hr]));
  bot.position.z = Z_OFF; g.add(bot);
  for (const [x, z] of solder) {
    g.add(
      turn(lathe([[1.1, 0], [0.85, 0.24], [0.52, 0.72], [0.42, 1.15], [0, 1.22]], shinySolder, x, y, z, 20), Math.PI),
      box(0.6, 1.5, 0.6, plated, x, y - 1.2, z),
    );
  }
  // shiny wet tinned pads under the small parts
  for (const [x, z, w, d] of [[-10.2, -4.3, 2.2, 1.6], [-10.2, 1.1, 2.2, 1.6], [-11.1, 4, 1.1, 0.8], [-11.1, 5.4, 1.1, 0.8], [-9.3, 4.7, 1.1, 0.8], [-10.2, 7.9, 1.5, 0.9], [-10.2, 10.5, 1.5, 0.9], [-6.1, 14.2, 0.9, 1.5], [-3.9, 14.2, 0.9, 1.5]]) g.add(rbox(w, 0.24, d, 0.11, shinySolder, x, top + 0.05, z, 1));

  // glossy polypropylene blue relay case with real 0.55 mm rounded edges that catch studio reflections
  const blue = plastic('#1294e2', 0.13, { clearcoat: 1.0, clearcoatRoughness: 0.05, envMap: motorEnv, envMapIntensity: 0.78 });
  g.add(rbox(15.4, 15.5, 19.6, 0.55, blue, 0.4, top + 7.75, 3.6, 5));
  g.add(real('relay_srd', { '4,34,124': null, else: M.tin }, 0.4, top, -4.9, -Math.PI / 2));
  g.add(turn(label(18.0, 13.8, 0.4, top + 15.52, 3.6, 60, c => {
    c.fillStyle = '#1294e2'; c.fillRect(0, 0, 18.0, 13.8);
    // draw concave dished ejector marks with realistic top-left shadow & lower-right rim highlight
    const mark = (mx, my, r) => {
      const grad = c.createRadialGradient(mx - r * 0.22, my - r * 0.22, r * 0.08, mx, my, r * 1.15);
      grad.addColorStop(0, '#0d7cc0');
      grad.addColorStop(0.68, '#09639c');
      grad.addColorStop(0.86, '#4cb8f6');
      grad.addColorStop(1, '#1294e2');
      c.fillStyle = grad; c.beginPath(); c.arc(mx, my, r * 1.15, 0, 7); c.fill();
      c.strokeStyle = 'rgba(7,68,110,0.45)'; c.lineWidth = 0.15; c.beginPath(); c.arc(mx, my, r, 0, 7); c.stroke();
    };
    mark(9.0, 4.7, 1.3);   // center ejector mark cleanly above ratings
    mark(16.3, 1.5, 0.98); // upper-right corner ejector mark (matches photo)
    const k = { color: '#f2f8fc', weight: 600 };
    ink(c, '10A 250VAC   10A 125VAC', 9.0, 8.2, 1.34, k);
    ink(c, '10A  30VDC    10A  28VDC', 9.0, 10.0, 1.34, k);
    ink(c, 'SRD-05VDC-SL-C', 9.0, 12.2, 1.94, { ...k, weight: 700 });
  }, { clearcoat: 1.0, clearcoatRoughness: 0.05, roughness: 0.14, envMap: motorEnv, envMapIntensity: 0.72 }), -Math.PI / 2, 0, -Math.PI / 2));
  // hollow chamfered rims strictly concentric with the two painted concave ejector marks
  const dimple = plastic('#1284c8', 0.12, { clearcoat: 1.0, clearcoatRoughness: 0.05, envMap: motorEnv, envMapIntensity: 0.8 });
  for (const [x, z, r] of [[2.6, 3.6, 1.3], [5.8, 10.9, 0.98]]) {
    g.add(lathe([[r * 1.12, 0.0], [r * 0.99, 0.045], [r * 0.86, 0.0]], dimple, x, top + 15.522, z, 36));
  }

  // clean procedural 3-way screw terminal block matching ref/relay.png: flush stepped block, recessed wire cavities & 45-degree screw funnels
  const termBlue = plastic('#166ad4', 0.18, { clearcoat: 0.85, clearcoatRoughness: 0.1, envMap: motorEnv, envMapIntensity: 0.62 });
  const termTop = roundRect(15.3, 9.6, 0.3);
  // r = 2.22 leaves a crisp 0.64 mm solid bridge between adjacent screws at 5.08 mm pitch (no triangulation overlap)
  for (const x of [-5.08, 0, 5.08]) drill(termTop, x, 0, 2.22);
  const slotDark = mat('#090c10', 0.92);
  g.add(
    // lower rear solid, front sill, upper lintel, and flush top plate (zero overlap gap)
    rbox(15.3, 10.8, 6.4, 0.18, termBlue, 0, top + 5.4, -9.4, 2),
    rbox(15.3, 2.0, 3.2, 0.14, termBlue, 0, top + 1.0, -14.2, 2),
    rbox(15.3, 4.8, 3.2, 0.14, termBlue, 0, top + 8.4, -14.2, 2),
    slab(termTop, 3.0, termBlue, 0, top + 10.72, -11.0, 0.12, 24),
  );
  // 4 vertical front pillars framing the 3 truly recessed wire-entry cavities (openings at -5.08, 0, +5.08)
  for (const [px, pw] of [[-7.115, 1.07], [-2.54, 2.08], [2.54, 2.08], [7.115, 1.07]]) {
    g.add(box(pw, 4.2, 3.2, termBlue, px, top + 4.0, -14.2));
  }
  for (const x of [-5.08, 0, 5.08]) {
    g.add(
      // recessed dark throat and visible plated rising-clamp cage inside each wire mouth
      box(3.0, 4.0, 0.2, slotDark, x, top + 4.0, -12.75),
      box(2.5, 0.48, 2.4, plated, x, top + 2.38, -14.0),
      box(2.5, 0.42, 2.0, plated, x, top + 5.55, -13.9),
      box(0.32, 3.4, 1.6, plated, x - 1.15, top + 3.96, -13.85),
      box(0.32, 3.4, 1.6, plated, x + 1.15, top + 3.96, -13.85),
      // 45-degree chamfered lead-in funnel cleanly seated inside each r = 2.22 screw hole
      lathe([[1.82, 0], [1.82, 0.42], [2.25, 0.85], [2.32, 0.85]], termBlue, x, top + 12.95, -11.0, 32),
      cyl(2.05, 0.45, slotDark, x, top + 12.0, -11.0, 2.05, 24),
    );
  }
  g.add(turn(mesh(piece('terminal3', '165,163,146', (x, y) => y < 1), plated, 5.08, top, -11), 0, Math.PI));
  const head = new THREE.Shape(); head.absarc(0, 0, 1.82, 0, Math.PI * 2);
  head.holes.push(new THREE.Path([[-0.25, -1.28], [0.25, -1.28], [0.3, -0.3], [1.28, -0.25], [1.28, 0.25], [0.3, 0.3], [0.25, 1.28], [-0.25, 1.28], [-0.3, 0.3], [-1.28, 0.25], [-1.28, -0.25], [-0.3, -0.3]].map(p => new THREE.Vector2(...p))));
  const floor = metal('#72767a', 0.3, { envMap: motorEnv, envMapIntensity: 0.9 });
  [0.35, -0.6, 0.9].forEach((a, i) => { const x = (i - 1) * 5.08; g.add(turn(slab(head, 1.25, plated, x, top + 12.1, -11, 0.16, 24), 0, a), cyl(1.58, 0.2, floor, x, top + 12.3, -11), cyl(1.85, 3.6, floor, x, top + 10.2, -11)); });

  // right-angle header: pins rise from the board and bend out over the edge
  for (let i = 0; i < 3; i++) {
    const x = (i - 1) * 2.54;
    g.add(rbox(2.5, 2.5, 2.5, 0.2, M.housing, x, H, 14.7, 1), box(0.64, 0.64, 8.4, plated, x, H, 16.6), box(0.64, H - y, 0.64, plated, x, (H + y) / 2, 12.5), turn(cyl(0.45, 0.6, plated, x, H, 21.05, 0.15, 4), Math.PI / 2, Math.PI / 4));
  }

  // driver parts beside the relay (M4 diode matches photo)
  g.add(smd.diode(-10.2, top, -1.6, Math.PI / 2, 'M4'), smd.sot23(-10.2, top, 4.7, Math.PI / 2), smd.chip(-10.2, top, 9.2, Math.PI / 2, 'r', [2, 1.25], '102'));
  const lampMat = new THREE.MeshPhysicalMaterial({ color: '#e9f5ec', emissive: '#28ff63', emissiveIntensity: 0, roughness: 0.26, clearcoat: 0.6 });
  g.add(rbox(2.4, 0.35, 1.3, 0.1, shinySolder, -5, top + 0.17, 14.2, 1), live(rbox(1.5, 0.8, 1.2, 0.25, lampMat, -5, top + 0.55, 14.2)));
  return {
    pins: [...inPins.map(([n, t], i) => ({ name: n, label: t, at: [(i - 1) * 2.54, H, 16], dir: [0, 0, 1], fit: 'male', probe: 5 })), ...out.map(([n, t], i) => ({ name: n, label: t, at: [(i - 1) * 5.08, top + 3.75, -15.6], dir: [0, 0, -1], fit: 'screw', probe: 2.4 }))],
    hull: [[W, top, D, 0, top / 2, Z_OFF], [16, 16, 20, 0.4, top + 8, 3.6], [16.4, 14, 10, 0.4, top + 7, -10.7]],
    update(s) { lampMat.emissiveIntensity = s.on ? 6 : 0; },
  };
}
