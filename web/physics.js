// Rigid bodies for the bench (Rapier), and what sensors can measure in that world.
// Everything here speaks millimetres and grams. Inside Rapier one unit is 10 mm and masses are kilograms,
// which keeps parts of a few millimetres in a size the solver handles well. Gravity is the real one.
import RAPIER from './vendor/rapier/rapier.mjs';

await RAPIER.init();

const S = 0.1, G = 9810, DT = 1 / 240;
/// Used when web/catalog.json gives no `grams` for a kind.
export const GRAMS = {
  esp32: 10, breadboard: 40, supply: 1200, fbservo: 10, servo: 9, motor: 30, relay: 16, led: 0.3, rgb: 0.4, ring: 4, buzzer: 2,
  oled: 7, lcd: 35, resistor: 0.2, button: 0.5, slide: 0.6, pot: 2, joystick: 15, keypad: 22, ldr: 0.2, tmp36: 0.2, dht: 4, sonar: 9, pir: 9, mpu: 2,
};
// the hand: how stiffly it holds (Hz and damping ratio), how heavy it is and how hard it can pull
const MOVE = { w: 2 * Math.PI * 12, z: 1 }, TURN = { w: 2 * Math.PI * 6, z: 0.5 }, HAND_KG = 0.15, PULL = 12 * G * S, FASTEST = 2200 * S;
const UP = [0, 1, 0];
/// Contacts settle this far into each other at 240 steps a second; the desk is raised by it, so parts rest on top.
const SINK = 0.08;

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const times = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = a => Math.hypot(a[0], a[1], a[2]);
export const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
export const qinv = q => [-q[0], -q[1], -q[2], q[3]];
export const turn = (q, v) => { const t = times(cross(q, v), 2); return add(add(v, times(t, q[3])), cross(q, t)); };
export const axisAngle = (axis, a) => [...times(axis, Math.sin(a / 2)), Math.cos(a / 2)];
export const yawQ = r => axisAngle(UP, r);
/// The rotation that takes `from` to `to`, as axis times angle.
export const turnBetween = (from, to) => { let q = qmul(to, qinv(from)); if (q[3] < 0) q = q.map(v => -v); const n = Math.hypot(q[0], q[1], q[2]); return n < 1e-9 ? [0, 0, 0] : times(q, 2 * Math.atan2(n, q[3]) / n); };
export const tiltOf = q => Math.acos(Math.max(-1, Math.min(1, turn(q, UP)[1])));
/// Which way a part faces on the bench, whatever way up it lies.
export const headingOf = q => { let x = turn(q, [1, 0, 0]); if (Math.hypot(x[0], x[2]) < 0.3) { const z = turn(q, [0, 0, 1]); x = [z[2], 0, -z[0]]; } return Math.atan2(-x[2], x[0]); };

/// The rotation that points +y along `d`, a unit vector.
export const upTo = d => (d[1] < -0.99999 ? [1, 0, 0, 0] : (w => [d[2] / w, 0, -d[0] / w, w / 2])(Math.sqrt(2 * (1 + d[1]))));

// A jumper wire: its links (mm), how thick and heavy it is, and how it resists bending (N mm per radian and link).
// It is a little heavier than a real one (4.5 g/m, not 2.5), which the solver takes better.
const LINK = 13, WIRE_R = 0.75, WIRE_G = 0.0045, BEND = 0.14, PLUG_G = 0.5;
// what collides with what: the desk and the parts, the wires, and plugs that sit on a pin
const THING = 1, WIRE = 2, SEATED = 4, DESK = 8, groups = (is, meets) => (is << 16) | meets;

const v3 = a => ({ x: a[0], y: a[1], z: a[2] }), q4 = q => ({ x: q[0], y: q[1], z: q[2], w: q[3] });
const arr = v => [v.x, v.y, v.z], arq = q => [q.x, q.y, q.z, q.w];
const pair = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
// What is at rest is a fixed body until something that moves comes near. Rapier's own sleep is not used:
// putting one body to sleep makes the awake ones that touch it fall through it.
const { Dynamic, Fixed } = RAPIER.RigidBodyType, idle = b => b.isFixed(), rouse = b => { if (idle(b)) b.setBodyType(Dynamic, true); };
const halt = b => { b.setLinvel(v3([0, 0, 0]), false); b.setAngvel(v3([0, 0, 0]), false); b.setBodyType(Fixed, false); };
const meet = (a, b, by) => [0, 1, 2].every(k => a[k] - by < b[k + 3] && a[k + 3] + by > b[k]);

export class Physics {
  constructor(width, depth, { directPlacement = false } = {}) {
    this.directPlacement = directPlacement;
    this.world = new RAPIER.World({ x: 0, y: -G * S, z: 0 }); this.world.timestep = DT; this.world.integrationParameters.contact_natural_frequency = 180; this.world.integrationParameters.numSolverIterations = 4;
    this.events = new RAPIER.EventQueue(true);
    this.activeParts = new Set(); this.ropes = new Set(); this.grip = null; this.parts = new Map(); this.movers = new Map(); this.owner = new Map(); this.ghosts = new Set(); this.hand = null; this.stir = 0; this.acc = 0; this.steps = 0;
    this.hooks = { filterContactPair: (a, b) => (this.passes(a, b) ? null : RAPIER.SolverFlags.COMPUTE_IMPULSE), filterIntersectionPair: () => true };
    // the desk, and a fence a little outside the mat that nothing gets past.
    // It has to be a fixed body: what sleeps on a kinematic one falls through it while the rest of the world moves.
    const ground = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const still = (w, h, d, x, y, z) => this.world.createCollider(RAPIER.ColliderDesc.cuboid(w * S / 2, h * S / 2, d * S / 2).setTranslation(x * S, y * S, z * S).setFriction(0.8).setRestitution(0.05).setCollisionGroups(groups(THING | DESK, THING | WIRE | SEATED)), ground);
    const W = width + 60, D = depth + 60; this.edge = [W / 2, D / 2];
    still(W + 200, 40, D + 200, 0, -20 + SINK, 0); for (const s of [-1, 1]) { still(20, 600, D + 40, s * (W / 2 + 10), 300, 0); still(W + 40, 600, 20, 0, 300, s * (D / 2 + 10)); }
  }
  passes(a, b) {
    const x = this.owner.get(a), y = this.owner.get(b); if (x === undefined || y === undefined) return false;
    const m = this.movers.get(x) || this.movers.get(y), other = this.movers.has(x) ? y : x;
    // a horn or propeller never fights the part that carries it
    if (m && (other === m.of || this.parts.get(other)?.body === this.parts.get(m.of)?.body)) return true;
    // a sensor's target is carried about with it, and pushes nothing on the way
    if (m?.soft && this.hand?.id === m.of) return true;
    if (this.hand?.through && ((x === this.hand.id && this.parts.get(y)?.body === this.parts.get(this.hand.through)?.body) || (y === this.hand.id && this.parts.get(x)?.body === this.parts.get(this.hand.through)?.body))) return true;
    return this.ghosts.has(pair(x, y));
  }

  /// Boxes [w, h, d, x, y, z, grams] in a part's own frame, as Rapier colliders on `body`.
  attach(body, key, boxes, rel) {
    return boxes.map(([w, h, d, x, y, z, grams]) => {
      const at = add(rel.pos, turn(rel.quat, [x, y, z])), desc = RAPIER.ColliderDesc.cuboid(w * S / 2, h * S / 2, d * S / 2)
        .setTranslation(...times(at, S)).setRotation(q4(rel.quat)).setFriction(0.6).setRestitution(0.05).setCollisionGroups(groups(THING, THING | WIRE)).setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      if (grams !== undefined) desc.setMass(grams / 1000);
      const c = this.world.createCollider(desc, body); this.owner.set(c.handle, key); return c;
    });
  }
  detach(colliders) { for (const c of colliders) { this.owner.delete(c.handle); this.world.removeCollider(c, false); } }

  /// Puts a part in the world at `pos`, `quat`. `hull` is its view's list of boxes. A part with `carrier`
  /// is pushed into that breadboard: its boxes become part of the board's body.
  add(id, { hull, grams, feet = [], pos, quat, carrier = null, upright = false, awake = false }) {
    const boxes = hull.map(b => [...b]), volume = boxes.reduce((s, [w, h, d]) => s + w * h * d, 0);
    for (const b of boxes) b[6] = volume > 0 ? grams * b[0] * b[1] * b[2] / volume : grams / Math.max(1, boxes.length);
    // a part whose body starts above the desk stands on its legs, so those get something massless
    const low = [...boxes].sort((a, b) => (a[4] - a[1] / 2) - (b[4] - b[1] / 2))[0], gap = low && low[4] - low[1] / 2;
    if (!carrier && gap > 0.3) boxes.push([low[0], gap, low[2], low[3], gap / 2, low[5], 0]);
    for (const f of carrier ? [] : feet) boxes.push([...f, 0]);
    const old = this.parts.get(id), held = old && this.hand?.id === id && !carrier;
    if (held) { this.detach(old.colliders); old.boxes = boxes; old.colliders = this.attach(old.body, id, boxes, { pos: [0, 0, 0], quat: [0, 0, 0, 1] }); this.world.propagateModifiedBodyPositionsToColliders(); this.haunt(id); return; }
    if (old) this.remove(id, false);
    const board = carrier && this.parts.get(carrier), p = { id, boxes, grams, upright, carrier: board ? carrier : null };
    if (board) {
      board.box = null; const at = this.pose(carrier), back = qinv(at.quat); p.rel = { pos: turn(back, sub(pos, at.pos)), quat: qmul(back, quat) }; p.body = board.body;
    } else {
      p.rel = { pos: [0, 0, 0], quat: [0, 0, 0, 1] };
      p.body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(...times(pos, S)).setRotation(q4(quat)).setLinearDamping(0.15).setAngularDamping(0.6).setCcdEnabled(true).setAdditionalSolverIterations(2).setCanSleep(false));
    }
    if (upright && !board && tiltOf(quat) < 0.01) p.body.setEnabledRotations(false, true, false, true);
    p.colliders = this.attach(p.body, id, boxes, p.rel); this.parts.set(id, p); this.world.propagateModifiedBodyPositionsToColliders(); this.haunt(id);
    if (awake) this.stirPart(id); else if (!board) this.restPart(p);
  }
  /// What already overlaps a newly placed thing is let through until the two have come apart, so nothing
  /// is ever thrown across the desk for having been saved, or set down, inside something else.
  haunt(key) { for (const other of [...this.parts.keys(), ...this.movers.keys()]) if (other !== key && this.overlap(key, other)) this.ghosts.add(pair(key, other)); }
  shapes(key, all = false) {
    const m = this.movers.get(key), p = m || this.parts.get(key); if (!p) return [];
    const at = m ? m.to : this.pose(key);
    return p.boxes.filter(b => all || b[6] !== 0 || m).map(([w, h, d, x, y, z]) => ({ half: [w / 2, h / 2, d / 2], pos: add(at.pos, turn(at.quat, [x, y, z])), quat: at.quat }));
  }
  overlap(a, b) {
    const shape = o => new RAPIER.Cuboid(...o.half.map(h => Math.max(0.001, (h - 0.1) * S)));
    const B = this.shapes(b, true);
    return this.shapes(a, true).some(x => B.some(y => length(sub(x.pos, y.pos)) <= length(x.half) + length(y.half) && shape(x).intersectsShape(v3(times(x.pos, S)), q4(x.quat), shape(y), v3(times(y.pos, S)), q4(y.quat))));
  }
  has(id) { return this.parts.has(id); }
  remove(id, wake = true) {
    const p = this.parts.get(id); if (!p) return;
    if (wake && !this.directPlacement) this.wakeNear(id);
    if (this.hand?.id === id) this.hand = null;
    for (const o of [...this.parts.values()]) if (o.carrier === id) this.remove(o.id, wake);
    for (const c of p.colliders) this.owner.delete(c.handle);
    if (p.carrier) this.detach(p.colliders); else { for (const r of this.ropes) for (const e of r.ends) if (e.host === p.body) { r.cut(e); e.rested = null; r.wake(); } this.world.removeRigidBody(p.body); }
    this.activeParts.delete(p); if (p.carrier) this.parts.get(p.carrier).box = null;
    this.parts.delete(id); for (const k of this.ghosts) if (k.split('|').includes(id)) this.ghosts.delete(k);
  }
  clear() { for (const k of [...this.movers.keys()]) this.dropMover(k); for (const k of [...this.parts.keys()]) this.remove(k, false); this.ghosts.clear(); this.hand = null; this.stir = this.acc = 0; for (const r of [...this.ropes]) r.remove(); this.grip = null; }
  /// The box in the world that holds all of `key`, [least x y z, most x y z] in mm.
  around(key) {
    const b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
    for (const o of this.shapes(key, true)) { const u = o.half.map((h, i) => turn(o.quat, [0, 1, 2].map(k => (k === i ? h : 0)))); for (const k of [0, 1, 2]) { const e = Math.abs(u[0][k]) + Math.abs(u[1][k]) + Math.abs(u[2][k]); b[k] = Math.min(b[k], o.pos[k] - e); b[k + 3] = Math.max(b[k + 3], o.pos[k] + e); } }
    return b;
  }
  /// The part whose body `id` belongs to: itself, or the breadboard it is pushed into.
  root(id) { const p = this.parts.get(id); return p?.carrier ? this.parts.get(p.carrier) : p; }
  stirPart(id) {
    const p = this.root(id); if (!p) return;
    if (this.directPlacement && this.hand?.id === p.id) return;
    p.box = null; this.activeParts.add(p); p.still = p.restless = 0; rouse(p.body);
    // Sleeping plug bodies are Fixed and welded to their host; wake them with it so they never pin it in place.
    for (const r of this.ropes) if (!r.awake && r.ends.some(e => e.host === p.body)) r.wake();
  }
  restPart(p) { this.activeParts.delete(p); halt(p.body); p.box = null; }
  /// Where everything on body `p` lies at rest.
  boxOf(p) { if (p.box) return p.box; const b = this.around(p.id); for (const o of this.parts.values()) if (o.carrier === p.id) { const c = this.around(o.id); for (const k of [0, 1, 2]) { b[k] = Math.min(b[k], c[k]); b[k + 3] = Math.max(b[k + 3], c[k + 3]); } } return idle(p.body) ? (p.box = b) : b; }
  /// Wakes whatever rests against `id`, for when it is about to go away.
  wakeNear(id) { const mine = this.around(id); for (const p of this.parts.values()) if (p.id !== id && !p.carrier && meet(this.boxOf(p), mine, 1.5)) this.stirPart(p.id); }

  pose(id) {
    const p = this.parts.get(id), at = times(arr(p.body.translation()), 1 / S), q = arq(p.body.rotation());
    return p.carrier ? { pos: add(at, turn(q, p.rel.pos)), quat: qmul(q, p.rel.quat) } : { pos: at, quat: q };
  }
  awake(id) { const p = this.parts.get(id); return !!p && !idle(p.body); }
  /// Velocity of a part in mm/s and its turning in rad/s.
  velocity(id) { const p = this.parts.get(id); if (!p || idle(p.body)) return { lin: [0, 0, 0], ang: [0, 0, 0] }; return { lin: times(arr(p.body.linvel()), 1 / S), ang: arr(p.body.angvel()) }; }
  centre(id) { return times(arr(this.parts.get(id).body.worldCom()), 1 / S); }
  localCentre(id) { return times(arr(this.parts.get(id).body.localCom()), 1 / S); }

  /// Takes a part in the hand. `aim` then says where it should be; with `seconds` the hand lets go by itself.
  hold(id, pos, quat, seconds = Infinity) {
    const p = this.parts.get(id); if (!p || p.carrier) return;
    if (this.hand && this.hand.id !== id) this.release();
    if (this.directPlacement) {
      this.restPart(p);
      this.hand = { id, pos, quat, left: seconds, done: null };
      this.aim(pos, quat);
      return;
    }
    this.wakeNear(id); this.stirPart(id); p.body.setGravityScale(0, true); p.body.setAdditionalMass(HAND_KG, true);
    this.hand = { id, pos, quat, left: seconds, pull: [0, 0, 0], through: null, done: null };
  }
  aim(pos, quat, through = null) {
    if (!this.hand) return;
    Object.assign(this.hand, { pos, quat, through });
    if (!this.directPlacement) return;
    const part = this.parts.get(this.hand.id);
    part.body.setTranslation(v3(times(pos, S)), false);
    part.body.setRotation(q4(quat), false);
    part.box = null;
    this.world.propagateModifiedBodyPositionsToColliders();
  }
  release(place = false) {
    const h = this.hand; if (!h) return; this.hand = null; const p = this.parts.get(h.id); if (!p) return;
    if (this.directPlacement) {
      this.restPart(p);
      return;
    }
    const b = p.body; b.setGravityScale(1, true); b.setAdditionalMass(0, true);
    // A pointer release is a placement. Finish the last bit of cursor travel
    // above the work surface, then let gravity seat the part.
    if (place || p.upright) {
      if (place) b.setTranslation(v3(times(h.pos, S)), true);
      b.setRotation(q4(h.quat), true);
      b.setAngvel(v3([0, 0, 0]), true);
      b.setLinvel(v3([0, 0, 0]), true);
      if (p.upright) b.setEnabledRotations(false, true, false, true);
      this.world.propagateModifiedBodyPositionsToColliders();
    }
    // a hand sets things down: what is all but level is put down level and without spin
    const q = arq(b.rotation());
    if (tiltOf(q) < 0.3) { const level = yawQ(headingOf(q)), c = arr(b.localCom()), com = arr(b.worldCom()); b.setRotation(q4(level), true); b.setTranslation(v3(sub(com, turn(level, c))), true); b.setAngvel(v3([0, 0, 0]), true); }
    const v = arr(b.linvel()), fast = Math.hypot(v[0], v[2]), keep = Math.min(0.3, 4 / (fast || 1)); b.setLinvel(v3([v[0] * keep, Math.min(0, v[1]), v[2] * keep]), true);
    for (const [key, m] of this.movers) if (m.soft && m.of === h.id) this.haunt(key);
    this.stirPart(h.id);
  }
  /// Moves a part straight up or down by `dy` mm.
  shift(id, dy) { const b = this.parts.get(id).body, t = b.translation(); b.setTranslation({ x: t.x, y: t.y + dy * S, z: t.z }, true); this.parts.get(id).box = null; this.world.propagateModifiedBodyPositionsToColliders(); this.haunt(id); }
  drive() {
    const h = this.hand, b = this.parts.get(h.id).body, com = arr(b.worldCom()), v = arr(b.linvel()), q = arq(b.rotation()), w = arr(b.angvel());
    const goal = add(times(h.pos, S), turn(h.quat, arr(b.localCom())));
    let a = sub(times(sub(goal, com), MOVE.w * MOVE.w), times(v, 2 * MOVE.z * MOVE.w)); const n = length(a); if (n > PULL) a = times(a, PULL / n);
    let next = add(v, times(a, DT)); const fast = length(next); if (fast > FASTEST) next = times(next, FASTEST / fast);
    b.setLinvel(v3(next), true);
    // what hangs from a hand lags behind it: the faster it is pulled, the more it leans
    h.pull = add(times(h.pull, 0.9), times(a, 0.1));
    const side = Math.hypot(h.pull[0], h.pull[2]), lean = Math.min(0.17, 0.4 * Math.atan2(side, G * S));
    const goalQ = !this.parts.get(h.id).upright && side > 1 ? qmul(axisAngle([h.pull[2] / side, 0, -h.pull[0] / side], lean), h.quat) : h.quat;
    const spin = sub(times(turnBetween(q, goalQ), TURN.w * TURN.w), times(w, 2 * TURN.z * TURN.w));
    b.setAngvel(v3(add(w, times(spin, DT))), true);
  }

  /// A kinematic thing on part `of`: a horn, a propeller, a sensor's target. Boxes are in its own frame.
  mover(key, of, boxes, pos, quat, soft = false) {
    this.dropMover(key);
    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(...times(pos, S)).setRotation(q4(quat)));
    const m = { of, soft, boxes, body, from: { pos, quat }, to: { pos, quat }, left: 0, speed: 0 };
    this.movers.set(key, m); m.colliders = this.attach(body, key, boxes.map(b => [...b]), { pos: [0, 0, 0], quat: [0, 0, 0, 1] }); this.world.propagateModifiedBodyPositionsToColliders(); this.haunt(key);
  }
  dropMover(key) { const m = this.movers.get(key); if (!m) return; for (const c of m.colliders) this.owner.delete(c.handle); this.world.removeRigidBody(m.body); this.movers.delete(key); for (const k of this.ghosts) if (k.split('|').includes(key)) this.ghosts.delete(k); }
  /// Sends a mover to a new pose over the next `ms`. Returns true if it moved. A jump is not a push.
  move(key, pos, quat, ms = 16) {
    const m = this.movers.get(key); if (!m) return false;
    const far = length(sub(pos, m.to.pos)), angle = length(turnBetween(m.to.quat, quat)); if (far < 0.02 && angle < 0.002) return false;
    m.speed = (far + angle * Math.hypot(m.boxes[0][0], m.boxes[0][1], m.boxes[0][2]) / 2) / Math.max(0.008, ms / 1000);
    m.from = m.left > 0 ? { pos: times(arr(m.body.translation()), 1 / S), quat: arq(m.body.rotation()) } : m.to; m.to = { pos, quat };
    if (far > 12 || angle > 1.1) { m.speed = 0; m.left = 0; m.body.setTranslation(v3(times(pos, S)), true); m.body.setRotation(q4(quat), true); this.world.propagateModifiedBodyPositionsToColliders(); this.haunt(key); }
    else { m.left = m.of && ms > 0 ? Math.max(1, Math.min(8, Math.round(ms / 1000 / DT))) : 1; m.total = m.left; }
    this.stir = 0.3; return true;
  }
  /// True while anything needs simulating. At rest nothing is stepped.
  busy() {
    if (this.hand || this.grip || this.stir > 0 || this.activeParts.size) return true;
    for (const r of this.ropes) if (r.awake) return true;
    return false;
  }

  /// Wakes what is at rest where something that moves has come close. It looks every `steps` steps, so far enough ahead.
  /// What only trembles wakes nothing, or things that touch would keep each other up for ever.
  rouseNear(steps) {
    const moving = []; const on = (box, speed, of) => moving.push({ box, by: 1 + speed * steps * DT, of });
    for (const p of this.activeParts) { const v = length(arr(p.body.linvel())) / S, w = length(arr(p.body.angvel())); if (v > 12 || w > 0.5) { const b = this.boxOf(p); on(b, v + w * length(sub(b.slice(3), b.slice(0, 3))) / 2, p); } }
    for (const [key, m] of this.movers) if (m.left > 0 && !m.soft) on(this.around(key), m.speed, this.root(m.of));
    for (const r of this.ropes) if (r.awake && r.box && this.grip?.rope === r && r.speed > 15) on(r.box, r.speed, r);
    if (!moving.length) return;
    for (const r of this.ropes) if (r.awake && r.box && moving.some(m => m.of !== r && meet(m.box, r.box, m.by))) r.disturb();
    for (const r of this.ropes) if (!r.awake && r.box && moving.some(m => meet(m.box, r.box, m.by))) r.wake();
    if (this.directPlacement) return;
    for (const p of this.parts.values()) if (!p.carrier && idle(p.body) && moving.some(m => m.of !== p && !(m.of instanceof Rope) && meet(m.box, this.boxOf(p), m.by))) this.stirPart(p.id);
  }
  /// Lets things fall into place at once, for a scene that was just opened.
  run(seconds) { for (let t = 0; t < seconds && this.busy(); t += 10 * DT) this.step(10 * DT * 1000); }
  /// A wire along `path` (points in mm). Each end is { out, dir, reach, on }: where the wire leaves its plug,
  /// which way, how long the plug is, and the part it sits on, or null for one that lies loose.
  wire(path, a, b) { return new Rope(this, path, a, b); }
  /// Runs the world for `ms` of real time. Returns true if steps were made.
  step(ms) {
    if (!this.busy()) { this.acc = 0; return false; }
    this.acc = Math.min(this.acc + ms / 1000, 10 * DT); let ran = false;
    for (; this.acc >= DT; this.acc -= DT) {
      if (this.hand && !this.directPlacement) this.drive(); for (const r of this.ropes) { if (!r.awake && r.ends.some(e => e.host && !idle(e.host))) r.wake(); if (r.awake) r.before(); }
      for (const m of this.movers.values()) if (m.left > 0) {
        m.left--; const f = 1 - m.left / m.total, q = qmul(axisAngle(...(r => { const a = length(r); return [a ? times(r, 1 / a) : UP, a * f]; })(turnBetween(m.from.quat, m.to.quat))), m.from.quat);
        m.body.setNextKinematicTranslation(v3(times(add(m.from.pos, times(sub(m.to.pos, m.from.pos), f)), S))); m.body.setNextKinematicRotation(q4(q));
      }
      this.world.step(this.events, this.hooks); this.steps++; ran = true; this.stir = Math.max(0, this.stir - DT);
      if (this.hand && (this.hand.left -= DT) <= 0) { const done = this.hand.done; this.release(); done?.(); }
      for (const r of this.ropes) if (r.awake) r.after(); if (this.steps % 4 === 0) this.rouseNear(4); this.settle();
      if (!this.busy()) { this.acc = 0; break; }
    }
    return ran;
  }
  settle() {
    for (const k of this.ghosts) { const [a, b] = k.split('|'); if (this.hand?.id !== a && this.hand?.id !== b && !this.overlap(a, b)) this.ghosts.delete(k); }
    for (const p of this.activeParts) {
      const [x, y, z] = times(arr(p.body.translation()), 1 / S);
      // nothing leaves the desk for good
      if (y < -30 || Math.abs(x) > this.edge[0] + 30 || Math.abs(z) > this.edge[1] + 30) { p.body.setTranslation(v3(times([Math.max(-150, Math.min(150, x)), 60, Math.max(-100, Math.min(100, z))], S)), true); p.body.setRotation(q4(yawQ(headingOf(arq(p.body.rotation())))), true); p.body.setLinvel(v3([0, 0, 0]), true); p.body.setAngvel(v3([0, 0, 0]), true); }
      if (this.hand && p === this.parts.get(this.hand.id)) { p.still = p.restless = 0; continue; }
      // at rest once it has been still for a moment; what goes on rocking is given more leave the longer it does
      p.restless += DT; const by = p.restless > 6 ? 8 : p.restless > 2 ? 3 : 1;
      p.still = length(arr(p.body.linvel())) < 5 * S * by && length(arr(p.body.angvel())) < 0.2 * by ? p.still + DT : 0; if (p.still > 0.25) this.restPart(p);
    }
    for (const r of this.ropes) if (r.awake && r.calm && r.ends.every(e => !e.host || idle(e.host))) r.rest();
  }

  /// The first box a ray meets, ignoring what `skip` says: { dist, normal, key }, all in mm.
  cast(origin, dir, max, skip) {
    let best = null;
    for (const key of [...this.parts.keys(), ...this.movers.keys()]) {
      if (skip?.(key)) continue;
      for (const o of this.shapes(key)) {
        const back = qinv(o.quat), at = turn(back, sub(origin, o.pos)), d = turn(back, dir); let near = -Infinity, far = Infinity, axis = 0;
        for (let k = 0; k < 3; k++) {
          if (Math.abs(d[k]) < 1e-9) { if (Math.abs(at[k]) > o.half[k]) far = -Infinity; continue; }
          const a = (-o.half[k] - at[k]) / d[k], b = (o.half[k] - at[k]) / d[k]; if (Math.min(a, b) > near) { near = Math.min(a, b); axis = k; } far = Math.min(far, Math.max(a, b));
        }
        if (near > far || far < 0 || near > max || (best && near >= best.dist)) continue;
        const n = [0, 0, 0]; n[axis] = -Math.sign(d[axis]); best = { dist: Math.max(0, near), normal: turn(o.quat, n), key };
      }
    }
    // the desk top
    if (dir[1] < 0) { const t = -origin[1] / dir[1]; if (t >= 0 && t <= max && (!best || t < best.dist)) best = { dist: t, normal: UP, key: null }; }
    return best;
  }
  /// What an ultrasonic ranger at `origin` facing `axis` hears, in mm: the nearest surface within a cone of
  /// 15 degrees that faces it squarely enough (within 50 degrees) to send sound back. null when none does.
  echo(origin, axis, skip, max = 4000) {
    const side = Math.abs(axis[1]) < 0.9 ? cross(axis, UP) : cross(axis, [1, 0, 0]), u = times(side, 1 / length(side)), v = cross(axis, u); let best = null;
    for (const [deg, n] of [[0, 1], [3.5, 6], [7, 10], [11, 14], [15, 20]]) for (let i = 0; i < n; i++) {
      const a = deg * Math.PI / 180, t = i / n * 2 * Math.PI, dir = add(times(axis, Math.cos(a)), times(add(times(u, Math.cos(t)), times(v, Math.sin(t))), Math.sin(a)));
      const hit = this.cast(origin, dir, best ?? max, skip);
      if (hit && -dot(hit.normal, dir) > Math.cos(50 * Math.PI / 180)) best = hit.dist;
    }
    return best;
  }
}

/// A wire in the world: links of 13 mm joined end to end, and a body for the plug at either end. A seated plug
/// is joined to its part, so that whatever the wire does to the part it feels itself; a loose one is a thing like any other.
export class Rope {
  constructor(phys, path, a, b) {
    this.phys = phys; const w = phys.world; let total = 0; const at = [0]; for (let i = 1; i < path.length; i++) at.push(total += length(sub(path[i], path[i - 1])));
    const n = this.n = Math.max(4, Math.min(32, Math.round(total / LINK))), nodes = [path[0]]; for (let j = 1, i = 1; j <= n; j++) { const want = total * j / n; while (i < path.length - 1 && at[i] < want) i++; const f = (want - at[i - 1]) / (at[i] - at[i - 1] || 1); nodes.push(add(path[i - 1], times(sub(path[i], path[i - 1]), Math.min(1, f)))); }
    this.link = total / n; this.want = total; this.awake = true; this.still = this.restless = this.quiet = 0; this.joints = []; const h = this.link * S;
    this.links = Array.from({ length: n }, (_, j) => {
      const p = nodes[j], q = nodes[j + 1], d = sub(q, p), l = length(d) || 1, m = WIRE_G * this.link / 1000, I = m * h * h / 12;
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(...times(add(p, q), S / 2)).setRotation(q4(upTo(times(d, 1 / l)))).setLinearDamping(0.5).setAngularDamping(1.5).setSoftCcdPrediction(0.6).setCanSleep(false));
      // the link next to a seated plug starts inside the part, and among the other plugs there: it touches nothing
      const near = (j < 1 && a.on) || (j > n - 2 && b.on);
      w.createCollider(RAPIER.ColliderDesc.capsule(Math.max(0.01, h / 2 - WIRE_R * S / 2), WIRE_R * S).setMassProperties(m, v3([0, 0, 0]), v3([I, I / 2, I]), q4([0, 0, 0, 1])).setFriction(0.5).setCollisionGroups(near ? 0 : groups(WIRE, THING | WIRE | SEATED)), body);
      return body;
    });
    this.ends = [a, b].map((e, i) => this.plug(e, i ? -1 : 1));
    const join = (p, q, u, v) => { const j = w.createImpulseJoint(RAPIER.JointData.spherical(v3(u), v3(v)), p, q, true); j.setContactsEnabled(false); this.joints.push(j); for (const axis of [3, 4, 5]) { j.rawSet.jointConfigureMotorModel(j.handle, axis, 1); j.rawSet.jointConfigureMotor(j.handle, axis, 0, 0, BEND * 10, BEND * 10 * 0.12); } };   // 1 N mm is 10 of Rapier's units here
    // +y runs along the wire from the first plug to the last, in the plugs too, so every joint is straight at rest
    join(this.ends[0].body, this.links[0], [0, 0, 0], [0, -h / 2, 0]); for (let j = 1; j < n; j++) join(this.links[j - 1], this.links[j], [0, h / 2, 0], [0, -h / 2, 0]);
    join(this.links[n - 1], this.ends[1].body, [0, h / 2, 0], [0, 0, 0]);
    phys.ropes.add(this);
  }
  plug({ out, dir, reach, on }, side) {
    const w = this.phys.world, body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(...times(out, S)).setRotation(q4(upTo(times(dir, side)))).setLinearDamping(0.4).setAngularDamping(2).setSoftCcdPrediction(0.6).setCanSleep(false)), e = { body, on, reach, side, left: 0 };
    e.collider = w.createCollider(RAPIER.ColliderDesc.roundCuboid(1.05 * S, Math.max(0.5, reach / 2 - 0.2) * S, 1.05 * S, 0.2 * S).setTranslation(0, -side * reach / 2 * S, 0).setMass(PLUG_G / 1000).setFriction(0.5), body); this.role(e); if (on) this.weld(e, out, dir); return e;
  }
  /// Joins a plug to the part it sits on, at `out` in the world.
  weld(e, out, dir) {
    this.cut(e); const b = this.phys.parts.get(e.on)?.body; if (!b) return; const back = qinv(arq(b.rotation()));
    e.at = turn(back, sub(out, times(arr(b.translation()), 1 / S))); e.way = turn(back, dir); e.host = b;
    e.joint = this.phys.world.createImpulseJoint(RAPIER.JointData.fixed(v3(times(e.at, S)), q4(qmul(back, upTo(times(dir, e.side)))), v3([0, 0, 0]), q4([0, 0, 0, 1])), b, e.body, true); e.joint.setContactsEnabled(false);
  }
  cut(e) { if (e.joint?.isValid()) this.phys.world.removeImpulseJoint(e.joint, true); e.joint = e.host = null; e.left = 0; }
  /// Where a seated plug belongs, given where its part is now.
  spot(e) { return add(times(arr(e.host.translation()), 1 / S), turn(arq(e.host.rotation()), e.at)); }
  role(e) { e.collider.setCollisionGroups(e.on ? groups(SEATED, WIRE | DESK) : this.phys.grip?.body === e.body ? groups(WIRE, 0) : groups(WIRE, THING | WIRE | SEATED)); }
  get length() { return this.link * this.n; }
  /// Puts a wire that came to rest back into the world.
  /// Something pushes or carries the wire: whatever it does now is no tremble.
  disturb() { this.quiet = 0; this.mark = null; }
  wake() { this.still = this.restless = 0; this.calm = false; this.disturb(); this.stiffen(0); if (this.awake) return; this.awake = true; for (const b of [...this.links, ...this.ends.map(e => e.body)]) rouse(b); }
  /// Fixes a wire where it lies. It costs nothing there; `Physics.rouseNear` brings it back when something comes near.
  rest() { this.awake = false; for (const e of this.ends) e.rested = e.host && this.spot(e); for (const b of [...this.links, ...this.ends.map(e => e.body)]) halt(b); }
  /// Says where the pin of a seated plug is. The plug follows its part by itself, so this does something only
  /// when the plug is new there, was moved on its pin, or its part was rebuilt.
  carry(i, out, dir) {
    const e = this.ends[i], b = this.phys.parts.get(e.on)?.body; if (!b) return;
    if (e.host === b && e.joint?.isValid()) { const back = qinv(arq(b.rotation())), at = turn(back, sub(out, times(arr(b.translation()), 1 / S))); if (length(sub(at, e.left ? e.goal : e.at)) < 0.1 && dot(turn(back, dir), e.way) > 0.9999) return; }
    // it slides there from where it is
    const from = this.end(i).out; this.weld(e, out, dir); if (length(sub(out, from)) > 60) { e.body.setTranslation(v3(times(out, S)), true); e.body.setRotation(q4(upTo(times(dir, e.side))), true); }
    else { e.goal = e.at; e.from = add(e.at, turn(qinv(arq(b.rotation())), sub(from, out))); e.left = e.total = 8; } this.wake();
  }
  /// Where an end is: `out` is where the wire leaves the plug, `dir` the way it leaves.
  end(i) { const { body: b, side } = this.ends[i], q = arq(b.rotation()); return { out: times(arr(b.translation()), 1 / S), dir: times(turn(q, UP), side), q }; }
  /// Seats a plug on part `on`, or lets it go with null.
  seat(i, on) {
    const e = this.ends[i], far = i ? this.links[this.n - 1] : this.links[0]; e.on = on; this.cut(e); this.role(e);
    far.collider(0).setCollisionGroups(on ? 0 : groups(WIRE, THING | WIRE | SEATED)); this.wake();
  }
  /// Asks for a wire of this length; it pays out or in at a steady pace.
  measure(total) { if (Math.abs(total - this.want) > 0.5) { this.want = total; this.wake(); } }
  /// Lengthens or shortens the wire at once, all links alike.
  stretch(total) {
    this.link = total / this.n; const h = this.link * S; this.links.forEach(b => b.collider(0).setHalfHeight(Math.max(0.01, h / 2 - WIRE_R * S / 2)));
    this.joints.forEach((j, k) => { if (k > 0) j.setAnchor1(v3([0, h / 2, 0])); if (k < this.n) j.setAnchor2(v3([0, -h / 2, 0])); });
  }
  /// The hand takes the plug at end `i`, or link `i` when `mid`.
  take(i, mid) { const body = mid ? this.links[i] : this.ends[i].body; body.setGravityScale(0, true); const at = times(arr(body.translation()), 1 / S); this.phys.grip = { rope: this, i, mid, body, to: at, dir: mid ? null : this.end(i).dir }; if (!mid) this.role(this.ends[i]); this.wake(); }
  drop() { const g = this.phys.grip; if (g?.rope !== this) return; g.body.setGravityScale(1, true); const v = arr(g.body.linvel()), n = length(v); if (n > 40) g.body.setLinvel(v3(times(v, 40 / n)), true); this.phys.grip = null; if (!g.mid) this.role(this.ends[g.i]); this.wake(); }
  before() {
    const g = this.phys.grip;
    for (const e of this.ends) if (e.left > 0) { e.left--; e.at = add(e.goal, times(sub(e.from, e.goal), e.left / e.total)); e.joint.setAnchor1(v3(times(e.at, S))); }
    if (Math.abs(this.want - this.length) > 0.5) this.stretch(this.length + Math.max(-1, Math.min(8, this.want - this.length)));
    if (g?.rope === this) {
      const b = g.body, at = times(arr(b.translation()), 1 / S); let v = times(sub(g.to, at), 22), n = length(v); if (n > 1600) v = times(v, 1600 / n);
      b.setLinvel(v3(times(v, S)), true); if (g.dir) { const now = this.end(g.i).dir, axis = cross(now, g.dir), l = length(axis); b.setAngvel(v3(l < 1e-6 ? [0, 0, 0] : times(axis, Math.atan2(l, dot(now, g.dir)) / l * 18)), true); }
    }
  }
  /// Looks 20 times a second at how far the wire moved. The speeds Rapier gives include what gravity adds in one step.
  after() {
    for (const b of [...this.links, ...this.ends.map(e => e.body)]) { const t = b.translation(); if (t.y < -0.15) { b.setTranslation({ x: t.x, y: WIRE_R * S, z: t.z }, true); b.setLinvel(v3([0, 0, 0]), true); } }
    this.restless += DT; this.quiet += DT; if (this.ends.some(e => e.host && !idle(e.host))) this.disturb();
    if ((this.looks = (this.looks || 0) + 1) % 12) return;
    const was = this.now, now = this.now = this.was || new Float32Array((this.n + 1) * 3); this.was = was; this.points(now); this.bounds(now); let far = 0; if (was) for (let i = 0; i < now.length; i++) far = Math.max(far, Math.abs(now[i] - was[i])); else far = 9; this.speed = far * 20;
    if (this.phys.grip?.rope === this || this.ends.some(e => e.left > 0) || Math.abs(this.want - this.length) > 0.5) { this.still = this.restless = 0; this.calm = false; this.disturb(); this.stiffen(0); return; }
    this.stiffen(Math.min(1, Math.max(0, (this.restless - 0.6) / 1.5)));
    // the longer it is left alone, the more of a last creep counts as still
    this.still = far < Math.min(1.2, 0.22 + 0.35 * Math.max(0, this.restless - 0.8)) ? this.still + 1 : 0;
    // a wire wedged among others can tremble on the spot for ever: it is at rest once a second takes it nowhere, or after six, unless it is still falling
    let nowhere = false;
    if (this.looks % 240 === 0) { nowhere = !!this.mark && now.every((x, i) => Math.abs(x - this.mark[i]) < 4); this.mark = now.slice(); }
    this.calm = this.still > 3 || (this.quiet > 2.5 && nowhere) || (this.quiet > 6 && this.speed < 400);
  }
  /// Rubber and stranded copper rub inside a wire, which brings it to a stop: from 0 while something moves it to 1 when left alone.
  stiffen(f) { if (Math.abs(f - (this.rub ?? 0)) < 0.1 && f !== 0) return; if (f === (this.rub ?? 0)) return; this.rub = f; for (const b of this.links) { b.setLinearDamping(0.5 + 24 * f); b.setAngularDamping(1.5 + 24 * f); } }
  bounds(p) { const b = this.box = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9]; for (let i = 0; i < p.length; i++) { const k = i % 3; b[k] = Math.min(b[k], p[i]); b[k + 3] = Math.max(b[k + 3], p[i]); } }
  /// The points the wire runs through, in mm, written into `out`.
  points(out) {
    const h = this.link * S / 2; let k = 0;
    this.links.forEach((b, j) => { const t = b.translation(), q = b.rotation(), x = 2 * (q.x * q.y - q.w * q.z) * h, y = (1 - 2 * (q.x * q.x + q.z * q.z)) * h, z = 2 * (q.y * q.z + q.w * q.x) * h; if (!j) { out[k++] = (t.x - x) / S; out[k++] = (t.y - y) / S; out[k++] = (t.z - z) / S; } out[k++] = (t.x + x) / S; out[k++] = (t.y + y) / S; out[k++] = (t.z + z) / S; });
  }
  remove() { if (!this.phys.ropes.has(this)) return; const w = this.phys.world; if (this.phys.grip?.rope === this) this.phys.grip = null; for (const e of this.ends) this.cut(e); for (const b of [...this.links, ...this.ends.map(e => e.body)]) w.removeRigidBody(b); this.phys.ropes.delete(this); }
}
