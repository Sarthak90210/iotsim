// Repeatable keyboard-only accessibility assertions against source Electron.
// Usage: xvfb-run -a node desktop/accessibility.cjs
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

async function waitForServerDown(port) {
  await delay(150);
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-bench-a11y-'));
  const port = await freePort();
  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  const repo = path.resolve(__dirname, '..');
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.join(repo, folder), path.join(tmp, folder), 'junction');
  }
  const projectFile = path.join(tmp, 'projects', 'a11y', 'project.json');
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  const checks = [];
  const pageErrors = [];
  const consoleErrors = [];
  let instance;

  const check = async (name, fn) => {
    await fn();
    checks.push(name);
    console.log(`PASS ${name}`);
  };

  try {
    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), repo],
    });
    const page = await instance.firstWindow();
    page.on('pageerror', e => pageErrors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });

    await page.waitForFunction(() => window.lab?.bench && location.hash === '#a11y', null, { timeout: 45000 });
    await page.waitForFunction(() => !!window.monaco?.editor, null, { timeout: 30000 });
    await page.waitForTimeout(900); // allow accessibility.js boot timer to settle

    await check('sandbox flags and isolated environment', async () => {
      assert.deepEqual(await instance.evaluate(({ BrowserWindow }) => {
        const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
      }), [true, true, false]);
      assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
      assert.equal(await page.evaluate(() => lab.bench.renderer.getContext().isContextLost()), false);
    });

    await check('skip link appears on first Tab and jumps to Add ESP32 when empty', async () => {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'skip-to-parts');
      const box = await page.locator('#skip-to-parts').boundingBox();
      assert.ok(box && box.width > 40 && box.height >= 24, `Skip link box invalid: ${JSON.stringify(box)}`);
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'first');
    });

    await check('Add ESP32 using keyboard Enter and verify announcement', async () => {
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => lab.bench.parts.size === 1 && document.getElementById('empty').hidden);
      await page.waitForFunction(() => /Selected|ESP32/i.test(document.getElementById('a11y-status').textContent), null, { timeout: 5000 });
      assert.ok(await page.evaluate(() => document.body.classList.contains('wide')));
    });

    await check('accessible names, landmarks, roles, and aria wiring audit', async () => {
      const report = await page.evaluate(() => {
        const missingNames = [];
        const interactive = document.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], [role="separator"], [role="radio"]');
        for (const el of interactive) {
          if (el.hidden || el.closest('[hidden]') || getComputedStyle(el).visibility === 'hidden') continue;
          if (el.classList.contains('skip-link')) continue;
          if (el.closest('.monaco-editor')) continue;
          if (el.type === 'file' && el.closest('label')) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const ariaLabel = el.getAttribute('aria-label')?.trim();
          const labelledBy = el.getAttribute('aria-labelledby');
          const labelById = labelledBy ? labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim() || '').join(' ').trim() : '';
          const wrappingLabel = el.closest('label')?.textContent?.trim();
          const forLabel = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent?.trim() : '';
          const text = el.textContent?.trim();
          const name = ariaLabel || labelById || forLabel || wrappingLabel || text;
          if (!name) missingNames.push(el.outerHTML.slice(0, 140));
        }
        const unhiddenIcons = [...document.querySelectorAll('button svg.i')].filter(s => s.getAttribute('aria-hidden') !== 'true').length;
        const notesRole = document.getElementById('notes').getAttribute('role');
        const roomRole = document.getElementById('room').getAttribute('role');
        const roomLabel = document.getElementById('room').getAttribute('aria-label');
        const lightAttrs = ['aria-haspopup', 'aria-expanded', 'aria-controls'].map(a => document.getElementById('light').getAttribute(a));
        const createLabelledBy = document.getElementById('create').getAttribute('aria-labelledby');
        const arduinoLabelledBy = document.getElementById('arduino').getAttribute('aria-labelledby');
        const gripVals = ['aria-valuemin', 'aria-valuemax', 'aria-valuenow'].map(a => Number(document.getElementById('grip').getAttribute(a)));
        const foldVals = ['aria-valuemin', 'aria-valuemax', 'aria-valuenow'].map(a => Number(document.getElementById('fold').getAttribute(a)));
        const liveRegions = [document.getElementById('a11y-status')?.getAttribute('role'), document.getElementById('a11y-alert')?.getAttribute('role')];
        return { missingNames, unhiddenIcons, notesRole, roomRole, roomLabel, lightAttrs, createLabelledBy, arduinoLabelledBy, gripVals, foldVals, liveRegions };
      });
      assert.deepEqual(report.missingNames, [], `Controls missing accessible name: ${report.missingNames.join('\n')}`);
      assert.equal(report.unhiddenIcons, 0, 'Button SVG icons must have aria-hidden="true"');
      assert.notEqual(report.notesRole, 'status', '#notes should remain a list, not role=status');
      assert.equal(report.roomRole, 'dialog');
      assert.equal(report.roomLabel, 'Light and sound');
      assert.deepEqual(report.lightAttrs, ['dialog', 'false', 'room']);
      assert.equal(report.createLabelledBy, 'create-title');
      assert.equal(report.arduinoLabelledBy, 'arduino-title');
      assert.ok(report.gripVals.every(Number.isFinite) && report.gripVals[0] <= report.gripVals[2] && report.gripVals[2] <= report.gripVals[1]);
      assert.ok(report.foldVals.every(Number.isFinite) && report.foldVals[0] <= report.foldVals[2] && report.foldVals[2] <= report.foldVals[1]);
      assert.deepEqual(report.liveRegions, ['status', 'alert']);
    });

    const assertFocusVisible = async (label, selector) => {
      const style = await page.evaluate(sel => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const s = getComputedStyle(el);
        return { outlineStyle: s.outlineStyle, outlineWidth: parseFloat(s.outlineWidth) || 0, boxShadow: s.boxShadow };
      }, selector);
      assert.ok(style, `Element not found for focus check: ${selector}`);
      const visible = (style.outlineStyle !== 'none' && style.outlineWidth >= 1) || (style.boxShadow && style.boxShadow !== 'none');
      assert.ok(visible, `Focus indicator missing on ${label} (${selector}): ${JSON.stringify(style)}`);
    };

    await check('focus indicators are visible on bench, buttons, separators, editor, and menus', async () => {
      await page.evaluate(() => document.getElementById('bench').focus());
      // Trigger :focus-visible by tabbing through controls
      await page.keyboard.press('Tab'); // project button
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'project');
      await assertFocusVisible('#project', '#project');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'bench');
      await assertFocusVisible('#bench', '#bench');
      // Focus grip via Tab from tools
      await page.evaluate(() => document.getElementById('code').focus());
      await page.keyboard.press('Tab');
      // Might land on #inspector first if selected; tab until #grip
      for (let i = 0; i < 20; i++) {
        if (await page.evaluate(() => document.activeElement?.id === 'grip')) break;
        await page.keyboard.press('Tab');
      }
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'grip');
      await assertFocusVisible('#grip', '#grip');
      // Focus fold (Tab enters Monaco, so use Shift+Tab from #log)
      await page.evaluate(() => document.getElementById('log').focus());
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'fold');
      await assertFocusVisible('#fold', '#fold');
    });

    await check('project menu supports arrow/Home/End/typeahead, Escape, Tab, and restores focus', async () => {
      await page.evaluate(() => document.getElementById('project').focus());
      await page.keyboard.press('ArrowDown');
      await page.waitForSelector('[role="menu"]');
      const menuId = await page.evaluate(() => document.getElementById('project').getAttribute('aria-controls'));
      assert.ok(menuId && await page.evaluate(id => !!document.getElementById(id), menuId));
      assert.equal(await page.evaluate(() => document.getElementById('project').getAttribute('aria-expanded')), 'true');
      await page.keyboard.press('End');
      const endText = await page.evaluate(() => document.activeElement?.textContent?.trim());
      assert.match(endText, /Keys/i);
      await page.keyboard.press('Home');
      const homeText = await page.evaluate(() => document.activeElement?.textContent?.trim());
      assert.match(homeText, /a11y/i);
      await page.keyboard.press('n');
      assert.match(await page.evaluate(() => document.activeElement?.textContent?.trim()), /New project/i);
      await assertFocusVisible('menu item', '[role="menu"] button:focus-visible');
      // Escape closes ONLY menu and does NOT deselect bench part
      const selectedBefore = await page.evaluate(() => lab.bench.selected);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
      assert.equal(await page.evaluate(() => document.getElementById('project').getAttribute('aria-expanded')), 'false');
      assert.equal(await page.evaluate(() => document.getElementById('project').getAttribute('aria-controls')), null);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'project');
      assert.equal(await page.evaluate(() => lab.bench.selected), selectedBefore);
      // Tab closes menu and restores focus to trigger
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'project');
    });

    await check('speed and language menus update accessible labels, announce, and restore focus', async () => {
      await page.evaluate(() => document.getElementById('speed').focus());
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('ArrowUp'); // from 1x -> 0.5x
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('speed').textContent.trim() === '0.5x');
      assert.equal(await page.evaluate(() => document.getElementById('speed').getAttribute('aria-label')), 'Simulation speed: 0.5x');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'speed');
      await page.waitForFunction(() => /0\.5x/.test(document.getElementById('a11y-status').textContent));
      // Restore 1x
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('speed').textContent.trim() === '1x');

      await page.evaluate(() => document.getElementById('lang').focus());
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('ArrowDown'); // MicroPython
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /MicroPython/.test(document.getElementById('lang').textContent));
      assert.equal(await page.evaluate(() => document.getElementById('lang').getAttribute('aria-label')), 'Board language: MicroPython');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'lang');
      // Switch back to Arduino C++
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /Arduino C\+\+/.test(document.getElementById('lang').textContent));
    });

    await check('room popover opens with focus entry, adjusts slider, closes on Escape, restores focus', async () => {
      await page.evaluate(() => document.getElementById('light').focus());
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('room').matches(':popover-open') && document.getElementById('light').getAttribute('aria-expanded') === 'true');
      await page.waitForFunction(() => document.activeElement?.id === 'daylight');
      const before = await page.evaluate(() => Number(document.getElementById('daylight').value));
      await page.keyboard.press('ArrowLeft');
      const after = await page.evaluate(() => Number(document.getElementById('daylight').value));
      assert.ok(after < before, `Expected daylight slider to decrease: ${before} -> ${after}`);
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('room').matches(':popover-open') && document.getElementById('light').getAttribute('aria-expanded') === 'false');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'light');
    });

    await check('shelf part addition by keyboard shows tooltip, adds part, and announces', async () => {
      await page.evaluate(() => document.querySelector('#shelf button[data-kind="led"]').focus());
      // Trigger keyboard focus-visible ring using Tab cycle from previous sibling
      await page.evaluate(() => document.querySelector('#shelf button[data-kind="fbservo"]').focus());
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.kind), 'led');
      assert.equal(await page.evaluate(() => document.getElementById('name').hidden), false);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => lab.bench.parts.size === 2);
      await page.waitForFunction(() => /Added LED|Selected LED/i.test(document.getElementById('a11y-status').textContent));
      await page.keyboard.press('Escape'); // hide tooltip
      assert.equal(await page.evaluate(() => document.getElementById('name').hidden), true);
    });

    await check('All parts library search, status live region, grid arrows, Home/End, and focus restoration', async () => {
      await page.evaluate(() => document.querySelector('#shelf button[aria-controls="library"]').focus());
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('library').open);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'find');
      await assertFocusVisible('.search:focus-within', '.search');
      await page.keyboard.type('servo');
      await page.waitForFunction(() => /parts? available/i.test(document.getElementById('library-status').textContent), null, { timeout: 3000 });
      await page.keyboard.press('ArrowDown');
      const firstKindText = await page.evaluate(() => document.activeElement?.textContent?.trim());
      assert.match(firstKindText, /servo/i);
      await page.keyboard.press('End');
      await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), firstKindText);
      await page.keyboard.press('ArrowUp');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'find');
      await page.keyboard.press('Control+a');
      await page.keyboard.type('zzzznope');
      await page.waitForFunction(() => /no part called/i.test(document.getElementById('library-status').textContent), null, { timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('library').open);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-controls')), 'library');

      // Open via '/' from #bench and add via Enter in search input
      await page.evaluate(() => document.getElementById('bench').focus());
      await page.keyboard.press('/');
      await page.waitForFunction(() => document.getElementById('library').open);
      await page.keyboard.type('resistor');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.getElementById('library').open && lab.bench.parts.size === 3);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'bench');
    });

    await check('rotate, delete, undo, redo, and Space run/pause via keyboard', async () => {
      const id = await page.evaluate(() => lab.bench.selected);
      const r0 = await page.evaluate(id => lab.bench.parts.get(id).spec.pose.r || 0, id);
      await page.keyboard.press('r');
      await page.waitForFunction(([id, r0]) => Math.abs((lab.bench.parts.get(id)?.spec.pose.r || 0) - r0) > 0.2, [id, r0], { timeout: 5000 });
      await page.keyboard.press('Delete');
      await page.waitForFunction(() => lab.bench.parts.size === 2);
      await page.keyboard.press('Control+z');
      await page.waitForFunction(() => lab.bench.parts.size === 3);
      await page.keyboard.press('Control+y');
      await page.waitForFunction(() => lab.bench.parts.size === 2);
      // Pause/resume
      const beforeLabel = await page.evaluate(() => document.getElementById('run').getAttribute('aria-label'));
      await page.keyboard.press(' ');
      await page.waitForFunction(prev => document.getElementById('run').getAttribute('aria-label') !== prev, beforeLabel);
      await page.waitForFunction(() => /Simulation (paused|running)/.test(document.getElementById('a11y-status').textContent));
      await page.keyboard.press(' ');
      await page.waitForFunction(prev => document.getElementById('run').getAttribute('aria-label') === prev, beforeLabel);
    });

    await check('board tabs roving tabindex, arrows/Home/End, and F2 inline rename without shortcut leak', async () => {
      await page.evaluate(() => document.getElementById('another').focus());
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('#boards [role="tab"]').length === 2);
      const tabStates = await page.evaluate(() => [...document.querySelectorAll('#boards [role="tab"]')].map(t => [t.getAttribute('aria-selected'), t.tabIndex, t.getAttribute('aria-controls')]));
      assert.deepEqual(tabStates.map(s => s[2]), ['work', 'work']);
      assert.equal(tabStates.filter(s => s[1] === 0).length, 1);
      await page.evaluate(() => document.querySelector('#boards [role="tab"][aria-selected="true"]').focus());
      const startId = await page.evaluate(() => document.activeElement?.dataset.id);
      await page.keyboard.press('ArrowLeft');
      const movedId = await page.evaluate(() => document.activeElement?.dataset.id);
      assert.notEqual(movedId, startId);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-selected')), 'true');
      await page.keyboard.press('Home');
      await page.keyboard.press('End');
      const renameTarget = await page.evaluate(() => document.activeElement?.dataset.id);
      await page.keyboard.press('F2');
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('retitle')), true);
      await assertFocusVisible('.retitle', '.retitle');
      // Type shortcut characters inside rename input
      await page.keyboard.type('n2hsfrp /');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Delete');
      assert.equal(await page.evaluate(() => document.getElementById('signals').hidden), true);
      assert.equal(await page.evaluate(() => document.getElementById('library').open), false);
      assert.equal(await page.evaluate(() => document.body.classList.contains('bare')), false);
      assert.equal(await page.evaluate(() => lab.bench.parts.size), 3);
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.id), renameTarget);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'n2hsfrp');
    });

    await check('Monaco editor and serial input avoid single-key shortcut conflicts', async () => {
      await page.evaluate(() => {
        const ed = window.monaco.editor.getEditors()[0];
        ed.focus();
      });
      await assertFocusVisible('#editor:focus-within', '#editor');
      const partsBefore = await page.evaluate(() => lab.bench.parts.size);
      await page.keyboard.type('// hsfrp / ');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Delete');
      assert.equal(await page.evaluate(() => document.getElementById('signals').hidden), true);
      assert.equal(await page.evaluate(() => document.getElementById('library').open), false);
      assert.equal(await page.evaluate(() => document.body.classList.contains('bare')), false);
      assert.equal(await page.evaluate(() => lab.bench.parts.size), partsBefore);
      const val = await page.evaluate(() => window.monaco.editor.getEditors()[0].getValue());
      assert.match(val, /\/\/ hsfrp \/oid setup/);

      // Serial input
      await page.evaluate(() => document.getElementById('line').focus());
      await page.keyboard.type('hsfrp/ ');
      await page.keyboard.press('Backspace');
      assert.equal(await page.evaluate(() => document.getElementById('line').value), 'hsfrp/');
      assert.equal(await page.evaluate(() => document.getElementById('signals').hidden), true);
      assert.equal(await page.evaluate(() => document.getElementById('library').open), false);
      assert.equal(await page.evaluate(() => document.body.classList.contains('bare')), false);
      assert.equal(await page.evaluate(() => lab.bench.parts.size), partsBefore);
    });

    await check('dialogs (#create, #arduino) focus first input and restore focus on Escape', async () => {
      // #arduino via #libraries
      await page.evaluate(() => document.getElementById('libraries').focus());
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('arduino').open);
      await page.waitForFunction(() => document.activeElement?.id === 'wanted');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('arduino').open);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'libraries');

      // #create via #project menu
      await page.evaluate(() => document.getElementById('project').focus());
      await page.keyboard.press('Enter');
      await page.waitForSelector('[role="menu"]');
      await page.keyboard.press('n');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('create').open);
      await page.waitForFunction(() => document.activeElement?.id === 'create-name');
      // Modal input must suppress global editor shortcuts.
      const wideBefore = await page.evaluate(() => document.body.classList.contains('wide'));
      await page.keyboard.press('Control+e');
      await page.waitForTimeout(100);
      const wideAfter = await page.evaluate(() => document.body.classList.contains('wide'));
      assert.equal(wideAfter, wideBefore, 'Ctrl+E should stay inside the modal');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('create').open);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'project');
    });

    await check('inspector swatch radiogroup arrow navigation & probe Space on summary', async () => {
      // Ensure board1 is selected and open More settings if present
      await page.evaluate(() => lab.bench.select(lab.data.scene.parts.find(p => p.kind === 'led').id));
      await page.waitForFunction(() => !document.getElementById('inspector').hidden);
      const hasSwatches = await page.evaluate(() => !!document.querySelector('#inspector [role="radiogroup"]'));
      assert.ok(hasSwatches, 'LED inspector should show color swatch radiogroup');
      assert.ok(await page.evaluate(() => !!document.querySelector('#inspector [role="radiogroup"]').getAttribute('aria-label')));
      await page.evaluate(() => document.querySelector('#inspector [role="radio"][tabindex="0"]').focus());
      const firstLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      await page.keyboard.press('ArrowRight');
      const nextLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      assert.notEqual(nextLabel, firstLabel);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-checked')), 'true');

      // Space should toggle the focused details element only.
      const hasSummary = await page.evaluate(() => !!document.querySelector('#inspector summary'));
      if (hasSummary) {
        const openBefore = await page.evaluate(() => document.querySelector('#inspector details').open);
        const runBefore = await page.evaluate(() => document.getElementById('run').getAttribute('aria-label'));
        await page.evaluate(() => document.querySelector('#inspector summary').focus());
        await page.keyboard.press(' ');
        await page.waitForTimeout(150);
        const openAfter = await page.evaluate(() => document.querySelector('#inspector details').open);
        const runAfter = await page.evaluate(() => document.getElementById('run').getAttribute('aria-label'));
        assert.equal(runAfter,runBefore);
        assert.notEqual(openAfter,openBefore);
      }
    });

    await check('signals drawer tabs, badge accessible name, and focus restoration', async () => {
      await page.evaluate(() => document.getElementById('bench').focus());
      await page.keyboard.press('s');
      await page.waitForFunction(() => !document.getElementById('signals').hidden);
      await page.waitForFunction(() => document.activeElement?.id === 'tab-scope');
      assert.equal(await page.evaluate(() => document.querySelector('#shelf button[aria-controls="signals"]').getAttribute('aria-pressed')), 'true');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-plot');
      assert.equal(await page.evaluate(() => document.getElementById('plot').hidden), false);
      assert.equal(await page.evaluate(() => document.getElementById('scope').hidden), true);
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-chip');
      await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-scope');
      // Add a pin to scope and verify shelf signals aria-label reflects count
      const firstPinVal = await page.evaluate(() => {
        const opt = document.querySelector('#scope select.add option[value]:not([value=""])');
        return opt?.value || '';
      });
      if (firstPinVal) {
        await page.locator('#scope select.add').selectOption(firstPinVal);
        await page.waitForFunction(() => /1 watched/.test(document.querySelector('#shelf button[aria-controls="signals"]').getAttribute('aria-label')));
      }
      await page.keyboard.press('s');
      await page.waitForFunction(() => document.getElementById('signals').hidden);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'bench');
    });

    await check('splitters (#grip, #fold) resize via arrows and sync aria-valuenow', async () => {
      await page.evaluate(() => document.getElementById('grip').focus());
      const grip0 = await page.evaluate(() => Number(document.getElementById('grip').getAttribute('aria-valuenow')));
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(v => Number(document.getElementById('grip').getAttribute('aria-valuenow')) > v, grip0, { timeout: 5000 });
      await page.keyboard.press('ArrowRight');

      await page.evaluate(() => document.getElementById('fold').focus());
      const fold0 = await page.evaluate(() => Number(document.getElementById('fold').getAttribute('aria-valuenow')));
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction(v => Number(document.getElementById('fold').getAttribute('aria-valuenow')) > v, fold0, { timeout: 5000 });
      await page.keyboard.press('ArrowDown');
    });

    await check('bare mode (H) moves focus out of hidden controls and Escape restores', async () => {
      await page.evaluate(() => document.getElementById('project').focus());
      await page.keyboard.press('h');
      await page.waitForFunction(() => document.body.classList.contains('bare'));
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'bench');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.body.classList.contains('bare'));
    });

    await check('no pageerror or console.error during keyboard suite', async () => {
      assert.deepEqual(pageErrors, [], `pageerror: ${pageErrors.join(' | ')}`);
      assert.deepEqual(consoleErrors, [], `console.error: ${consoleErrors.join(' | ')}`);
    });

    const exited = once(instance.process(), 'exit');
    await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await Promise.race([exited, once(AbortSignal.timeout(12000), 'abort').then(() => { throw Error('Close timed out'); })]);
    instance = null;
    await waitForServerDown(port);

    console.log(`SUMMARY: ${checks.length} passed`);
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch(e => { console.error(e); process.exitCode = 1; });
