// End-to-end test for the bundled renderer, the actual Arduino CLI build and
// the Rust LX106. desktop/test.cjs supplies an isolated root and opens it twice.
const assert = require('node:assert/strict');

const source = String.raw`void setup() {
  Serial.begin(115200);
  pinMode(D1, INPUT_PULLUP);
  pinMode(D2, OUTPUT);
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(D2, digitalRead(D1));
  digitalWrite(LED_BUILTIN, LOW);
  Serial.println("LX106 ready");
}
void loop() {
  if (Serial.available()) {
    int value = Serial.read();
    if (value == 'X') {
      digitalWrite(D2, LOW);
      digitalWrite(LED_BUILTIN, HIGH);
      Serial.println("received X");
    }
  }
  delay(5);
}`;

module.exports = async function test8266(page, reopen) {
  const ids = ['nodemcu1','d1mini1'];
  const select = id => page.evaluate(id => lab.bench.select(id), id);
  const loaded = async id => {
    await page.waitForFunction(id => lab.state[id]?.fault || lab.state[id]?.instructions > 100, id, {timeout:120000});
    const s = await page.evaluate(id => lab.state[id],id);
    assert.equal(s.fault,undefined);
    assert.equal(s.cpu,'LX106');
    assert.ok(s.powered && s.loaded);
  };
  try {
    if (!reopen) {
      await page.evaluate(() => {
        const b = lab.bench;
        for(const kind of ['nodemcu','d1mini','resistor','led']) b.add(kind);
        b.connect('nodemcu1.D2','resistor1.1');
        b.connect('resistor1.2','led1.A');
        b.connect('led1.K','nodemcu1.GND');
      });
      for (const id of ids) {
        await select(id);
        await page.locator('#inspector label.set:has-text("Run ESP8266 firmware") input').check();
        await select(id);
        await page.waitForFunction(id => lab.data.code[id]?.source?.includes('LED_BUILTIN'), id);
        assert.ok(await page.locator('#lang').isDisabled());
        await page.evaluate(({id,source}) => {
          const editor = monaco.editor.getEditors()[0];
          editor.getModel().setValue(source);
          if (lab.data.code[id].source !== source) throw Error('Wrong board selected');
          document.getElementById('build').click();
        },{id,source});
        await loaded(id);
      }
    } else {
      for (const id of ids) await loaded(id);
      assert.deepEqual(await page.evaluate(ids => ids.map(id => lab.data.code[id].source), ids), [source,source]);
    }
    await select('nodemcu1');
    await page.waitForFunction(() => lab.state.led1.ma > 1 && document.getElementById('log').textContent.includes('LX106 ready'));
    const current = await page.evaluate(() => lab.state.led1.ma);
    await page.evaluate(() => {
      document.getElementById('line').value='X';
      document.getElementById('send').requestSubmit();
    });
    await page.waitForFunction(() => lab.state.led1.ma < 0.1 && document.getElementById('log').textContent.includes('received X'));
    assert.ok(await page.evaluate(() => lab.state.nodemcu1.pins.D4>3 && lab.state.d1mini1.pins.D4<0.1 && lab.state.d1mini1.pins.D2>3));
    await page.evaluate(() => {
      document.getElementById('reset').click();
      document.getElementById('tab-chip').click();
    });
    await page.waitForFunction(() => lab.state.led1.ma > 1 && document.getElementById('cores').textContent.includes('80 MHz'));
    await page.evaluate(() => document.getElementById('run').click());
    await page.waitForFunction(() => !document.getElementById('step').disabled);
    await page.waitForTimeout(200);
    const count = await page.evaluate(() => lab.state.nodemcu1.instructions);
    await page.locator('#step').click();
    await page.waitForFunction(n => lab.state.nodemcu1.instructions === n+1,count);
    await page.evaluate(() => document.getElementById('run').click());
    if (!reopen) {
      await page.evaluate(() => document.getElementById('tab-scope').click());
      await page.evaluate(() => lab.bench.select('d1mini1'));
      await page.locator('#inspector label.set:has-text("Run ESP8266 firmware") input').uncheck();
      await page.waitForFunction(() => !lab.state.d1mini1.cpu && lab.state.nodemcu1.instructions>100);
      await page.locator('#inspector label.set:has-text("Run ESP8266 firmware") input').check();
      await page.evaluate(() => document.getElementById('build').click());
      await loaded('d1mini1');
    }
    if (reopen) await require('./board-buttons.cjs')(page, [['nodemcu1','FLASH'],['nodemcu1','RST'],['d1mini1','RST']]);
    console.log('PASS LX106 NodeMCU and D1 mini, LED current',current,'mA, serial isolation, debugger, reset, reopen='+reopen);
  } catch (e) {
    console.error(await page.evaluate(() => ({log:document.getElementById('log').textContent.slice(-800),status:document.getElementById('status').textContent,parts:lab.state})));
    throw e;
  }
};

