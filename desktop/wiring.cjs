const assert = require('node:assert/strict');

module.exports = async (page,reopen) => {
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  const count = n => page.waitForFunction(n=>lab.data.scene.wires.length===n && lab.bench.cables.length===n,n,{timeout:6000});
  if (reopen) {
    await count(3);
    await page.waitForFunction(()=>lab.state.led1?.ma>0);
    return;
  }
  await page.evaluate(()=>{
    const b=lab.bench;
    for(const kind of ['uno','nano','nodemcu','d1mini','led','resistor','breadboard']) b.add(kind);
    b.select(null);
  });
  await page.waitForFunction(()=>lab.state.uno1?.pins?.['5V']>4.9,null,{timeout:8000});
  const rails=await page.evaluate(()=>['uno1','nano1','nodemcu1','d1mini1'].map(id=>lab.state[id]?.pins?.['3V3']));
  assert.deepEqual(rails,[3.3,3.3,3.3,3.3]);
  await page.locator('#wire-open').click();
  await page.locator('#wire-mode-pairs').click();
  const pin = (side,ref)=>page.locator('#'+side+'-pins [data-ref="'+ref+'"]').click({timeout:5000});
  async function link(a,b) {
    await page.selectOption('#from-part',a.split('.')[0]);
    await page.selectOption('#to-part',b.split('.')[0]);
    await pin('from',a);
    await pin('to',b);
  }
  await link('uno1.5V','resistor1.1'); await count(1);
  await link('uno1.5V','resistor1.1');
  assert.match(await page.textContent('#wire-message'),/already/);
  await page.waitForSelector('#wire-lines path',{state:'attached',timeout:3000});
  if(process.env.WIRING_SHOT) await page.screenshot({path:process.env.WIRING_SHOT});
  await link('resistor1.2','led1.A');
  await link('led1.K','uno1.GND'); await count(3);
  await page.waitForFunction(()=>lab.state.led1?.ma>0,null,{timeout:5000});
  console.log('LED current',await page.evaluate(()=>lab.state.led1.ma));
  await page.locator('#wire-list li').last().locator('.icon').click(); await count(2);
  await page.keyboard.press('Control+z'); await count(3);
  await page.keyboard.press('Control+y'); await count(2);
  await page.keyboard.press('Control+z'); await count(3);
  await link('nano1.D2','breadboard1.a1'); await count(4);
  await link('d1mini1.D1','breadboard1.a1'); await count(5);
  const ends = await page.evaluate(()=>lab.data.scene.wires.slice(-2).map(w=>w.b));
  assert.equal(new Set(ends).size,2);
  for (const ref of ends) assert.match(ref,/^breadboard1\.[a-e]1$/);
  await page.keyboard.press('Control+z');await page.keyboard.press('Control+z');await count(3);
  await page.click('#wire-done');
  assert.deepEqual(errors,[]);
  console.log('PASS wiring, auto-routing, breadboard strips, undo and redo');
};
