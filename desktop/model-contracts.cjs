// Run with xvfb-run -a node desktop/model-contracts.cjs. Keep pin fixtures independent
// of the runtime catalogue: several boards build their headers from catalog.pins.
const assert = require('node:assert/strict');
const { run } = require('./boards.cjs');

const order = {
  esp32c3: '5 6 7 8 9 10 20 21 5V GND 3V3 4 3 2 1 0',
  esp32s3: '3V3 3V3_2 RST 4 5 6 7 15 16 17 18 8 3 46 9 10 11 12 13 14 5V GND GND2 43 44 1 2 42 41 40 39 38 37 36 35 0 45 48 47 21 20 19 GND3 GND4',
  mega: 'NC IOREF RESET 3V3 5V GND GND2 VIN A0 A1 A2 A3 A4 A5 A6 A7 A8 A9 A10 A11 A12 A13 A14 A15 SCL SDA AREF GND3 D13 D12 D11 D10 D9 D8 D7 D6 D5 D4 D3 D2 D1 D0 D14 D15 D16 D17 D18 D19 D20 D21 5V2 5V3 D22 D23 D24 D25 D26 D27 D28 D29 D30 D31 D32 D33 D34 D35 D36 D37 D38 D39 D40 D41 D42 D43 D44 D45 D46 D47 D48 D49 D50 D51 D52 D53 GND4 GND5',
  esp32: 'EN 36 39 34 35 32 33 25 26 27 14 12 13 GND VIN 3V3 GND2 15 2 4 16 17 5 18 19 21 3 1 22 23',
  uno: 'NC IOREF RESET 3V3 5V GND GND2 VIN A0 A1 A2 A3 A4 A5 SCL SDA AREF GND3 D13 D12 D11 D10 D9 D8 D7 D6 D5 D4 D3 D2 D1 D0',
  nano: 'D12 D11 D10 D9 D8 D7 D6 D5 D4 D3 D2 GND2 RESET2 D0 D1 D13 3V3 AREF A0 A1 A2 A3 A4 A5 A6 A7 5V RESET GND VIN',
  promini: 'D1 D0 RESET GND D2 D3 D4 D5 D6 D7 D8 D9 RAW GND2 RESET2 5V A3 A2 A1 A0 D13 D12 D11 D10 A4 A5 A6 A7',
  nodemcu: 'A0 RSV1 RSV2 SD3 SD2 SD1 CMD SD0 CLK GND 3V3 EN RST GND2 VIN D0 D1 D2 D3 D4 3V3_2 GND3 D5 D6 D7 D8 RX TX GND4 3V3_3',
  d1mini: 'RST A0 D0 D5 D6 D7 D8 3V3 TX RX D1 D2 D3 D4 GND 5V',
  breadboard: '',
  router: '',
  laptop: '',
  supply: '+ -',
  battery9: '+ -',
  aa4: '+ -',
  resistor: '1 2',
  button: '1 2 1b 2b',
  slide: 'A C B',
  pot: '1 W 2',
  joystick: 'GND V+ VRX VRY SW',
  keypad: 'R1 R2 R3 R4 C1 C2 C3 C4',
  cap: '+ -',
  diode: 'A K',
  npn: 'E B C',
  mosfet: 'G D S',
  shift: 'Q1 Q2 Q3 Q4 Q5 Q6 Q7 GND Q7S MR SH ST OE DS Q0 V+',
  encoder: 'GND V+ SW DT CLK',
  ldr: '1 2',
  tmp36: 'V+ OUT GND',
  dht: 'V+ DAT NC GND',
  sonar: 'V+ TRIG ECHO GND',
  pir: 'V+ OUT GND',
  mpu: 'V+ GND SCL SDA XDA XCL AD0 INT',
  ds18b20: 'GND DAT V+',
  bme280: 'V+ GND SCL SDA',
  gas: 'V+ GND DO AO',
  oled: 'GND V+ SCL SDA',
  lcd: 'GND V+ SDA SCL',
  digit: 'E D K1 C DP G F K2 A B',
  clock4: 'CLK DIO V+ GND',
  tft: 'V+ GND CS RST DC MOSI SCK LED MISO',
  led: 'A K',
  rgb: 'R K G B',
  ring: 'V+ GND DIN',
  buzzer: '+ -',
  fbservo: 'GND V+ SIG FB',
  servo: 'GND V+ SIG',
  motor: '+ -',
  relay: 'V+ GND IN NC COM NO',
  l298n: 'OUT1 OUT2 OUT3 OUT4 12V GND 5V ENA IN1 IN2 IN3 IN4 ENB',
  stepper: 'IN1 IN2 IN3 IN4 - +',
  soil: 'GND V+ AO',
  waterlevel: 'AO V+ GND',
  flame: 'V+ GND DO AO',
  sound: 'AO GND V+ DO',
  hall: 'SIG V+ GND',
  tilt: 'DO V+ GND',
  touchpad: 'GND SIG V+',
  irrx: 'OUT GND V+',
  remote: '',
  rtc: 'GND V+ SDA SCL SQW 32K',
  matrix: 'V+ GND DIN CS CLK V+2 GND2 DOUT CS2 CLK2',
  pca9685: 'GND OE SCL SDA VCC V+ VT GT PWM0 PWM1 PWM2 PWM3 PWM4 PWM5 PWM6 PWM7 PWM8 PWM9 PWM10 PWM11 PWM12 PWM13 PWM14 PWM15 G0 G1 G2 G3 G4 G5 G6 G7 G8 G9 G10 G11 G12 G13 G14 G15 P0 P1 P2 P3 P4 P5 P6 P7 P8 P9 P10 P11 P12 P13 P14 P15',
  loadcell: 'GND DT SCK V+',
  rfid: 'SDA SCK MOSI MISO IRQ GND RST 3V3',
  meter: 'COM V A',
  funcgen: 'OUT GND',
};

async function contracts(page) {
  const report = await page.evaluate(async fixtures => {
    const T = await import('three');
    const { CATALOG, KINDS, make, BOARD_TOP } = await import('./parts/index.js');
    const expect = (ok, message) => { if (!ok) throw new Error(message); };
    const vector = v => v.length === 3 && v.every(Number.isFinite);
    const keys = o => Object.keys(o).sort().join(' ');
    expect(keys(fixtures) === keys(CATALOG), 'Missing pin fixture or catalogue entry');
    expect(keys(KINDS) === keys(CATALOG), 'Missing model imports: ' + Object.keys(CATALOG).filter(k => !KINDS[k]));
    const off = { value: 0, angle: 0, off: true, pins: {}, v: 0, key: null, mode: 'Off', volts: 0, ma: 0 };
    const on = {
      pins: { '5V': 5, '3V3': 3.3, D13: 5, D4: 0 }, resetHeld: true, value: 1, lit: true, on: true, powered: true,
      near: true, down: true, key: 0, keys: ['CH-'], sending: true, busy: true, angle: 180, rows: Array(8).fill(255), bright: 1,
      depth_mm: 40, grams: 5000, mode: 'Beep', text: '0.021', unit: 'Ω', beep: true, volts: 5, ma: 12,
      wifi: 'Joined Bench', name: 'Laptop', ip: '192.168.1.105', mqtt: ['sensor-1'], last: 'sensor/temp 22', v: 1, light: 1,
      led: 1, rgb: [12, 10, 8], leds: Array(24).fill([255, 128, 16]), segs: [255,255,255,255], hz: 440, rpm: 350,
      tilt: [12, 5], coils: [1, 0, 1, 0], duty: Array(16).fill(.05),
    };
    const active = new Set('esp32c3 esp32s3 mega promini waterlevel rtc matrix meter irrx remote flame sound hall tilt touchpad loadcell pca9685 funcgen rfid gas laptop uno nano nodemcu d1mini supply servo fbservo'.split(' '));
    const counts = {};
    for (const [kind, fixture] of Object.entries(fixtures)) {
      const group = new T.Group(), check = (ok, what) => expect(ok, kind + ' ' + what);
      const p = make(kind, group, { kind, id: kind, props: { firmware: true }, pose: { x: 0, y: 0, z: 0, r: 0 } });
      check(CATALOG[kind].pins.join(' ') === fixture, 'catalogue pin order');
      const names = fixture ? fixture.split(' ') : [];
      // The classic DevKit model walks the far bank in the opposite direction.
      if (kind === 'esp32') names.splice(15, 15, ...names.slice(15).reverse());
      check(p.pins.map(pin => pin.name).join(' ') === names.join(' '), 'model pin order');
      check(new Set(names).size === names.length, 'duplicate pin name');
      const places = new Set();
      for (const pin of p.pins) {
        const dir = pin.dir || [0,1,0];
        check(vector(pin.at) && vector(dir) && Math.abs(Math.hypot(...dir) - 1) < .001 && pin.fit, 'pin ' + pin.name);
        const key = [pin.frame?.uuid, ...pin.at].join();
        check(!places.has(key), 'coincident pin ' + pin.name); places.add(key);
      }
      if (kind === 'tmp36' || kind === 'ds18b20')
        check(p.pins.every(pin => !pin.dir[1]) && new Set(p.pins.map(pin => pin.dir.join())).size === 3, 'clips must clear the case and each other');
      const targets = [...(p.controls || []).map(c => c.mesh), ...(p.control?.meshes || (p.control ? [p.control.mesh] : []))];
      for (const m of targets) {
        check(m.isMesh && group.getObjectById(m.id) === m, 'unmounted control');
        m.visible = false;
      }
      const measure = state => {
        p.update(state); p.frame?.(); group.updateMatrixWorld(true);
        const bounds = new T.Box3(), dynamic = [], boxes = [];
        let triangles = 0, lamps = 0, dots = 0;
        group.traverse(o => {
          check(o.matrixWorld.elements.every(Number.isFinite), 'non-finite transform');
          if (o.userData.live) dynamic.push(o.visible, ...o.matrixWorld.elements);
        });
        group.traverseVisible(o => {
          if (!o.isMesh) return;
          const geo = o.geometry, n = o.isInstancedMesh ? o.count : 1;
          if (!n) return;
          const shape = o.isInstancedMesh ? o : geo;
          shape.computeBoundingBox();
          const box = shape.boundingBox.clone().applyMatrix4(o.matrixWorld);
          check(vector(box.min.toArray()) && vector(box.max.toArray()), 'non-finite mesh');
          bounds.union(box);
          triangles += n * (geo.index || geo.attributes.position).count / 3;
          if (o.isInstancedMesh) { dots += n; dynamic.push(n); }
          for (const m of [o.material].flat()) {
            check(m.isMaterial && Number.isFinite(m.opacity) && Number.isFinite(m.emissiveIntensity ?? 0), 'material');
            if (m.emissiveIntensity > 0 && m.emissive?.getHex()) lamps++;
            dynamic.push(m.emissive?.getHex(), m.map?.version, m.emissiveMap?.version, m.emissiveIntensity, m.opacity);
          }
        });
        for (const m of targets) {
          const box = new T.Box3().setFromObject(m).expandByScalar(-.001);
          check(!box.isEmpty() && !boxes.some(other => other.intersectsBox(box)), 'overlapping controls');
          boxes.push(box);
        }
        check(p.hull?.length, 'missing hull');
        for (const hull of p.hull) {
          const [w,h,d,x,y,z] = hull;
          check(hull.length === 6 && hull.every(Number.isFinite) && Math.min(w,h,d) > 0, 'invalid hull');
          check(bounds.intersectsBox(new T.Box3().setFromCenterAndSize(new T.Vector3(x,y,z), new T.Vector3(w,h,d))), 'detached hull');
        }
        check(Number.isInteger(triangles) && triangles > 0 && triangles <= 60000, triangles + ' visible triangles');
        return { triangles, lamps, dots, signature: JSON.stringify(dynamic) };
      };
      const a = measure(off), b = measure(kind === 'digit' ? { ...on, ma: Array(8).fill(10) } : on), c = measure(off);
      if (active.has(kind)) check(a.signature !== b.signature && b.signature !== c.signature, 'no live response');
      if (kind === 'esp32s3' || kind === 'esp32c3') {
        check(!a.lamps && b.lamps === 2 && !c.lamps && measure({}).lamps === 1, 'power and user LEDs');
        if (kind === 'esp32s3') check(measure({ rgb: [255,0,0] }).signature !== measure({ rgb: [0,0,255] }).signature, 'RGB color');
        check(p.controls.map(g => g.name).join() === 'EN,BOOT', 'reset and boot');
        for (const g of p.controls) {
          const y = g.mesh.parent.position.y;
          g.show(true); check(g.mesh.parent.position.y < y, g.name + ' pressed');
          g.show(false); check(g.mesh.parent.position.y === y, g.name + ' released');
        }
      }
      if (kind === 'gas') check(!a.lamps && measure({ lit: true }).lamps === 1 && b.lamps === 2 && !c.lamps, 'power and alarm lenses');
      if (kind === 'matrix') check(!a.dots && b.dots === 64 && !c.dots, 'matrix pixels');
      counts[kind] = Math.max(a.triangles, b.triangles, c.triangles);
      group.traverse(o => o.geometry?.dispose());
    }

    // Probe the mounted controls through the same ray test used by the pointer.
    const b = lab.bench, events = b.on, part = (kind, x = 0) => ({ id: kind, kind, props: { firmware: true }, pose: { x, z: 0, r: 0 } });
    const modules = 'oled bme280 mpu clock4 irrx flame sound hall tilt touchpad rtc waterlevel sonar pir encoder joystick dht gas rfid matrix tft relay'.split(' ');
    const mounted = {};
    let hits = 0;
    b.on = { ...events, change() {}, turned() {}, hover() {} };
    try {
      b.setScene({ parts: [part('breadboard'), part('promini', 90)] });
      const fit = b.findFit(b.parts.get('promini'), 0, 0, Math.PI/2, false);
      expect(fit && Math.abs(fit.y - BOARD_TOP) < .05, 'Pro Mini seating');
      const mini = b.plug(b.parts.get('promini'), fit), plugs = b.plugs();
      expect(plugs.length === 24 && new Set(plugs.map(p => p.b)).size === 24, 'Pro Mini plugged header rows');
      expect(mini.pins.slice(24).every(pin => b.free('promini.' + pin.name) === 'promini.' + pin.name), 'Pro Mini exposed pads');
      const testHit = (m, accept, label, front = false) => {
        const center = m.getWorldPosition(new T.Vector3());
        b.camera.position.copy(center).add(front ? new T.Vector3(0, 18, 130) : new T.Vector3(0, 130, 4));
        b.camera.lookAt(center); b.camera.updateMatrixWorld();
        const { x, y } = b.toScreen(center), h = b.hit({ clientX: x, clientY: y });
        expect(h && accept(h), label + ' unreachable, got ' + (h?.pin || h?.grip?.name || h?.control?.kind || 'body'));
        hits++;
      };
      expect(mini.controls[0]?.name === 'RESET', 'Pro Mini reset');
      testHit(mini.controls[0].mesh, h => h.grip === mini.controls[0], 'seated RESET');
      const devkits = ['esp32s3','esp32c3'];
      const spin = p => {
        const face = p.face || p.group, center = p.control.object.getWorldPosition(new T.Vector3());
        const axis = (x,y,z) => new T.Vector3(x,y,z).transformDirection(face.matrixWorld);
        b.camera.position.copy(center).addScaledVector(axis(0,1,0),100).addScaledVector(axis(0,0,1),10);
        b.camera.lookAt(center); b.camera.updateMatrixWorld();
        for (const [point, angle] of [[axis(1,0,0),0],[axis(0,0,1),90]]) {
          const { x,y } = b.toScreen(center.clone().addScaledVector(point,6));
          const actual = b.spinAngle(p, { clientX:x, clientY:y });
          expect(Number.isFinite(actual) && Math.abs(actual - angle) < 1, 'encoder angle ' + actual + ' expected ' + angle);
        }
      };
      for (const kind of [...modules, ...devkits]) {
        const twoRows = devkits.includes(kind);
        const names = fixtures[kind].split(' ').slice(0, kind === 'matrix' ? 5 : kind === 'relay' ? 3 : undefined);
        b.setScene({ parts: [part('breadboard'), part(kind, 100)] });
        const loose = b.parts.get(kind), fit = twoRows ? b.findFit(loose, 0, 0, Math.PI/2, false) : b.findFit(loose, 0, 8.89, 0, false);
        expect(fit && (twoRows || !b.findFit(loose, 0, 8.89, Math.PI/2, false)), kind + ' seating direction');
        if (kind === 'encoder') spin(loose);
        const v = b.plug(loose, fit);
        if (kind === 'encoder') spin(v);
        const verify = () => {
          const connections = b.plugs();
          expect(connections.map(w => w.a).join() === names.map(n => kind + '.' + n).join(), kind + ' leg order');
          expect(new Set(connections.map(w => w.b)).size === names.length, kind + ' duplicate holes');
          expect(connections.every(w => /^breadboard\.[a-j]/.test(w.b) && b.free(w.a) !== w.a && b.free(w.a) !== w.b), kind + ' routing');
          return connections.map(w => w.b);
        };
        const holes = verify();
        for (const s of [on, off]) {
          b.applyState({ [kind]: s }); v.group.updateMatrixWorld(true);
          if (v.control?.mesh)
            testHit(v.control.mesh, h => h.control === v.control, kind + ' standing ' + v.control.kind, true);
          let count = 0;
          v.group.traverseVisible(o => {
            expect(o.matrixWorld.elements.every(Number.isFinite), kind + ' mounted transform');
            if (o.isMesh) count += (o.geometry.index || o.geometry.attributes.position).count / 3 * (o.isInstancedMesh ? o.count : 1);
          });
          expect(count > 0 && count <= 60000, kind + ' mounted triangles ' + count);
          mounted[kind] = Math.max(mounted[kind] || 0, count);
          expect(verify().join() === holes.join(), kind + ' moving legs');
        }
        expect(v.hull.every(h => h.every(Number.isFinite) && h[4] >= h[1]/2 - .25), kind + ' seated hull');
        if (twoRows) {
          expect(new Set(holes.map(h => h.split('.')[1][0])).size === 2, kind + ' header banks');
          expect(v.pins.every(p => p.fit === 'joint') && new T.Box3().setFromObject(v.group).min.y < BOARD_TOP - 5, kind + ' legs down');
          for (const g of v.controls) testHit(g.mesh, h => h.grip === g, kind + ' seated ' + g.name);
          continue;
        }
        b.select(kind); b.rotateSelected();
        expect(verify().join() === [...holes].reverse().join(), kind + ' half turn');
        if (kind === 'encoder') spin(b.parts.get(kind));
        if (kind === 'matrix' || kind === 'relay') {
          const name = kind + '.' + v.pins[names.length].name;
          expect(b.free(name) === name && b.end(name).dir.y > .99, kind + ' exposed output row');
        }
        if (kind === 'oled') {
          const saved = structuredClone(b.scene);
          saved.wires.push({ a: 'oled.GND', b: 'breadboard.a1', color: '#333333' });
          b.setScene(saved);
          expect(verify().join() === [...holes].reverse().join() && b.scene.wires[0].a.startsWith('breadboard.'), 'saved OLED wire');
        }
      }
      for (const kind of [...devkits,'mega','nodemcu','remote','meter','funcgen','touchpad','hall','tilt','loadcell','rfid','soil','waterlevel','flame','sound']) {
        const wires = kind === 'nodemcu' ? [{ a: 'nodemcu.GND4', b: 'nodemcu.VIN', color: '#282828' }] : [];
        b.setScene({ parts: [part(kind)], wires });
        const p = b.parts.get(kind), c = p.control;
        if (kind === 'mega') {
          expect(p.pins.length === 86 && !p.legs && p.controls[0].name === 'RESET', 'Mega pinout and reset');
          expect(Math.abs(p.pins[34].at[0] - p.pins[33].at[0] - 4.064) < .001, 'Mega shield gap');
          expect(Math.abs(p.pins[51].at[0] - p.pins[50].at[0] - 2.54) < .001, 'Mega expansion pitch');
        }
        if (kind === 'nodemcu') expect(b.cables.length === 1 && p.controls.map(g => g.name).join() === 'RST,FLASH', 'NodeMCU with plugs');
        for (const g of p.controls || []) {
          testHit(g.mesh, h => h.grip === g, kind + ' ' + (g.name || g.prop));
          if (g.options) for (const [i, option] of g.options.entries()) {
            b.dial(kind, g, i, { clientX: 0, clientY: 0 });
            expect(p.spec.props[g.prop] === option || (p.spec.props[g.prop] == null && KINDS[kind].params[g.prop].default === option), kind + ' dial ' + option);
          }
        }
        if (kind === 'remote') {
          expect(c.meshes.length === 21, 'remote keys');
          const keys = 'CH- CH CH+ PREV NEXT PLAY - + EQ 0 100+ 200+ 1 2 3 4 5 6 7 8 9'.split(' ');
          const rest = c.meshes[0].parent.position.y;
          c.meshes.forEach((m, i) => {
            testHit(m, h => h.control === c && h.key === i, kind + ' key ' + i);
            p.update({ keys:[keys[i]] });
            expect(c.meshes.every((o,j) => (o.parent.position.y < rest) === (i === j)), 'pressed key ' + keys[i]);
          });
          p.update({ keys:[] });
          expect(c.meshes.every(m => m.parent.position.y === rest), 'remote released');
        } else if (c) {
          for (const state of [off, on]) {
            b.applyState({ [kind]: state }); p.group.updateMatrixWorld(true);
            testHit(c.mesh, h => h.control === c, kind);
          }
        }
      }
    } finally {
      clearTimeout(b.turning); b.setScene({ parts: [], wires: [] }); b.on = events;
    }
    return { counts, mounted, hits };
  }, order);
  assert.equal(Object.keys(report.counts).length, Object.keys(order).length);
  console.log('Visible triangles', JSON.stringify(report.counts));
  console.log('Mounted triangles', JSON.stringify(report.mounted));
  console.log('PASS model contracts:', Object.keys(order).length, 'kinds, pins, finite bounds, hulls, state transitions, budgets, Pro Mini seating,', report.hits, 'control hits');
}

run(contracts).catch(e => { console.error(e); process.exitCode = 1; });
