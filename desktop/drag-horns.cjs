const assert = require('node:assert/strict');

// Exercise the same mechanical controls and response checks for both radio stacks.
module.exports = async function dragHorns(page, moves) {
  await page.keyboard.press('h');
  await page.waitForTimeout(900);
  await page.evaluate(() => {
    const b = lab.bench;
    b.controls.target.set(0,0,-22);
    const height = Math.max(335, 600 * innerHeight / innerWidth);
    b.camera.position.set(0, height, 85);
    b.controls.update();
    b.redraw();
  });
  await page.waitForTimeout(1500);
  for (const [i, goal] of moves) {
    const points = await page.evaluate(([axis, goal]) => {
      const b = lab.bench, id = 'turn'+axis, part = b.parts.get(id);
      const start = b.state[id].angle, horn = part.control.object;
      const center = horn.getWorldPosition(part.group.position.clone());
      return Array.from({length:13}, (_, k) => {
        const angle = (start + (goal-start)*k/12)*Math.PI/180;
        const p = center.clone();
        p.x += 12*Math.cos(angle);
        p.z -= 12*Math.sin(angle);
        return b.toScreen(p);
      });
    }, [i, goal]);
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    assert.equal(await page.evaluate(() => lab.bench.drag?.type), 'horn');
    for (const p of points.slice(1)) await page.mouse.move(p.x, p.y);
    await page.mouse.up();
    await page.waitForFunction(([i,goal]) => {
      const leader = lab.state['turn'+i].angle, follower = lab.state['arm'+i].angle;
      return Math.abs(goal-leader)<5 && Math.abs(leader-follower)<3;
    }, [i,goal], {timeout:10000}).catch(async error => {
      console.error('Horn', i, 'goal', goal, await page.evaluate(i => JSON.stringify({turn: lab.state['turn'+i], arm: lab.state['arm'+i], ms: document.getElementById('clock').textContent,
        status: document.getElementById('status')?.textContent, leader: lab.state.leader, follower: lab.state.follower, drag: lab.bench.drag?.type ?? null, awake: lab.bench.cables.filter(c => c.rope.awake).length, unsent: lab.bench.unsent}), i));
      throw error;
    });
    await page.waitForTimeout(500);
    const [leader,follower] = await page.evaluate(i => [lab.state['turn'+i].angle, lab.state['arm'+i].angle], i);
    const gearsFollow = await page.evaluate(axis => ['turn', 'arm'].every(prefix => {
      const p = lab.bench.parts.get(prefix + axis);
      const axes = Array.from({length:4}, (_, j) => p.group.getObjectByName('servo_gear_' + j).rotation.y);
      return Math.abs(axes[3] - p.control.object.rotation.y) < 1e-6 &&
        [[9,34], [12,30], [11,32]].every(([a,b], j) => Math.abs(a*axes[j] + b*axes[j+1]) < 1e-6);
    }), i);
    assert.ok(gearsFollow, 'gear train follows the horn on both servos');
    console.log({axis:i,goal,leader,follower});
    assert.ok(Math.abs(goal-leader)<5 && Math.abs(leader-follower)<3);
  }
};
