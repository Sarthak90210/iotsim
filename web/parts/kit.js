// Shared modelling kit: materials, basic solids, printed surfaces and surface-mount parts.
// All sizes are millimetres, so a part can be modelled straight from its datasheet drawing.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { real } from './models.js';

export const FONT = 'Barlow, sans-serif';

/// What metal mirrors: a product photographer's lights above, the white desk below. The room itself is
/// far dimmer than the lit desk, so in it tin looks like lead. `Stage` dims it with the room.
export const studio = (() => {
  const v = document.createElement('canvas'), g = v.getContext('2d'); v.width = 1024; v.height = 512;
  const sky = g.createLinearGradient(0, 0, 0, 512); for (const [at, c] of [[0, '#c2c5c9'], [0.28, '#74787d'], [0.46, '#33373b'], [0.5, '#e8e5dd'], [0.54, '#8e9091'], [0.76, '#a3a5a4'], [1, '#7c7e7f']]) sky.addColorStop(at, c);
  g.fillStyle = sky; g.fillRect(0, 0, 1024, 512); g.filter = 'blur(4px)';
  for (const [x, y, w, h, c] of [[50, 55, 185, 170, '#ffffff'], [320, 18, 100, 130, '#f4f7ff'], [515, 100, 72, 165, '#fff6e8'], [755, 45, 200, 100, '#ffffff'], [245, 70, 42, 220, '#141619'], [430, 80, 32, 200, '#181b1e'], [635, 50, 85, 230, '#191c20'], [935, 155, 48, 135, '#eef3ff'], [0, 240, 1024, 14, '#f0ece2']]) { g.fillStyle = c; g.fillRect(x, y, w, h); }
  const t = new THREE.CanvasTexture(v); t.colorSpace = THREE.SRGBColorSpace; t.mapping = THREE.EquirectangularReflectionMapping; t.userData = { shared: true }; return t;
})();

const cache = new Map();
/// A material. Equal arguments share one material, which lets `bake` merge their meshes.
export function mat(color, rough = 0.6, metal = 0, extra = null) {
  const key = extra ? null : `${color}|${rough}|${metal}`;
  if (key && cache.has(key)) return cache.get(key);
  const m = new THREE.MeshPhysicalMaterial({ color, roughness: rough, metalness: metal, ...(metal >= 0.5 && { envMap: studio, envMapIntensity: 0.95 }), ...extra });
  if (key) { m.userData.shared = true; cache.set(key, m); }
  return m;
}
/// Dark plastic shows its shape only by what it mirrors.
const SHEEN = { envMap: studio, envMapIntensity: 0.6 }, dark = c => new THREE.Color(c).getHSL({}).l < 0.2;
export const M = {
  gold: mat('#e3bd6a', 0.26, 1),
  brass: mat('#c9a24a', 0.34, 1),
  steel: mat('#cfd3d6', 0.3, 1),
  tin: mat('#d9dcde', 0.38, 1),
  solder: mat('#c4c8cb', 0.3, 1),
  copper: mat('#c47a4a', 0.35, 1),
  black: mat('#1b1d20', 0.46, 0, SHEEN),
  epoxy: mat('#1f2124', 0.52, 0, SHEEN),
  housing: mat('#1a1c1e', 0.5, 0, SHEEN),
  nylon: mat('#f2f1ea', 0.46),
  white: mat('#efefe9', 0.5),
  hole: mat('#050606', 0.95),
  ceramic: mat('#b08d64', 0.6),
};
/// Moulded plastic with a slight sheen on top.
export const plastic = (color, rough = 0.42, extra = {}) => mat(color, rough, 0, { clearcoat: 0.35, clearcoatRoughness: 0.4, ...(dark(color) && SHEEN), ...extra });
/// Clear or tinted plastic that shows what is behind it.
export const clear = (color, opacity, extra = {}) => mat(color, 0.12, 0, { transparent: true, opacity, clearcoat: 1, clearcoatRoughness: 0.06, depthWrite: false, side: THREE.DoubleSide, ...extra });

export function mesh(geometry, material, x = 0, y = 0, z = 0) {
  const o = new THREE.Mesh(geometry, material);
  o.position.set(x, y, z);
  o.castShadow = o.receiveShadow = true;
  return o;
}
export const box = (w, h, d, m, x, y, z) => mesh(new THREE.BoxGeometry(w, h, d), m, x, y, z);
// RoundedBoxGeometry expands a box grid to calculate its per-face UVs.
// Restore that grid within each face, keeping the seams between faces.
const grids = new Map();
function roundedBox(w, h, d, seg, radius) {
  const source = new RoundedBoxGeometry(w, h, d, seg, radius);
  if (source.index) return source;
  let grid = grids.get(seg);
  if (!grid) {
    const n = seg * 2 + 1, box = new THREE.BoxGeometry(1, 1, 1, n, n, n);
    const first = new Uint32Array(box.attributes.position.count);
    box.index.array.forEach((v, i) => { first[v] = i; });
    grid = { first, index: box.index };
    grids.set(seg, grid);
  }
  const out = new THREE.BufferGeometry().setIndex(grid.index.clone());
  for (const [key, attr] of Object.entries(source.attributes)) {
    const size = attr.itemSize, data = new Float32Array(grid.first.length * size);
    grid.first.forEach((v, i) => {
      for (let k = 0; k < size; k++) data[i * size + k] = attr.array[v * size + k];
    });
    out.setAttribute(key, new THREE.BufferAttribute(data, size));
  }
  return out;
}
export const rbox = (w, h, d, r, m, x, y, z, seg = 3) => mesh(roundedBox(w, h, d, seg, r), m, x, y, z);
export const cyl = (r, h, m, x, y, z, top = r, seg = 32) => mesh(new THREE.CylinderGeometry(top, r, h, seg), m, x, y, z);
export const ball = (r, m, x, y, z, seg = 24) => mesh(new THREE.SphereGeometry(r, seg, seg / 2), m, x, y, z);
/// A solid of revolution about y from [radius, height] points.
export const lathe = (points, m, x, y, z, seg = 48) => mesh(new THREE.LatheGeometry(points.map(p => new THREE.Vector2(...p)), seg), m, x, y, z);
export function tube(points, r, m, seg = 24, round = 10, type = 'centripetal') {
  return mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p)), false, type), seg, r, round), m);
}
export const group = (...kids) => { const g = new THREE.Group(); g.add(...kids); return g; };
export const turn = (o, x = 0, y = 0, z = 0) => { o.rotation.set(x, y, z); return o; };

/// A flat outline of [x, z] points (or a Shape) standing `h` tall from height `y`.
export function slab(shape, h, m, x = 0, y = 0, z = 0, bevel = 0, curve = 12) {
  const s = shape instanceof THREE.Shape ? shape : new THREE.Shape(shape.map(p => new THREE.Vector2(p[0], -p[1])));
  const g = new THREE.ExtrudeGeometry(s, { depth: h - 2 * bevel, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelOffset: -bevel, bevelSegments: 2, curveSegments: curve });
  g.rotateX(-Math.PI / 2); g.translate(0, bevel, 0);
  return mesh(g, m, x, y, z);
}
export function roundRect(w, d, r) {
  const s = new THREE.Shape(), x = w / 2, y = d / 2;
  s.moveTo(-x + r, -y); s.lineTo(x - r, -y); s.absarc(x - r, -y + r, r, -Math.PI / 2, 0); s.lineTo(x, y - r); s.absarc(x - r, y - r, r, 0, Math.PI / 2);
  s.lineTo(-x + r, y); s.absarc(-x + r, y - r, r, Math.PI / 2, Math.PI); s.lineTo(-x, -y + r); s.absarc(-x + r, -y + r, r, Math.PI, Math.PI * 1.5);
  return s;
}
export const drill = (shape, x, z, r) => { const p = new THREE.Path(); p.absarc(x, -z, r, 0, Math.PI * 2, true); shape.holes.push(p); return shape; };
export function gearShape(teeth, outer, root, bore = 0) {
  const s = new THREE.Shape(), step = Math.PI * 2 / teeth;
  for (let i = 0; i < teeth; i++) {
    const a = i * step, at = (r, f) => [r * Math.cos(a + f * step), r * Math.sin(a + f * step)];
    if (i) s.lineTo(...at(root, 0)); else s.moveTo(...at(root, 0));
    s.lineTo(...at(root, 0.22)); s.lineTo(...at(outer, 0.36)); s.lineTo(...at(outer, 0.64)); s.lineTo(...at(root, 0.78));
  }
  s.closePath();
  return bore ? drill(s, 0, 0, bore) : s;
}

/// A canvas `w` by `d` mm at `scale` pixels per mm, as a texture.
export function print(w, d, scale, draw, srgb = true) {
  const c = document.createElement('canvas'); c.width = Math.round(w * scale); c.height = Math.round(d * scale);
  const g = c.getContext('2d'); g.scale(scale, scale); draw(g);
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 16;
  return t;
}
/// A printed label lying flat, a hair above what it is stuck on.
export function label(w, d, x, y, z, scale, draw, extra = {}) {
  const o = mesh(new THREE.PlaneGeometry(w, d), mat('#ffffff', 0.55, 0, { map: print(w, d, scale, draw), polygonOffset: true, polygonOffsetFactor: -2, ...extra }), x, y, z);
  o.rotation.x = -Math.PI / 2; o.castShadow = false;
  return o;
}
export const ink = (c, text, x, y, size, { align = 'center', weight = 600, color = '#e9ece8', turn: a = 0, font = FONT } = {}) => {
  c.save(); c.translate(x, y); c.rotate(a); c.fillStyle = color; c.font = `${weight} ${size}px ${font}`; c.textAlign = align; c.textBaseline = 'middle'; c.fillText(text, 0, 0); c.restore();
};

/// A circuit board with real drill holes. `draw` paints the top; (0, 0) is the board's middle.
/// `holes` are [x, z, radius]; `pads` get a tinned ring on both sides.
export function pcb({ w, d, t = 1.6, r = 1, color = '#101417', holes = [], pads = [], y = 0, scale = 34, draw = () => {}, shape = null }) {
  const s = shape || roundRect(w, d, r);
  for (const [x, z, hr] of [...holes, ...pads]) drill(s, x, z, hr);
  const geometry = new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: false, curveSegments: 10 });
  geometry.rotateX(-Math.PI / 2);
  const pos = geometry.attributes.position, uv = geometry.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / w + 0.5, -pos.getZ(i) / d + 0.5);
  const paint = c => {
    c.fillStyle = color; c.fillRect(0, 0, w, d); c.translate(w / 2, d / 2);
    draw(c);
    for (const [x, z, , ring] of pads) { c.fillStyle = '#d6cda6'; c.beginPath(); c.arc(x, z, ring || 0.95, 0, 7); c.fill(); }
  };
  const top = mat('#ffffff', 0.38, 0, { map: print(w, d, scale, paint), clearcoat: 0.6, clearcoatRoughness: 0.28 });
  const edge = mat('#8c8a5e', 0.8);
  const o = mesh(geometry, [top, edge], 0, y, 0);
  return o;
}
/// Copper tracks under solder mask: only a little lighter than the board.
export function tracks(c, color, width, lines) {
  c.strokeStyle = color; c.lineWidth = width; c.lineCap = c.lineJoin = 'round';
  for (const l of lines) { c.beginPath(); l.forEach((p, i) => i ? c.lineTo(...p) : c.moveTo(...p)); c.stroke(); }
}
/// Two points joined the way a board designer does it: straight, then 45 degrees, then straight.
export function route(a, b, bias = 0.5) {
  const dx = b[0] - a[0], dz = b[1] - a[1], diag = Math.min(Math.abs(dx), Math.abs(dz)), sx = Math.sign(dx), sz = Math.sign(dz);
  if (Math.abs(dx) > Math.abs(dz)) { const run = (Math.abs(dx) - diag) * bias; return [a, [a[0] + sx * run, a[1]], [a[0] + sx * (run + diag), b[1]], b]; }
  const run = (Math.abs(dz) - diag) * bias; return [a, [a[0], a[1] + sz * run], [b[0], a[1] + sz * (run + diag)], b];
}

/// A straight pin header: moulded strip plus square pins with tapered tips.
/// Pins reach `up` above and `down` below the strip's foot at height `y`.
export function header(count, x, y, z, { along = 'z', up = 8.5, down = 3, strip = 2.5, pitch = 2.54, tips = true, body = M.housing } = {}) {
  const g = new THREE.Group();
  for (let i = 0; i < count; i++) {
    const o = i * pitch, px = along === 'x' ? x + o : x, pz = along === 'z' ? z + o : z;
    const b = slab([[-1.27, -0.75], [-0.75, -1.27], [0.75, -1.27], [1.27, -0.75], [1.27, 0.75], [0.75, 1.27], [-0.75, 1.27], [-1.27, 0.75]], strip, body, px, y, pz);
    g.add(b, box(0.64, up + down - 0.5, 0.64, M.gold, px, y + (up - down) / 2, pz));
    if (tips) for (const [ty, flip] of [[y + up + 0.0, 1], [y - down, -1]]) { const t = cyl(0.45, 0.5, M.gold, px, ty, pz, 0.2, 4); t.rotation.set(flip < 0 ? Math.PI : 0, Math.PI / 4, 0); g.add(t); }
  }
  return g;
}
/// The cone of solder around a pin.
export const joint = (x, y, z, r = 0.95, h = 0.9) => lathe([[r, 0], [r * 0.72, h * 0.22], [r * 0.48, h * 0.6], [r * 0.4, h], [0, h]], M.solder, x, y, z, 14);

const TIN = '165,163,146', BLACK = '5,5,5';
const prints = new Map();
/// Printing that many chips share: one material for the same words.
function stamp(w, d, x, y, scale, key, draw, extra) { const k = JSON.stringify([w, d, key]); if (!prints.has(k)) { const o = label(w, d, 0, 0, 0, scale, draw, extra); o.material.userData.shared = true; if (o.material.map) o.material.map.userData = { ...o.material.map.userData, shared: true }; prints.set(k, o); } const o = prints.get(k), copy = mesh(o.geometry.clone(), o.material, x, y, 0); copy.rotation.x = -Math.PI / 2; copy.castShadow = false; return copy; }
const chalk = (g, w, d, y, lines, size, color = '#a9adad', x = 0) => g.add(stamp(w, d, x, y, 70, [lines, size, color], c => lines.forEach((t, i) => ink(c, t, w / 2, d / 2 + (i - (lines.length - 1) / 2) * size * 1.25, size, { color })), { transparent: true, depthWrite: false }));
/// Solder that has flowed up against a chip's end.
const fillet = (g, x, z, w, d) => g.add(rbox(w, 0.22, d, 0.1, M.solder, x, 0.1, z, 1));

/// Surface-mount parts, real shapes with their markings printed on. Each is centred on (x, z),
/// sits on height `y` and is turned by `a`.
export const smd = {
  /// Chip resistor ('r') or capacitor ('c'), `size` in mm. Resistors show their marking.
  chip(x, y, z, a, kind, size = [1.6, 0.8], text = '') {
    const [l, w] = size, g = real(kind === 'r' ? 'r0603' : 'c0603', { [TIN]: M.tin, '198,196,160': M.white, '2,2,2': M.black, else: M.ceramic }, x, y, z, a); g.scale.setScalar(l / 1.6);
    for (const s of [-1, 1]) fillet(g, s * 0.92, 0, 0.5, 0.86);
    if (kind === 'r' && text) g.add(stamp(0.94, 0.7, 0, 0.456, 110, text, c => { c.fillStyle = '#17191b'; c.fillRect(0, 0, 2, 2); ink(c, text, 0.47, 0.37, 0.5); }));
    return g;
  },
  /// A chip with gull-wing legs on two sides, `n` per side.
  soic(x, y, z, a, n, w, l, text, pitch = 1.27) {
    const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a;
    if (n === 8 && w > 7) g.add(real('soic16w', { [TIN]: M.tin, [BLACK]: M.epoxy, else: M.epoxy }));
    else { g.add(rbox(w, 1.4, l, 0.12, M.epoxy, 0, 0.95, 0), cyl(0.35, 0.02, M.hole, -w / 2 + 0.75, 1.655, -l / 2 + 0.75)); for (let i = 0; i < n; i++) for (const s of [-1, 1]) { const pz = (i - (n - 1) / 2) * pitch; g.add(tube([[s * (w / 2 - 0.1), 0.8, pz], [s * (w / 2 + 0.3), 0.8, pz], [s * (w / 2 + 0.5), 0.45, pz], [s * (w / 2 + 0.62), 0.1, pz], [s * (w / 2 + 1.05), 0.08, pz]], pitch * 0.16, M.tin, 12, 6)); } }
    chalk(g, w * 0.62, l * 0.7, n === 8 && w > 7 ? 2.76 : 1.66, text, w * 0.17);
    return g;
  },
  /// A leadless 5 x 5 mm chip with pads round its foot, scaled to side `s`.
  qfn(x, y, z, a, s, per, text) {
    const g = real('qfn28', { [TIN]: M.solder, [BLACK]: M.epoxy, else: M.epoxy }, x, y, z, a); g.scale.set(s / 5, 1, s / 5);
    chalk(g, 3.6, 3, 0.925, text, 0.72);
    return g;
  },
  /// SOT-23 transistor.
  sot23(x, y, z, a, text = 'J3Y') {
    const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a; g.add(real('sot23', { [TIN]: M.tin, else: M.epoxy }, 0, 0, 0, Math.PI / 2)); chalk(g, 1.9, 0.8, 1.205, [text], 0.68);
    return g;
  },
  /// SOT-223 regulator with its heat tab.
  sot223(x, y, z, a, text) {
    const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a; g.add(real('sot223', { [TIN]: M.tin, else: M.epoxy }, 0, 0, 0, Math.PI / 2)); chalk(g, 4.8, 2.4, 1.705, text, 0.9, '#b4b8b8');
    return g;
  },
  /// SMA diode, band at the cathode.
  diode(x, y, z, a, text = 'SS14') {
    const g = real('sma', { [TIN]: M.tin, [BLACK]: M.epoxy, else: mat('#c9cccb', 0.7) }, x, y, z, a); chalk(g, 1.9, 1.3, 2.225, [text], 0.75, '#b4b8b8', 0.45);
    return g;
  },
  /// Tantalum capacitor, stripe at the positive end.
  tantalum(x, y, z, a, text = ['107', '6V3']) {
    const g = real('tantalum', { [TIN]: M.tin, '168,107,1': mat('#d8a338', 0.5), else: mat('#7a4d12', 0.6) }, x, y, z, a); chalk(g, 1.7, 1.9, 2.105, text, 0.72, '#5a3a10', 0.35);
    return g;
  },
  /// A small tactile switch lying on the board.
  tact(x, y, z, a = 0) { return real('tact_smd', { [TIN]: M.steel, [BLACK]: M.black, else: mat('#26292b', 0.5) }, x, y, z, a); },
};

/// A pin header along x, centred, with the wire end of each pin.
export function pinRow(g, names, z, top, { x0 = -(names.length - 1) * 1.27, up = 8.4 } = {}) {
  g.add(header(names.length, x0, top, z, { along: 'x', up, down: 2.5 }));
  names.forEach((_, i) => g.add(joint(x0 + i * 2.54, top - 1.6, z).rotateX(Math.PI)));
  return names.map(([name, text], i) => ({ name, label: text, at: [x0 + i * 2.54, top + 2.55, z], fit: 'male', probe: 5 }));
}
/// Drill spots for `n` pins in a row along x at depth z.
export const seat = (n, z) => Array.from({ length: n }, (_, i) => [(i - (n - 1) / 2) * 2.54, z, 0.5]);
export const silkNames = (c, names, z, size = 1.3) => names.forEach(([n], i) => ink(c, n, (i - (names.length - 1) / 2) * 2.54, z, size));
/// Nylon stand-offs that hold a module `y` above the bench.
export const feet = (g, spots, y) => spots.forEach(([x, z]) => g.add(cyl(2.4, y, M.nylon, x, y / 2, z, 2.4, 6), cyl(1.9, 1.2, M.nylon, x, y + 2.2, z, 1.7, 20)));

/// Merges every still mesh of a group into one mesh per material, keeping objects marked
/// `userData.live` (and everything below them) apart. A part then costs a dozen draw calls.
export function bake(root) {
  root.updateMatrixWorld(true);
  const back = root.matrixWorld.clone().invert(), by = new Map(), gone = [];
  const visit = o => {
    if (o.userData.live) return;
    if (o.isMesh && !o.isInstancedMesh && o.visible && !Array.isArray(o.material)) {
      const g = new THREE.BufferGeometry().copy(o.geometry);
      for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
      const m = back.clone().multiply(o.matrixWorld); g.applyMatrix4(m); g.clearGroups?.();
      const key = o.material.uuid + (o.castShadow ? 's' : '') + o.renderOrder; if (!by.has(key)) by.set(key, { material: o.material, cast: o.castShadow, order: o.renderOrder, list: [] });
      by.get(key).list.push(indexSolid(g)); gone.push(o);
    }
    o.children.forEach(visit);
  };
  visit(root);
  for (const o of gone) { o.geometry.dispose(); o.removeFromParent(); }
  for (const { material, cast, order, list } of by.values()) { const o = mesh(joinStatic(list), material); o.userData.baked = true; o.castShadow = cast; o.renderOrder = order; root.add(o); }
}
// Extruded solids repeat vertices at each triangle. Only share exact matches,
// including normal and UV bits, to keep hard edges and print seams intact.
function indexSolid(g) {
  const { position, normal, uv } = g.attributes;
  if (g.index || position.count < 96 || !normal || !uv) return g;
  const attrs = [position, normal, uv];
  if (!attrs.every(a => a.array instanceof Float32Array)) return g;
  const bits = attrs.map(a => new Uint32Array(a.array.buffer, a.array.byteOffset, a.array.length));
  const n = position.count, mask = 2 ** Math.ceil(Math.log2(n * 2)) - 1;
  const slots = new Uint32Array(mask + 1), indices = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    let h = 2166136261;
    for (let a = 0; a < 3; a++) {
      const size = attrs[a].itemSize;
      for (let k = i * size; k < (i + 1) * size; k++) h = Math.imul(h ^ bits[a][k], 16777619);
    }
    let slot = (h ^ (h >>> 16)) & mask;
    search: while (slots[slot]) {
      const j = slots[slot] - 1;
      for (let a = 0; a < 3; a++) {
        const size = attrs[a].itemSize;
        for (let k = 0; k < size; k++) if (bits[a][i * size + k] !== bits[a][j * size + k]) {
          slot = (slot + 1) & mask;
          continue search;
        }
      }
      break;
    }
    if (!slots[slot]) {
      slots[slot] = ++count;
      for (let a = 0; a < 3; a++) {
        const size = attrs[a].itemSize;
        for (let k = 0; k < size; k++) bits[a][(count - 1) * size + k] = bits[a][i * size + k];
      }
    }
    indices[i] = slots[slot] - 1;
  }
  for (const [key, a] of Object.entries(g.attributes)) g.setAttribute(key, new THREE.BufferAttribute(a.array.slice(0, count * a.itemSize), a.itemSize, a.normalized));
  return g.setIndex(new THREE.BufferAttribute(indices, 1));
}
// Preserve CAD indices across a material batch. Only unindexed primitives in a mixed
// batch need sequential indices. Keep seams, normals and triangle order intact.
function joinStatic(list) {
  if (list.length === 1) return list[0];
  if (!list.some(g => g.index)) return mergeGeometries(list);
  const vertices = list.reduce((n, g) => n + g.attributes.position.count, 0);
  const count = list.reduce((n, g) => n + (g.index?.count ?? g.attributes.position.count), 0);
  const indices = vertices > 65535 ? new Uint32Array(count) : new Uint16Array(count);
  let base = 0, at = 0;
  for (const g of list) {
    const n = g.attributes.position.count, ix = g.index?.array;
    if (ix) for (let i = 0; i < ix.length; i++) indices[at++] = base + ix[i];
    else for (let i = 0; i < n; i++) indices[at++] = base + i;
    base += n;
    g.setIndex(null);
  }
  return mergeGeometries(list).setIndex(new THREE.BufferAttribute(indices, 1));
}
export const live = o => { o.userData.live = true; return o; };
/// An unseen solid the mouse can hold on to.
export const grip = (w, h, d, x, y, z) => { const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d)); o.position.set(x, y, z); o.visible = false; return live(o); };
