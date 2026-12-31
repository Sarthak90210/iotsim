// The 3D bench: draws the scene and turns mouse actions into scene edits and touches.
import * as THREE from 'three';
import { KINDS, make, propsOf, nearestHole, holeAt, BOARD_TOP } from './parts/index.js';
import { Cable } from './cables.js';
import { Stage, MAT_W, MAT_D } from './stage.js';
import { Physics, GRAMS, yawQ, qmul, qinv, turn, add, sub, times, length, turnBetween, tiltOf, headingOf } from './physics.js';

const LIFT = 1.5, HOVER = 1.5, LEVEL = 0.05;
/// Massless soles for models that stand wider than their boxes say: the sonar's holder has long feet.
const FEET = { sonar: [[52, 2, 22, 0, 1, 0]] };
const round = v => Math.round(v * 1000) / 1000;
const vec = v => [v.x, v.y, v.z], quatOf = q => [q.x, q.y, q.z, q.w];
/// Real masses by kind; web/catalog.json wins where it says otherwise.
const grams = { ...GRAMS };
fetch(new URL('./catalog.json', import.meta.url)).then(r => r.ok && r.json()).then(c => { for (const [kind, k] of Object.entries(c || {})) if (k?.grams) grams[kind] = k.grams; }).catch(() => {});

/// Wire colors of the electronics color code. Ground takes black and supply red; signals take the others in turn.
export const WIRES = { black: '#1d2022', brown: '#7a4a2b', red: '#c4281f', orange: '#ee7a1a', yellow: '#efbf1f', green: '#2c9a55', blue: '#2a6fd6', violet: '#7d4fb8', grey: '#8b9398', white: '#eceeea' };
const COLORS = ['yellow', 'green', 'blue', 'orange', 'violet', 'white', 'brown', 'grey'].map(c => WIRES[c]);
const UPWARD = new THREE.Vector3(0, 1, 0), UP = [0, 1, 0], SEAT = BOARD_TOP;
/// The end of a wire that is not plugged in: `@`, its kind of plug, where its mouth is (0.1 mm) and which way it points.
export const isLoose = ref => ref[0] === '@';
const lying = e => `@${[e.fit, ...[...e.pos].map(v => Math.round(v * 10)), ...[...e.dir].map(v => Math.round(v * 1000))].join()}`;
export const split = ref => { const i = ref.indexOf('.'); return [ref.slice(0, i), ref.slice(i + 1)]; };
/// Holes of the breadboard that are one piece of metal.
export const strip = hole => { const [, row, col] = hole.match(/^(.*?)\.?(\d+)$/); return 'abcde'.includes(row) ? `L${col}` : 'fghij'.includes(row) ? `R${col}` : row; };

// Detented dials use a numeric position on the bench and a named setting in the project.
const dialPosition = (p, g) => {
  const v = propsOf(p.spec)[g.prop];
  return g.options ? g.options.indexOf(v) : v;
};

export class Bench3D {
  constructor(canvas, on) {
    this.on = on; this.scene = { parts: [], wires: [] }; this.parts = new Map(); this.cables = []; this.state = {}; this.seen = {}; 
    const s = this.stage = new Stage(canvas); this.renderer = s.renderer; this.camera = s.camera; this.controls = s.controls; this.world = s.world;
    this.ray = new THREE.Raycaster(); this.floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this.marker = new THREE.Mesh(new THREE.TorusGeometry(1.7, 0.28, 10, 36), new THREE.MeshBasicMaterial({ color: '#16191b', depthTest: false, transparent: true })); this.marker.visible = false; this.marker.renderOrder = 5;
    this.halo = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: '#16191b', transparent: true, opacity: 0.9, depthWrite: false })); this.halo.visible = false; this.marker.userData.overlay = this.halo.userData.overlay = true; this.world.add(this.marker, this.halo);
    canvas.addEventListener('pointerdown', e => this.down(e)); canvas.addEventListener('pointermove', e => this.move(e)); canvas.addEventListener('pointerup', e => this.up(e)); canvas.addEventListener('pointercancel', e => this.up(e));
    this.phys = new Physics(MAT_W, MAT_D, { directPlacement: true }); this.sent = ''; this.unsent = false; this.sensed = new Map(); this.sensing = 0;
    canvas.addEventListener('dblclick', e => { const h = this.hit(e); if (h?.part && !h.pin && (!h.control || tiltOf(quatOf(this.parts.get(h.part).group.quaternion)) > LEVEL)) this.upright(h.part); });
    canvas.addEventListener('wheel', e => {
      const d = this.drag;
      if (d?.type === 'part' && d.moved) { e.preventDefault(); d.wheel = Math.max(-200, Math.min(150, d.wheel - e.deltaY * 0.1)); this.aim(d); return; }
      const h = !d && this.hit(e);
      if (h?.grip?.kind === 'dial') { e.preventDefault(); e.stopPropagation(); this.dial(h.part, h.grip, dialPosition(this.parts.get(h.part), h.grip) - Math.sign(e.deltaY) * h.grip.step * (e.shiftKey && !h.grip.options ? 0.1 : 1), e); return; }
      if (h?.control?.kind === 'spin') {
        e.preventDefault(); e.stopPropagation();
        const p = this.parts.get(h.part), pulses = p.spec.props?.pulses ?? KINDS[p.spec.kind]?.params?.pulses?.default ?? 20, step = 360 / pulses;
        const base = this.state[h.part]?.angle ?? p.spinAngle ?? 0, next = Math.round(base / step) * step + (e.deltaY < 0 ? step : -step);
        p.spinAngle = next; this.on.touch(h.part, [next, 0]); this.on.hover({ x: e.clientX, y: e.clientY, text: `${next.toFixed(0)}°` }); this.sensing = 2; this.redraw();
      }
    }, { passive: false, capture: true });
    canvas.addEventListener('pointerleave', () => { this.on.hover(null); this.marker.visible = !!this.wireFrom; this.redraw(); });
    this.controls.addEventListener('change', () => { this.motionUntil = performance.now() + 200; this.redraw(); }); this.controls.addEventListener('start', () => cancelAnimationFrame(this.gliding)); this.redraw(5);
    let then = performance.now();
    this.renderer.setAnimationLoop(now => {
      const ms = now - then; then = now; this.controls.update();
      this.simulate(ms);
      for (const p of this.parts.values()) if (p.frame && this.state[p.spec.id]?.rpm) { p.frame(); this.sensing = 2; this.redraw(); } else if (p.sound && this.state[p.spec.id]?.hz) { p.update(this.state[p.spec.id]); this.redraw(); }
      this.sense(now);
      if (this.stage.stale) { this.redraw(this.stage.stale); this.stage.stale = 0; }
      // many frames in a row are drawn fast where that is needed, and the last one again in full
      // A slow frame must not break a gesture. Firmware can also request
      // continuous redraws, so return to full detail when the hand stops.
      const requested = this.due > 0;
      const interactive = requested && (now < this.motionUntil || !!this.phys.hand?.done);
      if (requested || (!this.stage.sharp && now - this.drawnAt > 130)) {
        this.due = Math.max(0, (this.due || 0) - 1);
        this.stage.draw(ms, interactive);
        this.drawnAt = now; this.on.drawn?.();
      }
    });
  }
  /// Asks for `n` more frames. Nothing is drawn while nothing changes, which leaves the graphics card alone.
  redraw(n = 2) { this.due = Math.max(this.due || 0, n); }

  // Release geometries, materials, and textures owned by retired groups once
  // they are detached from `this.world` and any replacement is attached.
  disposeRetired(groups) {
    if (!groups.length) return;
    const geoms = new Set(), mats = new Set(), texs = new Set();
    const noteTex = t => { if (t?.isTexture) texs.add(t); };
    const eachTex = (m, fn) => {
      for (const v of Object.values(m)) if (v?.isTexture) fn(v);
      if (m.uniforms) for (const u of Object.values(m.uniforms)) if (u?.value?.isTexture) fn(u.value);
    };
    const noteMat = m => {
      if (!m || mats.has(m)) return;
      mats.add(m);
      eachTex(m, noteTex);
    };
    noteTex(this.world.environment);
    noteTex(this.world.background);
    noteTex(this.stage.surroundings?.texture);
    this.world.traverse(o => {
      if (o.geometry) geoms.add(o.geometry);
      for (const m of [o.material, o.customDepthMaterial, o.customDistanceMaterial].flat()) noteMat(m);
    });
    const dropGeoms = new Set(), dropMats = new Set(), dropTexs = new Set();
    for (const group of groups) {
      group.traverse(o => {
        if (o.isInstancedMesh) o.dispose();
        if (o.geometry && !geoms.has(o.geometry) && !o.geometry.userData?.shared) dropGeoms.add(o.geometry);
        for (const m of [o.material, o.customDepthMaterial, o.customDistanceMaterial].flat()) {
          if (!m || mats.has(m) || m.userData?.shared) continue;
          dropMats.add(m);
          eachTex(m, t => { if (!texs.has(t) && !t.userData?.shared) dropTexs.add(t); });
        }
      });
    }
    for (const t of dropTexs) t.dispose();
    for (const m of dropMats) m.dispose();
    for (const g of dropGeoms) g.dispose();
  }
  retire(p) {
    this.world.remove(p.group);
    this.disposeRetired([p.group]);
  }

  setScene(scene) {
    const oldGroups = [...this.parts.values()].map(p => { this.world.remove(p.group); return p.group; });
    this.parts.clear(); this.phys.clear(); this.drag = null; this.turnGoal = null; this.pendingMove = false; this.controls.enabled = true; this.sensed.clear(); for (const c of this.cables) this.drop(c); this.cables = []; this.state = {}; this.seen = {};
    this.scene = { parts: scene.parts || [], wires: scene.wires || [] }; this.select(null); this.stopWire();
    // boards first, so that what is plugged into them has something to go into
    for (const s of [...this.scene.parts].sort((a, b) => (b.kind === 'breadboard') - (a.kind === 'breadboard'))) this.load(s);
    this.disposeRetired(oldGroups);
    for (const p of this.parts.values()) if (p.plugged) this.seatWires(p);
    this.phys.run(1.2); for (const p of this.parts.values()) if (!p.plugged) this.sync(p, true); this.updateBounds(); this.rewire(); this.redraw(4); this.sent = this.signature(); this.unsent = false; this.sensing = 2;
  }
  /// Goes to another state of this scene, for undo and redo. What is the same in both is left alone.
  travel(scene) {
    const chosen = this.selected, near = (a = 0, b = 0) => Math.abs(a - b) < 0.05, close = (a = 0, b = 0) => Math.abs(a - b) < 0.01, was = new Map(this.scene.parts.map(s => [s.id, s])), wires = new Map(this.scene.wires.map(w => [`${w.a} ${w.b} ${w.color} ${w.bend}`, w])); this.select(null); this.stopWire(); this.drag = null; this.controls.enabled = true;
    const handId = this.phys.hand?.id;
    if (this.phys.hand) { this.phys.hand.done = null; this.phys.release(); }
    this.turnGoal = null; this.pendingMove = false;
    const goneGroups = [], gone = p => { this.world.remove(p.group); goneGroups.push(p.group); this.parts.delete(p.spec.id); delete this.seen[p.spec.id]; delete this.state[p.spec.id]; this.sensed.delete(p.spec.id); this.phys.dropMover(`${p.spec.id}:moves`); this.phys.remove(p.spec.id); }, model = (a, b) => a.kind === b.kind && JSON.stringify(a.props || {}) === JSON.stringify(b.props || {}) && a.pose.in === b.pose.in;
    const place = (a, b) => near(a.x, b.x) && near(a.y, b.y) && near(a.z, b.z) && close(a.r, b.r) && (a.q || b.q ? [0, 1, 2, 3].every(k => close(a.q?.[k], b.q?.[k])) : true);
    this.scene = { parts: scene.parts.map(s => { const o = was.get(s.id); if (!o || !model(o, s)) return s; if (s.name) o.name = s.name; else delete o.name; if (s.schematic !== undefined) o.schematic = structuredClone(s.schematic); else delete o.schematic; if (!place(o.pose, s.pose) || s.id === handId) { o.pose = s.pose; o.moved = true; } return o; }), wires: scene.wires.map(w => wires.get(`${w.a} ${w.b} ${w.color} ${w.bend}`) || w) };
    const keep = new Set(this.scene.parts); for (const p of [...this.parts.values()]) if (!keep.has(p.spec)) gone(p);
    for (const s of [...this.scene.parts].sort((a, b) => (b.kind === 'breadboard') - (a.kind === 'breadboard'))) { const p = this.parts.get(s.id), moved = s.moved; delete s.moved; if (!p) this.load(s); else if (moved || !this.phys.has(s.id)) this.place(p); }
    this.disposeRetired(goneGroups);
    this.updateBounds(); if (this.parts.has(chosen)) this.select(chosen); this.changed();
  }
  /// Builds a saved part, plugged in if that is how it was saved. Older projects say so only by `y`.
  load(spec) {
    const saved = { ...spec.pose }, boards = [...this.parts.values()].filter(p => p.board);
    if (saved.in && this.parts.get(saved.in)?.board) return this.build(spec, saved.in);
    if (saved.y > 0 && !saved.q) for (const b of boards) { const p = this.build(spec, b.spec.id); if (p.legs && (p.legPins || p.pins).every(pin => { const l = b.group.worldToLocal(p.group.localToWorld(new THREE.Vector3(...pin.at))), h = nearestHole(l.x, l.z); return h && h.d < 1; })) return p; Object.assign(spec.pose, saved); }
    return this.build(spec, null);
  }
  /// Moves the camera so that every part is in view, in `ms`.
  fit(ms = 0) {
    const box = new THREE.Box3();
    for (const p of this.parts.values()) box.expandByObject(p.group);
    for (const cable of this.cables) box.expandByObject(cable.group);
    if (box.isEmpty()) box.set(new THREE.Vector3(-190, 0, -110), new THREE.Vector3(190, 0, 130));
    const mid = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3()), el = this.renderer.domElement, { left, right, top, bottom } = this.stage.inset;
    const w = Math.max(200, el.clientWidth - left - right), h = Math.max(160, el.clientHeight - top - bottom), half = Math.tan(this.camera.fov * Math.PI / 360) * h / el.clientHeight;
    const d = Math.max(230, 1.08 * Math.max(size.x / 2 / (half * w / h), size.z / 2 / half * 0.9) + size.z / 2);
    const target = this.controls.target, eye = this.camera.position, from = [target.clone(), eye.clone()], to = [new THREE.Vector3(mid.x, 0, mid.z + 4), new THREE.Vector3(mid.x, d * 0.82, mid.z + d * 0.6)], start = performance.now(); cancelAnimationFrame(this.gliding);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) ms = 0;
    const step = () => { const t = ms ? Math.min(1, (performance.now() - start) / ms) : 1, k = 1 - (1 - t) ** 4; target.lerpVectors(from[0], to[0], k); eye.lerpVectors(from[1], to[1], k); this.redraw(); if (t < 1) this.gliding = requestAnimationFrame(step); }; step();
  }

  /// Says how much of each edge panels cover, and moves the picture into what is left.
  setInset(inset, ms = 260) {
    const from = { ...this.stage.inset }, to = { ...from, ...inset }, start = performance.now(), ease = t => 1 - (1 - t) ** 4; cancelAnimationFrame(this.insetting);
    const step = () => { const t = ms ? Math.min(1, (performance.now() - start) / ms) : 1; for (const k in to) this.stage.inset[k] = from[k] + (to[k] - from[k]) * ease(t); this.stage.size(); this.motionUntil = performance.now() + 200; this.redraw(); if (t < 1) this.insetting = requestAnimationFrame(step); }; step();
  }
  /// The color of what the panels draw over the bench: its outline and the ring round a pin.
  setInk(color) { this.ink = color; this.halo.material.color.set(color); this.marker.material.color.set(color); this.redraw(); }
  /// Where a place in the scene is on the page, or null behind the camera.
  toScreen(v, r = this.renderer.domElement.getBoundingClientRect()) { const p = v.clone().project(this.camera); return p.z < -1 || p.z > 1 ? null : { x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height }; }
  /// Where a pin is on the page.
  pinOnScreen(ref) { const e = this.end(ref); return e && this.toScreen(e.pos); }
  /// The box round a part on the page.
  partOnScreen(id) {
    const p = this.parts.get(id); if (!p) return null; const b = new THREE.Box3().setFromObject(p.group), out = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
    for (let i = 0; i < 8; i++) { const s = this.toScreen(new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z)); if (!s) return null; out.left = Math.min(out.left, s.x); out.right = Math.max(out.right, s.x); out.top = Math.min(out.top, s.y); out.bottom = Math.max(out.bottom, s.y); }
    return out;
  }
  /// The color of the signal on a pin or hole: that of the first wire that reaches it, also through a
  /// breadboard. Null if nothing does.
  colorOf(ref) {
    const key = r => { const [id, n] = split(r); return this.parts.get(id)?.board ? `${id}.${strip(n)}` : r; }, seen = new Set(), queue = [key(ref)], joins = [...this.scene.wires.map(w => [key(w.a), key(w.b), w.color]), ...this.plugs().map(p => [key(p.a), key(p.b), null])];
    while (queue.length) { const at = queue.shift(); if (seen.has(at)) continue; seen.add(at); for (const [a, b, color] of joins) if (a === at || b === at) { if (color) return color; queue.push(a === at ? b : a); } }
    return null;
  }
  /// Lets the wires of one color burn and the others step back, or all of them alike again.
  trace(refs) {
    const on = refs && new Set(refs); for (const c of this.cables) { c.material.emissive.set(c.wire.color); c.material.emissiveIntensity = on?.has(c.wire) ? 0.7 : on ? 0 : 0.5 * (c.glow ?? 0); }
    this.redraw();
  }
  /// Makes wires burn as bright as the signal on them, 0 to 1.
  glow(wires, k) {
    if (!wires) return; for (const c of this.cables) if (wires.has(c.wire) && Math.abs((c.glow ?? 0) - k) > 0.03) { c.glow = k; if (this.selectedWire !== c.index) { c.material.emissive.set(c.wire.color); c.material.emissiveIntensity = 0.5 * k; } this.redraw(); }
  }
  /// Every wire that is one piece of metal with a pin.
  wiresOf(ref) {
    const key = r => { const [id, n] = split(r); return this.parts.get(id)?.board ? `${id}.${strip(n)}` : r; }, seen = new Set(), queue = [key(ref)], out = new Set(), plugs = this.plugs();
    while (queue.length) { const at = queue.shift(); if (seen.has(at)) continue; seen.add(at); for (const w of this.scene.wires) { const a = key(w.a), b = key(w.b); if (a === at || b === at) { out.add(w); queue.push(a, b); } } for (const p of plugs) { const a = key(p.a), b = key(p.b); if (a === at || b === at) queue.push(a, b); } }
    return out;
  }
  /// Puts a new part into the hand that is dragging it off the shelf.
  spawn(kind, e) {
    const spec = this.add(kind), p = this.parts.get(spec.id), el = this.renderer.domElement; this.pointRay(e); const at = this.onPlane(0) || new THREE.Vector3(), s = p.spec.pose, b = new THREE.Box3().setFromObject(p.group), mid = b.getCenter(new THREE.Vector3());
    s.x += at.x - mid.x; s.z += at.z - mid.z; this.place(p); this.pressed = [-99, -99]; this.controls.enabled = false; this.drag = { type: 'part', p, y: 0, at: { x: at.x, z: at.z } }; el.setPointerCapture(e.pointerId); this.move(e); return spec;
  }

  /// (Re)builds a part's model and its body. `plug` is the breadboard it is pushed into, or null.
  /// `held`: only draw it as pushed in, while the hand still has it over the holes.
  build(spec, plug = this.parts.get(spec.id)?.plugged ?? null, held = false) {
    spec.props ||= {}; spec.pose ||= { x: 0, z: 0, r: 0 };
    const old = this.parts.get(spec.id);
    // a model draws its legs for the breadboard when its own `pose.y` is above the bench
    const group = new THREE.Group(), view = { ...spec, pose: { x: 0, z: 0, r: 0, y: plug ? BOARD_TOP : 0 } }, v = make(spec.kind, group, view), part = { spec, group, targets: [], plugged: null, ...v }, target = (o, data) => { o.visible = false; o.userData = { ...o.userData, part: spec.id, ...data }; part.targets.push(o); };
    part.plugged = v.legs && !held ? plug : null; part.downward = !!(v.legs && plug);
    for (const m of v.control?.meshes || (v.control ? [v.control.mesh] : [])) target(m, { control: true });
    (v.controls || []).forEach((c, i) => target(c.mesh, { grip: i }));
    for (const p of v.pins) { p.dir ||= UP; const len = p.probe ?? 1.6, m = new THREE.Mesh(new THREE.CapsuleGeometry(1.25, Math.max(0, len - 1.25), 3, 8)); m.position.set(...p.at).addScaledVector(new THREE.Vector3(...p.dir), len / 2); m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...p.dir)); target(m, { pin: `${spec.id}.${p.name}`, label: p.label }); (p.frame || (v.control?.kind === 'tilt' ? v.control.mesh.parent : group)).add(m); }
    for (const [w, h, d, x, y, z] of v.hull || []) { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d)); m.position.set(x, y, z); target(m, {}); group.add(m); }
    this.parts.set(spec.id, part); this.world.add(group); if (old) this.retire(old); if (this.state[spec.id]) v.update(this.state[spec.id]); this.place(part);
    // the breadboard was rebuilt: whatever was in it goes back in
    if (part.board) for (const o of this.parts.values()) if (o.plugged === spec.id) this.place(o);
    this.stage.prepare(group); this.redraw(); return part;
  }
  /// Puts a part where its saved pose says.
  place(p) {
    const s = p.spec.pose, id = p.spec.id, quat = s.q || yawQ(s.r || 0), board = p.plugged && this.phys.has(p.plugged) ? p.plugged : null;
    this.phys.add(id, { hull: p.hull || [], upright: KINDS[p.spec.kind].group === 'Boards', grams: grams[p.spec.kind] ?? 5, feet: p.downward ? [] : FEET[p.spec.kind], pos: [s.x, s.y || 0, s.z], quat, carrier: board });
    this.sync(p); this.movers(p, true); this.redraw();
  }
  /// Copies a part's body into its model, its saved pose and the boxes the wires rest on.
  sync(p, batch = false) {
    const id = p.spec.id, { pos, quat } = this.phys.pose(id), s = p.spec.pose, level = tiltOf(quat) < LEVEL;
    p.group.position.set(...pos); p.group.quaternion.set(...quat); p.group.updateMatrixWorld(true);
    // a hair of settling does not rewrite a saved place
    if (!(Math.abs(pos[0] - s.x) < 0.1)) s.x = round(pos[0]); if (!(Math.abs(pos[2] - s.z) < 0.1)) s.z = round(pos[2]);
    const r = headingOf(quat); if (!(Math.abs(Math.atan2(Math.sin(r - s.r), Math.cos(r - s.r))) < 0.01)) s.r = Math.abs(r) < 1e-3 ? 0 : round(r);
    const y = Math.abs(pos[1]) < 0.3 ? 0 : round(pos[1]); if (y || 'y' in s) s.y = y;
    // `q` says it is not simply standing on the desk or in the holes
    if (!level || (y && !p.plugged)) s.q = level ? yawQ(s.r) : quat.map(v => Math.round(v * 1e5) / 1e5); else delete s.q;
    if (p.plugged) s.in = p.plugged; else delete s.in;
    p.solids = (p.hull || []).map(([w, h, d, x, y, z]) => {
      const at = add(pos, turn(quat, [x, y, z]));
      if (level) { const r = s.r, c = Math.cos(r), sn = Math.sin(r); return { x: at[0], z: at[2], w: w / 2 + 0.8, d: d / 2 + 0.8, top: at[1] + h / 2 + 0.8, bottom: at[1] - h / 2, c, s: sn }; }
      const e = [0, 1, 2].map(k => Math.abs(turn(quat, [w / 2, 0, 0])[k]) + Math.abs(turn(quat, [0, h / 2, 0])[k]) + Math.abs(turn(quat, [0, 0, d / 2])[k]));
      return { x: at[0], z: at[2], w: e[0] + 0.8, d: e[2] + 0.8, top: at[1] + e[1] + 0.8, bottom: at[1] - e[1], c: 1, s: 0 };
    });
    if (!batch) this.updateBounds();
  }
  // Wires and shadow cameras only need the final bounds once per physics step.
  updateBounds() {
    this.solids = [...this.parts.values()].flatMap(o => o.solids || []);
    const all = new THREE.Box3(), at = new THREE.Vector3(); for (const s of this.solids) { const r = Math.hypot(s.w, s.d) + 30; all.expandByPoint(at.set(s.x - r, 0, s.z - r)); all.expandByPoint(at.set(s.x + r, s.top + 20, s.z + r)); }
    this.partBounds = all;
  }
  /// The things on a part that move by themselves (a horn, a propeller, a sonar's target) are kept as
  /// kinematic bodies, so that they really push what is in the way.
  movers(p, fresh, ms = 16, updated = false) {
    const c = p.control, id = p.spec.id;
    if (p.mover === undefined) {
      let o = c?.kind === 'horn' ? c.object : c?.kind === 'slide' ? c.mesh.parent : c?.mover;
      if (!o && p.frame) p.group.traverse(k => { if (!o && k !== p.group && k.isGroup && k.userData.live) o = k; });
      p.mover = o ? { o, box: this.boxOf(o) } : null;
    }
    const m = p.mover; if (!m) return;
    if (c?.kind === 'slide') this.stand(p, fresh || updated);
    m.o.updateWorldMatrix(true, false); const at = new THREE.Vector3(), q = new THREE.Quaternion(); m.o.matrixWorld.decompose(at, q, new THREE.Vector3());
    const key = `${id}:moves`;
    if (fresh || !this.phys.movers.has(key)) this.phys.mover(key, id, [m.box], vec(at), quatOf(q), c?.kind === 'slide');
    else if (this.phys.move(key, vec(at), quatOf(q), ms)) this.sensing = 2;
  }
  /// The box round what can be seen of `o`, in its own frame.
  boxOf(o) {
    o.updateWorldMatrix(true, true); const back = o.matrixWorld.clone().invert(), all = new THREE.Box3(), one = new THREE.Box3();
    o.traverse(k => { if (!k.isMesh || !k.visible) return; k.geometry.computeBoundingBox(); all.union(one.copy(k.geometry.boundingBox).applyMatrix4(back.clone().multiply(k.matrixWorld))); });
    const size = all.getSize(new THREE.Vector3()), mid = all.getCenter(new THREE.Vector3()); return [size.x, size.y, size.z, mid.x, mid.y, mid.z];
  }
  /// A sonar's target is its own object standing on the desk, however the sensor itself lies.
  stand(p, readAhead = false) {
    const t = p.mover.o, { pos, quat } = this.phys.pose(p.spec.id);
    if (readAhead || t.userData.ahead === undefined) t.userData.ahead = t.position.z;
    const yaw = yawQ(headingOf(quat)), ahead = turn(yaw, [0, 0, t.userData.ahead]), floor = p.plugged && this.phys.has(p.plugged) ? this.phys.pose(p.plugged).pos[1] + BOARD_TOP : 0;
    const local = turn(qinv(quat), sub([pos[0] + ahead[0], floor, pos[2] + ahead[2]], pos));
    t.position.set(...local); t.quaternion.set(...qmul(qinv(quat), yaw));
  }
  add(kind) {
    let n = 1; const stem = kind === 'esp32' ? 'board' : kind; while (this.parts.has(stem + n)) n++;
    const spec = { id: stem + n, kind, props: { ...(KINDS[kind].props || {}) }, pose: { x: 0, z: 0, r: 0 } }, probe = this.build(spec, null), box = new THREE.Box3().setFromObject(probe.group), W = box.max.x - box.min.x + 8, D = box.max.z - box.min.z + 8, taken = [...this.parts.values()].filter(p => p !== probe).map(p => new THREE.Box3().setFromObject(p.group));
    // the free spot nearest to the middle of the view
    const t = this.controls.target, off = [(box.max.x + box.min.x) / 2, (box.max.z + box.min.z) / 2]; let best = null;
    for (let x = -MAT_W / 2 + W / 2; x <= MAT_W / 2 - W / 2; x += 8) for (let z = -MAT_D / 2 + D / 2; z <= MAT_D / 2 - D / 2; z += 8) { const d = Math.hypot(x - t.x, z - t.z); if (best && d >= best.d) continue; if (taken.every(b => x + W / 2 < b.min.x || x - W / 2 > b.max.x || z + D / 2 < b.min.z || z - D / 2 > b.max.z)) best = { x: x - off[0], z: z - off[1], d }; }
    spec.pose.x = best?.x ?? t.x; spec.pose.z = best?.z ?? t.z; this.place(probe); this.scene.parts.push(spec); this.select(spec.id); this.changed(); return spec;
  }
  remove(id) {
    this.scene.parts = this.scene.parts.filter(p => p.id !== id); this.scene.wires = this.scene.wires.filter(w => split(w.a)[0] !== id && split(w.b)[0] !== id);
    const p = this.parts.get(id); if (this.drag?.p?.spec.id === id) { this.drag = null; this.controls.enabled = true; }
    if (this.turnGoal?.id === id) this.turnGoal = null;
    if (this.wireFrom?.startsWith(`${id}.`)) this.stopWire();
    delete this.seen[id]; delete this.state[id]; this.sensed.delete(id);
    if (p) {
      const riders = [...this.parts.values()].filter(o => o.plugged === id);
      this.parts.delete(id); this.retire(p); this.phys.dropMover(`${id}:moves`); this.phys.remove(id);
      for (const o of riders) {
        o.spec.pose.y = 0;
        delete o.spec.pose.q;
        this.build(o.spec, null);
      }
      this.updateBounds();
      this.lowerUnsupported();
    }
    this.select(null); this.changed();
  }
  changed(settling = false) { this.pendingMove = false; this.rewire(); this.sent = this.signature(); this.unsent = false; this.sensed.clear(); this.sensing = 2; this.on.change({ parts: this.scene.parts, wires: this.scene.wires, plugs: this.plugs() }, settling); }
  /// What the scene would have to differ in for it to be worth telling anyone.
  signature() { return JSON.stringify([this.scene.parts.map(({ id, pose: p }) => [id, Math.round(p.x * 2), Math.round((p.y || 0) * 2), Math.round(p.z * 2), Math.round((p.r || 0) * 50), p.q?.map(v => Math.round(v * 50)), p.in]), this.plugs(), this.scene.wires.map(w => [w.a, w.b, w.bend])]); }

  /// Advances the physics and brings everything that moved up to date. At rest it does nothing.
  simulate(ms) {
    for (const p of this.parts.values()) if (p.mover) this.movers(p, false, ms);
    if (this.phys.busy()) {
      const turning = this.phys.hand?.done;
      const moving = new Set([...this.parts.keys()].filter(id => this.phys.awake(id)));
      if (this.phys.step(ms)) {
        // by id: the hand letting go of a part may have rebuilt it
        for (const id of this.parts.keys()) if (this.phys.awake(id)) moving.add(id);
        for (const id of moving) { const p = this.parts.get(id); if (!p) continue; this.sync(p, true); if (p.mover) this.movers(p, false, ms); }
        if (moving.size) this.updateBounds();
        if (moving.size || this.phys.hand) { this.unsent = true; this.sensing = 2; this.rewire(); if (this.selected) this.showHalo(this.parts.get(this.selected)); this.redraw(); }
      }
      // Record a completed rotation even when a wire is still settling.
      if (turning && !this.phys.hand && this.pendingMove) this.changed();
    } else if (this.unsent && !['part', 'plug', 'wire'].includes(this.drag?.type)) {
      // Passive settling (especially a restored loose plug) updates the saved
      // pose without creating an edit or throwing away the redo stack.
      const settling = !this.pendingMove; this.pendingMove = false;
      this.unsent = false; this.rewire(); if (this.signature() !== this.sent) this.changed(settling);
    }
  }

  /// Which legs sit in which breadboard holes.
  plugs() {
    const out = [];
    for (const p of this.parts.values()) { const b = p.plugged && this.parts.get(p.plugged); if (b) for (const pin of p.legPins || p.pins) { const l = b.group.worldToLocal(p.group.localToWorld(new THREE.Vector3(...pin.at))), h = nearestHole(l.x, l.z); if (h && h.d < 1) out.push({ a: `${p.spec.id}.${pin.name}`, b: `${b.spec.id}.${h.name}` }); } }
    return out;
  }
  /// Where a part at (x, z) facing `r` would go so that every leg finds a hole, turning it if it only fits
  /// that way. null if there is no such place.
  findFit(p, x, z, r, turnable = true) {
    if (!p.legs) return null;
    const used = p.singleRow && new Set(this.plugs().filter(w => split(w.a)[0] !== p.spec.id).map(w => w.b)
      .concat(this.scene.wires.flatMap(w => [w.a, w.b])));
    // the pins as they are when pushed in: the same spacing whatever the model looks like now
    for (const b of this.parts.values()) if (b.board && b !== p && tiltOf(quatOf(b.group.quaternion)) < LEVEL) for (const extra of turnable ? [0, 1, 3, 2] : [0]) {
      const a = r + extra * Math.PI / 2, c = Math.cos(a), s = Math.sin(a), spots = (p.legPins || p.pins).map(pin => [x + pin.at[0] * c + pin.at[2] * s, z - pin.at[0] * s + pin.at[2] * c]), local = spots.map(([u, v]) => { const l = b.group.worldToLocal(new THREE.Vector3(u, 0, v)); return [l.x, l.z]; });
      const first = nearestHole(...local[0]); if (!first || first.d > (p.singleRow ? 4.1 : 4)) continue; const dx = first.x - local[0][0], dz = first.z - local[0][1];
      // A strip across the gap or along a power rail would short the entire module.
      if (p.singleRow && (!/^[a-j]/.test(first.name) || local.some(([u, v]) => {
        const h = nearestHole(u + dx, v + dz);
        return !h || h.name[0] !== first.name[0] || used.has(b.spec.id + '.' + h.name);
      }))) continue;
      if (local.every(([u, v]) => { const h = nearestHole(u + dx, v + dz); return h && h.d < 0.75; })) { const to = b.group.localToWorld(new THREE.Vector3(first.x, 0, first.z)); return { x: x + to.x - spots[0][0], z: z + to.z - spots[0][1], y: b.group.position.y + BOARD_TOP, r: a, board: b.spec.id }; }
    }
    return null;
  }
  /// Pushes a part into the holes found by `findFit`.
  plug(p, fit) {
    const s = p.spec.pose; delete s.q; Object.assign(s, { x: fit.x, y: fit.y, z: fit.z, r: fit.r });
    const out = this.build(p.spec, fit.board);
    this.seatWires(out); this.rewire(); return out;
  }
  seatWires(out) {
    if (out.singleRow) for (const w of this.scene.wires) for (const end of ['a','b']) {
      if (split(w[end])[0] === out.spec.id) w[end] = this.free(w[end]);
    }
  }
  /// Pushes a part's legs into the breadboard under it when every leg finds a hole. Returns the part,
  /// rebuilt if its legs changed shape.
  seat(p, turnable = true) {
    const s = p.spec.pose, fit = this.findFit(p, s.x, s.z, s.r || 0, turnable);
    if (fit) return this.plug(p, fit); if (!p.plugged) return p;
    delete s.q; const out = this.build(p.spec, null); this.phys.stirPart(p.spec.id); this.unsent = true; return out;
  }
  pinOf(ref) { const [id, name] = split(ref), p = this.parts.get(id); return p && !p.board ? { p, pin: p.pins.find(q => q.name === name) } : { p }; }
  /// Where a wire end goes: its place, its direction and the kind of connector it needs. `k` earlier wires share the pin.
  end(ref, k = 0) {
    if (isLoose(ref)) { const [fit, x, y, z, u, v, w] = ref.slice(1).split(','), dir = new THREE.Vector3(+u, +v, +w); return { pos: new THREE.Vector3(+x, +y, +z).divideScalar(10), dir: dir.lengthSq() ? dir.normalize() : new THREE.Vector3(1, 0, 0), fit, on: null }; }
    const [id, name] = split(ref), p = this.parts.get(id); if (!p) return null; let at, dir = UP, fit = 'hole', frame = p.group;
    if (p.board) { const h = holeAt(name); if (!h) return null; at = [h[0], BOARD_TOP, h[1]]; } else { const pin = p.pins.find(q => q.name === name); if (!pin) return null; ({ at, dir, fit } = pin); frame = pin.frame || (p.control?.kind === 'tilt' ? p.control.mesh.parent : p.group); }
    frame.updateWorldMatrix(true, false);
    // A clip leaves from the side of a bare leg, clear of the component body.
    if (fit === 'leg' && !p.downward && dir === UP) {
      dir = [0, 0.16, at[2] < 0 ? -1 : 1];
    }
    const d = new THREE.Vector3(...dir).normalize().applyQuaternion(frame.getWorldQuaternion(new THREE.Quaternion())); return { pos: frame.localToWorld(new THREE.Vector3(...at)).addScaledVector(d, k * 14.5), dir: d, fit, on: id };
  }
  /// Brings the wires in line with the scene. While the hand carries a part, its wires pay out and in.
  rewire() {
    const used = new Map(), slot = ref => { const k = used.get(ref) || 0; used.set(ref, k + 1); return k; }, old = new Map(this.cables.map(c => [c.wire, c]));
    const at = (w, i) => {
      const ref = i ? w.b : w.a;
      return this.end(ref, slot(ref));
    };
    const wires = this.scene.wires.map((w, i) => ({ w, i, a: at(w, 0), b: at(w, 1) })).filter(e => e.a && e.b);
    this.cables = wires.map(({ w, i, a, b }) => {
      let c = old.get(w);
      old.delete(w);
      if (!c) {
        c = new Cable(w.color, i);
        c.wire = w;
        if (Array.isArray(w.bend) && w.bend.length === 2 && w.bend.every(Number.isFinite)) {
          c.bend = new THREE.Vector3(w.bend[0], 0, w.bend[1]).clampLength(0, 180);
        }
        this.world.add(c.group);
      }
      if (c.index !== i) { c.index = i; c.group.traverse(o => { o.userData.wire = i; }); }
      const same = (was, now) => was && was.on === now.on && was.fit === now.fit &&
        was.pos.distanceToSquared(now.pos) < 1e-8 && was.dir.distanceToSquared(now.dir) < 1e-8;
      if (c.solids !== this.solids || !same(c.a, a) || !same(c.b, b)) c.set(a, b, this.solids);
      return c;
    });
    for (const c of old.values()) this.drop(c);
    this.updateShadows();
    this.redraw();
  }
  updateShadows() {
    const bounds = this.partBounds?.clone() ?? new THREE.Box3();
    for (const cable of this.cables) bounds.union(cable.geometry.boundingBox);
    if (!bounds.isEmpty()) this.stage.reach(bounds);
  }
  tug(d, e) {
    const c = d.c, far = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    if (!d.held && far < 4) return;
    if (d.type === 'wire') {
      this.pointRay(e);
      const at = this.onPlane(d.start.y);
      if (!at) return;
      d.held = true;
      c.bend = at.sub(d.start).add(d.bend).clampLength(0, 180);
      c.draw();
      this.redraw();
      return;
    }
    const over = this.hit(e), key = d.i ? 'b' : 'a';
    if (!d.held && c[key].on) {
      if (far < 18 && (!over?.pin || over.pin === c.wire[key])) return;
      c.wire[key] = lying(c[key]);
      this.changed();
      d.detached = true;
    }
    d.held = true;
    const pin = over?.pin && this.end(over.pin);
    d.over = pin ? over.pin : null;
    this.marker.visible = !!pin;
    if (pin) {
      this.marker.position.copy(pin.pos).addScaledVector(pin.dir, 0.3);
      this.marker.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), pin.dir);
    }
    const end = c[key];
    const height = end.fit === 'post' ? 3.5 : 1.9;
    const at = this.onPlane(height);
    if (!at) return;
    at.x = THREE.MathUtils.clamp(at.x, -MAT_W / 2 + 24, MAT_W / 2 - 24);
    at.z = THREE.MathUtils.clamp(at.z, -MAT_D / 2 + 24, MAT_D / 2 - 24);
    const other = d.i ? c.a : c.b;
    const dir = other.out.clone().sub(at).setY(0);
    if (dir.lengthSq() < 1) dir.set(1, 0, 0);
    d.loose = { pos: at, dir: dir.normalize(), fit: end.fit, on: null };
    end.pos.copy(pin ? pin.pos : at);
    end.dir.copy(pin ? pin.dir : dir);
    c.draw();
    this.redraw();
    this.on.hover({ x: e.clientX, y: e.clientY, text: pin ? `Let go to plug into ${over.label}` : 'Let go to leave it here' });
  }
  drop(c) { this.world.remove(c.group); c.dispose(); }

  /// Snap by screen distance so a terminal remains easy to reach when zoomed out.
  snapPin(e, wiring, rect) {
    const x = e.clientX, y = e.clientY;
    const flag = wiring && document.elementFromPoint(x, y)?.closest('[data-pin-ref]');
    if (wiring && flag && this.end(flag.dataset.pinRef)) return { pin: flag.dataset.pinRef, label: flag.getAttribute('aria-label') || flag.textContent.trim() };
    let best = null, distance = wiring ? 14 : 8;
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    let frame;
    for (const p of this.parts.values()) for (const pin of p.pins || []) {
      if (!wiring && !pin.socketLength) continue;
      const owner = pin.frame || (p.control?.kind === 'tilt' ? p.control.mesh.parent : p.group);
      if (frame !== owner) { frame = owner; frame.updateWorldMatrix(true, false); }
      pos.set(...pin.at).applyMatrix4(frame.matrixWorld);
      const at = this.toScreen(pos, rect);
      if (!at) continue;
      let dx = x - at.x, dy = y - at.y;
      if (pin.socketLength) {
        const back = this.toScreen(pos.addScaledVector(dir.set(...pin.dir).transformDirection(frame.matrixWorld), -pin.socketLength), rect);
        if (back) {
          const sx = back.x - at.x, sy = back.y - at.y;
          const t = Math.max(0, Math.min(1, (dx * sx + dy * sy) / (sx * sx + sy * sy || 1)));
          dx -= t * sx; dy -= t * sy;
        }
      }
      const d = Math.hypot(dx, dy);
      if (d >= distance) continue;
      distance = d; best = { pin: `${p.spec.id}.${pin.name}`, label: pin.label, part: p.spec.id };
    }
    return best;
  }

  pointRay(e) {
    const r = this.renderer.domElement.getBoundingClientRect(); this.ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), this.camera);
    return r;
  }

  hit(e) {
    const rect = this.pointRay(e);
    const wiring = !!(this.wireFrom || this.drag?.type === 'plug');
    const snap = this.snapPin(e, wiring, rect);
    if (wiring && snap) return snap;
    const hits = this.ray.intersectObjects([...this.parts.values()].flatMap(p => p.targets), false).concat(this.ray.intersectObjects(this.cables.filter(c => c !== this.drag?.c).map(c => c.group), true)).sort((a, b) => a.distance - b.distance); if (!hits.length) return snap;
    // a plug is a thing to pull on, or, with a wire in the hand, the pin it sits on
    const top = hits[0].object.userData, ref = top.end !== undefined && this.scene.wires[top.wire]?.[top.end ? 'b' : 'a']; if (ref) { const [id, name] = split(ref), seated = isLoose(ref) ? {} : { pin: ref, part: id, label: this.pinOf(ref).pin?.label ?? `hole ${name}` }; if (!this.wireFrom && !this.drag?.c) return { wire: top.wire, end: top.end, ...seated }; if (seated.pin) return seated; }
    // Projected cable arches can obscure a connector in overhead views.
    if (!this.wireFrom && !this.drag?.c && top.wire !== undefined && top.end === undefined && !top.part) {
      const plugHit = hits.find(h => h.object.userData.end !== undefined && (h.object.userData.wire === top.wire || h.distance < hits[0].distance + 45));
      if (plugHit) {
        const pu = plugHit.object.userData, pref = this.scene.wires[pu.wire]?.[pu.end ? 'b' : 'a'];
        if (pref) { const [id, name] = split(pref), seated = isLoose(pref) ? {} : { pin: pref, part: id, label: this.pinOf(pref).pin?.label ?? `hole ${name}` }; return { wire: pu.wire, end: pu.end, ...seated }; }
      }
    }
    if (snap) return snap;
    const near = hits[0].distance, pin = hits.find(h => h.object.userData.pin && h.distance < near + 6); if (pin) {
      // pins stand closer together than their targets are wide: take the one the pointer is nearest to
      const off = h => { const s = this.pinOnScreen(h.object.userData.pin); return s ? Math.hypot(s.x - e.clientX, s.y - e.clientY) : Infinity; }, { pin: ref, label, part } = hits.filter(h => h.object.userData.pin && h.distance < near + 6).reduce((a, b) => (off(b) < off(a) ? b : a), pin).object.userData; return { pin: ref, label, part };
    }
    const u = hits[0].object.userData; if (u.wire !== undefined && !u.part) { const under = (this.wireFrom || this.drag?.type === 'plug') && hits.find(h => h.object.userData.part); if (!under) return { wire: u.wire, point: hits[0].point }; }
    const h0 = u.part ? hits[0] : hits.find(h => h.object.userData.part), p = this.parts.get(h0.object.userData.part), hold = hits.find(h => h.object.userData.control && h.object.userData.part === p.spec.id);
    if (p.board) { const l = p.group.worldToLocal(h0.point.clone()), h = l.y > BOARD_TOP - 1 && nearestHole(l.x, l.z); if (h && h.d < 1.15) return { pin: `${p.spec.id}.${h.name}`, label: `hole ${h.name}`, part: p.spec.id }; }
    // a small button or knob counts when it is what the pointer is really on, not when it is behind the case
    const g = !this.wireFrom && hits.find(h => h.object.userData.grip !== undefined && h.object.userData.part === p.spec.id && h.distance < h0.distance + 4); if (g) return { part: p.spec.id, grip: p.controls[g.object.userData.grip], point: h0.point };
    return { part: p.spec.id, control: hold && !this.wireFrom ? p.control : null, key: hold?.object.userData.key, point: h0.point };
  }
  onPlane(y) { const v = new THREE.Vector3(); this.floor.constant = -y; return this.ray.ray.intersectPlane(this.floor, v); }

  down(e) {
    if (e.button) return; const h = this.hit(e), el = this.renderer.domElement; this.pressed = [e.clientX, e.clientY];
    const c = h?.wire !== undefined && this.cables.find(c => c.index === h.wire);
    if (c && !this.wireFrom) { this.controls.enabled = false; this.select(null, h.wire); this.drag = h.end !== undefined ? { type: 'plug', c, i: h.end, x: e.clientX, y: e.clientY } : { type: 'wire', c, start: h.point.clone(), bend: c.bend?.clone() || new THREE.Vector3(), x: e.clientX, y: e.clientY }; el.setPointerCapture(e.pointerId); return; }
    if (h?.pin) { this.controls.enabled = false; this.drag = { type: 'pin', x: e.clientX, y: e.clientY }; el.setPointerCapture(e.pointerId); if (!this.wireFrom) this.wireFrom = h.pin; else { if (h.pin !== this.wireFrom) this.connect(this.wireFrom, h.pin); this.stopWire(); } return; }
    if (h?.grip) {
      const g = h.grip, p = this.parts.get(h.part); this.controls.enabled = false; this.select(h.part); this.drag = { type: 'grip', p, g, x: e.clientX, y: e.clientY, v: dialPosition(p, g) }; el.setPointerCapture(e.pointerId);
      if (g.kind === 'push') { g.show(true); this.on.touch(h.part, { [g.name]: true }); } else if (g.kind === 'switch') { p.spec.props[g.prop] = !this.drag.v; g.show(!this.drag.v); this.changed(); this.on.turned(p.spec); }
      this.on.hover({ x: e.clientX, y: e.clientY, text: this.gripText(p, g, true) }); this.redraw(); return;
    }
    if (h?.control) {
      const p = this.parts.get(h.part), s = this.state[h.part] || {}, type = h.control.kind; this.sensing = 2; this.controls.enabled = false; this.select(h.part);
      const angle = s.angle ?? p.spinAngle ?? 0; this.drag = { type, p, x: e.clientX, y: e.clientY, v: s.value ?? 0.5, tilt: s.tilt || [0, 0], angle, prev: null }; el.setPointerCapture(e.pointerId);
      if (type === 'press') this.on.touch(h.part, 1); else if (type === 'toggle') this.on.touch(h.part, s.value > 0.5 ? 0 : 1); else if (type === 'key') this.on.touch(h.part, h.key); else if (type === 'spin') { this.drag.prev = this.spinAngle(p, e); this.on.touch(h.part, [angle, 1]); } else this.move(e); return;
    }
    if (h?.part) { const p = this.parts.get(h.part), at = this.onPlane(h.point.y); this.controls.enabled = false; this.select(h.part); this.drag = { type: 'part', p, y: h.point.y, at: { x: at.x, z: at.z } }; el.setPointerCapture(e.pointerId); return; }
    this.select(null, h?.wire);
  }
  move(e) {
    if (this.drag || this.wireFrom) this.motionUntil = performance.now() + 220;
    const d = this.drag, el = this.renderer.domElement, say = text => this.on.hover({ x: e.clientX, y: e.clientY, text });
    if (d?.c) { this.tug(d, e); return; }
    if (d?.type === 'pin' && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) d.dragged = true;
    if (d?.type === 'grip') { if (d.g.kind === 'dial') this.dial(d.p.spec.id, d.g, d.v + (e.clientX - d.x + d.y - e.clientY) / 260 * (d.g.max - d.g.min) * (e.shiftKey ? 0.1 : 1), e); return; }
    if (d && d.type !== 'pin') {
      this.pointRay(e); const id = d.p.spec.id, clamp = v => Math.min(1, Math.max(0, v)), clip = v => Math.max(-1, Math.min(1, v));
      if (d.type === 'horn') { const c = d.p.control.object.getWorldPosition(new THREE.Vector3()), up = new THREE.Vector3(0, 1, 0).applyQuaternion(d.p.group.quaternion), at = this.ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(up, c), new THREE.Vector3()); if (!at) return; const l = d.p.group.worldToLocal(at).sub(d.p.control.object.position), a = Math.atan2(-l.z, l.x) * 180 / Math.PI; const v = a < -90 ? 180 : Math.max(0, a); this.on.touch(id, v); say(`${v.toFixed(0)}°`); }
      else if (d.type === 'spin') { if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return; d.moved = true; const a = this.spinAngle(d.p, e); if (a === null) return; if (d.prev !== null) { let da = a - d.prev; if (da > 180) da -= 360; else if (da < -180) da += 360; d.angle += da; d.p.spinAngle = d.angle; } d.prev = a; this.on.touch(id, [d.angle, 0]); say(`${d.angle.toFixed(0)}°`); }
      else if (d.type === 'turn') { const v = clamp(d.v + (d.y - e.clientY) / 180); this.on.touch(id, v); say(d.p.control.text ? d.p.control.text(v) : `${Math.round(v * 100)}%`); }
      else if (d.type === 'slide') { const at = this.onPlane(d.p.group.position.y + 12); if (!at) return; const yaw = yawQ(headingOf(quatOf(d.p.group.quaternion))); const [, , ahead] = turn(qinv(yaw), sub(vec(at), vec(d.p.group.position))); const v = clamp((ahead - 46) / 170); this.on.touch(id, v); const heard = d.p.spec.kind === 'sonar' && this.sensed.get(id); say(heard ? (heard.cm === null ? 'no echo' : `${heard.cm.toFixed(1)} cm`) : d.p.control.text(v)); }
      else if (d.type === 'tilt') { const pitch = Math.max(-90, Math.min(90, d.tilt[0] + (e.clientY - d.y) * 0.5)), roll = Math.max(-90, Math.min(90, d.tilt[1] + (e.clientX - d.x) * 0.5)); this.on.touch(id, [pitch, roll]); say(`pitch ${pitch.toFixed(0)}°, roll ${roll.toFixed(0)}°`); }
      else if (d.type === 'stick') { const v = [clip((e.clientX - d.x) / 60), clip((e.clientY - d.y) / 60)]; d.moved ||= Math.hypot(...v) > 0.12; this.on.touch(id, [...v, d.moved ? 0 : 1]); say(d.moved ? `x ${v[0].toFixed(2)}, y ${v[1].toFixed(2)}` : 'pressed'); }
      else if (d.type === 'part') this.carry(d, e);
      return;
    }
    const h = this.hit(e), was = this.marker.visible; this.marker.visible = !!h?.pin; if (was || h?.pin) this.redraw();
    if (h?.pin) { const at = this.end(h.pin); if (at) { this.marker.position.copy(at.pos).addScaledVector(at.dir, 0.3); this.marker.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), at.dir); } const v = this.state[h.part]?.pins?.[split(h.pin)[1]]; this.on.hover({ x: e.clientX, y: e.clientY, pin: h.pin, part: h.part, text: h.label, volts: v, plug: h.end !== undefined }); }
    else if (h?.control?.kind === 'horn') {
      const angle = this.state[h.part]?.angle;
      say(Number.isFinite(angle) ? `Drag to turn · ${Math.round(angle)}°` : 'Drag to turn the servo');
    }
    else if (h?.grip) this.on.hover({ x: e.clientX, y: e.clientY, text: this.gripText(this.parts.get(h.part), h.grip) });
    else this.on.hover(null, h);
    el.style.cursor = h?.grip ? (h.grip.kind === 'dial' ? 'grab' : 'pointer') : h?.end !== undefined ? 'grab' : h?.pin ? 'crosshair' : h?.control ? (h.control.kind === 'press' || h.control.kind === 'key' || h.control.kind === 'toggle' ? 'pointer' : 'grab') : h?.part ? 'move' : h?.wire !== undefined ? 'pointer' : 'default';
    if (this.wireFrom) {
      const target = h?.pin && h.pin !== this.wireFrom ? h.pin : null;
      const a = this.end(this.free(this.wireFrom)), pin = target && this.end(this.free(target));
      const dir = pin ? pin.dir : UPWARD, mouth = pin ? pin.pos : this.onPlane(12);
      if (!a || !mouth) return;
      if (pin) this.marker.position.copy(pin.pos).addScaledVector(dir, 0.3);
      const lift = Math.min(30, a.pos.distanceTo(mouth) * 0.3 + 5);
      const lead = new THREE.CubicBezierCurve3(a.pos, a.pos.clone().addScaledVector(a.dir, lift), mouth.clone().addScaledVector(dir, lift), mouth);
      this.previewLead(lead, target ? this.nextWire(this.wireFrom, target) : this.nextWire(this.wireFrom));
      this.redraw();
    }
  }
  // A camera-facing strip stays legible at bench scale. Reuse the buffer
  // while pointing and keep the temporary lead out of physics and lighting.
  previewLead(curve, color) {
    const steps = 24;
    if (!this.wirePreview) {
      const geometry = new THREE.PlaneGeometry(1, 1, 1, steps);
      geometry.attributes.position.setUsage(THREE.DynamicDrawUsage);
      const material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide });
      const lead = this.wirePreview = new THREE.Mesh(geometry, material);
      lead.userData.overlay = true; lead.frustumCulled = false; lead.renderOrder = 4;
      this.world.add(lead);
    }
    const lead = this.wirePreview, pos = lead.geometry.attributes.position;
    const at = new THREE.Vector3(), side = new THREE.Vector3(), eye = new THREE.Vector3();
    const pixel = 2 * Math.tan(this.camera.fov * Math.PI / 360) / this.renderer.domElement.clientHeight;
    for (let i = 0; i <= steps; i++) {
      curve.getPoint(i / steps, at);
      eye.subVectors(this.camera.position, at);
      curve.getTangent(i / steps, side).cross(eye).setLength(Math.max(0.6, pixel * eye.length() * 1.25));
      pos.setXYZ(i * 2, at.x - side.x, at.y - side.y, at.z - side.z);
      pos.setXYZ(i * 2 + 1, at.x + side.x, at.y + side.y, at.z + side.z);
    }
    pos.needsUpdate = true; lead.material.color.set(color); lead.visible = true;
  }

  /// Turns a knob that sets one of its part's properties, in steps a hand could set.
  dial(id, g, value, e) {
    const p = this.parts.get(id), fine = g.options ? 1 : g.step / 10, position = Math.min(g.max, Math.max(g.min, +(Math.round(value / fine) * fine).toFixed(6)));
    const v = g.options ? g.options[position] : position;
    if (v !== propsOf(p.spec)[g.prop]) {
      p.spec.props[g.prop] = v; g.show(v); this.redraw(); clearTimeout(this.turning);
      const tell = () => { this.turned = performance.now(); this.changed(); this.on.turned(p.spec); }; if (performance.now() - (this.turned || 0) > 100) tell(); else this.turning = setTimeout(tell, 100);
    }
    this.on.hover({ x: e.clientX, y: e.clientY, text: this.gripText(p, g, true) });
  }
  gripText(p, g, busy) {
    const v = propsOf(p.spec)[g.prop]; if (g.kind === 'push') return busy ? `${g.label}, held down` : g.label; if (g.kind === 'switch') return `${g.label} ${v ? 'on' : 'off'}`;
    if (g.options) return `${g.label} ${v}${busy ? '' : '. Drag or scroll'}`;
    return `${g.label} ${v.toFixed(2)} ${g.unit}${busy ? '' : '. Drag or scroll, Shift for fine'}`;
  }
  /// Moves a part with the mouse: the hand picks it up and the mouse says where the hand is.
  carry(d, e) {
    if (!d.moved && Math.hypot(e.clientX - this.pressed[0], e.clientY - this.pressed[1]) < 4) return; const at = this.onPlane(d.y); if (!at) return;
    if (!d.moved) {
      d.moved = true; d.wheel = 0; const s = d.p.spec.pose, id = d.p.spec.id;
      d.r = s.r || 0;
      if (d.p.plugged) { d.dx = s.x - d.at.x; d.dz = s.z - d.at.z; delete s.q; d.p = this.build(d.p.spec, null); }
      else {
        // where it would stand if it were upright, so that a fallen part does not jump as it is picked up
        const com = this.phys.centre(id), up = turn(yawQ(d.r), this.phys.localCentre(id)); d.dx = com[0] - up[0] - d.at.x; d.dz = com[2] - up[2] - d.at.z;
      }
      const now = this.phys.pose(id); this.phys.hold(id, now.pos, now.quat);
    }
    d.to = [at.x + d.dx, at.z + d.dz]; this.aim(d);
  }
  aim(d) {
    this.motionUntil = performance.now() + 220;
    let p = d.p;
    const id = p.spec.id;
    const [x, z] = this.onMat(p, d.to[0], d.to[1], d.r);
    const fit = d.wheel <= 0 ? this.findFit(p, x, z, d.r) : null; d.fit = fit;
    // over holes that take it, it shows the legs it will have in them
    if (!!fit !== p.downward) p = d.p = this.rebuildHeld(p, fit ? fit.board : null);
    if (fit) this.phys.aim([fit.x, fit.y + HOVER, fit.z], yawQ(fit.r), fit.board);
    else this.phys.aim([x, Math.max(0, this.over(p, x, z, d.r) + Math.max(0, LIFT + d.wheel)), z], yawQ(d.r));
    this.syncPlacement(id);
  }
  syncPlacement(id) {
    for (const part of this.parts.values()) {
      if (part.spec.id === id || part.plugged === id) this.sync(part, true);
    }
    this.updateBounds();
    this.rewire();
    this.sensing = 2;
    if (this.selected === id) this.showHalo(this.parts.get(id));
  }
  /// Changes the model of the part in the hand without letting go of it.
  rebuildHeld(old, board) {
    const p = this.build(old.spec, board, true);
    // the model's origin moves between the two shapes: the body goes along, without plunging under the desk
    const minY = Math.min(...(p.hull || []).map(h => h[4] - h[1] / 2)), nowY = this.phys.pose(p.spec.id).pos[1];
    this.phys.shift(p.spec.id, Math.max(old.hull[0][4] - p.hull[0][4], -nowY - Math.min(0, minY))); this.sync(p); return p;
  }
  // Project each rotated hull onto the desk. Keep the whole part on the mat,
  // including models whose origin is at a corner or a mounting pin.
  footprint(p, r) {
    const c = Math.cos(r), s = Math.sin(r);
    return (p.hull || []).map(([w, , d, x, , z]) => ({
      x: x * c + z * s, z: z * c - x * s,
      w: (Math.abs(w * c) + Math.abs(d * s)) / 2,
      d: (Math.abs(w * s) + Math.abs(d * c)) / 2,
    }));
  }
  onMat(p, x, z, r) {
    for (const box of this.footprint(p, r)) {
      x = THREE.MathUtils.clamp(x, -MAT_W / 2 + box.w - box.x, MAT_W / 2 - box.w - box.x);
      z = THREE.MathUtils.clamp(z, -MAT_D / 2 + box.d - box.z, MAT_D / 2 - box.d - box.z);
    }
    return [x, z];
  }
  over(p, x, z, r, ceiling = Infinity) {
    let top = 0;
    const footprint = this.footprint(p, r);
    for (const other of this.parts.values()) {
      if (other === p || other.plugged === p.spec.id) continue;
      for (const o of other.solids) {
        if (o.top - 0.8 > ceiling) continue;
        const w = Math.abs(o.w * o.c) + Math.abs(o.d * o.s);
        const d = Math.abs(o.w * o.s) + Math.abs(o.d * o.c);
        if (footprint.some(box => Math.abs(x + box.x - o.x) < box.w + w &&
            Math.abs(z + box.z - o.z) < box.d + d)) top = Math.max(top, o.top - 0.8);
      }
    }
    return top;
  }
  // Re-seat a stack from the bottom up after its support moves away.
  lowerUnsupported() {
    const raised = [...this.parts.values()].filter(p => !p.plugged && p.group.position.y > 0.3 &&
      tiltOf(quatOf(p.group.quaternion)) < LEVEL);
    raised.sort((a, b) => a.group.position.y - b.group.position.y);
    for (const p of raised) {
      const { x, y, z } = p.group.position;
      const floor = this.over(p, x, z, p.spec.pose.r || 0, y + 0.1);
      if (floor >= y - 0.1) continue;
      this.phys.shift(p.spec.id, floor - y);
      this.syncPlacement(p.spec.id);
    }
  }
  /// Pointer angle in degrees clockwise around a rotary encoder's shaft, or null too close to the middle.
  spinAngle(p, e) {
    this.pointRay(e);
    const frame = p.face || p.group, knob = p.control.object || p.control.mesh;
    const c = knob.getWorldPosition(new THREE.Vector3()), up = new THREE.Vector3(0, 1, 0).transformDirection(frame.matrixWorld);
    const at = this.ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(up, c), new THREE.Vector3()); if (!at) return null;
    const l = frame.worldToLocal(at).sub(frame.worldToLocal(c)); return Math.hypot(l.x, l.z) < 1.5 ? null : Math.atan2(l.z, l.x) * 180 / Math.PI;
  }
  up(e) {
    const d = this.drag;
    if (d?.type === 'part' && d.moved && e?.type === 'pointerup') {
      this.pointRay(e);
      this.carry(d, e);
    }
    if (d?.held && d.c && e?.type === 'pointerup') this.tug(d, e);
    else if (d?.type === 'plug' && e?.type === 'pointercancel') d.over = null;
    this.drag = null; this.controls.enabled = true; if (!d) return; if (d.c) { this.letGo(d); return; } const id = d.p?.spec.id;
    if (d.type === 'pin' && d.dragged && this.wireFrom && e?.type === 'pointerup') { const h = this.hit(e); if (h?.pin && h.pin !== this.wireFrom) { this.connect(this.wireFrom, h.pin); this.stopWire(); } return; }
    if (d.type === 'part' && d.moved) {
      this.pendingMove = true;
      if (!d.fit && this.phys.hand) {
        const [x, , z] = this.phys.hand.pos;
        this.phys.aim([x, this.over(d.p, x, z, d.r), z], yawQ(d.r));
        this.syncPlacement(id);
      }
      this.phys.release();
      if (d.fit) this.plug(d.p, d.fit);
      this.lowerUnsupported();
      this.unsent = true; if (this.selected === id) this.showHalo(this.parts.get(id));
    }
    if (d.type === 'grip' && d.g.kind === 'push') { d.g.show(false); this.on.touch(id, { [d.g.name]: false }); }
    if (d.type === 'press') this.on.touch(id, 0); if (d.type === 'spin') this.on.touch(id, [d.angle, 0]); if (d.type === 'horn' || d.type === 'turn' || d.type === 'key') this.on.touch(id, null); if (d.type === 'stick') this.on.touch(id, [0, 0, 0]); this.sensing = 2; this.on.hover(null); this.redraw();
  }
  letGo({ c, i, held, over, loose, detached = false }) {
    this.marker.visible = false;
    this.on.hover(null);
    this.redraw();
    if (!held) return;
    if (i === undefined) {
      c.wire.bend = [round(c.bend.x), round(c.bend.z)];
      this.changed();
      return;
    }
    const key = i ? 'b' : 'a', other = c.wire[i ? 'a' : 'b'];
    const to = over && this.free(over);
    if (to && to !== other) c.wire[key] = to;
    else if (loose) c.wire[key] = lying(loose);
    this.changed(detached);
  }
  stopWire() { this.wireFrom = null; if (this.wirePreview) this.wirePreview.visible = false; this.marker.visible = false; this.redraw(); }
  /// The place a hand would really use: a wire for a plugged-in leg goes to a free hole of the same strip,
  /// and so does one for a hole that is already taken.
  free(ref) {
    const source = this.parts.get(split(ref)[0]);
    if (!source?.plugged && !source?.board) return ref;
    const plugs = this.plugs(), into = plugs.find(p => p.a === ref)?.b ?? ref, [id, hole] = split(into), b = this.parts.get(id); if (!b?.board) return ref;
    const taken = new Set([...plugs.map(p => p.b), ...this.scene.wires.flatMap(w => [w.a, w.b])]); if (!taken.has(into)) return into;
    const from = holeAt(hole); if (!from) return ref; let best = null; for (let c = 1; c <= 30; c++) for (const row of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'l+.', 'l-.', 'u+.', 'u-.']) { const n = row + c; if (strip(n) !== strip(hole) || taken.has(`${id}.${n}`)) continue; const at = holeAt(n); if (!at) continue; const d = Math.hypot(at[0] - from[0], at[1] - from[1]); if (!best || d < best.d) best = { n, d }; }
    return best ? `${id}.${best.n}` : ref;
  }
  /// The color a wire between these pins gets: black for ground, red for supply, that of the signal
  /// it joins, or the least used of the others.
  nextWire(...ends) {
    const names = ends.map(p => split(p)[1]), any = r => names.some(n => r.test(n)); if (any(/^GND|^-$|^[ul]-/)) return WIRES.black; if (any(/^V\+$|^VIN$|^3V3(?:_\d)?$|^5V$|^\+$|^[ul]\+/)) return WIRES.red;
    const same = ends.map(e => this.colorOf(e)).find(Boolean); if (same) return same; const used = c => this.scene.wires.filter(w => w.color === c).length; return COLORS.reduce((a, c) => (used(c) < used(a) ? c : a));
  }
  connect(a, b) {
    const w = { a: this.free(a), b: this.free(b), color: this.nextWire(a, b) }; this.scene.wires.push(w);
    this.changed();
  }

  // Show the actual hole pattern under the raised part, including auto-rotation.
  showSockets(fit, p) {
    if (!fit) { if (this.sockets) { this.sockets.visible = false; this.sockets.pins = null; } return; }
    if (!this.sockets || this.sockets.instanceMatrix.count < p.pins.length) {
      if (this.sockets) { this.world.remove(this.sockets); this.sockets.dispose(); }
      this.socketRing ??= new THREE.RingGeometry(0.65, 1.12, 20).rotateX(-Math.PI / 2);
      this.socketInk ??= new THREE.MeshBasicMaterial({ color: '#00af81', transparent: true, depthWrite: false, side: THREE.DoubleSide });
      this.sockets = new THREE.InstancedMesh(this.socketRing, this.socketInk, Math.max(32, p.pins.length));
      this.sockets.userData.overlay = true;
      this.sockets.frustumCulled = false;
      this.world.add(this.sockets);
    }
    const guide = this.sockets;
    guide.position.set(fit.x, fit.y + 0.12, fit.z);
    guide.rotation.y = fit.r;
    if (guide.pins !== p.pins) {
      const m = new THREE.Matrix4();
      const legs = p.legPins || p.pins;
      legs.forEach(({ at }, i) => guide.setMatrixAt(i, m.makeTranslation(at[0], 0, at[2])));
      guide.pins = p.pins; guide.count = legs.length; guide.instanceMatrix.needsUpdate = true;
    }
    guide.visible = true;
  }
  showHalo(p) {
    this.showSockets(p && this.drag?.p === p && this.drag.fit, p);
    this.halo.visible = !!p; for (const o of this.parts.values()) if (o.dial) o.dial.visible = o === p; this.redraw(); if (!p) return;
    const b = new THREE.Box3(); for (const s of p.solids) { const w = Math.abs(s.w * s.c) + Math.abs(s.d * s.s), d = Math.abs(s.w * s.s) + Math.abs(s.d * s.c); b.expandByPoint(new THREE.Vector3(s.x - w, 0, s.z - d)); b.expandByPoint(new THREE.Vector3(s.x + w, 0, s.z + d)); }
    const W = (b.max.x - b.min.x) / 2 + 3, D = (b.max.z - b.min.z) / 2 + 3;
    const fit = this.drag?.p === p && this.drag.fit;
    this.halo.position.set((b.min.x + b.max.x) / 2, fit ? fit.y + 0.15 : p.plugged ? p.group.position.y + 0.15 : 0.12, (b.min.z + b.max.z) / 2);
    this.halo.material.color.set(fit ? '#008968' : this.ink ?? '#16191b');
    if (Math.abs(this.haloW - W) < 0.05 && Math.abs(this.haloD - D) < 0.05) return;
    this.haloW = W; this.haloD = D;
    const rr = (w, d, r) => { const s = new THREE.Shape(); s.absarc(w - r, d - r, r, 0, Math.PI / 2); s.absarc(-w + r, d - r, r, Math.PI / 2, Math.PI); s.absarc(-w + r, -d + r, r, Math.PI, Math.PI * 1.5); s.absarc(w - r, -d + r, r, Math.PI * 1.5, Math.PI * 2); s.closePath(); return s; }, s = rr(W, D, 4); s.holes.push(new THREE.Path(rr(W - 0.7, D - 0.7, 3.3).getPoints(8)));
    this.halo.geometry.dispose(); this.halo.geometry = new THREE.ShapeGeometry(s, 8).rotateX(-Math.PI / 2);
  }
  select(id, wire) { this.selected = id; this.selectedWire = wire; for (const c of this.cables) { c.material.emissive.set(c.wire.color); c.material.emissiveIntensity = c.index === wire ? 0.7 : 0.5 * (c.glow ?? 0); } const p = id && this.parts.get(id); this.showHalo(p || null); this.on.select(p ? p.spec : null, wire === undefined ? null : this.scene.wires[wire]); }
  deleteSelected() { if (this.selected) this.remove(this.selected); else if (this.selectedWire !== undefined) { this.scene.wires.splice(this.selectedWire, 1); this.select(null); this.changed(); } }
  rotateSelected() {
    const p = this.parts.get(this.selected); if (!p || this.drag?.type === 'part') return; const s = p.spec.pose;
    if (p.plugged) { s.r = ((s.r || 0) + (p.singleRow ? Math.PI : Math.PI / 2)) % (2 * Math.PI); this.showHalo(this.seat(p, false)); this.changed(); }
    else if (this.turnGoal && this.phys.hand?.id === p.spec.id && this.phys.hand?.done) this.turnTo(p, (this.turnGoal.r + Math.PI / 2) % (2 * Math.PI));
    else if (tiltOf(quatOf(p.group.quaternion)) > LEVEL) this.upright(p.spec.id);
    else this.turnTo(p, ((s.r || 0) + Math.PI / 2) % (2 * Math.PI));
  }
  /// Stands a fallen part up again.
  upright(id) { const p = this.parts.get(id); if (p && !p.plugged && tiltOf(quatOf(p.group.quaternion)) > LEVEL) this.turnTo(p, headingOf(quatOf(p.group.quaternion))); }
  /// The hand picks a part up, turns it to stand facing `r`, and lets go.
  turnTo(p, r) {
    this.pendingMove = true;
    this.turnGoal = { id: p.spec.id, r };
    const id = p.spec.id, com = this.phys.centre(id), up = turn(yawQ(r), this.phys.localCentre(id));
    const [x, z] = this.onMat(p, com[0] - up[0], com[2] - up[2], r);
    this.phys.hold(id, [x, this.over(p, x, z, r), z], yawQ(r), 0.45);
    this.syncPlacement(id);
    this.lowerUnsupported();
    // once upright, it goes down where it was, into the holes if they take it
    this.phys.hand.done = () => { this.turnGoal = null; const now = this.parts.get(id); if (now) { this.sync(now); const s = now.spec.pose, fit = this.findFit(now, s.x, s.z, r, false); if (fit) this.plug(now, fit); } };
    this.unsent = true;
  }

  /// Reads the world for every sensor on the bench, at most 30 times a second, and reports what changed.
  sense(now) {
    if (!this.sensing || now - (this.sensedAt || 0) < 33) return; const dt = Math.min(0.1, (now - (this.sensedAt || 0)) / 1000); this.sensedAt = now; this.sensing--;
    const speeds = [];
    for (const [id, p] of this.parts) { const v = this.phys.velocity(id); if (length(v.lin) > 2) speeds.push({ id, at: this.phys.centre(id), speed: length(v.lin) }); const m = this.phys.movers.get(`${id}:moves`); if (m && m.speed > 2) { speeds.push({ id, at: add(m.to.pos, turn(m.to.quat, m.boxes[0].slice(3, 6))), speed: m.speed }); this.sensing = Math.max(this.sensing, 2); } if (m) m.speed = 0; }
    for (const [id, p] of this.parts) {
      const kind = p.spec.kind, g = p.group, world = (x, y, z) => vec(g.localToWorld(new THREE.Vector3(x, y, z))), axis = (x, y, z) => vec(new THREE.Vector3(x, y, z).applyQuaternion(g.quaternion));
      if (kind === 'sonar') {
        const mm = this.phys.echo(world(0, p.hull[0][4], 14.6), axis(0, 0, 1), key => key === id);
        this.report(id, { cm: mm === null ? null : Math.round(mm) / 10 }, (a, b) => (a.cm === null) !== (b.cm === null) || Math.abs(a.cm - b.cm) > 0.15);
      } else if (kind === 'mpu') {
        // the board inside the model leans with its tilt handle, on top of however the body lies
        const lean = p.control.mesh.parent; lean.updateWorldMatrix(true, false); const q = quatOf(lean.getWorldQuaternion(new THREE.Quaternion())), v = this.phys.velocity(id).lin, was = p.felt || { v, q, at: now };
        const gap = now - was.at, d = gap > 0 ? Math.min(0.1, gap / 1000) : dt;
        const a = gap >= 5 && gap < 150 ? times(sub(v, was.v), 1 / d) : [0, 0, 0], f = turn(qinv(q), times(add(a, [0, 9810, 0]), 1 / 9810)), w = gap >= 5 && gap < 150 ? turn(qinv(q), times(turnBetween(was.q, q), 180 / Math.PI / d)) : [0, 0, 0];
        p.felt = { v, q, at: now }; const g3 = [f[0], -f[2], f[1]].map(n => Math.round(Math.max(-16, Math.min(16, n)) * 1000) / 1000 + 0), dps = [w[0], -w[2], w[1]].map(n => Math.round(Math.max(-2000, Math.min(2000, n)) * 10) / 10 + 0);
        if (length(dps) > 0.5 || length(v) > 0) this.sensing = Math.max(this.sensing, 2);
        this.report(id, { g: g3, dps }, (a, b) => a.g.some((n, i) => Math.abs(n - b.g[i]) > 0.015) || a.dps.some((n, i) => Math.abs(n - b.dps[i]) > 1.5) || (!length(a.dps) && !!length(b.dps)));
      } else if (kind === 'pir') {
        const dome = world(0, p.hull[1][4], p.hull[1][5]), up = p.face ? axis(0, 0, 1) : axis(0, 1, 0);
        let motion = this.drag?.type === 'press' && this.drag.p.spec.id === id ? 1 : 0;
        for (const o of speeds) { if (o.id === id) continue; const to = sub(o.at, dome), d = length(to); if (d > 1e-3 && d < 3000 && (to[0] * up[0] + to[1] * up[1] + to[2] * up[2]) / d > Math.cos(55 * Math.PI / 180)) motion = Math.max(motion, Math.min(1, o.speed / 150)); }
        if (motion && this.drag?.type !== 'press') this.sensing = Math.max(this.sensing, 2);
        this.report(id, { motion: Math.round(motion * 100) / 100 }, (a, b) => Math.abs(a.motion - b.motion) > 0.05 || (!a.motion && !!b.motion));
      } else if (kind === 'ldr') {
        if (this.light === undefined) { this.light = null; import('./light.js').then(m => { this.light = m.luxAt; m.onRoom?.(() => { this.sensing = Math.max(this.sensing, 2); }); this.sensing = 2; }).catch(() => {}); }
        if (!this.light) continue; const lux = this.light(this.world, g.localToWorld(new THREE.Vector3(0, p.hull[0][4] + p.hull[0][1] / 2, 0)), new THREE.Vector3(...axis(0, 1, 0)));
        this.report(id, { lux: Math.round(lux * 10) / 10 }, (a, b) => Math.abs(a.lux - b.lux) > Math.max(1, b.lux * 0.02));
      }
    }
  }
  report(id, value, differs) { const last = this.sensed.get(id); if (last && !differs(value, last)) return; this.sensed.set(id, value); this.on.sense?.(id, value); }
  applyState(parts) {
    this.state = parts;
    let moved = false;
    for (const [id, s] of Object.entries(parts)) {
      const p = this.parts.get(id);
      if (!p) continue;
      const key = p.visualState ? p.visualState(s) : JSON.stringify(s, (k,v) => k === 'pins' ? undefined : v);
      if (this.seen[id] === key) continue;
      this.seen[id] = key;
      p.update(s);
      if (p.mover) this.movers(p, false, 50, true);
      if (p.pins?.some(pin => pin.frame) || p.control?.kind === 'tilt') moved = true;
      this.sensing = 3;
      this.redraw();
    }
    if (moved) this.rewire();
  }
}
