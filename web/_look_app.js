// The page around the bench: projects, the parts tray, the editor and the instruments.
import { Bench3D } from './bench3d.js';
import { KINDS } from './parts/index.js';
import { Inspector } from './_look_inspector.js';
import { Scope, Plot, chip } from './_look_instruments.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const STARTERS = {
  source: `void setup() {
  Serial.begin(115200);
  pinMode(2, OUTPUT);          // the blue LED on the board
}

void loop() {
  digitalWrite(2, HIGH); delay(500);
  digitalWrite(2, LOW);  delay(500);
  Serial.printf("up for %lu ms\\n", millis());
}
`,
  python: `from machine import Pin
import time

led = Pin(2, Pin.OUT)          # the blue LED on the board

while True:
    led.toggle()
    print("up for", time.ticks_ms(), "ms")
    time.sleep_ms(500)
`,
  path: '',
};
/// Where a board keeps what it runs, for each language: the field in the project and the editor's mode.
const LANGS = { arduino: ['source', 'cpp'], python: ['python', 'python'], file: ['path'] };
const EMPTY = () => ({ scene: { parts: [], wires: [] }, code: {} });

let ws, editor, project = '', data = EMPTY(), active = null, mode = { running: true, speed: 1 }, state = {}, saveTimer;
const logs = {}, status = {}, models = {}, frames = {};
const send = m => ws?.readyState === 1 && ws.send(JSON.stringify(m));
const get = async url => (await fetch(url)).json();
const boards = () => data.scene.parts.filter(p => p.kind === 'esp32').map(p => p.id);
const codeOf = id => { const c = data.code[id] ??= {}; c.lang ??= 'arduino'; for (const k in STARTERS) c[k] ??= STARTERS[k]; return c; };

const bench = new Bench3D($('bench'), {
  change(scene) { data.scene = scene; send({ t: 'scene', scene }); remember(); save(); tabs(); offer(); },
  touch: (id, value) => send({ t: 'touch', id, value }),
  sense: (id, value) => send({ t: 'sense', id, value }),
  hover(h) { $('tip').hidden = !h; if (h) { $('tip').textContent = h.text; $('tip').style.left = h.x + 'px'; $('tip').style.top = h.y + 'px'; } },
  select(spec, wire) {
    inspector.show(spec, wire); if (spec) inspector.update(state[spec.id]); if (spec?.kind === 'esp32') show(spec.id);
    $('hint').textContent = spec ? 'Press R to rotate, Delete to remove.' : wire ? 'Press Delete to remove the wire.' : 'Click a pin, then another pin, to wire them.';
  },
});
const inspector = new Inspector($('inspector'), {
  edit(spec) { bench.build(spec); bench.showHalo(bench.parts.get(spec.id)); bench.changed(); },
  touch: (id, value) => send({ t: 'touch', id, value }), probe(end) { scope.toggle(end); if (scope.has(end)) pane('scope'); }, probed: end => scope.has(end),
  rotate: () => bench.rotateSelected(), remove: () => bench.deleteSelected(), wires: () => [...data.scene.wires, ...(data.scene.plugs || [])],
});

// ---- the tray
const groups = {};
for (const [kind, k] of Object.entries(KINDS)) {
  const g = groups[k.group] ??= (() => { const s = el('section', {}, el('h2', { textContent: k.group }), el('div')); $('kinds').append(s); return s; })();
  const img = el('img', { src: `thumbs/${kind}.webp`, alt: '', loading: 'lazy', onerror() { this.remove(); } });
  const b = el('button', { title: k.note, onclick() { const s = bench.add(kind); if (kind === 'esp32') show(s.id); } }, img, el('b', { textContent: k.name }), el('span', { textContent: k.note })); b.dataset.words = `${kind} ${k.name} ${k.note} ${k.group}`.toLowerCase(); g.lastChild.append(b);
}
$('find').oninput = () => { const words = $('find').value.toLowerCase().split(/\s+/); for (const s of $('kinds').children) { let any = false; for (const b of s.lastChild.children) any = !(b.hidden = !words.every(w => b.dataset.words.includes(w))) || any; s.hidden = !any; } };

// ---- undo: whole scenes, with quick changes in a row taken as one
const past = [], future = []; let current = '', edited = 0, restoring = false;
function remember() {
  const s = JSON.stringify({ parts: data.scene.parts, wires: data.scene.wires }); if (s === current) return;
  if (!restoring) { if (current && performance.now() - edited > 800) { past.push(current); if (past.length > 100) past.shift(); } edited = performance.now(); future.length = 0; }
  current = s; $('undo').disabled = !past.length; $('redo').disabled = !future.length;
}
function travel(from, to) { if (!from.length) return; to.push(current); restoring = true; bench.setScene(JSON.parse(from.pop())); bench.changed(); restoring = false; edited = 0; $('undo').disabled = !past.length; $('redo').disabled = !future.length; }
$('undo').onclick = () => travel(past, future); $('redo').onclick = () => travel(future, past);

// ---- boards and their code
function tabs() {
  const ids = boards(); if (!ids.includes(active)) active = ids[0] ?? null;
  $('boards').replaceChildren(...ids.map(id => { const b = el('button', { textContent: id, onclick: () => show(id) }); b.role = 'tab'; b.ariaSelected = id === active; return b; }));
  $('empty').hidden = !!active; $('code').hidden = !active; $('whose').textContent = active ? `of ${active}` : ''; if (active) edit();
  drawLog(); drawStatus(); plot.show(active); watch();
}
function show(id) { if (id !== active) { active = id; tabs(); } }
function edit() {
  const c = codeOf(active), [field, syntax] = LANGS[c.lang]; $('lang').value = c.lang; $('editor').hidden = !syntax; $('file').hidden = !!syntax; $('libraries').hidden = c.lang !== 'arduino'; $('path').value = c.path; $('build').textContent = syntax ? 'Build and run' : 'Load and run';
  if (!syntax || !editor) return; const m = models[`${active} ${field}`] ??= monaco.editor.createModel(c[field], syntax); if (editor.getModel() !== m) editor.setModel(m);
}
$('lang').onchange = () => { codeOf(active).lang = $('lang').value; edit(); save(); };
$('path').onchange = () => { codeOf(active).path = $('path').value; save(); };
function drawStatus() { const s = status[active] || ['', '']; $('status').textContent = s[0]; $('status').className = s[1]; $('build').disabled = s[1] === 'started'; }
function build(id) { const c = codeOf(id), source = c[LANGS[c.lang][0]]; if (c.lang === 'file' && !source) return; if (editor) for (const k in models) if (k.startsWith(id + ' ')) monaco.editor.setModelMarkers(models[k], 'build', []); send({ t: 'build', id, project, lang: c.lang, source }); }
function restart(id) { logs[id] = []; plot.clear(id); drawLog(); }
$('build').onclick = () => { restart(active); build(active); };
$('reset').onclick = () => { restart(active); send({ t: 'reset', id: active }); };
$('bin').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f || !active) return;
  const head = new Uint8Array(await f.slice(0x1000, 0x1001).arrayBuffer()), ok = head[0] === 0xe9; if (ok) await fetch('/api/firmware/' + active, { method: 'POST', body: f });
  status[active] = ok ? [`Running ${f.name}`, 'done'] : ['This is not a full flash image. Choose a merged .bin that starts at address 0.', 'failed']; drawStatus();
};
/// Shows what the compiler said at the line it is about.
function mark(id, line) {
  const m = line.match(/^sketch\.ino:(\d+):(\d+): (?:fatal )?(error|warning): (.*)$/), model = models[`${id} source`]; if (!m) return;
  if (m[3] === 'error' && status[id]?.[1] === 'started' && !status[id][2]) status[id][2] = `Line ${m[1]}: ${m[4]}`;
  if (model) { const at = { startLineNumber: +m[1], startColumn: +m[2], endLineNumber: +m[1], endColumn: model.getLineMaxColumn(Math.min(+m[1], model.getLineCount())), message: m[4], severity: m[3] === 'error' ? 8 : 4 }; monaco.editor.setModelMarkers(model, 'build', [...monaco.editor.getModelMarkers({ owner: 'build', resource: model.uri }), at]); }
}

// ---- instruments
const scope = new Scope($('scope'), $('read'), pins => { send({ t: 'probe', pins }); data.probes = pins; save(); }), plot = new Plot($('plot'), $('read'));
let open_pane = 'serial';
function pane(name) { open_pane = name; for (const b of document.querySelectorAll('#panel [data-pane]')) { b.ariaSelected = b.dataset.pane === name; $(b.dataset.pane).hidden = b.dataset.pane !== name; } $('read').hidden = true; scope.draw(); plot.draw(); watch(); }
for (const b of document.querySelectorAll('#panel [data-pane]')) b.onclick = () => pane(b.dataset.pane);
/// The server looks into the chip on the screen only.
function watch() { send({ t: 'chip', id: open_pane === 'chip' ? active ?? '' : '' }); if (open_pane === 'chip') chip($('cores'), null); }
function offer() { scope.offer(data.scene.parts.filter(p => KINDS[p.kind].pins.length).map(p => [p.id, p.kind === 'esp32' ? KINDS.esp32.pins.filter(n => data.scene.wires.some(w => w.a === `${p.id}.${n}` || w.b === `${p.id}.${n}`) || (data.scene.plugs || []).some(w => w.a === `${p.id}.${n}` || w.b === `${p.id}.${n}`) || ['3V3', 'EN', 'VIN', '2'].includes(n)) : KINDS[p.kind].pins])); }
$('step').onclick = () => send({ t: 'step', id: active });

function drawLog() { const s = $('log'); s.replaceChildren(...(logs[active] || []).map(([text, className]) => el('span', { textContent: text, className }))); s.scrollTop = s.scrollHeight; }
function log(id, text, cls = '') { const l = logs[id] ??= [], last = l.at(-1); if (last && last[1] === cls && last[0].length < 4000) last[0] += text; else l.push([text, cls]); if (l.length > 60) l.splice(0, l.length - 60); if (id === active) dirty = true; }
let dirty = false; setInterval(() => { if (!dirty) return; dirty = false; const s = $('log'), stick = s.scrollHeight - s.scrollTop - s.clientHeight < 40, top = s.scrollTop; drawLog(); if (!stick) s.scrollTop = top; }, 80);
$('send').onsubmit = e => { e.preventDefault(); if (active) send({ t: 'serial', id: active, text: $('line').value + '\n' }); $('line').value = ''; };
$('wipe').onclick = () => { if (active) restart(active); };

// ---- sound: a piezo disc rings loudest around 2 to 4 kHz
let audio; const voices = new Map(); addEventListener('pointerdown', () => { audio ??= new AudioContext(); audio.resume(); });
function sing(parts) {
  if (!audio) return; const on = mode.running && $('sound').checked;
  for (const [id, s] of Object.entries(parts)) {
    let v = voices.get(id); if (!v && !s.hz) continue;
    if (!v) { v = { osc: new OscillatorNode(audio, { type: 'square' }), disc: new BiquadFilterNode(audio, { type: 'bandpass', frequency: 2700, Q: 0.6 }), gain: new GainNode(audio, { gain: 0 }) }; v.osc.connect(v.disc).connect(v.gain).connect(audio.destination); v.osc.start(); voices.set(id, v); }
    if (s.hz) v.osc.frequency.setTargetAtTime(s.hz, audio.currentTime, 0.002); v.gain.gain.setTargetAtTime(on && s.hz ? 0.06 : 0, audio.currentTime, 0.004);
  }
  for (const [id, v] of voices) if (!parts[id]) { v.osc.stop(); voices.delete(id); }
}

// ---- light
const room = bench.stage.getRoom(); $('lamp').value = room.lamp; $('daylight').value = room.daylight;
for (const k of ['lamp', 'daylight']) $(k).oninput = () => { bench.stage.setRoom({ [k]: +$(k).value }); bench.redraw(); };
$('rays').onchange = async () => { const on = await bench.stage.setRayTracing($('rays').checked); $('rays').checked = on; bench.redraw(); };
bench.stage.onRayMessage = m => { $('rays-note').textContent = m || ''; };
$('sound').onchange = () => { if (!$('sound').checked) sing(state); };

// ---- the edges of the panels
function split(id, name, size, sign, min) {
  const bar = $(id), set = v => { const px = Math.round(Math.max(min, v)); document.documentElement.style.setProperty(name, `${px}px`); localStorage.setItem(name, px); }, saved = +localStorage.getItem(name); if (saved) set(saved);
  bar.onpointerdown = e => { bar.setPointerCapture(e.pointerId); const from = size(e), was = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)); bar.onpointermove = m => set(was + sign * (size(m) - from)); bar.onpointerup = () => { bar.onpointermove = null; }; };
  bar.onkeydown = e => { const d = { ArrowUp: 1, ArrowLeft: 1, ArrowDown: -1, ArrowRight: -1 }[e.key]; if (d) { e.preventDefault(); set(parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)) + d * 24); } };
}
split('split-panel', '--panel-height', e => e.clientY, -1, 40); split('split-dock', '--dock-width', e => e.clientX, -1, 300);

// ---- projects
function save() { clearTimeout(saveTimer); const name = project, d = data; saveTimer = setTimeout(() => send({ t: 'save', project: name, data: d }), 400); }
async function list(name) { const names = await get('/api/projects'); if (!names.includes(name)) names.push(name); $('project').replaceChildren(...names.map(n => new Option(n, n, false, n === name))); history.replaceState(null, '', '#' + name); }
async function open(name, fresh) {
  project = name; data = fresh || await get('/api/projects/' + name); data.code ??= {};
  for (const k in models) { models[k].dispose(); delete models[k]; } for (const o of [logs, status, frames]) for (const k in o) delete o[k];
  // parts this lab does not know cannot be drawn or simulated
  const gone = new Set(data.scene.parts.filter(p => !KINDS[p.kind]).map(p => p.id)), kept = w => ![w.a, w.b].some(e => gone.has(e.split('.')[0])); data.scene.parts = data.scene.parts.filter(p => !gone.has(p.id)); data.scene.wires = data.scene.wires.filter(kept);
  active = null; state = {}; past.length = future.length = 0; current = ''; send({ t: 'clear' }); scope.reset(); plot.boards = {};
  bench.setScene(data.scene); bench.fit(); bench.changed(); bench.select(null); past.length = 0;
  for (const c of [...scope.channels]) scope.toggle(c.end); for (const end of data.probes || []) scope.toggle(end); send({ t: 'probe', pins: scope.channels.map(c => c.end) });
  await list(name); for (const id of boards()) build(id);
}
let naming = 'new';
async function ask(what) {
  naming = what; const names = await get('/api/projects'); let n = 1; while (names.includes('project' + n)) n++;
  $('create-title').textContent = what === 'new' ? 'New project' : `Rename ${project}`; $('create-name').value = what === 'new' ? 'project' + n : project; $('create-from').hidden = what !== 'new'; $('create').querySelector('.primary').textContent = what === 'new' ? 'Create' : 'Rename';
  $('create-start').replaceChildren(new Option('An empty bench', ''), ...(await get('/api/examples')).map(e => new Option(e.replaceAll('-', ' '), e))); $('create').returnValue = ''; $('create').showModal(); $('create-name').select();
}
$('new').onclick = () => ask('new'); $('rename').onclick = () => ask('rename'); $('project').onchange = e => open(e.target.value);
$('create').onclose = async () => {
  const name = $('create-name').value.trim(), from = $('create-start').value; if ($('create').returnValue !== 'ok' || !name) return;
  if (naming === 'rename') { if (name !== project) send({ t: 'rename', project, to: name }); return; }
  if ((await get('/api/projects')).includes(name)) { notify(`There is already a project called ${name}.`); return; }
  await open(name, from ? await get('/api/examples/' + from) : EMPTY()); save();
};

// ---- Arduino libraries
$('libraries').onclick = () => { $('shelf').showModal(); $('found').replaceChildren(); $('shelf-note').textContent = ''; send({ t: 'libraries' }); };
$('search').onsubmit = e => { e.preventDefault(); $('shelf-note').textContent = 'Searching'; send({ t: 'libraries', search: $('wanted').value }); };
function shelf(m) {
  $('installed').textContent = m.installed.map(n => n.replaceAll('_', ' ')).join(', ') || 'None yet'; $('shelf-note').textContent = m.error || (m.found && !m.found.length ? 'Nothing found.' : ''); if (!m.found) return;
  const has = new Set(m.installed); $('found').replaceChildren(...m.found.map(l => { const there = has.has(l.name.replaceAll(' ', '_')), b = el('button', { textContent: there ? 'Installed' : 'Install', disabled: there, onclick() { b.disabled = true; b.textContent = 'Installing'; send({ t: 'libraries', install: l.name, search: $('wanted').value }); } }); return el('li', {}, el('div', {}, el('b', { textContent: `${l.name} ${l.version}` }), el('span', { textContent: l.about || '' })), b); }));
}

// ---- the server
$('run').onclick = () => send({ t: 'mode', running: !mode.running }); $('speed').onchange = e => send({ t: 'mode', speed: +e.target.value });
let notices = [], notesKey = '';
function notify(text) { notices.push(text); drawNotes([], []); setTimeout(() => { notices = notices.filter(n => n !== text); drawNotes([], []); }, 9000); }
function drawNotes(faults, warnings) { const key = JSON.stringify([faults, warnings, notices]); if (key === notesKey) return; notesKey = key; $('warnings').replaceChildren(...[...faults, ...notices].map(textContent => el('li', { textContent, className: 'fault' })), ...warnings.map(textContent => el('li', { textContent }))); }
const HANDLERS = {
  state(m) {
    // a colour display only sends its picture when that has changed
    for (const [id, p] of Object.entries(m.parts)) if ('v' in p) { if (p.frame) frames[id] = p.frame; else if (frames[id]) p.frame = frames[id]; }
    state = m.parts; bench.applyState(m.parts); if (inspector.spec) inspector.update(state[inspector.spec.id]); sing(state);
    $('clock').textContent = (m.ms / 1000).toFixed(1) + ' s'; $('rate').textContent = mode.running && m.rate < mode.speed * 0.9 ? `This computer manages ${m.rate.toFixed(2)}x` : '';
    drawNotes(Object.entries(m.parts).filter(([, p]) => p.fault).map(([id, p]) => `${id} stopped: ${p.fault}`), m.warnings);
  },
  serial(m) { const text = m.text.replaceAll('\r', ''); log(m.id, text, m.note ? 'note' : ''); if (!m.note) plot.feed(m.id, text, m.ms); },
  seen: m => scope.feed(m), chip(m) { if (m.id === active && open_pane === 'chip') chip($('cores'), m); }, libraries: shelf,
  mode(m) { mode = m; $('run').textContent = m.running ? 'Pause' : 'Run'; $('speed').value = m.speed; $('step').disabled = m.running; $('step-note').hidden = !m.running; if (!m.running) sing(state); },
  build(m) {
    if (m.line) { log(m.id, m.line + '\n', 'build'); mark(m.id, m.line); }
    if (m.state) { const why = status[m.id]?.[2]; status[m.id] = [{ started: 'Building', done: 'Running', failed: why || 'Build failed' }[m.state], m.state]; if (m.id === active) drawStatus(); }
  },
  async renamed(m) { if (project === m.from) { project = m.to; await list(m.to); save(); } },
  error: m => (m.id ? log(m.id, m.text + '\n', 'build') : notify(m.text)),
};
function connect() {
  ws = new WebSocket(`ws://${location.host}/`);
  ws.onopen = async () => { const names = await get('/api/projects'), want = project || decodeURIComponent(location.hash.slice(1)); if (names.length) await open(names.includes(want) ? want : names[0]); else await open('project1', EMPTY()); watch(); };
  ws.onclose = () => { $('rate').textContent = 'The lab has stopped. Start it again to continue.'; setTimeout(connect, 1500); };
  ws.onmessage = ev => { const m = JSON.parse(ev.data); HANDLERS[m.t]?.(m); };
}
addEventListener('keydown', e => {
  if (e.target.closest('input, select, #editor, pre, dialog')) return; const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key === 'z') { e.preventDefault(); travel(past, future); } else if (ctrl && (e.key === 'y' || e.key === 'Z')) { e.preventDefault(); travel(future, past); } else if (ctrl) return;
  if (e.key === 'Escape') { bench.stopWire(); bench.select(null); } if (e.key === 'Delete' || e.key === 'Backspace') bench.deleteSelected(); if (e.key === 'r' || e.key === 'R') bench.rotateSelected();
});
scope.show(); pane('serial');
require.config({ paths: { vs: 'vendor/monaco/vs' } });
require(['vs/editor/editor.main'], () => {
  monaco.editor.defineTheme('lab', { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#fffffe', 'editorLineNumber.foreground': '#9aa8a2' } });
  editor = monaco.editor.create($('editor'), { theme: 'lab', fontFamily: 'JetBrains Mono', fontSize: 13, minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false, model: null });
  editor.onDidChangeModelContent(() => { if (!active) return; const c = codeOf(active), [field] = LANGS[c.lang]; if (editor.getModel() === models[`${active} ${field}`]) { c[field] = editor.getValue(); save(); } });
  document.fonts.load('13px "JetBrains Mono"').then(() => monaco.editor.remeasureFonts());
  document.fonts.load('600 10px Barlow').then(connect, connect);
});
window.lab = { bench, scope, plot, get data() { return data; }, get state() { return state; } };
