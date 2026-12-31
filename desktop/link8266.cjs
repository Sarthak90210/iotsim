const assert = require('node:assert/strict');
const dragHorns = require('./drag-horns.cjs');

module.exports = async function link8266(page, reopen) {
  if (!reopen) {
    await page.locator('#project').click();
    await page.getByRole('menuitem', { name: 'New project' }).click();
    await page.locator('#create-start').selectOption('esp8266-servo-link');
    await page.locator('#create-name').fill('link8266');
    await page.locator('#create button[value=ok]').click();
  }
  await page.waitForFunction(() => location.hash === '#link8266' && lab.bench.parts.size === 5);
  const data = await page.evaluate(() => lab.data);
  assert.equal(data.scene.wires.length, 7);
  assert.match(data.code.leader.source, /esp_now_send/);
  assert.match(data.code.follower.source, /arm\.write/);
  try {
    const linked = () => page.waitForFunction(() =>
      lab.state.follower?.received > 2 && lab.state.follower.pins.D4 < 0.2 && lab.state.arm1?.us > 0, null,
      { timeout: 180000 });
    await linked();
    if (!reopen) {
      await dragHorns(page, [[1, 32], [1, 148], [1, 68]]);
      await page.keyboard.press('h');
      await page.evaluate(() => lab.bench.select('leader'));
      const usb = page.locator('#inspector label.set:has-text("USB power") input');
      await usb.uncheck();
      await page.waitForFunction(() => !lab.state.leader.powered && lab.state.follower.pins.D4 > 3);
      assert.ok(await page.evaluate(() => Math.abs(lab.state.arm1.angle - 68) < 5));
      await usb.check();
      await linked();
      await page.waitForFunction(() => Math.abs(lab.state.arm1.angle - lab.state.turn1.angle) < 3);
    }
    console.log('PASS ESP8266 servo link, received', await page.evaluate(() => lab.state.follower.received), 'packets, reopen='+reopen);
  } catch (error) {
    console.error(await page.evaluate(() => ({log: document.getElementById('log').textContent.slice(-480), state: lab.state})));
    throw error;
  }
};
