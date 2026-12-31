// The home network in the real app: a board that counts its starts in EEPROM, its page in the
// laptop's browser, the router's own settings page, and the count after closing the project.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const source = String.raw`#include <EEPROM.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266mDNS.h>
ESP8266WebServer server(80);
void setup() {
  Serial.begin(115200);
  EEPROM.begin(64);
  uint8_t starts = EEPROM.read(3) == 0xff ? 1 : EEPROM.read(3) + 1;
  EEPROM.write(3, starts);
  EEPROM.commit();
  Serial.printf("start %d\n", starts);
  WiFi.begin("lab", "password1");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  MDNS.begin("sensor");
  server.on("/", [starts] { server.send(200, "text/html", "<title>Sensor</title><p id=n>start " + String(starts) + "</p><script>fetch('/more').then(r => r.text()).then(t => n.append(t))</script>"); });
  server.on("/more", [] { server.send(200, "text/plain", ", and a script ran"); });
  server.begin();
}
void loop() { server.handleClient(); MDNS.update(); }`;

module.exports = async function network(page, reopen, instance) {
  const state = id => page.evaluate(id => lab.state[id], id);
  const log = () => page.evaluate(() => document.getElementById('log').textContent);
  if (!reopen) {
    await page.evaluate(() => { for (const kind of ['nodemcu', 'router', 'laptop']) lab.bench.add(kind); lab.bench.select('nodemcu1'); });
    await page.locator('#inspector label.set:has-text("Run ESP8266 firmware") input').check();
    await page.waitForFunction(() => lab.data.code.nodemcu1?.source?.includes('LED_BUILTIN'));
    await page.evaluate(source => { monaco.editor.getEditors()[0].getModel().setValue(source); document.getElementById('build').click(); }, source);
  } else {
    await page.evaluate(() => lab.bench.select('nodemcu1'));
    // the sketch loads again, and finds what it wrote before the app was closed
    await page.waitForFunction(() => document.getElementById('log').textContent.includes('start 2'), null, { timeout: 120000 });
    assert.ok(!(await log()).includes('start 1\n'));
    return;
  }
  await page.waitForFunction(() => lab.state.nodemcu1?.fault || lab.state.nodemcu1?.ip, null, { timeout: 120000 });
  assert.equal((await state('nodemcu1')).fault, undefined);
  assert.match(await log(), /start 1/);
  await page.waitForFunction(() => lab.data.flash?.nodemcu1 && lab.state.laptop1.joined && lab.state.router1.devices?.length === 2);
  assert.equal((await state('laptop1')).ip, '10.0.2.200');

  await page.evaluate(() => lab.bench.select('router1'));
  await page.waitForFunction(() => document.querySelector('#inspector .lan ul').textContent.includes('10.0.2.100'));
  if (process.env.NETWORK_SHOTS) { await delay(700); await page.screenshot({ path: process.env.NETWORK_SHOTS + '/router.png' }); }
  await page.evaluate(() => lab.bench.select('laptop1'));
  const address = page.locator('#inspector .lan input[aria-label="Address or name"]');
  await address.fill('sensor.local');
  await page.locator('#inspector .lan button:has-text("Ping")').click();
  await page.waitForFunction(() => document.querySelector('#inspector .lan-log').textContent.includes('4 of 4 came back'), null, { timeout: 30000 });
  if (process.env.NETWORK_SHOTS) await page.screenshot({ path: process.env.NETWORK_SHOTS + '/laptop.png' });

  // the browser window
  const inside = code => instance.evaluate(async ({ webContents }, code) => {
    const view = webContents.getAllWebContents().find(w => /^https?:/.test(w.getURL()) && !w.getURL().startsWith('http://127.0.0.1'));
    return view ? [view.getURL(), await view.executeJavaScript(code, true)] : null;
  }, code);
  const shows = async text => {
    for (let i = 0; i < 100; i++) { const r = await inside('document.body.innerText').catch(() => null); if (r?.[1].includes(text)) return r; await delay(200); }
    assert.fail(`The laptop's browser never showed "${text}": ${JSON.stringify(await inside('document.body.innerText').catch(String))}`);
  };
  await page.locator('#inspector .lan button:has-text("Open")').click();
  assert.equal((await shows('start 1, and a script ran'))[0], 'http://sensor.local/');
  const safe = await inside('[typeof process, typeof require, typeof window.bar, typeof window.benchAgent, typeof window.benchBrowser].join()');
  assert.equal(safe[1], 'undefined,undefined,undefined,undefined,undefined');
  const own = await inside(`fetch('http://127.0.0.1:${process.env.NETWORK_PORT}/api/projects', { mode: 'no-cors' }).then(() => 'reached', () => 'kept out')`);
  assert.equal(own[1], 'kept out');
  const shell = instance.windows().find(w => w.url().endsWith('laptop-browser.html'));
  assert.ok(shell, 'the browser has an address bar');
  const go = async to => { await shell.locator('#address').fill(to); await shell.locator('#address').press('Enter'); };
  await go('nobody.local');
  await shell.waitForFunction(() => document.getElementById('note').textContent.includes('nobody.local cannot be reached'), null, { timeout: 20000 });
  await go('router');
  await shows('10.0.2.100');
  if (process.env.NETWORK_SHOTS) {
    const shot = await instance.evaluate(async ({ webContents }) => (await webContents.getAllWebContents().find(w => w.getURL().startsWith('http://router')).capturePage()).toDataURL());
    require('node:fs').writeFileSync(process.env.NETWORK_SHOTS + '/settings.png', Buffer.from(shot.split(',')[1], 'base64'));
  }
  assert.equal(await shell.locator('#address').inputValue(), 'http://router/');

  // a private network, switched on the router's own page
  await inside("document.querySelector('[name=internet]').click(); document.querySelector('form').submit(); 1");
  await page.waitForFunction(() => lab.data.scene.parts.find(p => p.id === 'router1').props?.internet === false, null, { timeout: 15000 });
  await go('example.com');
  await shell.waitForFunction(() => document.getElementById('note').textContent.includes('example.com cannot be reached'), null, { timeout: 20000 });
  await go('sensor.local');
  await shows('start 1');
  await page.waitForFunction(() => lab.state.router1.devices.length === 2);

  // erasing, and writing again after a reset
  await page.evaluate(() => lab.bench.select('nodemcu1'));
  assert.ok(await page.locator('#inspector button:has-text("Erase saved data")').isEnabled());
};
