const dragHorns = require('./drag-horns.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');

module.exports = async function mirror(page, reopen) {
  if (!reopen) {
    await page.locator('#project').click();
    await page.getByRole('menuitem', { name: 'New project' }).click();
    await page.locator('#create-start').selectOption('servo-mirror');
    await page.locator('#create-name').fill('mirror');
    await page.locator('#create button[value=ok]').click();
  }
  await page.waitForFunction(() => location.hash === '#mirror' && lab.bench.parts.size === 9);
  const data = await page.evaluate(() => lab.data);
  assert.equal(data.scene.wires.length, 19);
  for (const id of ['leader', 'follower']) {
    const source = fs.readFileSync('examples/' + id + '/' + id + '.ino', 'utf8');
    assert.equal(data.code[id].source.trim(), source.trim());
  }
  console.log('Waiting for both ESP32 sketches');
  // The boards build one after the other in either order, so the follower may run long before its leader.
  await page.waitForFunction(() => [1,2,3].every(i => lab.state['arm'+i]?.us) && !/Building/.test(document.getElementById('status').textContent), null, {timeout: 240000});
  if (reopen) return;
  await dragHorns(page, [[1,30],[2,150],[3,60],[1,120]]);
  // Reroute one signal to an unused GPIO and verify the real PWM reading.
  await page.evaluate(() => {
    const b = lab.bench;
    b.controls.target.set(92,0,47);
    b.camera.position.set(22,130,47);
    b.controls.update();
    b.redraw();
  });
  await page.waitForTimeout(850);
  const [plug, target] = await page.evaluate(() => {
    const b = lab.bench, c = b.cables.find(c => c.wire.a === 'arm1.SIG');
    return [b.toScreen(c.b.pos.clone().lerp(c.b.out, 0.55)), b.pinOnScreen('follower.4')];
  });
  // Look across the header so adjacent connectors do not hide one another.
  const pin = await page.evaluate(p => lab.bench.hit({clientX:p.x, clientY:p.y})?.pin, plug);
  assert.equal(pin, 'follower.25');
  await page.mouse.move(plug.x, plug.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 14 });
  await page.mouse.up();
  for (const [key, pin] of [[null, '4'], ['Control+z', '25'], ['Control+y', '4'], ['Control+z', '25']]) {
    if (key) await page.keyboard.press(key);
    await page.waitForFunction(pin => {
      const wire = lab.data.scene.wires.find(w => w.a === 'arm1.SIG');
      return wire?.b === 'follower.' + pin && !!lab.state.arm1?.us === (pin === '25') && lab.state.arm2?.us > 0;
    }, pin, {timeout: 6000});
    console.log('Follower signal on GPIO', pin, key || 'drag');
  }
};
