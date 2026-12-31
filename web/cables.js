// Jumper wires that hang, bend and rest on the bench, with the right connector on each end.
import * as THREE from 'three';
import { studio, M, mat, plastic, box, rbox, cyl, lathe, bake, turn } from './parts/kit.js';

const ROUND = 9, SMOOTH = 5, RADIUS = 0.72, UP = new THREE.Vector3(0, 1, 0);

// The same cross-section follows every link, even as a cable bends.
const circle = Array.from({ length: ROUND }, (_, i) => {
  const angle = i / ROUND * Math.PI * 2;
  return { cu: Math.cos(angle), su: Math.sin(angle) };
});

/// How far the wire starts from the mouth of each kind of connection.
const REACH = { male: 13.8, socket: 13.8, hole: 15.3, post: 18.2, screw: 4.4, joint: 1.2, leg: 13 };

const latch = mat('#b9bdc0', 0.35, 1), entry = mat('#050606', 0.9);
/// A one-way Dupont housing from height `y` up: chamfered ends, the latch window with its metal
/// tongue on one face, and the round opening the wire leaves through.
function dupont(g, y) {
  g.add(rbox(2.5, 13.4, 2.5, 0.22, M.housing, 0, y + 7, 0, 1), rbox(2.2, 0.9, 2.2, 0.3, M.housing, 0, y + 13.6, 0, 1), rbox(2.3, 0.6, 2.3, 0.22, M.housing, 0, y + 0.3, 0, 1));
  g.add(box(1.35, 3.6, 0.04, entry, 0, y + 4.4, 1.262), box(0.85, 2.5, 0.06, latch, 0, y + 3.9, 1.285), box(0.85, 0.5, 0.2, latch, 0, y + 5.25, 1.29), box(1.1, 0.7, 0.04, entry, 0, y + 10.8, 1.262));
  g.add(box(1.25, 0.04, 1.25, entry, 0, y - 0.01, 0), cyl(0.86, 0.04, entry, 0, y + 14.07, 0, 0.86, 16));
}

const plugs = new Map(), TINT = new THREE.MeshBasicMaterial();
TINT.userData.shared = true;
const spliceGeo = new THREE.CapsuleGeometry(1.55, 3.6, 4, 16);
spliceGeo.userData.shared = true;
/// A connector pointing along +y with its mouth at the origin.
function plug(fit) {
  if (plugs.has(fit)) return plugs.get(fit);
  const g = new THREE.Group();
  if (fit === 'male') dupont(g, 0.1);
  else if (fit === 'socket' || fit === 'hole') {
    const y = fit === 'hole' ? 1.6 : 0.1; dupont(g, y);
    g.add(box(0.64, 5.6 + y, 0.64, M.gold, 0, (y - 5.6) / 2, 0), turn(cyl(0.45, 0.5, M.gold, 0, -5.85, 0, 0.14, 4), Math.PI, Math.PI / 4));
  } else if (fit === 'post') {
    g.add(cyl(1.55, 7, M.brass, 0, -3.3, 0), ...[-0.56, 0, 0.56].map(a => turn(box(0.22, 4.4, 3.3, M.tin, 0, -3.4, 0), 0, a * 1.9, 0)));
    g.add(lathe([[0, 0], [3, 0], [3.35, 0.4], [3.35, 2.2], [2.85, 2.7], [2.85, 11.4], [3.3, 11.9], [3.3, 13.4], [2.9, 14], [1.8, 14.4], [1.25, 18.4], [0.8, 18.8], [0, 18.8]], TINT, 0, 0.1, 0, 28));
    for (let i = 0; i < 6; i++) g.add(lathe([[2.85, 0], [3.12, 0.3], [3.12, 0.6], [2.85, 0.9]], TINT, 0, 3.4 + i * 1.3, 0, 28));
  } else if (fit === 'leg') {
    g.add(cyl(0.3, 2.4, M.tin, 0.3, 0.6, 0), box(0.9, 0.3, 0.4, M.tin, 0, -0.5, 0), lathe([[0, 0], [1, 0], [1.3, 1.5], [1.6, 6], [1.6, 8], [2.1, 8.6], [2.1, 10], [1.2, 11], [0.9, 13], [0, 13]], TINT, 0, 1.2, 0, 24));
  } else if (fit === 'screw') {
    g.add(cyl(0.62, 5.6, M.tin, 0, -0.2, 0, 0.62, 16), lathe([[0, 0], [0.75, 0], [1.3, 1], [1.2, 2.6], [0.85, 2.9], [0, 2.9]], TINT, 0, 2, 0, 20));
  } else g.add(cyl(0.45, 1.8, M.tin, 0, 0.7, 0, 0.45, 12), lathe([[1.1, -0.4], [0.85, 0.3], [0.5, 0.9], [0.45, 1.1], [0, 1.1]], M.solder, 0, 0, 0, 20));
  bake(g);
  g.traverse(o => { if (o.geometry) o.geometry.userData.shared = true; });
  plugs.set(fit, g); return g;
}

const live = new Set(), shrink = plastic('#1b1d1f', 0.42);
shrink.userData.shared = true;
const _v = new THREE.Vector3(), _side = new THREE.Vector3();

/// Slight repeatable tint shift per wire so wires from the same reel are never identical clones.
function wireColor(hex, index) {
  const c = new THREE.Color(hex);
  if (index < 0) return c;
  const hsl = { h: 0, s: 0, l: 0 }; c.getHSL(hsl);
  const f1 = Math.sin(index * 12.9898 + 1.7) * 43758.5453; const r1 = f1 - Math.floor(f1) - 0.5;
  const f2 = Math.sin(index * 78.233 + 3.1) * 24634.6345; const r2 = f2 - Math.floor(f2) - 0.5;
  const f3 = Math.sin(index * 39.425 + 5.3) * 18432.1923; const r3 = f3 - Math.floor(f3) - 0.5;
  c.setHSL((hsl.h + r1 * 0.016 + 1) % 1, Math.min(1, Math.max(0, hsl.s + r2 * 0.09)), Math.min(0.95, Math.max(0.06, hsl.l + r3 * 0.075)));
  return c;
}

/// How many connectors' worth along its own direction this end stands off an end another wire already has.
function stacked(cable, e) {
  for (const other of live) {
    if (other === cable || !other.a) continue;
    for (const o of [other.a, other.b]) {
      if (!o?.on || o.fit !== e.fit || o.dir.distanceToSquared(e.dir) > 1e-4) continue;
      const gap = _v.copy(e.pos).sub(o.pos), k = Math.round(gap.dot(e.dir) / 14.5);
      if (k >= 1 && gap.addScaledVector(e.dir, -k * 14.5).lengthSq() < 0.01) return k;
    }
  }
  return 0;
}

/// The length a wire between two plugs is given: enough to hang a little, and to climb what is in the way.
const slack = (a, b, solids) => {
  const span = a.out.distanceTo(b.out); let climb = 0; const v = new THREE.Vector3();
  for (let i = 3; i < 18; i++) { v.copy(a.out).lerp(b.out, i / 20); for (const s of solids) if (over(s, v.x, v.z)) climb = Math.max(climb, s.top - Math.max(a.out.y, b.out.y)); }
  return Math.max(span * 1.12 + 30 + climb * 1.5, 45);
};
const over = (s, x, z) => { const dx = x - s.x, dz = z - s.z; return Math.abs(dx * s.c - dz * s.s) < s.w && Math.abs(dx * s.s + dz * s.c) < s.d; };

/// What a wire looks like. Where it is, is up to its `rope` in the physics world.
export class Cable {
  constructor(color, index, phys) {
    this.phys = phys; this.geometry = new THREE.BufferGeometry(); this.group = new THREE.Group(); this.ends = [null, null]; this.index = index; this.setColor(color); live.add(this);
  }
  setColor(color) {
    const tint = wireColor(color, this.index), sheen = tint.clone().lerp(new THREE.Color('#ffffff'), 0.58), now = '#' + tint.getHexString(); if (now === this.color) return; this.color = now;
    // soft velvety silicone jacket sheen rather than hard plastic gloss
    const m = new THREE.MeshPhysicalMaterial({ color: tint, vertexColors: true, roughness: 0.46, clearcoat: 0.16, clearcoatRoughness: 0.44, sheen: 0.85, sheenRoughness: 0.48, sheenColor: sheen, envMap: studio, envMapIntensity: 0.48, emissive: '#000' });
    this.material?.dispose(); this.material = m; if (this.tube) this.tube.material = m;
    this.plugMaterial?.dispose(); this.plugMaterial = null;
    for (const i of [0, 1]) if (this.ends[i]) { this.group.remove(this.ends[i]); this.ends[i] = null; } if (this.rope) [this.a, this.b].forEach((e, i) => this.placeEnd(e, i));
  }
  /// The tube's mesh for `n` links.
  skin(n) {
    const g = this.geometry, rings = this.rings = n * SMOOTH + 1, size = rings * ROUND, idx = [], index = this.index;
    this.p = new Float32Array((n + 1) * 3); this.pos = new THREE.BufferAttribute(new Float32Array(size * 3), 3); this.nor = new THREE.BufferAttribute(new Float32Array(size * 3), 3); this.pos.setUsage(THREE.DynamicDrawUsage); this.nor.setUsage(THREE.DynamicDrawUsage); g.setAttribute('position', this.pos); g.setAttribute('normal', this.nor);
    for (let i = 0; i < rings - 1; i++) for (let j = 0; j < ROUND; j++) { const a = i * ROUND + j, b = i * ROUND + (j + 1) % ROUND, c = a + ROUND, d = b + ROUND; idx.push(a, b, c, b, d, c); } g.setIndex(idx);
    const shade = new Float32Array(size * 3);
    for (let i = 0; i < size; i++) { const r = Math.floor(i / ROUND), grain = Math.sin(i * 12.9898 + index * 78.233) * 43758.5453; shade.fill(0.96 + 0.05 * Math.sin(r * 0.23 + index * 2.1) * Math.sin(r * 0.071 + index) + 0.04 * (grain - Math.floor(grain) - 0.5), i * 3, i * 3 + 3); }
    g.setAttribute('color', new THREE.BufferAttribute(shade, 3));
    this.tube = new THREE.Mesh(g, this.material); this.tube.castShadow = this.tube.receiveShadow = true; this.tube.frustumCulled = false; this.tube.userData.wire = index; this.group.add(this.tube);
  }
  /// Places one connector mesh and computes `e.out`, the world point where the silicone tube leaves it.
  placeEnd(e, i) {
    const k = e.on ? stacked(this, e) : 0, kind = k ? 'splice' : e.fit;
    if (this.ends[i]?.userData.kind !== kind) {
      if (this.ends[i]) this.group.remove(this.ends[i]);
      const obj = k ? new THREE.Mesh(spliceGeo, shrink) : plug(e.fit).clone();
      if (!k && (e.fit === 'post' || e.fit === 'leg' || e.fit === 'screw')) {
        if (!this.plugMaterial) {
          const tint = new THREE.Color(this.color);
          this.plugMaterial = new THREE.MeshPhysicalMaterial({ color: tint, roughness: 0.42, metalness: 0, clearcoat: 0.35, clearcoatRoughness: 0.4, ...(tint.getHSL({}).l < 0.2 && { envMap: studio, envMapIntensity: 0.6 }) });
        }
        obj.traverse(o => { if (o.material === TINT) o.material = this.plugMaterial; });
      }
      this.ends[i] = obj;
      this.ends[i].userData.kind = kind; this.ends[i].traverse(o => { o.userData.wire = this.index; o.userData.end = i; }); this.group.add(this.ends[i]);
    }
    const reach = REACH[e.fit] ?? 0, end = this.ends[i];
    end.quaternion.setFromUnitVectors(UP, e.dir);
    e.out = e.pos.clone().addScaledVector(e.dir, reach - k * 14.5);
    end.position.copy(e.pos);
    if (k) {
      // beside the first wire, tucked inside one heat-shrink sleeve just behind its connector
      _side.set(1, 0, 0).applyQuaternion(end.quaternion).multiplyScalar(k % 2 ? 0.72 : -0.72);
      end.position.copy(e.out).addScaledVector(e.dir, 2.1).addScaledVector(_side, 0.5);
      e.out.addScaledVector(e.dir, 3.4).add(_side);
    }
  }
  /// Moves the ends. `a` and `b` are { pos, dir, fit, on }: the mouth of the plug, the way the wire leaves it,
  /// the kind of plug, and the part it sits on, or null for a loose one. `pay` lets the wire change its length.
  /// `spare` is extra length for a wire that has to grow. A part that creeps to rest then needs no further
  /// growth, which would wake the wire, tug the part and start the creep again.
  set(a, b, solids, pay = false, spare = 0) {
    const was = [this.a, this.b], fresh = !this.rope; this.a = a; this.b = b; [a, b].forEach((e, i) => { e.dir.normalize(); this.placeEnd(e, i); });
    if (!this.rope) { this.rope = this.phys.wire(this.path(solids), ...[a, b].map((e, i) => ({ out: [...e.out], dir: [...e.dir], reach: this.ends[i]?.userData.kind === 'splice' ? 3.5 : Math.max(2, e.out.distanceTo(e.pos)), on: e.on }))); this.skin(this.rope.n); }
    else [a, b].forEach((e, i) => { if (!e.on || e === was[i]) return; const seated = this.rope.ends[i].on; if (seated !== e.on) this.rope.seat(i, e.on); this.rope.carry(i, [...e.out], [...e.dir], seated ? 16 : 33); });
    if (pay) { const need = slack(a, b, solids); if (need > this.rope.want + 0.5) this.rope.measure(need + (fresh ? 0 : spare)); }
    this.draw();
  }
  /// Thrown down in a loose curve: each wire bows its own way, as no two real ones lie alike.
  path(solids) {
    const { a, b } = this, span = a.out.distanceTo(b.out), total = slack(a, b, solids), side = new THREE.Vector3(a.out.z - b.out.z, 0, b.out.x - a.out.x), k = Math.abs(this.index * 0.618 + 0.31) % 1, bow = (this.index % 2 ? 1 : -1) * Math.min(34, span * (0.06 + 0.12 * k)); if (side.lengthSq() < 1e-4) side.set(1, 0, 0); else side.normalize();
    const curve = reach => { const mid = [a.out.clone().addScaledVector(a.dir, reach).addScaledVector(side, bow), b.out.clone().addScaledVector(b.dir, reach).addScaledVector(side, bow)], c = new THREE.CubicBezierCurve3(a.out, ...mid, b.out); return c.getPoints(48).map((v, i) => { let y = Math.max(RADIUS * 1.1, v.y); if (i > 3 && i < 45) for (const s of solids) if (over(s, v.x, v.z)) y = Math.max(y, s.top + 2); return [v.x, y, v.z]; }); };
    const long = pts => pts.reduce((l, q, i) => (i ? l + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1], q[2] - pts[i - 1][2]) : 0), 0);
    let lo = 4, hi = total; for (let i = 0; i < 8; i++) { const m = (lo + hi) / 2; if (long(curve(m)) < total) lo = m; else hi = m; } return curve(lo);
  }
  /// The link nearest to a point on the wire.
  link(v) { let best = 0, d = Infinity; for (let i = 0; i < this.rope.n; i++) { const o = i * 3, p = this.p, e = Math.hypot((p[o] + p[o + 3]) / 2 - v.x, (p[o + 1] + p[o + 4]) / 2 - v.y, (p[o + 2] + p[o + 5]) / 2 - v.z); if (e < d) { d = e; best = i; } } return best; }
  /// Follows the physics; true when there is something new to draw.
  frame() { const on = this.rope?.awake; if (!on && !this.drawn) return false; this.drawn = on; this.draw(); return true; }
  draw() {
    this.rope.points(this.p);
    // loose plugs lie and fly as the physics has them
    [this.a, this.b].forEach((e, i) => { if (this.rope.ends[i].on) return; const { out, dir } = this.rope.end(i), reach = REACH[e.fit] ?? 0; e.out.set(...out); e.dir.set(...dir); e.pos.copy(e.out).addScaledVector(e.dir, -reach); const m = this.ends[i]; if (m) { m.position.copy(e.pos); m.quaternion.setFromUnitVectors(UP, e.dir); } });
    const { p, rings: RINGS } = this, NODES = this.rope.n + 1, P = this.pos.array, N = this.nor.array; let nx = 0, ny = 0, nz = 1;
    // a cubic B-spline over the joints: it cuts their corners, as a wire that resists bending does, and still
    // starts and ends in the plugs because the point beyond each end mirrors the one before it
    const at = (i, k) => (i < 0 ? 2 * p[k] - p[3 + k] : i >= NODES ? 2 * p[(NODES - 1) * 3 + k] - p[(NODES - 2) * 3 + k] : p[i * 3 + k]), c = [0, 0, 0], t = [0, 0, 0];
    for (let r = 0; r < RINGS; r++) {
      const i = Math.min(NODES - 2, Math.floor(r / SMOOTH)), f = r / SMOOTH - i, f2 = f * f, f3 = f2 * f, g = 1 - f;
      for (let k = 0; k < 3; k++) {
        const a = at(i - 1, k), b = at(i, k), d = at(i + 1, k), e = at(i + 2, k);
        c[k] = (g * g * g * a + (3 * f3 - 6 * f2 + 4) * b + (3 * f2 - 3 * f3 + 3 * f + 1) * d + f3 * e) / 6;
        t[k] = 0.5 * ((3 * f2 - 4 * f) * b - g * g * a + (2 * f - 3 * f2 + 1) * d + f2 * e);
      }
      c[1] = Math.max(c[1], RADIUS);
      let l = Math.hypot(...t) || 1; const tx = t[0] / l, ty = t[1] / l, tz = t[2] / l;
      // carry the last ring's normal along so the tube never twists
      let dot = nx * tx + ny * ty + nz * tz; nx -= dot * tx; ny -= dot * ty; nz -= dot * tz; l = Math.hypot(nx, ny, nz);
      if (l < 1e-3) { if (Math.abs(ty) < 0.9) { nx = -tx * ty; ny = 1 - ty * ty; nz = -tz * ty; } else { nx = 1 - tx * tx; ny = -tx * ty; nz = -tx * tz; } l = Math.hypot(nx, ny, nz); }
      nx /= l; ny /= l; nz /= l;
      const bx = ty * nz - tz * ny, by = tz * nx - tx * nz, bz = tx * ny - ty * nx;
      for (let j = 0; j < ROUND; j++) {
        const { cu, su } = circle[j], o = (r * ROUND + j) * 3;
        const vx = nx * cu + bx * su, vy = ny * cu + by * su, vz = nz * cu + bz * su;
        N[o] = vx; N[o + 1] = vy; N[o + 2] = vz;
        P[o] = c[0] + vx * RADIUS; P[o + 1] = c[1] + vy * RADIUS; P[o + 2] = c[2] + vz * RADIUS;
      }
    }
    this.pos.needsUpdate = this.nor.needsUpdate = true; this.geometry.computeBoundingBox(); this.geometry.boundingSphere ??= new THREE.Sphere(); this.geometry.boundingBox.getBoundingSphere(this.geometry.boundingSphere);
  }
  dispose() { live.delete(this); this.rope?.remove(); this.geometry.dispose(); this.material.dispose(); this.plugMaterial?.dispose(); this.plugMaterial = null; }
}
