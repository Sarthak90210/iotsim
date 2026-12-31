import test from 'node:test';
import assert from 'node:assert/strict';
import { Physics } from '../web/physics.js';

const finiteVec = v => Array.isArray(v) || v instanceof Float32Array
  ? [...v].every(Number.isFinite)
  : false;

function assertFiniteWorld(world, label) {
  for (const [id, p] of world.parts) {
    const pose = world.pose(id);
    assert.ok(finiteVec(pose.pos), `${label}: part ${id} pos finite: ${pose.pos}`);
    assert.ok(finiteVec(pose.quat), `${label}: part ${id} quat finite: ${pose.quat}`);
    const qn = Math.hypot(...pose.quat);
    assert.ok(Math.abs(qn - 1) < 0.05, `${label}: part ${id} quat unit: ${qn}`);
    assert.ok(!p.carrier || world.parts.has(p.carrier), `${label}: part ${id} carrier exists`);
    const vel = world.velocity(id);
    assert.ok(finiteVec(vel.lin) && finiteVec(vel.ang), `${label}: part ${id} velocity finite`);
  }
  for (const r of world.ropes) {
    const pts = new Float32Array((r.n + 1) * 3);
    r.points(pts);
    assert.ok(finiteVec(pts), `${label}: rope points finite`);
    for (let i = 0; i < 2; i++) {
      const e = r.end(i);
      assert.ok(finiteVec(e.out) && finiteVec(e.dir), `${label}: rope end ${i} finite`);
      const end = r.ends[i];
      if (end.on) {
        assert.ok(end.host && end.joint?.isValid(), `${label}: seated rope end ${i} on ${end.on} must stay welded`);
      }
    }
  }
}

function stepFor(world, seconds, dtMs = 1000 / 60) {
  const n = Math.ceil((seconds * 1000) / dtMs);
  for (let i = 0; i < n; i++) world.step(dtMs);
}

function makeWorld() {
  return new Physics(500, 400);
}

function dispose(world) {
  world.clear();
  world.events.free();
  world.world.free();
}

test('drops across extreme mass ratios settle finitely and stay asleep', () => {
  const world = makeWorld();
  try {
    const specs = [
      ['res', [[6, 2.5, 2.5, 0, 1.25, 0]], 0.2, [-80, 90, 0]],
      ['led', [[5, 8, 5, 0, 4, 0]], 0.3, [-40, 80, 0]],
      ['esp', [[28.4, 5.4, 51.5, 0, 2.7, 0]], 10, [10, 85, 0]],
      ['srv', [[22.5, 22.5, 12.2, 0, 11.25, 0]], 9, [70, 80, 0]],
      ['psu', [[70, 45, 90, 0, 22.5, 0]], 1200, [150, 70, 0]],
    ];
    for (const [id, hull, grams, pos] of specs) {
      world.add(id, { hull, grams, pos, quat: [0, 0, 0, 1], awake: true });
    }
    stepFor(world, 4.0);
    assertFiniteWorld(world, 'extreme mass drops');
    assert.equal(world.busy(), false, 'all dropped parts should reach sleep');
    for (const [id] of specs) {
      const { pos } = world.pose(id);
      assert.ok(pos[1] >= -1 && pos[1] < 10, `${id} resting height out of bounds: ${pos[1]}`);
    }
    const before = specs.map(([id]) => world.pose(id).pos);
    stepFor(world, 1.0);
    assert.equal(world.busy(), false, 'sleeping parts stay asleep');
    specs.forEach(([id], i) => {
      assert.deepEqual(world.pose(id).pos, before[i], `${id} drifted while asleep`);
    });
  } finally {
    dispose(world);
  }
});

test('overlapping spawn and stacked bodies do not explode and reach sleep', () => {
  const world = makeWorld();
  try {
    world.add('bb', { hull: [[82, 8.5, 54, 0, 4.25, 0]], grams: 40, pos: [0, 0, 0], quat: [0, 0, 0, 1], awake: true });
    world.add('s1', { hull: [[22.5, 22.5, 12.2, 0, 11.25, 0]], grams: 9, pos: [2, 0, 1], quat: [0, 0, 0, 1], awake: true });
    world.add('s2', { hull: [[22.5, 22.5, 12.2, 0, 11.25, 0]], grams: 9, pos: [4, 0, 2], quat: [0, 0, 0, 1], awake: true });
    world.add('r1', { hull: [[50, 18, 43, 0, 9, 0]], grams: 16, pos: [1, 0, 3], quat: [0, 0, 0, 1], awake: true });
    let maxSpeed = 0;
    for (let i = 0; i < 120; i++) {
      world.step(1000 / 60);
      for (const id of ['bb', 's1', 's2', 'r1']) {
        const v = world.velocity(id).lin;
        maxSpeed = Math.max(maxSpeed, Math.hypot(...v));
      }
      assertFiniteWorld(world, 'overlap step ' + i);
    }
    assert.ok(maxSpeed < 2000, `overlapping spawn exploded: maxSpeed=${maxSpeed.toFixed(1)} mm/s`);
    stepFor(world, 6.0);
    assertFiniteWorld(world, 'overlap settled');
    assert.equal(world.busy(), false, 'overlapping cluster should settle to sleep');

    // Separate stack of 3 OLED slabs
    world.add('o1', { hull: [[27, 4, 27, 0, 2, 0]], grams: 7, pos: [-140, 0, 0], quat: [0, 0, 0, 1], awake: true });
    world.add('o2', { hull: [[27, 4, 27, 0, 2, 0]], grams: 7, pos: [-140, 4.5, 0], quat: [0, 0, 0, 1], awake: true });
    world.add('o3', { hull: [[27, 4, 27, 0, 2, 0]], grams: 7, pos: [-140, 9, 0], quat: [0, 0, 0, 1], awake: true });
    stepFor(world, 5.0);
    assertFiniteWorld(world, 'stack settled');
    assert.equal(world.busy(), false, 'stacked slabs should reach sleep');
    assert.ok(world.pose('o3').pos[1] > world.pose('o2').pos[1] && world.pose('o2').pos[1] > world.pose('o1').pos[1], 'stack preserved order');
  } finally {
    dispose(world);
  }
});

test('25 repeated crowded rope carry/seat cycles stay welded, finite, and asleep', () => {
  const world = makeWorld();
  try {
    world.add('esp', { hull: [[28.4, 5.4, 51.5, 0, 2.7, 0]], grams: 10, pos: [0, 0, 0], quat: [0, 0, 0, 1] });
    world.add('bb', { hull: [[82, 8.5, 54, 0, 4.25, 0]], grams: 40, pos: [110, 0, 0], quat: [0, 0, 0, 1] });
    world.add('led', { hull: [[5, 8, 5, 0, 4, 0]], grams: 0.3, pos: [110, 8.5, 10], quat: [0, 0, 0, 1], carrier: 'bb' });
    const ropes = [];
    for (let i = 0; i < 6; i++) {
      const a = [12.7, 20, -15 + i * 2.54];
      const b = [100 + i * 2.54, 24, 10];
      const r = world.wire([a, [60, 45 + i * 3, 0], b],
        { out: a, dir: [0, 1, 0], reach: 13.8, on: 'esp' },
        { out: b, dir: [0, 1, 0], reach: 15.3, on: i < 2 ? 'led' : 'bb' });
      ropes.push(r);
    }
    stepFor(world, 3.0);
    assertFiniteWorld(world, 'initial crowded ropes');
    for (let cycle = 0; cycle < 25; cycle++) {
      const r = ropes[cycle % ropes.length];
      const onA = cycle % 2 === 0 ? 'esp' : 'bb';
      const targetA = onA === 'esp'
        ? [12.7, 20, -17 + (cycle % 14) * 2.54]
        : [75 + (cycle % 10) * 2.54, 24, -10];
      r.seat(0, null);
      stepFor(world, 0.08);
      r.seat(0, onA);
      r.carry(0, targetA, [0, 1, 0]);
      r.measure(Math.max(50, Math.hypot(targetA[0] - r.end(1).out[0], targetA[1] - r.end(1).out[1], targetA[2] - r.end(1).out[2]) * 1.15 + 25));
      stepFor(world, 0.25);
      assertFiniteWorld(world, `rewire cycle ${cycle}`);
      assert.equal(r.ends[0].host, world.root(onA).body, `cycle ${cycle}: host matches root of ${onA}`);
      assert.ok(r.ends[0].joint?.isValid(), `cycle ${cycle}: weld joint valid`);
    }
    stepFor(world, 4.0);
    assertFiniteWorld(world, 'post-rewire settle');
    assert.equal(world.busy(), false, 'crowded ropes settle to sleep');
  } finally {
    dispose(world);
  }
});

test('large teleport carry (>60mm) of a wired plug attached to a light part stays finite and welded', () => {
  const world = makeWorld();
  try {
    world.add('res', { hull: [[6, 2.5, 2.5, 0, 1.25, 0]], grams: 0.2, pos: [-120, 0, 0], quat: [0, 0, 0, 1] });
    world.add('psu', { hull: [[70, 45, 90, 0, 22.5, 0]], grams: 1200, pos: [120, 0, 0], quat: [0, 0, 0, 1] });
    world.add('esp', { hull: [[28.4, 5.4, 51.5, 0, 2.7, 0]], grams: 10, pos: [0, 0, 60], quat: [0, 0, 0, 1] });
    const r = world.wire([[-120, 16, 0], [0, 40, 0], [120, 40, 0]],
      { out: [-120, 16, 0], dir: [0, 1, 0], reach: 13, on: 'res' },
      { out: [120, 40, 0], dir: [0, 1, 0], reach: 18, on: 'psu' });
    stepFor(world, 2.5);
    assertFiniteWorld(world, 'before teleport');
    // Jump end 1 by >130mm to esp
    r.seat(1, 'esp');
    r.carry(1, [0, 20, 60], [0, 1, 0]);
    stepFor(world, 3.5);
    assertFiniteWorld(world, 'after teleport');
    assert.equal(r.ends[0].host, world.parts.get('res').body, 'res end remains welded');
    assert.equal(r.ends[1].host, world.parts.get('esp').body, 'esp end welded');
    assert.equal(world.busy(), false, 'world settles after teleport carry');
  } finally {
    dispose(world);
  }
});

test('large assembly (26 parts, 24 wires) settles finitely with stable sleep', () => {
  const world = makeWorld();
  try {
    world.add('bb1', { hull: [[82, 8.5, 54, 0, 4.25, 0]], grams: 40, pos: [-90, 0, -40], quat: [0, 0, 0, 1], awake: true });
    world.add('bb2', { hull: [[82, 8.5, 54, 0, 4.25, 0]], grams: 40, pos: [90, 0, -40], quat: [0, 0, 0, 1], awake: true });
    world.add('psu', { hull: [[70, 45, 90, 0, 22.5, 0]], grams: 1200, pos: [190, 0, 20], quat: [0, 0, 0, 1], awake: true });
    for (let i = 0; i < 6; i++) {
      world.add('l' + i, { hull: [[5, 8, 5, 0, 4, 0]], grams: 0.3, pos: [-110 + i * 8, 8.5, -40], quat: [0, 0, 0, 1], carrier: 'bb1' });
      world.add('r' + i, { hull: [[6, 2.5, 2.5, 0, 1.25, 0]], grams: 0.2, pos: [70 + i * 8, 8.5, -40], quat: [0, 0, 0, 1], carrier: 'bb2' });
    }
    for (let i = 0; i < 2; i++) {
      world.add('esp' + i, { hull: [[28.4, 5.4, 51.5, 0, 2.7, 0]], grams: 10, pos: [-60 + i * 120, 0, 45], quat: [0, 0, 0, 1], awake: true });
    }
    for (let i = 0; i < 9; i++) {
      world.add('srv' + i, { hull: [[22.5, 22.5, 12.2, 0, 11.25, 0]], grams: 9, pos: [-180 + i * 40, 0, -100], quat: [0, 0, 0, 1], awake: true });
    }
    assert.equal(world.parts.size, 26);
    for (let i = 0; i < 24; i++) {
      const src = i % 2 === 0 ? 'esp0' : 'esp1';
      const dst = i < 6 ? 'l' + i : i < 12 ? 'r' + (i - 6) : i < 21 ? 'srv' + (i - 12) : 'psu';
      const pa = world.pose(src).pos, pb = world.pose(dst).pos;
      const a = [pa[0] + (i % 3) * 2.54, pa[1] + 20, pa[2]];
      const b = [pb[0], pb[1] + (dst === 'psu' ? 40 : 22), pb[2]];
      world.wire([a, [(a[0] + b[0]) / 2, 55, (a[2] + b[2]) / 2], b],
        { out: a, dir: [0, 1, 0], reach: 13.8, on: src },
        { out: b, dir: [0, 1, 0], reach: 14, on: dst });
    }
    assert.equal(world.ropes.size, 24);
    stepFor(world, 6.0);
    assertFiniteWorld(world, 'large assembly settled');
    assert.equal(world.busy(), false, 'large assembly should reach sleep');
    // Move esp0 in hand and release
    world.hold('esp0', [-30, 15, 55], [0, 0, 0, 1]);
    stepFor(world, 0.4);
    world.release();
    stepFor(world, 5.0);
    assertFiniteWorld(world, 'large assembly after moving wired esp0');
    assert.equal(world.busy(), false, 'large assembly re-sleeps after moving wired part');
  } finally {
    dispose(world);
  }
});

test('sleeping wired breadboard wakes its welded ropes and moves under hand hold', () => {
  const world = makeWorld();
  try {
    world.add('bb', { hull: [[82, 8.5, 54, 0, 4.25, 0]], grams: 40, pos: [-50, 0, 0], quat: [0, 0, 0, 1] });
    world.add('esp', { hull: [[28.4, 5.4, 51.5, 0, 2.7, 0]], grams: 10, pos: [65, 0, 0], quat: [0, 0, 0, 1] });
    for (let i = 0; i < 3; i++) {
      const a = [55, 20, i * 2.54], b = [-40 + i * 2.54, 23, 8];
      world.wire([a, [10, 45, i * 3], b],
        { out: a, dir: [0, 1, 0], reach: 13.8, on: 'esp' },
        { out: b, dir: [0, 1, 0], reach: 15.3, on: 'bb' });
    }
    stepFor(world, 4.0);
    assert.equal(world.busy(), false, 'wired breadboard settles to sleep before drag');
    world.hold('bb', [-10, 8, -25], [0, 0, 0, 1]);
    stepFor(world, 0.4);
    const mid = world.pose('bb').pos;
    assert.ok(Math.hypot(mid[0] - (-10), mid[2] - (-25)) < 8, `sleeping wired breadboard pinned in place: ${JSON.stringify(mid)}`);
    world.release();
    stepFor(world, 4.0);
    assertFiniteWorld(world, 'wired breadboard after move');
    assert.equal(world.busy(), false, 'wired breadboard sleeps again after move');
  } finally {
    dispose(world);
  }
});

test('zero-length and NaN-free edge case on tiny rope', () => {
  const world = makeWorld();
  try {
    world.add('a', { hull: [[10, 5, 10, 0, 2.5, 0]], grams: 5, pos: [0, 0, 0], quat: [0, 0, 0, 1] });
    const r = world.wire([[0, 15, 0], [0, 15, 0]],
      { out: [0, 15, 0], dir: [0, 1, 0], reach: 10, on: 'a' },
      { out: [0, 15, 0], dir: [0, 1, 0], reach: 10, on: 'a' });
    stepFor(world, 2.0);
    assertFiniteWorld(world, 'zero-length rope');
    assert.ok(r.n >= 4);
  } finally {
    dispose(world);
  }
});

test('settle guards against runaway non-finite or escaped part poses', () => {
  const world = makeWorld();
  try {
    world.add('a', { hull: [[10, 5, 10, 0, 2.5, 0]], grams: 5, pos: [0, 0, 0], quat: [0, 0, 0, 1], awake: true });
    const p = world.parts.get('a');
    p.body.setTranslation({ x: 9999, y: 0, z: 0 }, true);
    world.step(16);
    assertFiniteWorld(world, 'escaped part recovered');
    assert.ok(Math.abs(world.pose('a').pos[0]) <= 160, 'escaped part brought back onto desk');
  } finally {
    dispose(world);
  }
});

test('zero-volume hull does not produce NaN mass', () => {
  const world = makeWorld();
  try {
    world.add('flat', { hull: [[10, 0, 10, 0, 0, 0]], grams: 5, pos: [0, 10, 0], quat: [0, 0, 0, 1], awake: true });
    stepFor(world, 1.0);
    assertFiniteWorld(world, 'zero-volume hull');
  } finally {
    dispose(world);
  }
});
