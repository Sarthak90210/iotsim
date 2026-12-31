// Fixture-based unit tests for web/instruments.js: serial plotter parsing (`numbers`),
// `Plot` graph scaling/layout/buffering/boot filtering, `Scope` edge/PWM decoding/triggering/drawing,
// helper readouts (`time`, `level`, `strength`, `mini`), and `chip` processor debug view.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const repoRoot = new URL('..', import.meta.url);
const readText = rel => readFileSync(new URL(rel, repoRoot), 'utf8');

function makeNode(tag, props = {}) {
  const listeners = {};
  const classes = new Set((props.className || '').split(/\s+/).filter(Boolean));
  const styleProps = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    attributes: {},
    textContent: props.textContent ?? '',
    value: props.value ?? '',
    hidden: props.hidden ?? false,
    clientWidth: props.clientWidth ?? 600,
    clientHeight: props.clientHeight ?? 200,
    width: 0,
    height: 0,
    offsetWidth: 120,
    offsetHeight: 40,
    style: {
      setProperty: (k, v) => styleProps.set(k, v),
      getPropertyValue: k => styleProps.get(k) ?? '',
    },
    classList: {
      toggle: (cls, force) => {
        const on = force === undefined ? !classes.has(cls) : Boolean(force);
        if (on) classes.add(cls); else classes.delete(cls);
        return on;
      },
      contains: cls => classes.has(cls),
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter(f => f !== fn); },
    dispatch(type, evt = {}) { for (const fn of listeners[type] || []) fn(evt); },
    setPointerCapture() {},
    append(...items) {
      for (const item of items) this.children.push(typeof item === 'string' ? makeNode('#text', { textContent: item }) : item);
      syncDerived(this);
    },
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    },
    querySelector(sel) {
      const want = sel.startsWith('.') ? n => n.classList.contains(sel.slice(1)) : n => n.tagName === sel.toUpperCase();
      const visit = n => {
        for (const c of n.children) {
          if (want(c)) return c;
          const hit = visit(c);
          if (hit) return hit;
        }
        return null;
      };
      return visit(this);
    },
    get childElementCount() { return this.children.length; },
    get lastChild() { return this.children.at(-1) ?? null; },
  };
  Object.assign(node, props);
  if (props.className) node.className = props.className;
  syncDerived(node);
  return node;
}

function syncDerived(node) {
  if (node.tagName === 'SELECT' && node.children.length && !node.value) {
    const sel = node.children.find(o => o.selected);
    node.value = sel ? sel.value : node.children[0].value ?? '';
  }
}

function makeCanvas(w = 646, h = 220) {
  const ops = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'round',
    lineCap: 'round',
    font: '',
    textAlign: 'left',
    textBaseline: 'middle',
    setTransform(...args) { ops.push(['setTransform', ...args]); },
    clearRect(...args) { ops.length = 0; ops.push(['clearRect', ...args]); },
    beginPath() { ops.push(['beginPath']); },
    moveTo(x, y) { ops.push(['moveTo', x, y]); },
    lineTo(x, y) { ops.push(['lineTo', x, y]); },
    rect(x, y, rw, rh) { ops.push(['rect', x, y, rw, rh]); },
    fillRect(x, y, rw, rh) { ops.push(['fillRect', x, y, rw, rh]); },
    stroke() { ops.push(['stroke', this.strokeStyle, this.lineWidth]); },
    fillText(text, x, y) { ops.push(['fillText', String(text), x, y, this.textAlign]); },
  };
  const canvas = makeNode('canvas', { clientWidth: w, clientHeight: h });
  canvas.getContext = () => ctx;
  canvas._ops = ops;
  return { canvas, ops, ctx };
}

function loadInstruments() {
  const dom = {
    devicePixelRatio: 1,
    innerWidth: 1280,
    document: {
      createElement: tag => makeNode(tag),
      createTextNode: text => makeNode('#text', { textContent: text }),
    },
    Option: class {
      constructor(text, value = text, _def = false, selected = false) {
        this.textContent = text;
        this.value = String(value);
        this.selected = Boolean(selected);
      }
    },
    ResizeObserver: class { observe() {} },
  };
  const uiStub = `
    const el = (tag, props = {}, ...children) => {
      const n = document.createElement(tag);
      for (const [k, v] of Object.entries(props)) {
        if (k === 'className') {
          for (const c of String(v).split(/\\s+/).filter(Boolean)) n.classList.toggle(c, true);
          n.className = v;
        } else n[k] = v;
      }
      n.append(...children);
      return n;
    };
    const iconButton = (_icon, label, onclick) => el('button', { title: label, onclick });
    const words = end => end.replace('.', ' ');
    const nameOf = id => id;
  `;
  const instSrc = readText('web/instruments.js').replace(
    "import { el, iconButton, words, nameOf } from './ui.js';",
    uiStub,
  );
  // Load via data URL? No, Node supports vm.SourceTextModule only behind a flag, so rewrite exports for vm.
  const cjsSrc = instSrc
    .replace(/^export function /gm, 'function ')
    .replace(/^export class /gm, 'class ')
    + '\nmodule.exports = { time, level, strength, mini, Scope, numbers, Plot, chip };\n';
  const mod = { exports: {} };
  vm.runInNewContext(cjsSrc, { ...dom, module: mod, exports: mod.exports });
  return { ...mod.exports, makeNode, makeCanvas };
}

const inst = loadInstruments();
const plain = v => JSON.parse(JSON.stringify(v));

test('time() formats microseconds across units', () => {
  assert.equal(inst.time(0), '0');
  assert.equal(inst.time(50), '50 us');
  assert.equal(inst.time(1500), '1.5 ms');
  assert.equal(inst.time(20000), '20 ms');
  assert.equal(inst.time(2_500_000), '2.5 s');
  assert.equal(inst.time(-250), '-250 us');
});

test('numbers() parses real sketch outputs and rejects hex/time metadata', () => {
  // Exact printf formats from lab/tests/sketches/*.ino
  assert.deepEqual(
    plain(inst.numbers('btn=1 bare=12 pot=1650 ldr=512 tmp=720 dac=1656')),
    [['btn', 1], ['bare', 12], ['pot', 1650], ['ldr', 512], ['tmp', 720], ['dac', 1656]],
  );
  assert.deepEqual(
    plain(inst.numbers('cm=40.0 t=22.0 h=61.0 pir=0 moves=0')),
    [['cm', 40], ['t', 22], ['h', 61], ['pir', 0], ['moves', 0]],
  );
  assert.deepEqual(
    plain(inst.numbers('angle: 42.5, err: -1.25e-1')),
    [['angle', 42.5], ['err', -0.125]],
  );
  assert.deepEqual(
    plain(inst.numbers('  1.5, -2.5; 3e2  4,')),
    [['value 1', 1.5], ['value 2', -2.5], ['value 3', 300], ['value 4', 4]],
  );
  // Real boot/status lines must not fabricate numeric values
  assert.deepEqual(plain(inst.numbers('rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)')), []);
  assert.deepEqual(plain(inst.numbers('delivery ok after 1018 us')), []);
  assert.deepEqual(plain(inst.numbers('time=12:34:56 temp=23.4')), [['temp', 23.4]]);
  assert.deepEqual(plain(inst.numbers('addr=0x400d1234 val=7')), [['val', 7]]);
  assert.deepEqual(plain(inst.numbers('0x12: 34')), []);
  assert.deepEqual(plain(inst.numbers('10ms: 5')), []);
  assert.deepEqual(plain(inst.numbers('')), []);
  assert.deepEqual(plain(inst.numbers('   ')), []);
});

test('numbers() handles real repository serial fixtures', () => {
  // Real emulator ADC output fixture from engine/docs/evidence/adc-host-2026-10-02/serial.txt
  const adcLines = readText('engine/docs/evidence/adc-host-2026-10-02/serial.txt').split(/\r?\n/);
  const parsedAdc = adcLines.filter(l => l.startsWith('ADC ') && l.includes('raw=')).map(l => inst.numbers(l));
  assert.equal(parsedAdc.length, 16);
  assert.deepEqual(plain(parsedAdc[0]), [['ADC A pin', 0], ['raw', 722], ['mv', 500]]);
  assert.deepEqual(plain(parsedAdc[3]), [['ADC D pin', 0], ['raw', 3072], ['mv', 2081]]);
  assert.deepEqual(plain(parsedAdc[15]), [['ADC D pin', 11], ['raw', 3072], ['mv', 2718]]);

  // Real physical ESP32-C3 and ESP32-C6 hardware console logs (no accidental hex/time parsing)
  for (const rel of ['engine/hw/c3-hello-world-real.txt', 'engine/hw/c6-hello-world-real.txt']) {
    const lines = readText(rel).split(/\r?\n/);
    const rst = lines.find(l => l.startsWith('rst:'));
    const saved = lines.find(l => l.startsWith('Saved PC:'));
    const spiwp = lines.find(l => l.startsWith('SPIWP:'));
    const entry = lines.find(l => l.startsWith('entry '));
    const compile = lines.find(l => l.includes('compile time '));
    assert.deepEqual(plain(inst.numbers(rst)), [], `${rel}: ${rst}`);
    assert.deepEqual(plain(inst.numbers(saved)), [], `${rel}: ${saved}`);
    assert.deepEqual(plain(inst.numbers(spiwp)), [], `${rel}: ${spiwp}`);
    assert.deepEqual(plain(inst.numbers(entry)), [], `${rel}: ${entry}`);
    assert.deepEqual(plain(inst.numbers(compile)), [], `${rel}: ${compile}`);
  }
});

test('Plot filters boot banners, buffers partial lines, scales axes, plots points, and snaps tooltip', () => {
  const { canvas, ops } = inst.makeCanvas(656, 220); // plot width = 656 - 56 - 8 = 592
  const legend = inst.makeNode('ul');
  const span = inst.makeNode('select', { className: 'span', value: '10' });
  const root = inst.makeNode('div', { className: 'pane unused' });
  root.append(legend, span, canvas);
  const tip = inst.makeNode('div', { hidden: true });
  const plot = new inst.Plot(root, tip);
  plot.show('b1');

  // Boot banner including numeric-looking lines must be completely suppressed
  plot.feed('b1', [
    'ets Jun  8 2016 00:22:57',
    'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)',
    'configsip: 0, SPIWP:0xee',
    'mode:DIO, clock div:2',
    'load:0x3fff0030,len:1184',
    'entry 0x400805e8',
    'angle: 0, mv: ',
  ].join('\n'), 100);
  assert.equal(root.classList.contains('unused'), true, 'boot banner must not create series');

  // Complete the buffered partial line and add two more samples
  plot.feed('b1', '500\nangle: 90, mv: 1500\n', 1100);
  plot.feed('b1', 'angle: 180, mv: 2500\n', 2100);
  assert.equal(root.classList.contains('unused'), false);

  const series = plot.boards.b1.series;
  assert.equal(series.length, 2);
  assert.deepEqual(plain(series.map(s => s.name)), ['angle', 'mv']);
  assert.deepEqual(plain(series[0].points.map(p => p[1])), [0, 90, 180]);
  assert.deepEqual(plain(series[1].points.map(p => p[1])), [500, 1500, 2500]);

  // Verify legend names and latest values
  assert.equal(legend.children.length, 2);
  assert.equal(legend.children[0].children[1].textContent, 'angle');
  assert.equal(legend.children[0].lastChild.textContent, 180);
  assert.equal(legend.children[1].children[1].textContent, 'mv');
  assert.equal(legend.children[1].lastChild.textContent, 2500);

  // Verify Y labels include 0 and >= 2500, and polyline strokes exist for both series
  const yLabels = ops.filter(o => o[0] === 'fillText' && o[4] === 'right' && o[1] !== 'latest').map(o => Number(o[1]));
  assert.ok(yLabels.includes(0), `expected 0 in Y axis labels: ${yLabels}`);
  assert.ok(Math.max(...yLabels) >= 2500, `expected >= 2500 in Y axis labels: ${yLabels}`);
  const strokes = ops.filter(o => o[0] === 'stroke' && o[2] === 2);
  assert.equal(strokes.length, 2, 'expected one polyline stroke per series');

  // Hover near latest timestamp snaps tooltip to last sample
  canvas.dispatch('pointermove', { offsetX: 640, offsetY: 100, clientX: 640, clientY: 100 });
  assert.equal(tip.hidden, false);
  const tipRows = tip.children.slice(1).map(r => [r.children[1].textContent, r.children[2].textContent]);
  assert.deepEqual(tipRows, [['180', 'angle'], ['2500', 'mv']]);

  // Series cap at 6, board isolation, and clear()
  plot.feed('b1', 's1=1 s2=2 s3=3 s4=4 s5=5\n', 2200);
  assert.equal(plot.boards.b1.series.length, 6, 'plot caps series at 6 palette slots');
  plot.feed('b2', 'volts=3.3\n', 2200);
  plot.show('b2');
  assert.equal(plot.boards.b2.series.length, 1);
  assert.equal(legend.children.length, 1);
  plot.clear('b1');
  assert.equal(plot.boards.b1, undefined);
  assert.equal(plot.boards.b2.series.length, 1);

  // Point trimming past 20,000 samples
  const bulk = Array.from({ length: 20_005 }, (_, i) => `k=${i}\n`).join('');
  plot.feed('b3', bulk, 5000);
  assert.ok(plot.boards.b3.series[0].points.length <= 20_000);
  assert.ok(plot.boards.b3.series[0].points.length > 10_000);
});

test('Scope decodes divider DC, PWM phases, GPIO edges, trigger view, hold, compression, and tooltip', () => {
  const { canvas, ops } = inst.makeCanvas(646, 220); // trace width = 646 - 46 = 600
  const ul = inst.makeNode('ul');
  const add = inst.makeNode('select', { className: 'add' });
  const span = inst.makeNode('select', { className: 'span' });
  const trigger = inst.makeNode('select', { className: 'trigger' });
  const hold = inst.makeNode('button', { className: 'hold' });
  const root = inst.makeNode('div', { className: 'pane unused' });
  root.append(ul, add, span, trigger, hold, canvas);
  const tip = inst.makeNode('div', { hidden: true });
  const changed = [];
  const scope = new inst.Scope(root, tip, pins => changed.push(pins), () => '#338ced');

  scope.toggle('r1.2'); // DC divider midpoint 3.333 V
  scope.toggle('b.25'); // 50 Hz 7.5% servo PWM (1.5 ms)
  scope.toggle('b.18'); // 5000 Hz 25% PWM (50 us)
  scope.toggle('b.17'); // GPIO pulse train (50 Hz, 10% duty)
  assert.deepEqual(plain(changed.at(-1)), ['r1.2', 'b.25', 'b.18', 'b.17']);

  // Exact payloads emitted by Bench::seen()
  scope.feed({
    pins: ['r1.2', 'b.25', 'b.18', 'b.17'],
    us: 100_000,
    events: [
      [0, 0, 3.333],
      [1, 0, 50, [[0.075, 3.29], [1.0, 0.0]]],
      [2, 0, 5000, [[0.25, 3.29], [1.0, 0.0]]],
      [3, 0, 0.0],
      [3, 5000, 3.3],
      [3, 7000, 0.0],
      [3, 25000, 3.3],
      [3, 27000, 0.0],
      [3, 45000, 3.3],
      [3, 47000, 0.0],
      [3, 65000, 3.3],
      [3, 67000, 0.0],
      [3, 85000, 3.3],
      [3, 87000, 0.0],
    ],
  });

  // Readout text on each lane
  assert.equal(scope.channels[0].says.textContent, '3.33 V');
  assert.equal(scope.channels[1].says.textContent, '0.00 to 3.29 V, 50 Hz, high 7.5%, 1.5 ms');
  assert.equal(scope.channels[2].says.textContent, '0.00 to 3.29 V, 5 kHz, high 25%, 50 us');
  assert.equal(scope.channels[3].says.textContent, '0.00 to 3.30 V, 50 Hz, high 10.0%');

  // Helper readouts
  assert.equal(inst.level(scope.channels[0].events), '3.33 V');
  assert.equal(inst.level(scope.channels[1].events), '1.50 ms');
  assert.equal(inst.level(scope.channels[2].events), '25%');
  assert.ok(Math.abs(inst.strength(scope.channels[0].events, 100_000) - 1.0) < 1e-6);
  assert.ok(Math.abs(inst.strength([{ t: 0, v: 1.65 }], 0) - 0.5) < 1e-6);

  // Trigger on b.25 aligns rising edge at 10% across the 50 ms window
  scope.trigger = 'b.25';
  const [t0, t1, edge] = scope.view();
  assert.equal(edge, 40_000);
  assert.equal(t0, 35_000);
  assert.equal(t1, 85_000);

  // Hover inside the first 50 us of the triggered cycle (t = 40_225 us): b.25 and b.18 are high, b.17 is low
  canvas.dispatch('pointermove', { offsetX: 46 + 600 * 0.1045, offsetY: 50, clientX: 200, clientY: 100 });
  assert.equal(tip.hidden, false);
  const vals = tip.children.slice(1).map(r => r.children[1].textContent);
  assert.deepEqual(vals, ['3.33 V', '3.29 V', '3.29 V', '0.00 V']);

  // Zoomed out to 5 s compresses 5 kHz PWM into filled envelope rectangles
  scope.span = 5e6;
  scope.draw();
  assert.ok(ops.some(o => o[0] === 'fillRect'), 'expected compressed PWM band fillRect');

  // Zoomed in to 500 us expands 5 kHz PWM into crisp segments without fillRect
  scope.span = 500;
  scope.draw();
  assert.equal(ops.some(o => o[0] === 'fillRect'), false, 'expected expanded PWM waveform segments');

  // Freeze holds the view even when time advances
  scope.span = 5e4;
  scope.freeze(true);
  const heldView = plain(scope.view());
  scope.feed({ pins: ['r1.2'], us: 200_000, events: [[0, 150_000, 1.11]] });
  assert.deepEqual(plain(scope.view()), heldView);
  assert.equal(hold.getAttribute('aria-pressed'), 'true');
  scope.freeze(false);
  assert.equal(hold.getAttribute('aria-pressed'), 'false');

  // mini() renders both PWM and DC waveforms cleanly
  const miniCanvas = inst.makeCanvas(120, 36);
  inst.mini(miniCanvas.ctx, 120, 36, scope.channels[1].events, 100_000, '#338ced');
  assert.ok(miniCanvas.ops.some(o => o[0] === 'stroke'));
  inst.mini(miniCanvas.ctx, 120, 36, scope.channels[0].events, 100_000, '#e76624');
  assert.ok(miniCanvas.ops.some(o => o[0] === 'stroke'));
});

test('chip() renders dual-core debug registers, disassembly, and summary', () => {
  const root = inst.makeNode('div');
  inst.chip(root, null);
  assert.match(root.children[0].textContent, /off or has no program/i);

  inst.chip(root, {
    mips: 12.4,
    cycles: 240_000_000,
    cores: [
      {
        pc: '400d1234',
        ps: '00060020',
        in: 'loop + 0x10',
        from: 'loopTask',
        waiting: false,
        a: Array.from({ length: 16 }, (_, i) => i.toString(16).padStart(8, '0')),
        code: [['400d1234', 'movi a2, 1'], ['400d1237', 'retw.n']],
      },
      {
        pc: '40081200',
        ps: '00060023',
        in: 'prvIdleTask',
        from: 'vPortTaskWrapper',
        waiting: true,
        a: Array.from({ length: 16 }, () => '00000000'),
        code: [['40081200', 'waiti 0']],
      },
    ],
  });
  assert.equal(root.children.length, 3);
  assert.equal(root.children[0].children[0].textContent, 'Core 0');
  assert.equal(root.children[1].children[0].textContent, 'Core 1, asleep until an interrupt');
  assert.match(root.children[0].children[1].textContent, /loop \+ 0x10, called from loopTask/);
  assert.match(root.children[2].textContent, /12\.4 million instructions a second, 240,000,000 cycles/);
});
