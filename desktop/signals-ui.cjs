// Live Electron UI check for the Signals drawer (Scope, Plot, Chip) with Chromium sandbox enabled.
// Runs in its own temporary LAB_ROOT and ephemeral LAB_PORT, verifies zero errors, live divider
// solver/scope telemetry, plotter rendering, chip tab pause/step controls, and clean server shutdown.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function countInk(page, selector) {
  return page.evaluate(sel => {
    const c = document.querySelector(sel);
    if (!c || !c.width || !c.height) return 0;
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 16) ink++;
    return ink;
  }, selector);
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-signals-ui-'));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();

  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }

  const projFile = path.join(tmp, 'projects', 'signals', 'project.json');
  fs.mkdirSync(path.dirname(projFile), { recursive: true });
  const project = {
    scene: {
      parts: [
        { id: 'p', kind: 'supply', props: { volts: 5.0, amps: 3.0, ohms: 0.02 }, pose: { x: -80, y: 0, z: 0 } },
        { id: 'r1', kind: 'resistor', props: { ohms: 10000 }, pose: { x: 0, y: 0, z: -20 } },
        { id: 'r2', kind: 'resistor', props: { ohms: 20000 }, pose: { x: 0, y: 0, z: 20 } },
      ],
      wires: [
        { a: 'p.+', b: 'r1.1' },
        { a: 'r1.2', b: 'r2.1' },
        { a: 'r2.2', b: 'p.-' },
      ],
    },
    probes: ['r1.2'],
    code: {},
  };
  fs.writeFileSync(projFile, JSON.stringify(project, null, 2));

  let instance;
  const pageErrors = [];
  try {
    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'],
    });
    const page = await instance.firstWindow();
    page.on('pageerror', e => pageErrors.push(e.message));
    console.log('step: wait ready');

    await page.waitForFunction(
      () => window.lab?.bench && location.hash === '#signals' && lab.state?.r1?.pins?.['2'] !== undefined,
      null,
      { timeout: 60000 },
    );
    console.log('step: ready');

    assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
      const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
    }), [true, true, false]);
    assert.equal(await page.evaluate(() => typeof window.process), 'undefined');

    // Live backend voltage divider state matches 5.0 * 20k / 30k = 3.333 V.
    const dividerV = await page.evaluate(() => lab.state.r1.pins['2']);
    assert.ok(Math.abs(dividerV - 3.33) <= 0.02, `expected divider ~3.33 V, got ${dividerV}`);

    // Open the Signals drawer (Scope tab).
    await page.keyboard.press('s');
    await page.waitForSelector('#signals:not([hidden])', { timeout: 15000 });
    await page.waitForFunction(() => lab.scope.channels[0]?.events?.length > 0, null, { timeout: 15000 });
    await page.evaluate(() => lab.scope.draw());
    console.log('step: live r1.2');

    const liveReadout = await page.locator('#scope ul li span').first().textContent({ timeout: 15000 });
    assert.equal(liveReadout, '3.33 V', `unexpected live divider scope readout: ${liveReadout}`);
    const scopeInkLive = await countInk(page, '#scope canvas');
    assert.ok(scopeInkLive > 100, `expected non-blank live scope canvas, got ${scopeInkLive} ink pixels`);

    // Also verify live backend probes for supply + resistor top (5.00 V).
    console.log('step: live p.+ r1.1');
    await page.evaluate(() => {
      lab.scope.toggle('p.+');
      lab.scope.toggle('r1.1');
    });
    await page.waitForFunction(
      () => lab.scope.channels.length === 3 && lab.scope.channels.every(c => c.events.length > 0),
      null,
      { timeout: 15000 },
    );
    await page.evaluate(() => lab.scope.draw());
    const liveLaneTexts = await page.locator('#scope ul li span').allTextContents();
    assert.deepEqual(liveLaneTexts, ['3.33 V', '5.00 V', '5.00 V']);

    // Pause live simulation and verify `#step` becomes enabled while paused.
    console.log('step: pause');
    await page.locator('#run').click({ timeout: 15000 });
    await page.waitForFunction(() => !document.querySelector('#step').disabled, null, { timeout: 15000 });

    // Exercise deterministic multi-frequency PWM payloads synchronously inside one evaluate
    // so the server's 16 ms paused heartbeat (`us: now_ms * 1000`) cannot race `s.now`.
    console.log('step: pwm');
    const { laneTexts, pwmInk } = await page.evaluate(() => {
      const s = lab.scope;
      s.reset();
      s.feed({
        pins: ['r1.2', 'p.+', 'r1.1'],
        us: 100000,
        events: [
          [0, 0, 3.333],
          [1, 0, 50, [[0.075, 3.29], [1.0, 0.0]]],
          [2, 0, 5000, [[0.25, 3.29], [1.0, 0.0]]],
        ],
      });
      s.draw();
      const c = document.querySelector('#scope canvas');
      const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 16) ink++;
      return {
        laneTexts: [...document.querySelectorAll('#scope ul li span')].map(n => n.textContent),
        pwmInk: ink,
      };
    });
    assert.equal(laneTexts[0], '3.33 V');
    assert.equal(laneTexts[1], '0.00 to 3.29 V, 50 Hz, high 7.5%, 1.5 ms');
    assert.equal(laneTexts[2], '0.00 to 3.29 V, 5 kHz, high 25%, 50 us');
    assert.ok(pwmInk > 100, `expected non-blank PWM scope canvas, got ${pwmInk} ink pixels`);

    // Toggle Hold on and off via real button click.
    console.log('step: hold');
    const holdBtn = page.locator('#scope .hold');
    await holdBtn.click({ timeout: 15000 });
    assert.equal(await holdBtn.getAttribute('aria-pressed'), 'true');
    await holdBtn.click({ timeout: 15000 });
    assert.equal(await holdBtn.getAttribute('aria-pressed'), 'false');

    // Add an ESP32 board (no build triggered) so Plot and Chip tabs bind to a real active board.
    console.log('step: plot add esp32');
    const boardId = await page.evaluate(() => lab.bench.add('esp32').id);
    console.log('step: plot click tab', boardId);
    await page.locator('#signals [data-pane="plot"]').click({ timeout: 25000 });
    await page.waitForSelector('#plot:not([hidden])', { timeout: 15000 });
    console.log('step: plot feed');
    await page.evaluate(id => {
      lab.plot.feed(id, [
        'ets Jun  8 2016 00:22:57',
        'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)',
        'configsip: 0, SPIWP:0xee',
        'entry 0x400805e8',
        'angle: 45, mv: 1000',
        'addr=0x400d1234 val=7',
        'angle: 135, mv: 2200',
        '',
      ].join('\n'), 1500);
    }, boardId);
    console.log('step: plot verify');
    await page.waitForFunction(() => !document.querySelector('#plot').classList.contains('unused'), null, { timeout: 15000 });
    const legendItems = await page.evaluate(() =>
      [...document.querySelectorAll('#plot ul li')].map(li => [li.children[1].textContent, li.lastChild.textContent]),
    );
    assert.deepEqual(legendItems, [['angle', '135'], ['mv', '2200'], ['val', '7']]);
    const plotInk = await countInk(page, '#plot canvas');
    assert.ok(plotInk > 100, `expected non-blank plot canvas, got ${plotInk} ink pixels`);

    // Exercise Chip tab and Resume / Step button state.
    console.log('step: chip');
    await page.locator('#signals [data-pane="chip"]').click({ timeout: 15000 });
    await page.waitForSelector('#chip:not([hidden])', { timeout: 15000 });
    const chipText = await page.locator('#cores').textContent();
    assert.match(chipText, /off or has no program/i);
    assert.equal(await page.locator('#step').isDisabled(), false);
    await page.locator('#run').click();
    await page.waitForFunction(() => document.querySelector('#step').disabled, null, { timeout: 5000 });

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);

    // Clean shutdown and verify backend server stops listening on our ephemeral port.
    console.log('step: closing');
    const exited = once(instance.process(), 'exit');
    await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await Promise.race([
      exited,
      once(AbortSignal.timeout(12000), 'abort').then(() => { throw new Error('Close timed out'); }),
    ]);
    instance = null;
    await delay(150);
    await assert.rejects(fetch('http://127.0.0.1:' + port));

    console.log(JSON.stringify({
      ok: true,
      port,
      dividerV,
      liveReadout,
      laneTexts,
      scopeInkLive,
      legendItems,
      plotInk,
      chipText,
      pageErrors: pageErrors.length,
    }));
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
