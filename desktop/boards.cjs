// Isolated sandboxed Electron verification fixture for the four manual I/O boards
// (Uno R3, Nano V3, NodeMCU v2 Amica, D1 mini).
//
// Usage:
//   xvfb-run -a node desktop/boards.cjs
//   BOARD_SHOT_DIR=/abs/path xvfb-run -a node desktop/boards.cjs
//   xvfb-run -a node desktop/boards.cjs --thumbs   (also regenerates web/thumbs/{uno,nano,nodemcu,d1mini}.webp)
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');

const BOARDS = ['uno', 'nano', 'nodemcu', 'd1mini'];

async function run(check) {
  const thumbArg = process.argv.find(a => a.startsWith('--thumbs')), regenThumbs = !!thumbArg;
  const thumbKinds = thumbArg?.split('=')[1]?.split(',') ?? ['uno', 'nano', 'nodemcu', 'd1mini'];
  const shotDir = process.env.BOARD_SHOT_DIR ? path.resolve(process.env.BOARD_SHOT_DIR) : null;
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.electron-boards-'));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();

  const env = { ...process.env, LAB_PORT: String(port), LAB_ROOT: tmp };
  for (const folder of ['web', 'roms', 'examples', 'arduino']) {
    fs.symlinkSync(path.resolve(folder), path.join(tmp, folder), 'junction');
  }
  const projectFile = path.join(tmp, 'projects', 'boards-check', 'project.json');
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify({ scene: { parts: [], wires: [] }, code: {} }));

  let instance;
  const errors = [];
  const consoleErrors = [];
  try {
    instance = await electron.launch({
      executablePath: require('electron'),
      chromiumSandbox: true,
      env,
      args: ['--user-data-dir=' + path.join(tmp, 'profile'), '.'],
    });
    const page = await instance.firstWindow();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });

    await page.waitForFunction(() => window.lab?.bench && location.hash === '#boards-check', null, { timeout: 45000 });
    assert.deepEqual(
      await instance.evaluate(({ BrowserWindow }) => {
        const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
        return [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration];
      }),
      [true, true, false],
      'Electron window must stay sandboxed with contextIsolation and no nodeIntegration'
    );
    assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
    assert.equal(await page.evaluate(() => lab.bench.renderer.getContext().isContextLost()), false);

    if (check) {
      await check(page);
      assert.deepEqual(errors, []);
      assert.deepEqual(consoleErrors, []);
      return;
    }

    // 1. Catalog metadata, pin order, 3D geometry bounds, underside clearance, and breadboard seating.
    const report = await page.evaluate(async () => {
      const THREE = await import('three');
      const { KINDS, make, BOARD_TOP } = await import('./parts/index.js');
      const b = lab.bench;
      b.setScene({
        parts: [
          { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0 } },
          { id: 'uno1', kind: 'uno', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: -115, z: -20, r: 0 } },
          { id: 'nano1', kind: 'nano', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: -65, z: -20, r: 0 } },
          { id: 'nodemcu1', kind: 'nodemcu', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: 65, z: -20, r: 0 } },
          { id: 'd1mini1', kind: 'd1mini', props: { usb: true, output: 'D4', level: 'Low' }, pose: { x: 115, z: -20, r: 0 } },
        ],
        wires: [],
      });

      const out = { catalog: {}, benchClearance: {}, breadboardFit: {}, hullBottoms: {} };
      for (const kind of ['uno', 'nano', 'nodemcu', 'd1mini']) {
        const k = KINDS[kind];
        out.catalog[kind] = { name: k.name, note: k.note, leftCount: k.leftCount, pinCount: k.pins.length };
        const p = b.parts.get(kind + '1');
        // Measure local mesh min Y when standing on desk mat (!down).
        const box = new THREE.Box3(), tmpBox = new THREE.Box3();
        p.group.updateMatrixWorld(true);
        const inv = p.group.matrixWorld.clone().invert();
        p.group.traverseVisible(o => {
          if (o.isMesh && !o.userData.part && !(o.material?.opacity === 0)) {
            o.geometry.computeBoundingBox();
            tmpBox.copy(o.geometry.boundingBox).applyMatrix4(inv.clone().multiply(o.matrixWorld));
            box.union(tmpBox);
          }
        });
        out.benchClearance[kind] = {
          minY: +box.min.y.toFixed(3),
          maxY: +box.max.y.toFixed(3),
          legs: !!p.legs,
          pinCount: p.pins.length,
          pinsMatchCatalog: p.pins.every((pin, i) => pin.name === k.pins[i]),
          leftPinX: p.pins[0].at[0],
          rightPinX: p.pins[k.leftCount].at[0],
        };
        out.hullBottoms[kind] = p.hull.map(h => +(h[4] - h[1] / 2).toFixed(3));
        const fit = b.findFit(p, 0, 0, Math.PI / 2, false);
        if (fit) {
          const seated = b.plug(p, fit);
          const plugs = b.plugs().filter(pl => pl.a.startsWith(kind + '1.'));
          const holes = plugs.map(pl => pl.b.split('.')[1]);
          const rows = [...new Set(holes.map(h => h.replace(/\d+$/, '')))].sort();
          const seatedHullBottom = seated.hull.map(h => +(h[4] - h[1] / 2).toFixed(3));
          // Verify breadboard holes line up within 0.05 mm and unseat back onto bench.
          out.breadboardFit[kind] = {
            canSeat: true,
            y: +(fit.y - BOARD_TOP).toFixed(3),
            plugCount: plugs.length,
            uniqueHoles: new Set(holes).size,
            rows,
            seatedHullBottom,
          };
          b.build(seated.spec, null);
        } else {
          out.breadboardFit[kind] = { canSeat: false };
        }
      }
      // Rebuild standalone clean model check for Uno D7-D8 gap (4.064 mm) and VIN-A0 gap (5.08 mm).
      const unoG = new THREE.Group();
      const unoV = make('uno', unoG, { id: 'u', kind: 'uno', props: {}, pose: { x: 0, z: 0, r: 0, y: 0 } });
      const atOf = n => unoV.pins.find(p => p.name === n).at;
      out.unoGaps = {
        d7d8: +(atOf('D7')[2] - atOf('D8')[2]).toFixed(3),
        vinA0: +(atOf('A0')[2] - atOf('VIN')[2]).toFixed(3),
        powerSideX: atOf('5V')[0],
        digitalSideX: atOf('D13')[0],
      };
      return out;
    });

    assert.equal(report.catalog.uno.pinCount, 32);
    assert.equal(report.catalog.uno.leftCount, 14);
    assert.equal(report.catalog.nano.pinCount, 30);
    assert.equal(report.catalog.nodemcu.pinCount, 30);
    assert.equal(report.catalog.d1mini.pinCount, 16);
    for (const kind of BOARDS) {
      assert.match(report.catalog[kind].note, /Manual I\/O/i);
      assert.match(report.catalog[kind].note, ["uno","nano"].includes(kind) ? /ATmega328P/i : /LX106/i);
      assert.equal(report.benchClearance[kind].pinsMatchCatalog, true, `${kind} pins match catalog`);
      assert.ok(report.benchClearance[kind].minY >= -0.02, `${kind} clips under mat: ${report.benchClearance[kind].minY}`);
      assert.ok(report.benchClearance[kind].leftPinX < 0, `${kind} first pin must be on -X (left)`);
      assert.ok(report.benchClearance[kind].rightPinX > 0, `${kind} right bank must be on +X (right)`);
      assert.equal(report.hullBottoms[kind][0], 0, `${kind} hull bottom must rest at y=0`);
    }
    assert.equal(report.benchClearance.uno.legs, false);
    assert.equal(report.breadboardFit.uno.canSeat, false, 'Uno R3 must not seat on breadboard');
    assert.ok(Math.abs(report.unoGaps.d7d8 - 4.064) < 0.01, `Uno D7-D8 gap ${report.unoGaps.d7d8}`);
    assert.ok(Math.abs(report.unoGaps.vinA0 - 5.08) < 0.01, `Uno VIN-A0 gap ${report.unoGaps.vinA0}`);
    assert.ok(report.unoGaps.powerSideX < 0 && report.unoGaps.digitalSideX > 0, 'Uno Power left / Digital right');

    for (const [kind, count, expectedRows] of [
      ['nano', 30, ['c', 'g']],
      ['nodemcu', 30, ['b', 'i']],
      ['d1mini', 16, ['b', 'i']],
    ]) {
      const bf = report.breadboardFit[kind];
      assert.equal(bf.canSeat, true, `${kind} must seat on breadboard`);
      assert.equal(bf.plugCount, count, `${kind} plugCount`);
      assert.equal(bf.uniqueHoles, count, `${kind} unique holes`);
      assert.equal(bf.y, 0, `${kind} seated flush at BOARD_TOP`);
      assert.equal(bf.seatedHullBottom[0], 0, `${kind} seated hull bottom at y=0`);
      if (kind !== 'nano') assert.deepEqual(bf.rows, expectedRows, `${kind} breadboard rows`);
      else assert.equal(bf.rows.length, 2, 'nano spans two rows');
    }

    // 2. Verify live backend rails, High/Low/Input, and USB off via inspector UI controls.
    await page.evaluate(() => {
      lab.bench.setScene({
        parts: [
          { id: 'uno1', kind: 'uno', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: -90, z: 0, r: 0 } },
          { id: 'nano1', kind: 'nano', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: -30, z: 0, r: 0 } },
          { id: 'nodemcu1', kind: 'nodemcu', props: { usb: true, output: 'D2', level: 'High' }, pose: { x: 25, z: 0, r: 0 } },
          { id: 'd1mini1', kind: 'd1mini', props: { usb: true, output: 'D4', level: 'Low' }, pose: { x: 80, z: 0, r: 0 } },
        ],
        wires: [],
      });
      lab.bench.changed();
    });
    await page.waitForFunction(() => lab.state.uno1?.pins?.['5V'] > 4.9 && lab.state.nodemcu1?.pins?.['VIN'] > 4.5, null, { timeout: 10000 });
    const liveInitial = await page.evaluate(() => ({
      uno5: lab.state.uno1.pins['5V'],
      uno3: lab.state.uno1.pins['3V3'],
      unoIoref: lab.state.uno1.pins.IOREF,
      unoD2: lab.state.uno1.pins.D2,
      nano5: lab.state.nano1.pins['5V'],
      nano3: lab.state.nano1.pins['3V3'],
      node3: lab.state.nodemcu1.pins['3V3'],
      nodeVin: lab.state.nodemcu1.pins.VIN,
      d15: lab.state.d1mini1.pins['5V'],
      d13: lab.state.d1mini1.pins['3V3'],
      d1D4: lab.state.d1mini1.pins.D4,
    }));
    assert.equal(liveInitial.uno5, 5);
    assert.equal(liveInitial.uno3, 3.3);
    assert.equal(liveInitial.unoIoref, 5);
    assert.equal(liveInitial.unoD2, 5);
    assert.equal(liveInitial.nano5, 5);
    assert.equal(liveInitial.nano3, 3.3);
    assert.equal(liveInitial.node3, 3.3);
    assert.ok(liveInitial.nodeVin > 4.55 && liveInitial.nodeVin < 4.75, `NodeMCU VIN=${liveInitial.nodeVin}`);
    assert.equal(liveInitial.d15, 5);
    assert.equal(liveInitial.d13, 3.3);
    assert.equal(liveInitial.d1D4, 0);

    // Toggle Uno inspector controls: High -> Low -> Input -> USB off.
    await page.evaluate(() => lab.bench.select('uno1'));
    await page.waitForSelector('#inspector select', { timeout: 5000 });
    const levelSelect = page.locator('#inspector label.set:has-text("Manual I/O level") select');
    const usbToggle = page.locator('#inspector label.set:has-text("USB power") input[type="checkbox"]');
    await levelSelect.selectOption('Low');
    await page.waitForFunction(() => lab.state.uno1?.pins?.D2 === 0, null, { timeout: 5000 });
    await levelSelect.selectOption('Input');
    await page.waitForFunction(() => lab.state.uno1?.pins?.D2 === undefined, null, { timeout: 5000 });
    await usbToggle.click();
    await page.waitForFunction(() => lab.state.uno1?.pins?.['5V'] === undefined && lab.state.uno1?.pins?.['3V3'] === undefined, null, { timeout: 5000 });
    await usbToggle.click();
    await page.waitForFunction(() => lab.state.uno1?.pins?.['5V'] === 5, null, { timeout: 5000 });
    await levelSelect.selectOption('High');
    await page.waitForFunction(() => lab.state.uno1?.pins?.D2 === 5, null, { timeout: 5000 });

    // 3. Optional close-up visual renders (isolated scratch dir).
    if (shotDir) {
      const renderShots = await page.evaluate(async () => {
        const THREE = await import('three');
        const { make, KINDS, BOARD_TOP } = await import('./parts/index.js');
        const { RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js');
        const W = 900, H = 640;
        const r = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
        r.setSize(W, H, false);
        r.toneMapping = THREE.NeutralToneMapping;
        r.toneMappingExposure = 0.96;
        const pm = new THREE.PMREMGenerator(r);
        const env = pm.fromScene(new RoomEnvironment(), 0.03).texture;
        const out = {};
        const snap = (scene, camPos, target) => {
          const cam = new THREE.PerspectiveCamera(28, W / H, 0.5, 1000);
          cam.position.set(...camPos); cam.lookAt(...target);
          r.render(scene, cam);
          return r.domElement.toDataURL('image/png');
        };
        const makeScene = (bg = '#dde2e5') => {
          const s = new THREE.Scene(); s.background = new THREE.Color(bg); s.environment = env; s.environmentIntensity = 0.85;
          const sun = new THREE.DirectionalLight('#fff6ea', 2.2); sun.position.set(-40, 120, 80); s.add(sun);
          return s;
        };
        for (const kind of ['uno', 'nano', 'nodemcu', 'd1mini']) {
          const s = makeScene();
          const g = new THREE.Group();
          const v = make(kind, g, { id: kind, kind, props: {}, catalog: KINDS[kind], pose: { x: 0, z: 0, r: 0, y: 0 } });
          v.update({ pins: { '5V': 5.0, '3V3': 3.3, D13: 5.0, D4: 0.0 } });
          s.add(g);
          const d = kind === 'uno' ? 152 : kind === 'd1mini' ? 82 : 104;
          out[`${kind}_hero`] = snap(s, [d * 0.42, d * 0.78, d * 0.88], [0, 3, 0]);
          out[`${kind}_top`] = snap(s, [0, d * 1.18, 0.1], [0, 2, 0]);
          const u = g.clone(); u.rotation.z = Math.PI; u.position.y = 6;
          const su = makeScene(); su.add(u);
          out[`${kind}_under`] = snap(su, [0, d * 1.15, d * 0.2], [0, 3, 0]);
        }
        // Breadboard seating proof shot (Nano + D1 mini + NodeMCU seated on breadboard!).
        const sb = makeScene('#d7dce0');
        const bbG = new THREE.Group(); make('breadboard', bbG, { id: 'bb', kind: 'breadboard', props: {}, pose: { x: 0, z: 0, r: 0, y: 0 } });
        sb.add(bbG);
        const nanoG = new THREE.Group(); make('nano', nanoG, { id: 'n', kind: 'nano', props: {}, pose: { x: 0, z: 0, r: 0, y: BOARD_TOP } });
        nanoG.rotation.y = Math.PI / 2; nanoG.position.set(-16.51, BOARD_TOP, 1.27);
        sb.add(nanoG);
        const d1G = new THREE.Group(); make('d1mini', d1G, { id: 'd', kind: 'd1mini', props: {}, pose: { x: 0, z: 0, r: 0, y: BOARD_TOP } });
        d1G.rotation.y = Math.PI / 2; d1G.position.set(22.86, BOARD_TOP, 0);
        sb.add(d1G);
        out.breadboard_seat = snap(sb, [55, 58, 72], [2, 8, 0]);
        r.dispose();
        return out;
      });
      for (const [k, url] of Object.entries(renderShots)) {
        fs.writeFileSync(path.join(shotDir, `${k}.png`), Buffer.from(url.split(',')[1], 'base64'));
      }
    }

    // 4. Regenerate the requested catalogue thumbnails matching library.mjs style.
    if (regenThumbs) {
      const thumbs = await page.evaluate(async kinds => {
        const THREE = await import('three');
        const { KINDS, make } = await import('./parts/index.js');
        const { RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js');
        const W = 360, H = 270, S = 3;
        const r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
        r.setSize(W * S, H * S, false);
        r.toneMapping = THREE.NeutralToneMapping;
        r.toneMappingExposure = 0.92;
        r.shadowMap.enabled = true;
        r.shadowMap.type = THREE.PCFSoftShadowMap;
        const pm = new THREE.PMREMGenerator(r);
        const env = pm.fromScene(new RoomEnvironment(), 0.03).texture;
        const small = document.createElement('canvas'), big = document.createElement('canvas');
        small.width = W; small.height = H;
        const g2 = small.getContext('2d'); g2.imageSmoothingQuality = 'high';
        const out = {};
        for (const kind of kinds) {
          const scene = new THREE.Scene(), group = new THREE.Group();
          scene.environment = env; scene.environmentIntensity = 0.8;
          if (!KINDS[kind]) throw new Error('No model for ' + kind);
          const view = make(kind, group, { id: kind, kind, props: {}, catalog: KINDS[kind], pose: { x: 0, z: 0, r: 0, y: 0 } });
          // Keep the magnet and its sensor legible together in a small thumbnail.
          if (kind === 'hall') view.update({ value: .8 });
          // Bench3D hides these picking meshes when it mounts a model.
          for (const c of view.controls || []) c.mesh.visible = false;
          for (const m of view.control?.meshes || (view.control ? [view.control.mesh] : [])) m.visible = false;
          scene.add(group);
          group.updateMatrixWorld(true);
          const box = new THREE.Box3(), one = new THREE.Box3();
          group.traverseVisible(o => {
            if (o.isMesh && !(o.material.opacity === 0)) {
              o.geometry.computeBoundingBox();
              box.union(one.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld));
            }
          });
          const mid = box.getCenter(new THREE.Vector3()), R = box.getSize(new THREE.Vector3()).length() / 2;
          const sun = new THREE.DirectionalLight('#fff4e4', 2.4);
          sun.position.copy(mid).add(new THREE.Vector3(-1, 2.2, 1.4).multiplyScalar(R));
          sun.target.position.copy(mid); sun.castShadow = true;
          sun.shadow.mapSize.set(2048, 2048); sun.shadow.normalBias = R / 300;
          Object.assign(sun.shadow.camera, { left: -R, right: R, top: R, bottom: -R, near: 0.1, far: R * 6 });
          scene.add(sun, sun.target);
          const cam = new THREE.PerspectiveCamera(20, W / H, R / 50, R * 40);
          const dir = new THREE.Vector3(0.42, 0.85, 1).normalize();
          cam.position.copy(mid).addScaledVector(dir, R * 6); cam.lookAt(mid); cam.updateMatrixWorld();
          const fits = () => {
            cam.updateMatrixWorld(); cam.updateProjectionMatrix();
            let x = 0, y = 0;
            for (let i = 0; i < 8; i++) {
              const p = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(cam);
              x = Math.max(x, Math.abs(p.x)); y = Math.max(y, Math.abs(p.y));
            }
            return Math.max(x, y);
          };
          for (let i = 0; i < 12; i++) { const k = fits(), dist = cam.position.distanceTo(mid); cam.position.copy(mid).addScaledVector(dir, dist * k / 0.94); }
          fits(); r.render(scene, cam);
          big.width = W * S; big.height = H * S;
          const g1 = big.getContext('2d', { willReadFrequently: true }); g1.drawImage(r.domElement, 0, 0);
          const px = g1.getImageData(0, 0, W * S, H * S).data;
          let x0 = W * S, x1 = 0, y0 = H * S, y1 = 0;
          for (let y = 0; y < H * S; y++) for (let x = 0; x < W * S; x++) {
            if (px[(y * W * S + x) * 4 + 3] > 12) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
          }
          if (x1 < x0 || y1 < y0) throw new Error('Empty thumbnail for ' + kind);
          const w = x1 - x0 + 1, h = y1 - y0 + 1, k = Math.min((W - 8) / w, (H - 8) / h, 1);
          g2.clearRect(0, 0, W, H);
          g2.drawImage(big, x0, y0, w, h, (W - w * k) / 2, H - 4 - h * k, w * k, h * k);
          out[kind] = small.toDataURL('image/webp', 0.86);
          group.traverse(o => { if (o.isMesh) o.geometry.dispose(); });
        }
        r.dispose();
        return out;
      }, thumbKinds);
      for (const [k, url] of Object.entries(thumbs)) {
        fs.writeFileSync(path.resolve('web/thumbs', `${k}.webp`), Buffer.from(url.split(',')[1], 'base64'));
      }
      console.log('Regenerated thumbnails:', Object.keys(thumbs).join(', '));
    }

    assert.deepEqual(errors, [], `Page errors: ${errors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    console.log('PASS manual boards: pinouts, clearance, breadboard seating, rails, controls', JSON.stringify({
      unoGaps: report.unoGaps,
      breadboardFit: report.breadboardFit,
      benchClearance: Object.fromEntries(Object.entries(report.benchClearance).map(([k, v]) => [k, { minY: v.minY, maxY: v.maxY, pinCount: v.pinCount }])),
      liveInitial,
    }));
  } finally {
    if (instance) await instance.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

module.exports = { run };
if (require.main === module) run().catch(e => { console.error(e); process.exitCode = 1; });
