// Exercise the actual 3D mesh hit targets, including press and release.
const assert = require('node:assert/strict');

module.exports = async function boardButtons(page, controls) {
  const hidden = await page.evaluate(() => {
    document.activeElement?.blur();
    return document.body.classList.contains('bare');
  });
  if (!hidden) await page.keyboard.press('h');
  try {
    for (const [id, name] of controls) {
      await page.evaluate(({ id, name }) => {
        const b = lab.bench, p = b.parts.get(id);
        const target = p.controls?.find(c => c.name === name);
        if (!target) throw Error('Missing ' + id + ' ' + name + ' button');
        const center = target.mesh.getWorldPosition(p.group.position.clone());
        b.controls.target.copy(center);
        b.camera.position.copy(center).add(center.clone().set(0, 102, 14));
        b.controls.update();
        b.redraw();
      }, { id, name });
      await page.waitForTimeout(460);
      const hit = await page.evaluate(({ id, name }) => {
        const b = lab.bench, p = b.parts.get(id), button = p.controls.find(c => c.name === name);
        const pt = b.toScreen(button.mesh.getWorldPosition(p.group.position.clone()));
        return {...pt, found:b.hit({clientX:pt.x,clientY:pt.y})?.grip?.name};
      }, { id, name });
      assert.equal(hit.found, name, '3D hit on ' + id + ' ' + name);
      await page.mouse.move(hit.x, hit.y);
      await page.mouse.down();
      try {
        await page.waitForFunction(({ id, name }) => {
          const s = lab.state[id];
          if (lab.bench.drag?.g?.name !== name) return false;
          if (name === 'FLASH') return s.pins.D3 < 0.1;
          if (name === 'RST') return !s.powered && s.pins.RST < 0.1;
          return s.resetHeld && s.pins.RESET < 0.1;
        }, {id, name}, {timeout:8000});
      } finally {
        await page.mouse.up();
      }
      await page.waitForFunction(({ id, name }) => {
        const s = lab.state[id];
        if (name === 'FLASH') return s.pins.D3 > 3;
        if (name === 'RST') return s.powered && s.instructions > 100 && s.pins.RST > 3;
        return !s.resetHeld && s.pins.RESET > 4.9 && s.pins.D13 > 4.9;
      }, {id, name}, {timeout:12000});
      console.log('PASS physical', id, name, 'press and release');
    }
  } finally {
    if (!hidden) await page.keyboard.press('h');
  }
};
