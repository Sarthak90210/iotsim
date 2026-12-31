// The room's light in real units, shared by the picture and by the light sensor.
//
// A window (a large soft source), a warm desk lamp, the light the room bounces back, and every LED.
// Scene lengths are millimetres. One unit of irradiance in the renderers is LUX_PER_UNIT lux, so a
// light of `cd` candela gets the three.js intensity cd * 1e6 / LUX_PER_UNIT (1e6 turns mm² into m²).
import * as THREE from 'three';
import { MeshBVH } from './vendor/three-mesh-bvh/index.module.js';

export const LUX_PER_UNIT = 300;
const CANDELA = 1e6 / LUX_PER_UNIT;

/// Illuminance on a flat, open bench with everything at full, in lux (930 lux total, daylight-led).
export const FULL = { window: 500, skylight: 120, lampBounce: 30, lamp: 280 };
/// The part of the window that stays in the renderers' environment, so that metal reflects it.
export const WINDOW_IN_ENV = 0.15;

/// A colour of luminance 1, so that an intensity multiplied by it is still in photometric units.
const tint = (r, g, b) => new THREE.Color(r, g, b).multiplyScalar(1 / (0.2126 * r + 0.7152 * g + 0.0722 * b));
const DAY = tint(0.95, 0.99, 1.06), WARM = tint(1, 0.87, 0.73);

// ---- the room's state -------------------------------------------------------------------------

const room = { lamp: 1, daylight: 1 }, listeners = new Set();
let version = 1;
/// Dims the desk lamp and the daylight, each from 0 (off) to 1.
export function setRoom(next = {}) {
  let changed = false;
  for (const k of ['lamp', 'daylight']) if (next[k] !== undefined) { const v = Math.min(1, Math.max(0, +next[k] || 0)); changed ||= v !== room[k]; room[k] = v; }
  if (changed) { version++; for (const f of listeners) f(); }
}
export const getRoom = () => ({ ...room, version });
export const onRoom = f => (listeners.add(f), () => listeners.delete(f));

// ---- the window and the lamp ------------------------------------------------------------------

/// Towards the middle of the window: high on the left and a little in front.
export const WINDOW = new THREE.Vector3(-0.76, 0.62, 0.2).normalize();
const WIN_U = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), WINDOW).normalize();
const WIN_V = new THREE.Vector3().crossVectors(WINDOW, WIN_U).normalize();
const WIN_HALF = [Math.tan(25 * Math.PI / 180), Math.tan(19 * Math.PI / 180)];

/// A desk lamp on the right, its 80 mm diffuser aimed at the middle of the bench.
export const LAMP = { position: new THREE.Vector3(300, 340, 35), target: new THREE.Vector3(10, 0, 10), angle: 0.92, penumbra: 0.85, radius: 40 };
LAMP.axis = LAMP.target.clone().sub(LAMP.position).normalize();
// candela that puts FULL.lamp lux on the bench under the lamp's aim
LAMP.candela = FULL.lamp * (LAMP.position.distanceTo(LAMP.target) / 1000) ** 2 / -LAMP.axis.y;
export const lampColor = WARM, dayColor = DAY;
/// The window's directional intensity for a renderer (its illuminance on a plane facing it).
export const windowIntensity = () => FULL.window * room.daylight / WINDOW.y / LUX_PER_UNIT;
export const lampIntensity = () => LAMP.candela * room.lamp * CANDELA;

// ---- the environment: the room as seen from the bench ------------------------------------------

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/// Box of angles round a direction: 1 inside, soft at the edge.
const patch = (x, y, z, az, el, w, h, soft = 0.03) => {
  const a = Math.atan2(z, x), e = Math.asin(y); let d = a - az; d = Math.atan2(Math.sin(d), Math.cos(d));
  return smooth(w + soft, w - soft, Math.abs(d)) * smooth(h + soft, h - soft, Math.abs(e - el));
};
/// Where a direction meets the window: [amount 0..1, height in the pane].
function windowAt(x, y, z) {
  const c = x * WINDOW.x + y * WINDOW.y + z * WINDOW.z; if (c <= 0.3) return [0, 0];
  const u = (x * WIN_U.x + y * WIN_U.y + z * WIN_U.z) / c / WIN_HALF[0], v = (x * WIN_V.x + y * WIN_V.y + z * WIN_V.z) / c / WIN_HALF[1];
  const pane = smooth(1.04, 0.96, Math.abs(u)) * smooth(1.04, 0.96, Math.abs(v));
  // a mullion and a transom split the glass
  return [pane * (1 - 0.92 * smooth(0.075, 0.04, Math.abs(u))) * (1 - 0.92 * smooth(0.075, 0.04, Math.abs(v - 0.25))), v];
}
/// What the walls, ceiling and floor send back, as brightness and colour, before scaling.
function walls(x, y, z, out) {
  const e = Math.asin(Math.max(-1, Math.min(1, y)));
  let l = e > 0 ? 0.42 + 0.5 * smooth(0.1, 1.3, e) : 0.36 - 0.26 * smooth(0, 0.7, -e), r = 1, g = 0.98, b = 0.955;
  l *= 1 - 0.55 * patch(x, y, z, 0.2, 0.12, 0.75, 0.3, 0.12);             // a dark shelf unit on the right
  l *= 1 - 0.7 * patch(x, y, z, -1.75, 0.02, 0.6, 0.2, 0.1);              // the far end of the room
  l *= 1 - 0.6 * patch(x, y, z, 2.0, 0.1, 0.4, 0.45, 0.1);                // a doorway
  const door = patch(x, y, z, -0.75, 0.42, 0.22, 0.3);                    // a second, narrow window behind right
  if (door) { l += 2.6 * door; r += (0.92 - r) * door; g += (0.97 - g) * door; b += (1.05 - b) * door; }
  const strip = patch(x, y, z, 1.45, 0.55, 0.5, 0.06);                    // a light wall where the sun falls
  l += 1.3 * strip;
  out[0] = l * r; out[1] = l * g; out[2] = l * b;
}

const DIRS = (() => {                                                      // an even grid of directions for sums
  const out = [], W = 72, H = 36;
  for (let j = 0; j < H; j++) { const lat = ((j + 0.5) / H - 0.5) * Math.PI, c = Math.cos(lat), w = c * (Math.PI / H) * (2 * Math.PI / W); for (let i = 0; i < W; i++) { const a = ((i + 0.5) / W - 0.5) * 2 * Math.PI; out.push([c * Math.cos(a), Math.sin(lat), c * Math.sin(a), w]); } }
  return out;
})();
const wallSamples = DIRS.map(([x, y, z]) => { const c = []; walls(x, y, z, c); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; });
/// Illuminance a plane of normal (x, y, z) would get from the walls at their unscaled brightness.
const wallLux = (x, y, z) => { let s = 0; for (let i = 0; i < DIRS.length; i++) { const d = DIRS[i], c = d[0] * x + d[1] * y + d[2] * z; if (c > 0) s += wallSamples[i] * c * d[3]; } return s; };
const WALL_UP = wallLux(0, 1, 0);
const WINDOW_UP = (() => {                                                 // same for the window pane at radiance 1
  let s = 0; const N = 160;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const u = ((i + 0.5) / N * 2.2 - 1.1), v = ((j + 0.5) / N * 2.2 - 1.1), du = 2.2 / N * WIN_HALF[0], dv = 2.2 / N * WIN_HALF[1];
    const d = WINDOW.clone().addScaledVector(WIN_U, u * WIN_HALF[0]).addScaledVector(WIN_V, v * WIN_HALF[1]), len = d.length(); d.divideScalar(len);
    const [a, h] = windowAt(d.x, d.y, d.z); s += a * (1 + 0.18 * h) * Math.max(0, d.y) * du * dv / len ** 3;
  }
  return s;
})();

// Wall colours and the shape of the window stay fixed when a dimmer moves.
// Store the three diffuse channels and pane brightness once for both renderers.
const W = 512, H = 256;
let roomBasis;
function buildRoomBasis() {
  const basis = new Float32Array(W * H * 4), c = [0, 0, 0];
  for (let j = 0, o = 0; j < H; j++) {
    const lat = ((j + 0.5) / H - 0.5) * Math.PI, cl = Math.cos(lat), y = Math.sin(lat);
    for (let i = 0; i < W; i++, o += 4) {
      const a = ((i + 0.5) / W - 0.5) * 2 * Math.PI, x = cl * Math.cos(a), z = cl * Math.sin(a);
      walls(x, y, z, c);
      const [w, h] = windowAt(x, y, z);
      for (let k = 0; k < 3; k++) basis[o + k] = c[k] * (1 - w);
      basis[o + 3] = w * (1 + 0.18 * h);
    }
  }
  return basis;
}

/// The room as an HDR equirectangular map in renderer units. `windowShare` scales the window pane,
/// for a renderer that already lights the bench with part of the window as a directional light.
export function environment(windowShare = 1) {
  // A dim viewing light keeps leads and sockets legible with both lights off.
  // Only the renderer uses this map. luxAt() still measures the selected room.
  const fill = 65 * Math.max(0, 1 - 4 * room.daylight - 2 * room.lamp);
  const sky = (FULL.skylight * room.daylight + fill) / WALL_UP / LUX_PER_UNIT;
  const lamp = FULL.lampBounce * room.lamp / WALL_UP / LUX_PER_UNIT;
  const pane = FULL.window * room.daylight * windowShare / WINDOW_UP / LUX_PER_UNIT;
  const basis = roomBasis ??= buildRoomBasis(), data = new Float32Array(basis.length);
  const r = sky * DAY.r + lamp * WARM.r, g = sky * DAY.g + lamp * WARM.g, b = sky * DAY.b + lamp * WARM.b;
  for (let i = 0; i < data.length; i += 4) {
    const p = pane * basis[i + 3];
    data[i] = basis[i] * r + p * DAY.r;
    data[i + 1] = basis[i + 1] * g + p * DAY.g;
    data[i + 2] = basis[i + 2] * b + p * DAY.b;
    data[i + 3] = 1;
  }
  const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.FloatType);
  t.mapping = THREE.EquirectangularReflectionMapping; t.wrapS = THREE.RepeatWrapping; t.minFilter = t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
  return t;
}

// ---- LEDs -----------------------------------------------------------------------------------------

/// A 5 mm LED sends most of its light up its axis; SPILL of the axial intensity leaves all round.
const SPILL = 0.18, LOBE = 40 * Math.PI / 180;
const RING_LOBE = 72 * Math.PI / 180, RING_PER_LED_CD = 0.08;
const isLed = o => o.isPointLight && !o.userData.room, UNSEEN = 31;   // a layer the camera does not draw
/// The 16 lit round LED faces on a NeoPixel ring (displays.js).
export const isRingDisc = o => o.isMesh && o.userData.live && o.geometry?.type === 'CircleGeometry' && o.material?.isMeshBasicMaterial && o.material.transparent && o.material.blending === THREE.NormalBlending;
const _rc = new THREE.Color();
/// Recovers color (unit max channel) and candela from a lit WS2812B disc mesh, or null when off.
export function ringLedInfo(disc) {
  if (!disc.visible) return null;
  const c = disc.material.color, mx = Math.max(c.r, c.g, c.b);
  if (!(mx > 0.01)) return null;
  // displays.js scales disc.color by 0.68 + 1.75 * k**0.42
  const power = mx > 0.68 ? Math.min(1, (mx - 0.68) / 1.75) : (mx / 0.68) * 0.05;
  const k = power ** (1 / 0.42);
  return { color: _rc.copy(c).multiplyScalar(1 / mx).clone(), cd: RING_PER_LED_CD * k, k };
}
const ringUnit = (cd, c) => cd * CANDELA / Math.max(0.35, 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b);

/// Brings every PointLight inside a part into real units, in place. A part states its light's axial
/// intensity as `light.userData.candela`. Without that, the intensity it writes is converted:
/// 1400 means 1 cd for the discrete LEDs, and 45 per fully lit LED means 0.35 cd for the NeoPixel ring.
export function adoptLed(light) {
  const u = light.userData;
  if (u.applied === undefined) {
    u.isRing = light.decay === 1.6;
    u.lobed = !u.isRing;
    u.perUnit = u.isRing ? 0.35 / 45 : light.decay === 2 ? 1 : 1 / 1400;
    if (u.isRing && light.parent) {
      u.discs = light.parent.children.filter(isRingDisc);
      if (u.discs.length) {
        // 4 quadrant SpotLights let half-red / half-blue rings tint each side separately in live view
        u.quads = Array.from({ length: 4 }, () => {
          const q = new THREE.SpotLight('#fff', 0, 0, RING_LOBE, 1, 2);
          q.userData.ringQuad = true; q.userData.beam = true; q.userData.live = true;
          q.target.userData.live = true;
          light.parent.add(q, q.target);
          return q;
        });
      }
    } else if (u.lobed && light.parent) {
      const beam = u.beam = new THREE.SpotLight(light.color, 0, 0, LOBE, 1, 2);
      beam.userData.beam = true; beam.userData.live = true; beam.position.copy(light.position); beam.target.position.copy(light.position).y += 100; beam.target.userData.live = true;
      light.parent.add(beam, beam.target); beam.target.updateMatrixWorld(true);
    }
  }
  if (light.intensity !== u.applied) u.raw = light.intensity;
  u.cd = u.candela ?? u.raw * u.perUnit;
  if (u.quads && u.discs.length) {
    // drive the 4 quadrant lights from the actual 16 LED discs
    const bins = Array.from({ length: 4 }, () => ({ r: 0, g: 0, b: 0, w: 0, x: 0, y: 0, z: 0 }));
    for (const d of u.discs) {
      const info = ringLedInfo(d); if (!info) continue;
      const ang = Math.atan2(d.position.z, d.position.x), qi = Math.floor(((ang + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 2)) & 3;
      const b = bins[qi], w = info.cd;
      b.r += info.color.r * w; b.g += info.color.g * w; b.b += info.color.b * w;
      b.x += d.position.x * w; b.y += (d.position.y + 1.2) * w; b.z += d.position.z * w; b.w += w;
    }
    u.quads.forEach((q, qi) => {
      const b = bins[qi];
      if (!(b.w > 0)) { q.intensity = 0; return; }
      q.position.set(b.x / b.w, b.y / b.w, b.z / b.w);
      q.target.position.set(b.x / b.w, b.y / b.w + 100, b.z / b.w); q.target.updateMatrixWorld(true);
      const peak = Math.max(b.r, b.g, b.b, 1e-6);
      q.color.setRGB(b.r / peak, b.g / peak, b.b / peak);
      q.intensity = ringUnit(b.w, q.color);
    });
    light.decay = 2; light.distance = 0; light.intensity = u.applied = 0;
    return;
  }
  // the lumen weighting of a saturated colour is low, so its intensity is raised to keep the candela
  const c = light.color, unit = ringUnit(u.cd, c);
  light.decay = 2; light.distance = 0; light.intensity = u.applied = unit * (u.lobed ? SPILL : 0.5);
  if (u.beam) { u.beam.color.copy(c); u.beam.intensity = unit * (1 - SPILL); }
}
/// How many lights there are is compiled into every material, so a part that brought its own would have all of
/// them compiled again. The bench has a fixed number of bulbs instead, and `adoptLeds` lends them out.
export function addBulbs(world, points = 4, spots = 2) {
  const make = (n, f) => Array.from({ length: n }, () => { const l = f(); l.userData.room = true; world.add(l); if (l.target) world.add(l.target); return l; });
  world.userData.bulbs = [make(points, () => new THREE.PointLight('#fff', 0, 0, 2)), make(spots, () => new THREE.SpotLight('#fff', 0, 0, LOBE, 1, 2))];
}
/// Brings the LEDs into real units and gives the bulbs to the brightest. Any others add to the bulb nearest to them.
export function adoptLeds(world) {
  const lit = [[], []], at = new THREE.Vector3(), end = new THREE.Vector3(); world.traverse(o => { if (isLed(o)) adoptLed(o); });
  world.traverseVisible(o => { if (o.isLight && !o.userData.room) { o.layers.set(UNSEEN); if (o.intensity > 0) lit[o.isSpotLight ? 1 : 0].push(o); } });
  world.userData.bulbs?.forEach((bulbs, k) => {
    const sets = []; for (const o of lit[k].sort((a, b) => b.intensity - a.intensity)) {
      o.getWorldPosition(at); if (k) o.target.getWorldPosition(end); let s = null; if (sets.length === bulbs.length) for (const q of sets) if (!s || q.at.distanceToSquared(at) < s.at.distanceToSquared(at)) s = q;
      const w = o.intensity; if (!s) { sets.push({ o, w, at: at.clone(), end: end.clone(), c: o.color.clone().multiplyScalar(w) }); continue; }
      s.at.lerp(at, w / (s.w + w)); s.end.lerp(end, w / (s.w + w)); s.w += w; s.c.r += o.color.r * w; s.c.g += o.color.g * w; s.c.b += o.color.b * w;
    }
    bulbs.forEach((l, i) => { const s = sets[i]; if (!s) { l.intensity = 0; return; } l.intensity = s.w; l.color.copy(s.c).multiplyScalar(1 / s.w); l.position.copy(s.at); if (k) { l.target.position.copy(s.end); l.angle = s.o.angle; } });
  });
}
/// Candela a part's light sends at angle `cos` from its axis.
const ledCandela = (u, cos) => u.lobed ? u.cd * (SPILL + (1 - SPILL) * smooth(Math.cos(LOBE), 1, cos)) : u.cd * 0.5;

// ---- what a small sensor receives ------------------------------------------------------------------

const trees = new WeakMap();
function treeOf(geometry) {
  const version = geometry.attributes.position.version;
  let t = trees.get(geometry);
  if (!t) { t = { bvh: new MeshBVH(geometry, { indirect: true, maxLeafSize: 8 }), version }; trees.set(geometry, t); }
  else if (t.version !== version) { t.bvh.refit(); t.version = version; }
  return t.bvh;
}
/// Meshes that can throw a shadow on a sensor, with their boxes in the world.
function occluders(world) {
  const list = [], lights = [];
  world.updateMatrixWorld();
  const visit = o => {
    if (!o.visible) return;
    if (isLed(o)) lights.push(o);
    if (o.isMesh && !o.isInstancedMesh && !o.userData.bench && !o.userData.overlay && !isRingDisc(o)) {
      const m = o.material, one = Array.isArray(m) ? m[0] : m;
      if (!(one.blending === THREE.AdditiveBlending && one.transparent)) {
        const pass = one.isShaderMaterial && one.uniforms?.tint?.value ? 0.35 : !one.transparent ? 0 : one.isMeshBasicMaterial || one.map ? 1 : 1 - one.opacity;
        if (pass < 1 && one.depthTest !== false && o.geometry.attributes.position) {
          const g = o.geometry, moving = g.attributes.position.usage === THREE.DynamicDrawUsage;
          if (!g.boundingBox || (moving && g.userData.boxed !== g.attributes.position.version)) { g.computeBoundingBox(); g.userData.boxed = g.attributes.position.version; }
          list.push({ o, pass, box: g.boundingBox.clone().applyMatrix4(o.matrixWorld), inverse: null });
        }
      }
    }
    for (const k of o.children) visit(k);
  };
  visit(world);
  return { list, lights };
}
const ray = new THREE.Ray(), local = new THREE.Ray(), hitPoint = new THREE.Vector3();
/// How much light gets from the origin of `ray` to distance `far`: 0 blocked, 1 clear.
function visibility(list, far, skip) {
  let through = 1;
  for (const e of list) {
    if (!ray.intersectBox(e.box, hitPoint) || (hitPoint.distanceTo(ray.origin) > far && !e.box.containsPoint(ray.origin))) continue;
    if (skip) { let p = e.o; while (p && p !== skip) p = p.parent; if (p) continue; }
    e.inverse ||= e.o.matrixWorld.clone().invert();
    local.copy(ray).applyMatrix4(e.inverse);
    const hit = treeOf(e.o.geometry).raycastFirst(local, THREE.DoubleSide);
    if (hit && hit.point.applyMatrix4(e.o.matrixWorld).distanceTo(ray.origin) < far) { through *= e.pass; if (through < 0.02) return 0; }
  }
  return through;
}
/// Evenly spread points on the unit square.
const spread = n => Array.from({ length: n }, (_, i) => [(i + 0.5) / n, (i * 0.61803398875 + 0.5) % 1]);
const PANE = spread(12), DISC = spread(5), SKY = spread(40);
// the pane as seen by an open sensor facing up, so that it reads exactly FULL.window
const paneDir = (a, c, out) => out.copy(WINDOW).addScaledVector(WIN_U, (a * 2 - 1) * WIN_HALF[0]).addScaledVector(WIN_V, (c * 2 - 1) * WIN_HALF[1]).normalize();
const PANE_UP = PANE.reduce((s, [a, c]) => s + Math.max(0, paneDir(a, c, new THREE.Vector3()).y), 0);
const n = new THREE.Vector3(), p = new THREE.Vector3(), t = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), to = new THREE.Vector3(), axis = new THREE.Vector3();
const vec = (out, v) => Array.isArray(v) ? out.fromArray(v) : out.copy(v);
const colour = [0, 0, 0];

/// Illuminance in lux on a small sensor at `point` (world mm) facing `normal`, from the window, the
/// lamp, the light of the room and every lit LED, with shadows. `parts` also returns each source.
export function luxAt(world, point, normal = [0, 1, 0], parts = false) {
  const { list, lights } = occluders(world);
  vec(n, normal).normalize(); vec(p, point).addScaledVector(n, 0.05);
  const out = { window: 0, lamp: 0, room: 0, leds: 0 };
  ray.origin.copy(p);

  if (room.daylight > 0) {
    // the window as a source of its own, sampled across the pane
    let sum = 0;
    for (const [a, c] of PANE) {
      paneDir(a, c, d);
      const cos = d.dot(n); if (cos <= 0 || d.y <= 0) continue;
      ray.direction.copy(d); sum += cos * visibility(list, 4000);
    }
    out.window = FULL.window * room.daylight * sum / PANE_UP;
  }

  if (room.lamp > 0) {
    to.copy(LAMP.position).sub(p); const dist = to.length(); to.divideScalar(dist);
    const cos = to.dot(n), cone = smooth(Math.cos(LAMP.angle), Math.cos(LAMP.angle * (1 - LAMP.penumbra)), -to.dot(LAMP.axis));
    if (cos > 0 && cone > 0) {
      t.set(Math.abs(to.y) < 0.9 ? 0 : 1, Math.abs(to.y) < 0.9 ? 1 : 0, 0).cross(to).normalize(); b.crossVectors(to, t);
      let seen = 0;
      for (const [a, c] of DISC) {
        const r = Math.sqrt(a) * LAMP.radius, th = c * 2 * Math.PI;
        d.copy(LAMP.position).addScaledVector(t, r * Math.cos(th)).addScaledVector(b, r * Math.sin(th)).sub(p);
        const far = d.length(); ray.direction.copy(d).divideScalar(far); seen += visibility(list, far);
      }
      out.lamp = LAMP.candela * room.lamp * cone * cos / (dist / 1000) ** 2 * seen / DISC.length;
    }
  }

  const level = FULL.skylight * room.daylight + FULL.lampBounce * room.lamp;
  if (level > 0) {
    // the walls: their exact light on this plane, times the share of it that is not blocked
    const open = level * wallLux(n.x, n.y, n.z) / WALL_UP;
    t.set(Math.abs(n.y) < 0.9 ? 0 : 1, Math.abs(n.y) < 0.9 ? 1 : 0, 0).cross(n).normalize(); b.crossVectors(n, t);
    let seen = 0, all = 0;
    for (const [a, c] of SKY) {
      const r = Math.sqrt(a), th = c * 2 * Math.PI, up = Math.sqrt(1 - a);
      d.copy(n).multiplyScalar(up).addScaledVector(t, r * Math.cos(th)).addScaledVector(b, r * Math.sin(th)).normalize();
      walls(d.x, d.y, d.z, colour); const w = colour[1] + 1e-3; all += w;
      ray.direction.copy(d); seen += w * visibility(list, 4000);
    }
    out.room = open * seen / all;
  }

  for (const light of lights) {
    adoptLed(light);
    const u = light.userData;
    if (u.discs?.length) {
      // sum each lit WS2812B LED from its true position around the ring
      axis.set(0, 1, 0).transformDirection(light.parent.matrixWorld);
      for (const disc of u.discs) {
        const info = ringLedInfo(disc); if (!info) continue;
        disc.getWorldPosition(to).addScaledVector(axis, 0.8).sub(p);
        const dist = Math.max(1, to.length()); to.divideScalar(dist);
        const cos = to.dot(n); if (cos <= 0) continue;
        const emit = Math.max(0, -to.dot(axis)); if (emit <= 0) continue;
        ray.direction.copy(to);
        out.leds += info.cd * smooth(Math.cos(RING_LOBE), 1, emit) * cos / (dist / 1000) ** 2 * visibility(list, dist, light.parent);
      }
      continue;
    }
    if (!(u.cd > 0)) continue;
    light.getWorldPosition(to).sub(p); const dist = Math.max(1, to.length()); to.normalize();
    const cos = to.dot(n); if (cos <= 0) continue;
    axis.set(0, 1, 0).transformDirection(light.parent.matrixWorld);
    ray.direction.copy(to);
    // the LED's own body does not shade it
    out.leds += ledCandela(u, -to.dot(axis)) * cos / (dist / 1000) ** 2 * visibility(list, dist, light.parent);
  }
  const lux = out.window + out.lamp + out.room + out.leds;
  return parts ? { ...out, lux } : lux;
}
