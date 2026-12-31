import test from 'node:test';
import assert from 'node:assert/strict';
import { Physics } from '../web/physics.js';

test('breadboard bounds and sleep state follow inserted components', () => {
  const world = new Physics(500, 400);
  const block = { hull: [[10,10,10,0,5,0]], grams: 10, pos: [0,0,0], quat: [0,0,0,1] };
  world.add('board', block);
  const top = () => world.boxOf(world.root('board'))[4];
  assert.equal(top(), 10);
  world.add('led', {...block, carrier: 'board', pos: [0,10,0]});
  assert.equal(top(), 20);
  world.remove('led', false);
  assert.equal(top(), 10);
  assert.equal(world.step(16), false);
  world.stirPart('board');
  assert.equal(world.step(16), true);
  world.run(2);
  assert.equal(world.busy(), false);
  world.stirPart('board');
  world.clear();
  assert.equal(world.busy(), false);
  world.events.free();
  world.world.free();
});

test('fast board placement preserves heading and lets gravity seat it', () => {
  const world = new Physics(500,400);
  try {
    const quat = [0,0,0,1];
    world.add('esp',{upright:true, hull:[[28,8,52,0,4,0]],grams:10,pos:[0,0,0],quat});
    for (const x of [-110,105,-85,90]) {
      world.hold('esp',world.pose('esp').pos,quat);
      world.aim([x,14,12],quat);
      world.step(8);
      world.release(true);
      assert.ok(Math.abs(world.pose('esp').pos[0]-x)<0.01);
      world.run(2);
      const pose=world.pose('esp');
      assert.ok(Math.abs(pose.pos[1])<0.3);
      assert.ok(Math.abs(pose.quat[0])+Math.abs(pose.quat[2])<0.001);
      assert.ok(!world.busy());
    }
  } finally { world.events.free(); world.world.free(); }
});

test('a wire that trembles on the spot comes to rest, and one that falls is not frozen in the air', () => {
  const world = new Physics(500,400);
  try {
    const quat = [0,0,0,1], hull = [[10,10,10,0,5,0]];
    world.add('a',{hull,grams:50,pos:[-60,0,0],quat}); world.add('b',{hull,grams:50,pos:[60,0,0],quat});
    const end = (on, x, dir) => ({out:[x,8,0],dir,reach:6,on});
    const wire = world.wire([[-50,8,0],[0,60,0],[50,8,0]], end('a',-50,[1,0,0]), end('b',50,[-1,0,0]));
    let seconds = 0, side = 1;
    for (; world.busy() && seconds < 12; seconds += 1/240) {
      // neighbours that keep shoving it to and fro, 2 mm each way, more than the usual stillness limit allows
      if (Math.round(seconds*240) % 12 === 0) side = -side;
      for (const link of wire.links) link.setLinvel({x:0,y:0,z:side*4},true);
      world.step(1000/240 + 1e-6);
    }
    assert.ok(!wire.awake, `still awake after ${seconds.toFixed(1)} s at ${wire.speed.toFixed(0)} mm/s`);
    assert.ok(seconds > 2, 'rested before it had time to settle');

    const loose = (x, dir) => ({out:[x,150,60],dir,reach:6,on:null});
    const falling = world.wire([[-40,150,60],[40,150,60]], loose(-40,[1,0,0]), loose(40,[-1,0,0]));
    world.run(8);
    assert.ok(!falling.awake);
    const highest = falling.box[4];
    assert.ok(highest < 25, `rested ${highest.toFixed(0)} mm above the desk`);
  } finally { world.events.free(); world.world.free(); }
});

test('a wire carried about for a long time still falls to the desk when its part is let go', () => {
  const world = new Physics(500,400);
  try {
    const quat = [0,0,0,1], hull = [[10,10,10,0,5,0]];
    world.add('a',{hull,grams:50,upright:true,pos:[0,0,0],quat});
    const wire = world.wire([[10,8,0],[60,40,0],[110,8,0]], {out:[10,8,0],dir:[1,0,0],reach:6,on:'a'}, {out:[110,8,0],dir:[-1,0,0],reach:6,on:null});
    world.hold('a',world.pose('a').pos,quat);
    for (let i = 0; i < 9*60; i++) {
      const t = i/60; world.aim([60*Math.cos(t*4),150,60*Math.sin(t*4)],quat); world.step(1000/60);
      assert.ok(!wire.calm || wire.still > 3, `called calm at ${wire.speed?.toFixed(0)} mm/s in the hand`);
    }
    world.release(true);
    world.run(10);
    assert.ok(!wire.awake);
    const end = wire.end(1).out[1];
    assert.ok(end < 8, `loose end left ${end.toFixed(1)} mm up`);
  } finally { world.events.free(); world.world.free(); }
});
