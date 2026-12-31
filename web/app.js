import * as network from './network.js';
import {arduinoOnly, avrStarter, esp8266Starter, esp32S3Starter, esp32S3PythonStarter, esp32C3Starter, esp32C3PythonStarter, is8266, isAvr, isEsp32, programmable} from './firmware.js';
import {hasSavedFlash, flashMatchesKind, hasStoredFlash, flashMessageText} from './flash.js';
import { FlashSlots } from './flash-slots.js';
// The page around the bench: projects, the code sheet, the instruments and the talk with the simulator.
import { wiring } from './wiring.js';
import { pickFile, readProjectFile, saveProjectFile, whenDropped } from './share.js';
import { Bench3D, split } from './bench3d.js';
import { KINDS } from './parts/index.js';
import { Inspector } from './inspector.js';
import { Overlay } from './overlay.js';
import { Shelf } from './shelf.js';
import { Scope, Plot, chip } from './instruments.js';
import { pinsIn } from './pins.js';
import { pane as glass, wake, stamp } from './glass.js';
import { $, el, icon, setIcon, menu, place, onDark, words, names, nameOf, retitle } from './ui.js';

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
/// Where a board keeps what it runs, for each language: the field in the project, the editor's mode
/// and what people call it.
const LANGS = { arduino: ['source', 'cpp', 'Arduino C++'], python: ['python', 'python', 'MicroPython'], file: ['path', null, 'Another toolchain'] };
const SPEEDS = [[0.01, 'Hundred times slower'], [0.1, 'Ten times slower'], [0.25, 'A quarter'], [0.5, 'Half'], [1, 'Real time'], [2, 'Double']];
const EMPTY = () => ({ scene: { parts: [], wires: [] }, code: {} });
const root = document.documentElement, body = document.body;

let ws, editor, project = '', data = EMPTY(), active = null, mode = { running: true, speed: 1 }, state = {}, over = null, clearEpoch = 0, clearing = 0;
const logs = {}, builds = {}, models = {}, frames = {};
/// There is one simulator, so one window at a time works with it. While another one does, this window
/// still saves what it has, and neither sends nor shows anything about the bench.
const pageId = crypto.randomUUID(), OWN_BUSINESS = new Set(['hello', 'save', 'rename', 'libraries', 'core', 'flush_flash']);
let elsewhere = false, takeOver = false, hello = () => {};
const socketSend = m => ws?.readyState === 1 && (!elsewhere || OWN_BUSINESS.has(m.t)) && ws.send(JSON.stringify(m));
const firmwareKind = id => data.scene.parts.find(p=>p.id===id && programmable(p))?.kind;
function send(m) {
  const sent = socketSend(m);
  if (m.t === 'clear') { holding = false; if (ws?.readyState === 1) { clearing++; missed = behind = takeOver = false; } chips.clear(); born.clear(); slots.forget(); cancelFlashFlushes(); }
  if (m.t === 'scene') restoreFlash(m.scene.parts);
  return sent;
}
/// What sketches saved in the flash chips of their boards belongs to the project. A chip gets it back
/// once, when its board comes onto the bench, before any sketch runs there. `slots` knows whose data
/// is whose. `chips` are the kinds of the boards on the bench, and `born` is the first number of each.
/// Saved data that a board cannot use is held: it stays in the project as it is until it is erased.
const chips = new Map(), born = new Map(), flashNotes = new Map(), flashPending = new Map(), slots = new FlashSlots(v => digestOf(v ?? null));
function sendFlash(id, saved, { fresh = false, first = fresh, held = false } = {}) {
  const sent = ws?.readyState === WebSocket.OPEN, gen = slots.give(id, held ? data.flash?.[id] : saved, { held, sent, follow: first && !fresh });
  if (first) born.set(id, gen);
  socketSend({ t: 'flash', id, data: saved, gen, ...(first && { born: gen }), ...(fresh && { fresh }) });
}
const flashRevision = () => sha256Hex(JSON.stringify([project, data.flash ?? null]));
function cancelFlashFlushes() {
  for (const [req, entry] of flashPending) {
    clearTimeout(entry.timer);
    flashPending.delete(req);
    entry.resolve({ ok: false, timedOut: false, stale: false, closed: true });
  }
}
/// `missed` is set while a broken connection may have swallowed news, which the simulator then repeats.
/// With `hold` no time passes on the bench after the answer, until it is cleared or `letGo` is called.
/// `behind` is set until the project is on the bench again.
let missed = false, behind = false, holding = false;
function letGo() { if (holding) { holding = false; socketSend({ t: 'go' }); } }
function flushFlash(timeoutMs = 3000, { hold = false } = {}) {
  if (!project || elsewhere || loadingProject || clearing || deletingProjects.has(project)) return Promise.resolve({ ok: true, timedOut: false, stale: false, changes: 0 });
  if (ws?.readyState !== WebSocket.OPEN) return Promise.resolve({ ok: false, timedOut: false, stale: false, closed: true });
  const request = crypto.randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!flashPending.has(request)) return;
      flashPending.delete(request);
      notify('Timed out waiting for saved board data to flush.');
      resolve({ ok: false, timedOut: true, stale: false, changes: 0 });
    }, timeoutMs);
    flashPending.set(request, { timer, resolve, all: missed });
    if (hold) holding = true;
    socketSend({ t: 'flush_flash', request, epoch: clearEpoch, ...(missed && { all: true }), ...(hold && { hold }) });
  });
}
function restoreFlash(parts) {
  const now = new Map(parts.filter(p => hasSavedFlash(p.kind) && programmable(p)).map(p => [p.id, p.kind]));
  for (const id of chips.keys()) if (!now.has(id)) { chips.delete(id); born.delete(id); flashNotes.delete(id); }
  for (const [id, kind] of now) if (chips.get(id) !== kind) {
    chips.set(id, kind);
    giveFlash(id, false, true);
  }
}
/// Gives a board what the project keeps for it. `fresh` takes its program off first.
function giveFlash(id, fresh, first) {
  const saved = data.flash?.[id] ?? null, fits = flashMatchesKind(firmwareKind(id), saved);
  sendFlash(id, fits ? saved : null, { fresh, first, held: !fits });
  if (fits) { flashNotes.delete(id); return; }
  const msg = `Saved data for ${id} does not match this board type and was left untouched on disk. What the sketch saves now is not kept until you erase that data.`;
  flashNotes.set(id, msg); log(id, msg + '\n', 'note'); drawNotes();
}
/// Starts every board again with the code and the saved data that the project has now. A board whose
/// firmware is off now may still have last words. They are about the data before, not about this.
function reloadBoards() {
  for (const p of data.scene.parts) if (hasSavedFlash(p.kind) && !programmable(p)) slots.give(p.id, data.flash?.[p.id] ?? null, { sent: false });
  for (const id of boards()) {
    if (hasSavedFlash(firmwareKind(id))) giveFlash(id, true);
    restart(id); build(id);
  }
  drawNotes();
}
function eraseFlash(id, expectedRev) {
  const kind = firmwareKind(id);
  if (!hasSavedFlash(kind)) return false;
  if (expectedRev !== undefined && expectedRev !== flashRevision()) return false;
  flashNotes.delete(id);
  keepFlash(id, null);
  sendFlash(id, null);
  restart(id);
  if (is8266(kind)) build(id);
  drawNotes();
  return true;
}
function keepFlash(id, entry) {
  const all = { ...data.flash };
  if (entry && hasStoredFlash(entry)) all[id] = entry; else delete all[id];
  if (Object.keys(all).length) data.flash = all; else delete data.flash;
  save();
}
const get = async url => (await fetch(url)).json();
const boards = () => data.scene.parts.filter(programmable).map(p => p.id);
const codeOf = id => { const c = data.code[id] ??= {}; const kind=firmwareKind(id); if(arduinoOnly(kind)){if(!(isAvr(kind)&&c.lang==='file'))c.lang='arduino'; c.source??=is8266(kind)?esp8266Starter:avrStarter;}
  if (kind === 'esp32s3') { c.source ??= esp32S3Starter; c.python ??= esp32S3PythonStarter; }
  if (kind === 'esp32c3') { c.source ??= esp32C3Starter; c.python ??= esp32C3PythonStarter; }
  // without the Arduino core a new board starts in the language that needs nothing installed
  c.lang ??= coresKnown && !installedCores.has('esp32:esp32') ? 'python' : 'arduino'; for (const k in STARTERS) c[k] ??= STARTERS[k]; return c; };
const joins = () => [...data.scene.wires, ...(data.scene.plugs || [])];

const bench = new Bench3D($('bench'), {
  change(scene, settling) { data.scene = scene; names.clear(); for (const p of scene.parts) if (p.name) names.set(p.id, p.name); remember(settling); send({ t: 'scene', scene }); save(); tabs(); offer(); overlay.build(); overlay.paint(); overlay.rename(); overlay.update(); scope.show(); inspector.pins(); dots(); },
  touch: (id, value) => send({ t: 'touch', id, value }),
  sense: (id, value) => send({ t: 'sense', id, value }),
  hover(h, hit) {
    const tip = $('tip'), typing = document.activeElement?.closest('#editor, input'); over = h?.pin || null; tip.hidden = !h; if (bench.wireFrom) { const id = h?.part ?? hit?.part; overlay.names(id && !bench.parts.get(id)?.board ? id : bench.selected || null); } else overlay.names(bench.selected || null); overlay.mark(); if (!h) return;
    tip.replaceChildren(el('b', { textContent: h.text })); if (h.volts !== undefined) tip.append(` ${h.volts.toFixed(2)} V`); if (h.pin) tip.append(el('small', { textContent: bench.wireFrom ? (h.pin === bench.wireFrom ? 'Click another pin to finish the wire' : `Click to wire it to ${words(bench.wireFrom)}`) : h.plug ? 'Drag this plug to move the wire' : `Click to start a wire${typing ? '' : `, P to ${scope.has(h.pin) ? 'stop watching' : 'watch'}`}` }));
    tip.style.left = `${Math.min(h.x, innerWidth - tip.offsetWidth - 24)}px`; tip.style.top = `${Math.min(h.y, innerHeight - tip.offsetHeight - 24)}px`;
  },
  select(spec, wire) { inspector.show(spec, wire); if (spec) aside(spec.id); else placeInspector(); overlay.names(spec?.id ?? null); if (spec) inspector.update(state[spec.id]); if (programmable(spec)) show(spec.id); },
  turned(spec) { inspector.show(spec); inspector.update(state[spec.id]); },
  drawn() {
    // Keep pin labels aligned every frame. Copying the canvas for frosted
    // panels stalls shared GPUs, so refresh their backdrop on the sharp frame.
    const moving = !bench.stage.sharp && !bench.stage.rt?.presenting;
    overlay.tagRoot.classList.toggle('tracking', moving);
    overlay.frame();
    if (!moving) stamp();
  },
});
const colorOf = end => bench.colorOf(end), light = end => bench.trace(end ? bench.wiresOf(end) : null);
const scope = new Scope($('scope'), $('read'), pins => { send({ t: 'probe', pins }); data.probes = pins; save(); overlay.watch(); shelf.count(pins.length); }, end => onDark(colorOf(end)));
const plot = new Plot($('plot'), $('read'));
const overlay = new Overlay(bench, scope, { free, state: () => state, watch: () => signals('scope') });
const inspector = new Inspector($('inspector'), {
  edit(spec) {
    bench.build(spec); bench.showHalo(bench.parts.get(spec.id)); bench.changed();
    if(programmable(spec))show(spec.id);
  },
  saved: id => !!data.flash?.[id], erase: eraseFlash,
  network: { send, edit(spec, changes) { Object.assign(spec.props ??= {}, changes); inspector.on.edit(spec); inspector.show(spec); inspector.update(state[spec.id]); }, browse(spec, address) {
    if (window.benchBrowser) window.benchBrowser.open({ id: spec.id, name: spec.name || spec.id, port: state[spec.id]?.proxy, address }).then(e => e && notify(e));
    else send({ t: 'lan', id: spec.id, do: 'page', url: /^\w+:\/\//.test(address) ? address : `http://${address}/` });
  } },
  touch: (id, value) => send({ t: 'touch', id, value }), call, watch: end => scope.toggle(end), watched: end => scope.has(end), color: colorOf, light,
  rotate: () => bench.rotateSelected(), remove: () => bench.deleteSelected(), wires: joins, paint(wire, color) { wire.color = color; const i = bench.selectedWire; for (const c of bench.cables) if (c.wire === wire) { bench.drop(c); bench.cables = bench.cables.filter(k => k !== c); } bench.changed(); bench.select(null, i); },
});
const shelf = new Shelf($('shelf'), { add: kind => bench.add(kind), spawn: (kind, e) => bench.spawn(kind, e), signals: () => signals() });

// ---- the room: what the panels leave free, and whether it is day or night in there
const wide = () => body.classList.contains('wide'), drawer = () => !$('signals').hidden;
/// The card of an opened example keeps its place on the left.
const guided = () => !!data.guide && !data.guide.closed && innerWidth > 1000;
function free() { const bare = body.classList.contains('bare'); return { left: guided() && !bare ? 300 : 8, top: bare ? 8 : 70, right: innerWidth - (wide() && !bare ? $('sheet').offsetWidth + 24 : 8), bottom: innerHeight - (bare ? 8 : drawer() ? $('signals').offsetHeight + 24 : 110) }; }
function layout(ms) { const f = free(); bench.setInset({ left: f.left > 8 ? f.left : 0, right: innerWidth - f.right, top: f.top, bottom: innerHeight - f.bottom }, ms); placeInspector(); }
/// Keeps the inspector card below the capsule when they overlap horizontally.
function placeInspector() {
  const card = $('inspector'); if (card.hidden) return;
  const end = free().right - 8, w = card.offsetWidth || 276, over = card.classList.contains('over'), x = over ? Math.max(16, end - w) : 16;
  if (over) card.style.setProperty('--over', `${x}px`);
  const cap = $('capsule').getBoundingClientRect(), style = getComputedStyle(root);
  const base = parseFloat(style.getPropertyValue('--gap')) * 2 + parseFloat(style.getPropertyValue('--bar'));
  const hit = cap.width > 0 && x < cap.right + 8 && x + w > cap.left - 8;
  card.style.setProperty('--insp-top', `${hit ? Math.max(base, Math.round(cap.bottom + 8)) : base}px`);
}
/// The card of the chosen part stands on whichever side covers less of that part.
function aside(id) {
  const card = $('inspector'), b = bench.partOnScreen(id), end = free().right - 8, w = card.offsetWidth, covers = x => Math.max(0, Math.min(b.right, x + w) - Math.max(b.left, x));
  const style = getComputedStyle(root), base = parseFloat(style.getPropertyValue('--gap')) * 2 + parseFloat(style.getPropertyValue('--bar'));
  if (!b || b.top > base + card.offsetHeight) { placeInspector(); return; }
  const left = covers(16), right = covers(Math.max(16, end - w)); if (left !== right) card.classList.toggle('over', right < left);
  placeInspector();
}
/// The code sheet comes with the first part: an empty bench has nothing to program.
let wanted = localStorage.getItem('sheet') !== '0' && innerWidth > 900;
function unfold(ms) { const on = wanted && data.scene.parts.length > 0, was = wide(); body.classList.toggle('wide', on); $('code').ariaPressed = on; $('code').disabled = !data.scene.parts.length; shelf.fit(); if (was !== on) { layout(ms); wake(600); } }
function sheet(on = !wide()) { wanted = on; localStorage.setItem('sheet', on ? 1 : 0); unfold(); }
$('code').onclick = () => sheet(); addEventListener('resize', () => { layout(0); shelf.fit(); }); new ResizeObserver(placeInspector).observe($('capsule'));
function daylight() {
  const room = bench.stage.getRoom(), night = room.daylight < 0.3; for (const k of ['lamp', 'daylight']) { $(k).value = room[k]; $(k).style.setProperty('--v', room[k]); $(k).toggleAttribute('data-low', room[k] < 0.22); }
  root.dataset.room = night ? 'night' : 'day'; bench.setInk(night ? '#f4f6f5' : '#15181a'); setIcon($('light'), night ? 'lamp-desk' : 'sun'); window.monaco?.editor.setTheme(night ? 'night' : 'day'); wake(500);
}
// what holds text blurs more; the controls arrive one after the other, once
const READ = { frost: 16, depth: 30 };
glass($('project'), 'bar', { elasticity: 1 }); glass($('capsule'), 'bar', { elasticity: 0.7, delay: 0.08 }); glass($('tools'), 'bar', { elasticity: 1, delay: 0.16 }); glass($('shelf'), 'bar', { radius: 26, elasticity: 0.5, delay: 0.24 }); glass($('sheet'), 'sheet', { delay: 0.3, look: READ }); glass($('inspector'), 'sheet', { look: READ }); glass($('signals'), 'dark', { look: READ });
for (const k of ['lamp', 'daylight']) $(k).oninput = () => { bench.stage.setRoom({ [k]: +$(k).value }); daylight(); localStorage.setItem('room', JSON.stringify(bench.stage.getRoom())); bench.redraw(); };
$('room').addEventListener('toggle', e => { if (e.newState === 'open') place($('room'), $('light')); });
$('rays').onchange = async () => { const on = await bench.stage.setRayTracing($('rays').checked); $('rays').checked = on; bench.redraw(); };
bench.stage.onRayMessage = m => {
  $('rays-note').textContent = m || '';
  $('rays').checked = bench.stage.rayTracing;
  raying = m && bench.stage.rayTracing && m.startsWith('Preparing') ? 'Preparing ray tracing' : '';
  if (m && !bench.stage.rayTracing) notify(m);
  drawStatus();
};
$('sound').onchange = () => { if (!$('sound').checked) sing(state); };
/// Lets the edge of a panel be dragged, or moved with the arrow keys.
function edge(id, name, place, min, max) {
  const bar = $(id), now = () => parseFloat(getComputedStyle(root).getPropertyValue(name)), set = v => { const px = Math.round(Math.min(max(), Math.max(min, v))); root.style.setProperty(name, `${px}px`); localStorage.setItem(name, px); layout(0); shelf.fit(); }, saved = +localStorage.getItem(name); if (saved) root.style.setProperty(name, `${saved}px`);
  bar.onpointerdown = e => { bar.setPointerCapture(e.pointerId); const from = place(e), was = now(); bar.onpointermove = m => set(was + from - place(m)); bar.onpointerup = () => { bar.onpointermove = null; }; };
  bar.onkeydown = e => { const d = { ArrowUp: 1, ArrowLeft: 1, ArrowDown: -1, ArrowRight: -1 }[e.key]; if (d) { e.preventDefault(); set(now() + d * 24); } };
}
edge('grip', '--sheet', e => e.clientX, 340, () => innerWidth * 0.6); edge('fold', '--console', e => e.clientY, 90, () => innerHeight * 0.6);

// ---- undo: whole scenes, with continuous prop edits grouped and discrete actions kept separate
const past = [], future = []; let current = '', edited = -Infinity, restoring = false, editKey = '';
const arrows = () => { $('undo').disabled = !past.length; $('redo').disabled = !future.length; };
function continuousKey(prevJson, nextScene) {
  if (!prevJson) return '';
  let prev;
  try { prev = JSON.parse(prevJson); } catch { return ''; }
  if (prev.parts.length !== nextScene.parts.length || prev.wires.length !== nextScene.wires.length) return '';
  for (let i = 0; i < prev.wires.length; i++) {
    const a = prev.wires[i], b = nextScene.wires[i];
    if (a.a !== b.a || a.b !== b.b || a.color !== b.color) return '';
  }
  let changedId = '', changedProp = '';
  for (let i = 0; i < prev.parts.length; i++) {
    const a = prev.parts[i], b = nextScene.parts[i];
    if (a.id !== b.id || a.kind !== b.kind || a.name !== b.name) return '';
    if (JSON.stringify(a.pose) !== JSON.stringify(b.pose)) return '';
    const pa = a.props || {}, pb = b.props || {};
    const keys = new Set([...Object.keys(pa), ...Object.keys(pb)]);
    for (const k of keys) {
      if ((JSON.stringify(pa[k]) ?? 'undefined') === (JSON.stringify(pb[k]) ?? 'undefined')) continue;
      if (typeof pa[k] === 'boolean' || typeof pb[k] === 'boolean') return '';
      if (changedId && (changedId !== a.id || changedProp !== k)) return '';
      changedId = a.id; changedProp = k;
    }
  }
  return changedId ? `prop:${changedId}:${changedProp}` : '';
}
/// Takes the code and the saved data of boards that left the bench out of the project, so that a
/// new board with the same name starts empty. The undo history keeps them.
function dropBoards(before, after) {
  const here = new Map([...after, ...heldUnknown.parts].map(p => [p.id, p.kind])), gone = {};
  for (const { id, kind } of before) if (here.get(id) !== kind) {
    const token = slots.drop(id);
    const mine = { ...(data.code[id] && { code: data.code[id] }), ...(data.flash?.[id] && { flash: data.flash[id] }), ...(builds[id] && { ran: true }), ...(token && { token }) };
    if (Object.keys(mine).length) gone[id] = mine;
    delete data.code[id];
    if (data.flash?.[id]) { delete data.flash[id]; if (!Object.keys(data.flash).length) delete data.flash; }
    for (const k in models) if (k.startsWith(id + ' ')) { models[k].dispose(); delete models[k]; }
    for (const o of [logs, builds, frames, said, plot.boards]) delete o[id];
    flashNotes.delete(id); chips.delete(id); born.delete(id);
  }
  return gone;
}
/// A step of the history: a scene, and what the boards had that the next scene does not.
const step = (scene, gone) => Object.keys(gone).length ? JSON.stringify({ ...JSON.parse(scene), boards: gone }) : scene;
function remember(settling) {
  $('empty').hidden = !!data.scene.parts.length; unfold(); const s = JSON.stringify({ parts: data.scene.parts, wires: data.scene.wires }); if (s === current) return;
  const gone = current && !restoring ? dropBoards(JSON.parse(current).parts, data.scene.parts) : {};
  if (!restoring && !settling) {
    const now = performance.now(), key = continuousKey(current, data.scene), sameGroup = !!key && key === editKey && now - edited <= 800;
    if (current && !sameGroup) { past.push(step(current, gone)); if (past.length > 100) past.shift(); }
    edited = now; editKey = key; future.length = 0;
  }
  current = s; arrows();
}
function travel(from, to) {
  if (!from.length) return;
  const { boards: back = {}, ...scene } = JSON.parse(from.pop()), was = current, ran = new Set(boards());
  const leaving = dropBoards(JSON.parse(was).parts, scene.parts);
  for (const [id, { code, flash = null, token }] of Object.entries(back)) {
    if (code) data.code[id] = code;
    const saved = slots.back(id, token, flash); if (saved) data.flash = { ...data.flash, [id]: saved };
  }
  restoring = true;
  try { bench.travel(scene); } finally { restoring = false; }
  to.push(step(was, leaving)); edited = -Infinity; editKey = ''; arrows();
  // Boards that are back, or whose firmware is switched on again, go on with their programs.
  for (const id of boards()) if (back[id] ? back[id].ran : !ran.has(id) && builds[id]) build(id);
}
$('undo').onclick = () => travel(past, future); $('redo').onclick = () => travel(future, past);

// ---- boards and their code
let bar = null;
/// Gives a part a name of its own; two parts never share one.
function call(id, name) {
  const s = data.scene.parts.find(p => p.id === id); if (!s || !name) return; const taken = new Set(data.scene.parts.filter(p => p !== s).map(p => p.name || p.id)); let free = name; for (let n = 2; taken.has(free); n++) { const suffix = ` ${n}`; free = `${name.slice(0, Math.max(1, 24 - suffix.length)).trimEnd()}${suffix}`; }
  if (free === id) delete s.name; else s.name = free; bench.changed(); if (inspector.spec?.id === id) { inspector.show(s); inspector.update(state[id]); } scope.show(); overlay.rename(); drawNotes(); drawStatus();
}
/// The row of boards scrolls when there are many, and fades out where it goes on.
function fade() { const r = $('boards'); r.classList.toggle('more', r.scrollLeft + r.clientWidth < r.scrollWidth - 2); r.classList.toggle('less', r.scrollLeft > 2); }
$('boards').onscroll = fade; new ResizeObserver(fade).observe($('boards')); $('boards').onwheel = e => { $('boards').scrollLeft += e.deltaY + e.deltaX; };
$('another').onclick = () => show(bench.add('esp32').id);
function tabs() {
  const ids = boards(); if (!ids.includes(active)) active = ids[0] ?? null;
  if ([...$('boards').children].map(b => b.dataset.id).join() !== ids.join()) $('boards').replaceChildren(...ids.map(id => { const b = el('button', { title: 'Double-click to rename', onclick: () => { show(id); bench.select(id); }, ondblclick: () => retitle(b, nameOf(id), name => { b.replaceChildren(nameOf(id)); call(id, name); }) }); b.role = 'tab'; b.dataset.id = id; return b; }));
  for (const b of $('boards').children) { const on = b.dataset.id === active; b.ariaSelected = on; if (!b.firstElementChild) b.textContent = nameOf(b.dataset.id); if (on && bar !== active) { bar = active; b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } } fade();
  $('no-board').hidden = !!active; $('work').hidden = !active; whose(); if (active) edit(); drawLog(); drawStatus(); plot.show(active); watch();
}
function show(id) { if (id !== active) { active = id; tabs(); } }
function edit() {
  const kind = firmwareKind(active), hex = isAvr(kind);
  $('lang').disabled=is8266(kind);
  $('file').classList.toggle('hex', hex); $('path').placeholder = hex ? '/path/to/firmware.hex' : '/path/to/build'; $('bin').accept = hex ? '.hex' : '.bin';
  $('reset').title='Restart '+nameOf(active);
  const c = codeOf(active), [field, syntax, name] = LANGS[c.lang]; $('lang').firstChild.textContent = name; $('editor').hidden = !syntax; $('file').hidden = !!syntax; $('libraries').hidden = c.lang !== 'arduino'; $('path').value = c.path;
  if (!syntax || !editor) return; const m = models[`${active} ${field}`] ??= newModel(c[field], syntax); if (editor.getModel() !== m) { editor.setModel(m); dots(); }
}
function newModel(text, syntax) { const m = monaco.editor.createModel(text, syntax); m.updateOptions({ bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } }); return m; }
menu($('lang'), () => Object.entries(LANGS).filter(([k]) => k !== 'python' || !arduinoOnly(firmwareKind(active))).map(([k, [, , label]]) => ({ label, checked: codeOf(active).lang === k, run() { codeOf(active).lang = k; edit(); save(); } })));
$('path').onchange = () => { codeOf(active).path = $('path').value; save(); };
function build(id) { const c = codeOf(id), source = c[LANGS[c.lang][0]]; if (c.lang === 'file' && !source) return; if (editor) for (const k in models) if (k.startsWith(id + ' ')) monaco.editor.setModelMarkers(models[k], 'build', []); if (ws?.readyState !== WebSocket.OPEN) return;
  // Clear the previous result before observers can mistake it for the new upload.
  builds[id] = { state: 'started' }; delete said[id];
  const target=firmwareKind(id);
  if(!target)return HANDLERS.build({id,state:'failed',line:'Enable firmware on this board before uploading.'});
  send({ t: 'build', id, project, born: born.get(id), lang: c.lang, source, ...(is8266(target) ? {esp8266:target} : isAvr(target) ? {avr:target} : {esp:target}) });
}
function restart(id) { logs[id] = []; plot.clear(id); drawLog(); }
const upload = () => { if (!active || builds[active]?.state === 'started') return; restart(active); build(active); };
$('build').onclick = upload; $('reset').onclick = () => { restart(active); send({ t: 'reset', id: active }); };
$('bin').onchange = async e => {
  const f = e.target.files[0], id = active; e.target.value = ''; if (!f || !id) return;
  // The number makes sure that the file goes to this board, even if the project is switched meanwhile.
  const target = firmwareKind(id), board = born.get(id), there = () => born.get(id) === board && firmwareKind(id) === target;
  const end = (ok, why) => { if (!there()) return; builds[id] = ok ? { state: 'done' } : { state: 'failed', why }; drawStatus(); };
  /// Sends the file. The board's own answer, which can be that the program is too large, has the last word.
  const give = async (url, body, answers) => {
    if (!there()) return;
    restart(id); builds[id] = { state: 'started' }; drawStatus();
    try {
      const r = await fetch(url, { method: 'POST', body });
      if (!r.ok) end(false, await r.text()); else if (!answers && builds[id]?.state === 'started') end(true);
    } catch { end(false, 'The simulator did not take the file.'); }
  };
  if (!board || ws?.readyState !== WebSocket.OPEN) return end(false, 'The simulator is not connected.');
  if (isAvr(target)) {
    const text = await f.text();
    if (!text.trimStart().startsWith(':') || !/:00000001FF/i.test(text)) return end(false, 'This is not a valid Intel HEX (.hex) file.');
    return give('/api/firmware/' + id + '?avr=1&board=' + board, text, true);
  }
  const off = target === 'esp32s3' || target === 'esp32c3' ? 0x0 : 0x1000;
  const head = new Uint8Array(await f.slice(off, off + 1).arrayBuffer()), ok = head[0] === 0xe9;
  if (!ok) return end(false, 'This is not a full flash image. Choose a merged .bin that starts at address 0.');
  await give('/api/firmware/' + id + '?board=' + board + (isEsp32(target) ? '&kind=' + encodeURIComponent(target) : ''), f);
};
/// Shows what the compiler said at the line it is about.
function mark(id, line) {
  const m = line.match(/^sketch\.ino:(\d+):(\d+): (?:fatal )?(error|warning): (.*)$/), model = models[`${id} source`], b = builds[id]; if (!m) return;
  if (m[3] === 'error' && b?.state === 'started' && !b.why) { b.why = `Line ${m[1]}: ${m[4]}`; b.line = +m[1]; }
  if (model) { const at = { startLineNumber: +m[1], startColumn: +m[2], endLineNumber: +m[1], endColumn: model.getLineMaxColumn(Math.min(+m[1], model.getLineCount())), message: m[4], severity: m[3] === 'error' ? 8 : 4 }; monaco.editor.setModelMarkers(model, 'build', [...monaco.editor.getModelMarkers({ owner: 'build', resource: model.uri }), at]); }
}
/// Shows an error that stops a MicroPython program at the line it happened in, like one of the compiler.
const said = {};
function markPython(id, text) {
  const c = data.code[id]; if (c?.lang !== 'python') return;
  const all = said[id] = ((said[id] ?? '') + text).slice(-4000), at = all.lastIndexOf('File "main.py", line ');
  const m = at >= 0 && all.slice(at).match(/^File "main\.py", line (\d+)[^\n]*\n(?:\s+[^\n]*\n)*([A-Z]\w*(?::[^\n]*)?)\n/); if (!m) return;
  said[id] = ''; if (m[2].startsWith('KeyboardInterrupt')) return;
  const line = +m[1], model = models[`${id} python`];
  builds[id] = { state: 'failed', line, why: `Line ${line}: ${m[2]}. The program stopped there, and its pins stay as they were.` };
  if (model && line <= model.getLineCount()) monaco.editor.setModelMarkers(model, 'build', [{ startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: model.getLineMaxColumn(line), message: m[2], severity: 8 }]);
  drawStatus();
}
function jump(id, line) { show(id); sheet(true); if (line && editor) { editor.revealLineInCenter(line); editor.setPosition({ lineNumber: line, column: 1 }); editor.focus(); } }

// ---- pins in the code: a dot in the color of the wire each number means
const inks = new Set(), style = document.head.appendChild(el('style')); let pinMarks = [], pinDots, dotTimer;
function dots() {
  if (!editor?.getModel() || !active) return; const c = codeOf(active), model = editor.getModel(); if (model !== models[`${active} ${LANGS[c.lang][0]}`]) return;
  const target=firmwareKind(active) ?? 'esp32';
  pinMarks = pinsIn(model.getValue(), c.lang, target).filter(p => KINDS[target].pins.includes(p.pin)).map(p => ({ ...p, end: `${active}.${p.pin}`, at: monaco.Range.fromPositions(model.getPositionAt(p.from), model.getPositionAt(p.to)) }));
  pinDots.set(pinMarks.map(({ end, at }) => { const color = colorOf(end), name = color ? 'pin c' + color.slice(1) : 'pin none'; if (color && !inks.has(color)) { inks.add(color); style.sheet.insertRule(`#editor .c${color.slice(1)} { background: ${color}; box-shadow: inset 0 0 0 1px var(--dot-rim); }`); } return { range: at, options: { beforeContentClassName: name, stickiness: 1 } }; }));
}
const markAt = p => p && pinMarks.find(m => m.at.containsPosition(p));
/// What a pin leads to, in words.
function leads(end) {
  const to = joins().flatMap(w => (w.a === end ? [w.b] : w.b === end ? [w.a] : []));
  if (to.length) return to.map(words).join(', ');
  const [id, pin] = split(end), kind = data.scene.parts.find(p => p.id === id)?.kind;
  if (kind === 'esp32' && pin === '2') return 'the blue LED on the board';
  if (kind === 'esp32s3' && pin === '48') return 'the RGB LED on the board';
  if (kind === 'esp32c3' && pin === '8') return 'the blue LED on the board (active low)';
  return 'nothing yet';
}
function readPins() {
  let lit = null; const dark = () => { if (lit) { lit = null; light(null); $('tip').hidden = true; } };
  editor.onMouseMove(e => { const m = markAt(e.target.position); if (!m) { dark(); return; } if (lit !== m) { lit = m; light(m.end); } const { posx, posy } = e.event, v = state[active]?.pins?.[split(m.end)[1]], tip = $('tip'); tip.replaceChildren(el('b', { textContent: `Pin ${split(m.end)[1]}` }), v === undefined ? '' : ` ${v.toFixed(2)} V`, el('small', { textContent: `Goes to ${leads(m.end)}` })); tip.hidden = false; tip.style.left = `${Math.min(posx, innerWidth - tip.offsetWidth - 24)}px`; tip.style.top = `${posy}px`; });
  editor.onMouseLeave(dark); editor.onMouseDown(e => { const m = e.target.element?.classList.contains('pin') && markAt(e.target.position); if (m) scope.toggle(m.end); });
}

// ---- instruments
let pane = 'scope', chipSnapshot = null, telemetry = {};
function whose() { $('whose').textContent = active && drawer() ? (pane === 'plot' ? `Printed by ${nameOf(active)}` : pane === 'chip' ? `Inside ${nameOf(active)}` : '') : ''; }
function signals(name) {
  const on = name ? true : !drawer(); if (name) pane = name; $('signals').hidden = !on; body.classList.toggle('drawer', on); shelf.signals.ariaPressed = on; $('read').hidden = true;
  for (const b of $('signals').querySelectorAll('[data-pane]')) { b.ariaSelected = b.dataset.pane === pane; $(b.dataset.pane).hidden = b.dataset.pane !== pane; } whose();
  layout(); wake(500); scope.draw(); plot.draw(); watch();
}
for (const b of $('signals').querySelectorAll('[data-pane]')) b.onclick = () => signals(b.dataset.pane);
$('close-signals').onclick = () => signals();
/// The simulator looks into the chip on the screen only.
function watch() {
  $('step').disabled = mode.running;
  const on = drawer() && pane === 'chip';
  send({ t: 'chip', id: on ? active ?? '' : '' });
  chipSnapshot = null;
  if (on) chip($('cores'), null);
}
function offer() {
  const used = new Set(joins().flatMap(w => [w.a, w.b]));
  const keep = { esp32: ['3V3', 'EN', 'VIN', '2'], esp32s3: ['3V3', 'RST', '5V', '48'], esp32c3: ['3V3', '5V', '8'] };
  scope.offer(data.scene.parts.filter(p => KINDS[p.kind].pins.length).map(p => [p.id, keep[p.kind] ? KINDS[p.kind].pins.filter(n => used.has(`${p.id}.${n}`) || keep[p.kind].includes(n) || scope.has(`${p.id}.${n}`)) : KINDS[p.kind].pins]));
}
$('step').onclick = () => send({ t: 'step', id: active });

let dirty = false;
function drawLog() { const s = $('log'); s.replaceChildren(...(logs[active] || []).map(([text, className]) => el('span', { textContent: text, className }))); s.scrollTop = s.scrollHeight; }
function log(id, text, cls = '') { const l = logs[id] ??= [], last = l.at(-1); if (last && last[1] === cls && last[0].length < 4000) last[0] += text; else l.push([text, cls]); if (l.length > 60) l.splice(0, l.length - 60); if (id === active) dirty = true; }
setInterval(() => { if (!dirty) return; dirty = false; const s = $('log'), stick = s.scrollHeight - s.scrollTop - s.clientHeight < 40, top = s.scrollTop; drawLog(); if (!stick) s.scrollTop = top; }, 80);
$('send').onsubmit = e => { e.preventDefault(); if (active) send({ t: 'serial', id: active, text: $('line').value + '\n' }); $('line').value = ''; };
$('wipe').onclick = () => { if (active) { logs[active] = []; drawLog(); } };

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

// ---- projects & durable recovery
// Edits (code, scene, probes) are recorded durably per project in both
// localStorage (synchronous across renderer crashes) and IndexedDB (flushed
// across abrupt restarts) before the debounced WebSocket save reaches disk.
// Exact revision numbers and SHA-256 disk versions prevent stale replay or
// silently clobbering newer disk data.
const RECOVERY_PREFIX = 'bench.recovery.v1:';
const IDB_NAME = 'bench-recovery';
const IDB_STORE = 'drafts';
let loadingProject = false, reconnectTimer = null, openSeq = 0;
let recoveryLoaded = null, idbPromise = null, idbDb = null;
const idbInFlight = new Map();
const idbPending = new Map();
const drafts = new Map();
const diskVersions = new Map();
const lastRev = new Map();
const lastAckedRev = new Map();
const saveTimers = new Map();
const pendingWrites = new Map();
const pendingRenames = new Map();
const deletingProjects = new Set();
const failedWrites = new Set();
// Unknown part kinds (missing model or catalog entry) stay outside the live 3D
// bench and simulator, but are merged back unchanged whenever the project saves.
const emptyUnknown = () => ({ parts: [], wires: [], plugs: [], probes: [] });
let heldUnknown = emptyUnknown(), missingKindsWarning = '';
const fullProjectData = () => {
  const clone = JSON.parse(JSON.stringify(data));
  clone.scene ??= { parts: [], wires: [] };
  if (heldUnknown.parts.length) clone.scene.parts = [...(clone.scene.parts || []), ...heldUnknown.parts];
  if (heldUnknown.wires.length) clone.scene.wires = [...(clone.scene.wires || []), ...heldUnknown.wires];
  if (heldUnknown.plugs.length) clone.scene.plugs = [...(clone.scene.plugs || []), ...heldUnknown.plugs];
  if (heldUnknown.probes.length) clone.probes = [...(Array.isArray(clone.probes) ? clone.probes : []), ...heldUnknown.probes];
  return clone;
};

const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8 = new TextEncoder();
function sha256Hex(text) {
  const src = UTF8.encode(text), bitLen = src.length * 8;
  const total = Math.ceil((src.length + 9) / 64) * 64;
  const msg = new Uint8Array(total);
  msg.set(src); msg[src.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64), rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}
function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(v => v === undefined ? 'null' : canonicalize(v)).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
}
const digestOf = value => sha256Hex(canonicalize(value));
const isValidDraft = d => d && typeof d.project === 'string' && typeof d.rev === 'number' && typeof d.json === 'string' && typeof d.digest === 'string' && typeof d.baseVersion === 'string';
const newerDraft = (a, b) => a.rev !== b.rev ? a.rev > b.rev : (a.updatedAt || 0) >= (b.updatedAt || 0);
const renamingProject = name => { for (const r of pendingRenames.values()) if (r.from === name || r.to === name) return true; return false; };
const hasInFlight = name => { for (const w of pendingWrites.values()) if (w.name === name) return true; return false; };
const waitForProjectWrites = name => Promise.all([...pendingWrites.values()].filter(w => w.name === name).map(w => w.result));

function openRecoveryDB() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise(resolve => {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE, { keyPath: 'project' }); };
      req.onsuccess = () => { idbDb = req.result; resolve(idbDb); };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return idbPromise;
}
function execIdbOp(db, name, op) {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      if (op.type === 'put') store.put(op.record);
      else store.delete(name);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}
function drainIdb(name) {
  if (idbInFlight.has(name)) return;
  const entry = idbPending.get(name);
  if (!entry) return;
  idbPending.delete(name);
  const run = (idbDb ? execIdbOp(idbDb, name, entry.op) : openRecoveryDB().then(db => db ? execIdbOp(db, name, entry.op) : false))
    .then(ok => { for (const r of entry.waiters) r(ok); return ok; })
    .finally(() => {
      idbInFlight.delete(name);
      drainIdb(name);
    });
  idbInFlight.set(name, run);
}
function queueIdbOp(name, op) {
  return new Promise(resolve => {
    const prev = idbPending.get(name);
    if (prev) {
      prev.op = op;
      prev.waiters.push(resolve);
    } else {
      idbPending.set(name, { op, waiters: [resolve] });
    }
    drainIdb(name);
  });
}
async function flushIdbAll() {
  while (idbInFlight.size || idbPending.size) {
    for (const name of [...idbPending.keys()]) drainIdb(name);
    if (idbInFlight.size) await Promise.all([...idbInFlight.values()]);
  }
}
function writeLocalDraft(record) {
  try { localStorage.setItem(RECOVERY_PREFIX + record.project, JSON.stringify(record)); return true; }
  catch {
    try { localStorage.removeItem(RECOVERY_PREFIX + record.project); } catch {}
    return false;
  }
}
function removeLocalDraft(name) {
  try { localStorage.removeItem(RECOVERY_PREFIX + name); } catch {}
}
function persistDraft(record) {
  record = { ...record, page: pageId };
  drafts.set(record.project, record);
  if ((lastRev.get(record.project) || 0) < record.rev) lastRev.set(record.project, record.rev);
  const lsOk = writeLocalDraft(record);
  const idbTask = queueIdbOp(record.project, { type: 'put', record: { ...record } });
  if (!lsOk) idbTask.then(ok => { if (!ok) notify(`Could not buffer recovery edits for ${record.project}.`); });
  return idbTask;
}
function clearDraft(name) {
  clearTimeout(saveTimers.get(name));
  saveTimers.delete(name);
  drafts.delete(name);
  failedWrites.delete(name);
  removeLocalDraft(name);
  return queueIdbOp(name, { type: 'delete' });
}
/// Windows of one browser share the recovery store. What an open window keeps there is its own work in
/// progress, and nothing to recover. Its lock ends with it, also when it crashes.
navigator.locks?.request('bench-page:' + pageId, () => new Promise(() => {}));
async function openPages() {
  const held = async () => new Set(((await navigator.locks?.query().catch(() => null))?.held ?? []).map(l => l.name));
  const now = await held();
  // a page that is being loaded again still has its lock for a moment
  if ([...now].some(n => n.startsWith('bench-page:') && !n.endsWith(pageId))) { await new Promise(r => setTimeout(r, 300)); return held(); }
  return now;
}
function loadRecoveryStore() {
  if (recoveryLoaded) return recoveryLoaded;
  recoveryLoaded = (async () => {
    const fromLs = new Map(), fromIdb = new Map();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(RECOVERY_PREFIX)) continue;
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || 'null');
          if (isValidDraft(parsed) && key === RECOVERY_PREFIX + parsed.project) fromLs.set(parsed.project, parsed);
          else localStorage.removeItem(key);
        } catch { localStorage.removeItem(key); }
      }
    } catch {}
    const db = await openRecoveryDB();
    if (db) {
      await new Promise(resolve => {
        try {
          const tx = db.transaction(IDB_STORE, 'readonly');
          const req = tx.objectStore(IDB_STORE).getAll();
          req.onsuccess = () => {
            for (const rec of req.result || []) if (isValidDraft(rec)) fromIdb.set(rec.project, rec);
            resolve();
          };
          req.onerror = () => resolve();
        } catch { resolve(); }
      });
    }
    if (fromLs.size || fromIdb.size) {
      const open = await openPages(), theirs = d => d.page && d.page !== pageId && open.has('bench-page:' + d.page);
      for (const from of [fromLs, fromIdb]) for (const [name, draft] of from) if (theirs(draft)) from.delete(name);
    }
    const allNames = new Set([...fromLs.keys(), ...fromIdb.keys()]);
    for (const name of allNames) {
      const a = fromLs.get(name), b = fromIdb.get(name);
      const chosen = a && b ? (newerDraft(a, b) ? a : b) : (a || b);
      drafts.set(name, chosen);
      if ((lastRev.get(name) || 0) < chosen.rev) lastRev.set(name, chosen.rev);
      if (chosen.conflict || chosen.error) failedWrites.add(name);
      if (!b || (a && newerDraft(a, b) && a !== b)) queueIdbOp(name, { type: 'put', record: { ...chosen } });
      if (!a || (b && newerDraft(b, a) && b !== a)) writeLocalDraft(chosen);
    }
  })();
  return recoveryLoaded;
}

async function fetchProject(name) {
  try {
    const res = await fetch('/api/projects/' + encodeURIComponent(name), { cache: 'no-store' });
    if (res.status === 404) return { ok: false, status: 404, offline: false, data: null, version: 'absent' };
    if (!res.ok) return { ok: false, status: res.status, offline: false, data: null, version: null };
    const text = await res.text();
    const parsed = JSON.parse(text);
    const version = res.headers.get('X-Project-Version') || `${UTF8.encode(text).length}:${sha256Hex(text)}`;
    return { ok: true, status: 200, offline: false, data: parsed, version };
  } catch {
    return { ok: false, status: 0, offline: true, data: null, version: null };
  }
}

function scheduleSave(name) {
  clearTimeout(saveTimers.get(name));
  saveTimers.set(name, setTimeout(() => { saveTimers.delete(name); dispatchSave(name); }, 400));
}
function save() {
  if (loadingProject || !project || deletingProjects.has(project)) return;
  const name = project;
  const json = JSON.stringify(fullProjectData());
  const prev = drafts.get(name);
  const rev = Math.max(lastRev.get(name) || 0, prev?.rev || 0) + 1;
  lastRev.set(name, rev);
  const record = {
    project: name,
    rev,
    updatedAt: Date.now(),
    baseVersion: prev ? prev.baseVersion : (diskVersions.get(name) ?? 'absent'),
    digest: digestOf(JSON.parse(json)),
    json,
    inFlightDigest: prev?.inFlightDigest ?? null,
    inFlightRev: prev?.inFlightRev ?? null,
    conflict: !!prev?.conflict,
    deletedOnDisk: !!prev?.deletedOnDisk,
    diskVersion: prev?.diskVersion ?? null,
    error: prev?.conflict ? prev.error : null,
  };
  persistDraft(record);
  if (record.conflict) { drawNotes(); return; }
  scheduleSave(name);
}
function dispatchSave(name = project) {
  if (!name || deletingProjects.has(name) || renamingProject(name)) return;
  const timer = saveTimers.get(name);
  if (timer) { clearTimeout(timer); saveTimers.delete(name); }
  const draft = drafts.get(name);
  if (!draft || draft.conflict || hasInFlight(name)) return;
  if (ws?.readyState !== WebSocket.OPEN) { failedWrites.add(name); drawNotes(); return; }
  const request = crypto.randomUUID();
  const payload = JSON.parse(draft.json);
  const updated = { ...draft, inFlightDigest: draft.digest, inFlightRev: draft.rev, error: null };
  persistDraft(updated);
  let done;
  const result = new Promise(resolve => { done = resolve; });
  pendingWrites.set(request, { name, rev: updated.rev, digest: updated.digest, baseVersion: updated.baseVersion, result, done });
  ws.send(JSON.stringify({ t: 'save', project: name, request, rev: updated.rev, baseVersion: updated.baseVersion, data: payload }));
}
function flushSave() {
  if (project) dispatchSave(project);
}
async function saved(m, disconnected = false) {
  const { request, ok } = m;
  const write = pendingWrites.get(request);
  if (!write) return;
  pendingWrites.delete(request);
  const name = write.name;
  const currentDraft = drafts.get(name);
  const acked = lastAckedRev.get(name) || 0;
  if (ok) {
    if (write.rev >= acked) lastAckedRev.set(name, write.rev);
    if (typeof m.version === 'string') diskVersions.set(name, m.version);
    if (currentDraft && currentDraft.rev === write.rev) {
      await clearDraft(name);
      drawNotes();
    } else if (currentDraft && currentDraft.rev > write.rev) {
      const next = {
        ...currentDraft,
        baseVersion: typeof m.version === 'string' ? m.version : currentDraft.baseVersion,
        inFlightDigest: null,
        inFlightRev: null,
        conflict: false,
        deletedOnDisk: false,
        diskVersion: null,
        error: null,
      };
      persistDraft(next);
      failedWrites.delete(name);
      drawNotes();
      if (!saveTimers.has(name) && !deletingProjects.has(name) && !renamingProject(name)) dispatchSave(name);
    }
    write.done(true);
    return;
  }
  if (write.rev < acked) {
    write.done(false);
    return;
  }
  if (currentDraft && !disconnected) {
    if (m.conflict) {
      const diskVersion = typeof m.diskVersion === 'string' ? m.diskVersion : null;
      let resolved = false;
      if (!m.deleted && diskVersion) {
        const fetched = await fetchProject(name);
        if (fetched.ok) {
          const diskDigest = digestOf(fetched.data);
          const latest = drafts.get(name);
          if (latest && latest.digest === diskDigest) {
            diskVersions.set(name, fetched.version);
            await clearDraft(name);
            drawNotes();
            resolved = true;
          } else if (latest && latest.inFlightDigest && latest.inFlightDigest === diskDigest) {
            const rebased = { ...latest, baseVersion: fetched.version, inFlightDigest: null, inFlightRev: null, conflict: false, deletedOnDisk: false, diskVersion: null, error: null };
            persistDraft(rebased);
            failedWrites.delete(name);
            drawNotes();
            dispatchSave(name);
            resolved = true;
          }
        }
      }
      if (!resolved) {
        const latest = drafts.get(name);
        if (latest) {
          const err = m.deleted ? 'Project was removed on disk. Unsaved edits were kept.' : 'Project changed on disk. Unsaved edits were kept.';
          persistDraft({ ...latest, conflict: true, deletedOnDisk: !!m.deleted, diskVersion, error: err });
          failedWrites.add(name);
          notify(`${name}: ${err}`);
        }
      }
      write.done(resolved);
      return;
    }
    const err = m.error || 'Could not save.';
    persistDraft({ ...currentDraft, inFlightDigest: null, inFlightRev: null, error: err });
  }
  if (currentDraft) failedWrites.add(name);
  drawNotes();
  write.done(false);
}
async function reconcileDraftWithDisk(name, fetched) {
  const draft = drafts.get(name);
  if (!draft) {
    if (fetched.ok) diskVersions.set(name, fetched.version);
    return { mode: 'clean', data: fetched.data, version: fetched.version };
  }
  if (fetched.offline) {
    failedWrites.add(name);
    return { mode: 'offline', data: JSON.parse(draft.json), version: draft.baseVersion };
  }
  if (!fetched.ok && fetched.status === 404) {
    if (draft.baseVersion === 'absent') {
      diskVersions.set(name, 'absent');
      if (draft.conflict) persistDraft({ ...draft, conflict: false, deletedOnDisk: false, diskVersion: null, error: null });
      return { mode: 'recover', data: JSON.parse(draft.json), version: 'absent' };
    }
    const err = 'Project was removed on disk. Unsaved edits were kept.';
    persistDraft({ ...draft, conflict: true, deletedOnDisk: true, diskVersion: 'absent', error: err });
    failedWrites.add(name);
    notify(`${name}: ${err}`);
    return { mode: 'conflict', data: JSON.parse(draft.json), version: 'absent' };
  }
  if (!fetched.ok) {
    failedWrites.add(name);
    return { mode: 'offline', data: JSON.parse(draft.json), version: draft.baseVersion };
  }
  const diskDigest = digestOf(fetched.data);
  if (fetched.version === draft.baseVersion) {
    diskVersions.set(name, fetched.version);
    if (draft.conflict) persistDraft({ ...draft, conflict: false, deletedOnDisk: false, diskVersion: null, error: null });
    return { mode: 'recover', data: JSON.parse(draft.json), version: fetched.version };
  }
  if (diskDigest === draft.digest) {
    diskVersions.set(name, fetched.version);
    await clearDraft(name);
    return { mode: 'synced', data: fetched.data, version: fetched.version };
  }
  if (draft.inFlightDigest && diskDigest === draft.inFlightDigest) {
    diskVersions.set(name, fetched.version);
    persistDraft({ ...draft, baseVersion: fetched.version, inFlightDigest: null, inFlightRev: null, conflict: false, deletedOnDisk: false, diskVersion: null, error: null });
    failedWrites.delete(name);
    return { mode: 'recover', data: JSON.parse(draft.json), version: fetched.version };
  }
  const err = 'Project changed on disk. Unsaved edits were kept.';
  persistDraft({ ...draft, conflict: true, deletedOnDisk: false, diskVersion: fetched.version, error: err });
  failedWrites.add(name);
  notify(`${name}: ${err}`);
  return { mode: 'conflict', data: JSON.parse(draft.json), version: fetched.version };
}
async function syncBackgroundDrafts(skipName) {
  for (const name of [...drafts.keys()]) {
    if (name === skipName || deletingProjects.has(name) || renamingProject(name) || hasInFlight(name)) continue;
    const draft = drafts.get(name);
    if (!draft || draft.conflict) continue;
    const fetched = await fetchProject(name);
    if (!drafts.has(name) || name === project) continue;
    const result = await reconcileDraftWithDisk(name, fetched);
    if (result.mode === 'recover' && ws?.readyState === WebSocket.OPEN) dispatchSave(name);
  }
  drawNotes();
}
function syncSimulator() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  send({ t: 'clear' });
  send({ t: 'scene', scene: { parts: data.scene.parts, wires: data.scene.wires, plugs: bench.plugs() } });
  send({ t: 'probe', pins: scope.channels.map(c => c.end) });
  for (const id of boards()) build(id);
  watch();
}
async function forceSaveRecovery(name) {
  const draft = drafts.get(name);
  if (!draft) return;
  const fetched = await fetchProject(name);
  if (fetched.offline || (!fetched.ok && fetched.status !== 404)) {
    notify(`Could not reach disk to overwrite ${name}.`);
    return;
  }
  const version = fetched.ok ? fetched.version : 'absent';
  const latest = drafts.get(name);
  if (!latest) return;
  diskVersions.set(name, version);
  persistDraft({ ...latest, baseVersion: version, inFlightDigest: null, inFlightRev: null, conflict: false, deletedOnDisk: false, diskVersion: null, error: null });
  failedWrites.delete(name);
  drawNotes();
  dispatchSave(name);
}
async function discardRecovery(name) {
  await clearDraft(name);
  drawNotes();
  const fetched = await fetchProject(name);
  if (fetched.ok) {
    if (name === project) await open(name, undefined, { reload: true });
  } else if (fetched.status === 404) {
    let left = [];
    try { left = (await get('/api/projects')).filter(n => n !== name); } catch {}
    if (name === project) { if (left.length) await open(left[0], undefined, { gone: true }); else await open('project1', EMPTY(), { gone: true }); }
  } else {
    notify(`Could not reload ${name} from disk.`);
  }
}
/// Asks the simulator for everything the boards saved. False if it did not answer. Boards that it
/// has not met, because the connection was gone when their project was opened, have nothing to say.
async function collectFlash(hold = false) {
  if (ws?.readyState !== WebSocket.OPEN) return !data.scene.parts.some(p => slots.unsure(p.id));
  let r = await flushFlash(3000, { hold });
  if (r.stale) r = await flushFlash(3000, { hold });
  return r.ok;
}
/// After a broken connection: what the boards stored in the meantime, before the bench is cleared.
/// It is only given up when the user says so. False if `going` turned false on the way.
async function recoverFlash(going) {
  if (!data.scene.parts.some(p => slots.unsure(p.id))) return true;
  for (let tries = 0, stale = 0; ;) {
    const r = await flushFlash([3000, 10000, 30000][Math.min(tries++, 2)], { hold: true });
    if (!going()) return false;
    // The simulator that started again has another bench. It is asked once more, as it may be ours.
    if (r.ok || r.stale && ++stale > 1) return true;
    if (r.closed) return false;
    if (r.stale || tries < 2) continue;
    const answer = await decide(`Waiting for what ${project} stored`, 'The connection to the simulator broke, and it has not said yet what the boards stored since then. If you go on without it, that is lost. Everything else is safe.', [['leave', 'Go on without it'], ['retry', 'Keep waiting']], undefined, 'waiting');
    if (!going()) return false;
    if (answer === 'leave') return true;
  }
}
/// With `closing` the simulator stands still afterwards, so that nothing is stored that is not saved.
/// `lab.keepWorking` lets it go on.
async function finishSaving({ closing = false } = {}) {
  let collected = true;
  await loadRecoveryStore();
  if (project && !drafts.get(project)?.conflict && !deletingProjects.has(project) && !renamingProject(project)) {
    collected = await collectFlash(closing);
  }
  let blocked = false;
  do {
    const failedBefore = new Set();
    let progressed = false;
    const waited = [];
    for (const name of [...new Set([project, ...drafts.keys()])].filter(Boolean)) {
      const draft = drafts.get(name);
      if (!draft) continue;
      if (draft.conflict || deletingProjects.has(name) || renamingProject(name)) { blocked = true; continue; }
      if (!hasInFlight(name)) {
        if (ws?.readyState !== WebSocket.OPEN) { failedWrites.add(name); blocked = true; continue; }
        dispatchSave(name);
      }
      if (hasInFlight(name)) {
        failedBefore.add(`${name}:${draft.rev}`);
        waited.push(...[...pendingWrites.values()].filter(w => w.name === name).map(w => w.result.then(ok => ({ name, ok, rev: w.rev }))));
      } else {
        blocked = true;
      }
    }
    if (waited.length) {
      const results = await Promise.all(waited);
      for (const r of results) {
        if (r.ok) progressed = true;
        else if (drafts.get(r.name)?.rev === r.rev) blocked = true;
      }
    }
    if (!progressed && !pendingWrites.size) break;
  } while (!blocked && ([...saveTimers.keys()].some(n => !drafts.get(n)?.conflict) || pendingWrites.size));
  await flushIdbAll();
  for (const name of drafts.keys()) if (drafts.get(name)?.conflict || failedWrites.has(name)) return false;
  return collected && !failedWrites.size && !drafts.size;
}
function named(name) { project = name; localStorage.setItem('lastProject', name); $('project').querySelector('span').textContent = name; document.title = `${name}, Bench`; history.replaceState(null, '', '#' + name); }
/// The first signals of a project nobody has looked at yet: a few wired pins of each board in turn.
function first() {
  const wired = boards().map(id => [...new Set(joins().flatMap(w => [w.a, w.b]))].filter(e => split(e)[0] === id && /^\d+$/.test(split(e)[1])).sort((a, b) => split(a)[1] - split(b)[1])); return [0, 1, 2].flatMap(i => wired.map(w => w[i]).filter(Boolean)).slice(0, 3);
}
/// Asks what to do when the boards' latest saved data did not arrive before a switch.
const askToSwitch = name => decide(`Not everything in ${project} is saved`, `The simulator did not say what the boards stored last. If you open ${name} now, that is lost. Everything else is safe.`, [['leave', `Open ${name} anyway`], ['stay', 'Stay here'], ['retry', 'Try again']], 'stay');
/// A question with its answers as `[value, text]`, the suggested one last. Escape means `escape`, or nothing.
function decide(title, text, answers, escape, id = 'unsaved') {
  $(id)?.close();
  return new Promise(resolve => {
    const d = el('dialog', { id, className: 'glass thick' });
    d.setAttribute('aria-labelledby', id + '-title');
    d.append(el('h2', { id: id + '-title', textContent: title }), el('p', { textContent: text }),
      el('div', { className: 'row' }, ...answers.map(([value, textContent], i) => el('button', { type: 'button', className: i === answers.length - 1 ? 'solid' : 'soft', textContent, onclick() { d.returnValue = value; d.close(); } }))));
    d.oncancel = e => { if (!escape) e.preventDefault(); };
    d.onclose = () => { d.remove(); resolve(d.returnValue || escape); if (!d.returnValue && !escape && id === 'elsewhere' && elsewhere) lostBench(); };
    document.body.append(d); d.showModal();
  });
}
/// Another window opened a project on the simulator. This one waits until the user wants it back.
async function lostBench() {
  elsewhere = true; clearing = 0; holding = false; cancelFlashFlushes(); $('unsaved')?.close(); sing({});
  for (const k in builds) delete builds[k]; drawStatus();
  if ($('elsewhere')) return;
  if (await decide('In use in another window', `Another window works with the simulator now, and only one can at a time. Everything in ${project} is kept.`, [['here', 'Use it here']], undefined, 'elsewhere') !== 'here') return;
  takeOver = true; ws.close();
}
/// True once `name` is open. Without `ask`, a switch that would lose data is refused with an error.
async function open(name, fresh, options) {
  let done = false;
  try { return done = await switchTo(name, fresh, options); }
  finally { if (!done && behind && project && !elsewhere && ws?.readyState === WebSocket.OPEN) resume(); }
}
async function switchTo(name, fresh, { ask = true, reload = false, gone = false } = {}) {
  if (name === project && !fresh && !reload) return true;
  if (elsewhere) { if (!ask) throw new Error('The simulator is in use in another window.'); return false; }
  if ($('wiring').open) $('wiring').close();
  await loadRecoveryStore();
  const seq = ++openSeq, overtaken = () => seq !== openSeq || elsewhere, leaving = () => project && project !== name && !drafts.get(project)?.conflict && !deletingProjects.has(project) && !renamingProject(project);
  if (leaving() && (saveTimers.has(project) || drafts.has(project))) dispatchSave(project);
  let next, shouldSaveFresh = false, shouldFlushRecovered = false;
  if (fresh) {
    next = fresh;
    diskVersions.set(name, 'absent');
    shouldSaveFresh = true;
  } else {
    const fetched = await fetchProject(name);
    if (seq !== openSeq) return false;
    if (!fetched.ok && !drafts.has(name)) {
      notify(fetched.offline ? `Could not open ${name}: simulator is offline.` : `Could not open ${name}.`);
      letGo();
      return false;
    }
    const resolved = await reconcileDraftWithDisk(name, fetched);
    if (seq !== openSeq) return false;
    next = resolved.data;
    if (resolved.mode === 'recover') shouldFlushRecovered = true;
  }
  // What the boards stored in the project we are leaving. Everything that takes time is done by now, and
  // the simulator stands still after its answer: nothing can be stored between it and the switch.
  if (leaving()) {
    while (!gone && !(await collectFlash(true))) {
      if (overtaken()) return false;
      if (!ask) { letGo(); throw new Error(`Stayed in "${project}": the simulator did not report what its boards saved last. Try again.`); }
      const answer = await askToSwitch(name);
      if (overtaken()) return false;
      if (answer === 'stay') { letGo(); history.replaceState(null, '', '#' + project); return false; }
      if (answer === 'leave') break;
    }
    if (overtaken()) return false;
    if (leaving() && (saveTimers.has(project) || drafts.has(project))) dispatchSave(project);
  }
  if (elsewhere) return false;
  // Rebuilding a scene and its watched pins fires the same callbacks as edits.
  // Opening an existing project should leave its on-disk layout untouched.
  loadingProject = true;
  try {
    // Keep parts whose model or catalog entry is missing untouched for future saves.
    const allParts = Array.isArray(next.scene?.parts) ? next.scene.parts : [];
    const allWires = Array.isArray(next.scene?.wires) ? next.scene.wires : [];
    const allPlugs = Array.isArray(next.scene?.plugs) ? next.scene.plugs : null;
    const unknownParts = allParts.filter(p => !KINDS[p.kind]);
    const gone = new Set(unknownParts.map(p => p.id));
    const hitsUnknown = w => [w.a, w.b].some(e => gone.has(String(e).split('.')[0]));
    const unknownWires = allWires.filter(hitsUnknown);
    const unknownPlugs = allPlugs ? allPlugs.filter(hitsUnknown) : [];
    const rawProbes = next.probes;
    const unknownProbes = Array.isArray(rawProbes) ? rawProbes.filter(e => gone.has(String(e).split('.')[0])) : [];
    heldUnknown = JSON.parse(JSON.stringify({ parts: unknownParts, wires: unknownWires, plugs: unknownPlugs, probes: unknownProbes }));
    if (unknownParts.length) {
      const missing = [...new Set(unknownParts.map(p => p.kind))].join(', ');
      missingKindsWarning = `Kept ${unknownParts.length} unknown ${unknownParts.length === 1 ? 'part' : 'parts'} (${missing})${unknownWires.length ? ` and ${unknownWires.length} attached ${unknownWires.length === 1 ? 'wire' : 'wires'}` : ''} unchanged on save. They cannot be shown or simulated.`;
    } else {
      missingKindsWarning = '';
    }
    data = next; data.code ??= {}; named(name);
    for (const k in models) { models[k].dispose(); delete models[k]; } for (const o of [logs, builds, frames, network.events]) for (const k in o) delete o[k];
    chips.clear(); born.clear(); slots.reset(); flashNotes.clear(); cancelFlashFlushes();
    data.scene.parts = allParts.filter(p => !gone.has(p.id));
    data.scene.wires = allWires.filter(w => !hitsUnknown(w));
    if (allPlugs) data.scene.plugs = allPlugs.filter(w => !hitsUnknown(w));
    const probes = Array.isArray(rawProbes) ? rawProbes.filter(e => !gone.has(String(e).split('.')[0])) : rawProbes;
    if (probes) data.probes = probes;
    // Older versions left the code and data of deleted boards behind, for the next board with that name.
    const ids = new Set(allParts.map(p => p.id));
    for (const id in data.code) if (!ids.has(id)) delete data.code[id];
    for (const id in data.flash) if (!ids.has(id)) delete data.flash[id];
    if (data.flash && !Object.keys(data.flash).length) delete data.flash;
    active = null; state = {}; dirty = false; past.length = future.length = 0; current = ''; editKey = ''; send({ t: 'clear' }); scope.reset(); plot.boards = {}; for (const c of [...scope.channels]) scope.toggle(c.end);
    bench.setScene(data.scene); unfold(0); layout(0); bench.fit(); bench.changed(); bench.select(null); past.length = 0; arrows();
    for (const end of probes ?? first()) scope.toggle(end); for (const id of boards()) build(id);
    edited = -Infinity;
    editKey = '';
  } finally {
    loadingProject = false;
  }
  drawNotes();
  if (shouldSaveFresh) save();
  else if (shouldFlushRecovered && ws?.readyState === WebSocket.OPEN) dispatchSave(name);
  emitGuide('opened', { project });
  return true;
}
let naming = 'new', exampleMeta = [], installedCores = new Set(), arduinoCliAvailable = false, coresKnown = false;
const CORE_BY_KIND = { esp32: 'esp32:esp32', esp32s3: 'esp32:esp32', esp32c3: 'esp32:esp32', uno: 'arduino:avr', nano: 'arduino:avr', promini: 'arduino:avr', mega: 'arduino:avr', nodemcu: 'esp8266:esp8266', d1mini: 'esp8266:esp8266' };
async function loadExamplesMeta() {
  try {
    const meta = await get('/api/examples?meta=1');
    if (Array.isArray(meta?.examples)) {
      exampleMeta = meta.examples.filter(e => e && typeof e.name === 'string');
      installedCores = new Set(Array.isArray(meta.cores) ? meta.cores.filter(c => typeof c === 'string') : []);
      arduinoCliAvailable = !!meta.arduinoCli; coresKnown = true;
      $('borrow').hidden = !exampleMeta.length;
      return exampleMeta;
    }
  } catch {}
  const list = await get('/api/examples').catch(() => []);
  exampleMeta = Array.isArray(list) ? list.map(name => ({ name, about: null })) : [];
  $('borrow').hidden = !exampleMeta.length;
  return exampleMeta;
}
async function ask(what, start = '') {
  naming = what; const names = await get('/api/projects').catch(() => []), fresh = what === 'new'; let n = 1; while (names.includes('project' + n)) n++;
  $('create-title').textContent = fresh ? 'New project' : `Rename ${project}`; $('create-name').value = fresh ? 'project' + n : project; $('create-from').hidden = !fresh; $('create').querySelector('.solid').textContent = fresh ? 'Create' : 'Rename';
  const items = fresh ? await loadExamplesMeta() : [];
  $('create-start').replaceChildren(new Option('An empty bench', ''), ...items.map(e => new Option(e.about?.title || e.name.replaceAll('-', ' '), e.name))); if (start) $('create-start').selectedIndex = 1; $('create').returnValue = ''; $('create').showModal(); $('create-name').select();
}
menu($('project'), async () => {
  let names;
  try { names = await get('/api/projects'); }
  catch { names = [...new Set([project, ...drafts.keys()].filter(Boolean))].sort(); }
  const draft = drafts.get(project);
  const conflictItems = draft?.conflict ? [
    null,
    { label: 'Save recovered edits over disk', run: () => forceSaveRecovery(project) },
    { label: 'Reload disk version (discard edits)', run: () => discardRecovery(project) },
  ] : [];
  return [...names.map(n => ({ label: n, checked: n === project, run: () => n !== project && open(n) })), ...conflictItems, null, ...(data.guide ? [{ label: 'About this project', run: () => window.labGuide.show?.() }] : []), { label: 'New project', run: () => ask('new') }, { label: 'Examples', run: () => window.labGuide.browse?.() }, { label: 'Open a file', run: async () => openFile(await pickFile()) }, null, { label: 'Save as a file', run: () => saveProjectFile(project, data) }, { label: 'Duplicate', run: () => openCopy(project, JSON.parse(JSON.stringify(data))).catch(e => notify(e.message)) }, { label: 'Rename', run: () => ask('rename') }, { label: 'Delete project', async run() { const target = project; if (!confirm(`Delete project "${target}"? This cannot be undone.`)) return; deletingProjects.add(target); const timer = saveTimers.get(target); if (timer) { clearTimeout(timer); saveTimers.delete(target); } await waitForProjectWrites(target); const res = await fetch('/api/projects/' + encodeURIComponent(target), { method: 'DELETE' }).catch(() => ({ ok: false })); deletingProjects.delete(target); if (!res.ok) { if (drafts.has(target) && !drafts.get(target).conflict) scheduleSave(target); notify(`Could not delete ${target}.`); return; } await clearDraft(target); diskVersions.delete(target); lastAckedRev.delete(target); drawNotes(); const left = (await get('/api/projects').catch(() => [])).filter(n => n !== target); if (left.length) await open(left[0], undefined, { gone: true }); else await open('project1', EMPTY(), { gone: true }); } }, null, { label: 'Show everything', note: 'F', run: () => bench.fit() }, { label: 'Hide the controls', note: 'H', run: bare }, { label: 'Keys', note: '?', run: () => window.labGuide.keys?.() }];
});
function requestRename(to, from = project) {
  if (project !== from || renamingProject(from) || ws?.readyState !== WebSocket.OPEN)
    return Promise.resolve({ok:false, error:'Check the active project and connection before renaming.'});
  const request = crypto.randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ok:false, error:'Rename pending. Inspect saved projects before retrying.'}), 10000);
    pendingRenames.set(request, { from, to, finish(result) { clearTimeout(timer); resolve(result); } });
    send({ t: 'rename', project: from, to, request });
  });
}
$('create').onclose = async () => {
  const name = $('create-name').value.trim(), from = $('create-start').value; if ($('create').returnValue !== 'ok' || !name) return;
  if (naming === 'rename') {
    if (name === project) return;
    const oldName = project;
    if (drafts.get(oldName)?.conflict) { notify(`Resolve the disk conflict on ${oldName} before renaming it.`); return; }
    while (!drafts.get(oldName)?.conflict && (drafts.has(oldName) || saveTimers.has(oldName) || hasInFlight(oldName))) {
      if (ws?.readyState !== WebSocket.OPEN) break;
      dispatchSave(oldName);
      if (!hasInFlight(oldName)) break;
      const results = await Promise.all([...pendingWrites.values()].filter(w => w.name === oldName).map(w => w.result));
      if (results.some(ok => !ok)) break;
    }
    if (drafts.has(oldName) || failedWrites.has(oldName)) { notify(`Could not rename ${oldName}: save failed first.`); return; }
    if (ws?.readyState !== WebSocket.OPEN) { notify(`Could not rename ${oldName}: simulator is offline.`); return; }
    await requestRename(name, oldName);
    return;
  }
  if ((await get('/api/projects').catch(() => [])).includes(name)) { notify(`There is already a project called ${name}.`); return; }
  await open(name, from ? await get('/api/examples/' + from) : EMPTY());
};
$('first').onclick = $('add-board').onclick = () => { bench.add('esp32'); if (bench.parts.size === 1) bench.fit(700); }; $('borrow').onclick = () => (window.labGuide.browse ? window.labGuide.browse() : ask('new', 'example')); const coresReady = loadExamplesMeta();

// ---- Arduino libraries
$('libraries').onclick = () => { $('arduino').showModal(); $('found').replaceChildren(); $('arduino-note').textContent = ''; send({ t: 'libraries' }); };
$('search').onsubmit = e => { e.preventDefault(); $('arduino-note').textContent = 'Searching'; send({ t: 'libraries', search: $('wanted').value }); };
function libraries(m) {
  $('installed').textContent = m.installed.map(n => n.replaceAll('_', ' ')).join(', ') || 'None yet'; $('arduino-note').textContent = m.error || (m.found && !m.found.length ? 'Nothing found.' : ''); if (!m.found) return;
  const has = new Set(m.installed); $('found').replaceChildren(...m.found.map(l => { const there = has.has(l.name.replaceAll(' ', '_')), b = el('button', { className: 'soft', textContent: there ? 'Installed' : 'Install', disabled: there, onclick() { b.disabled = true; b.textContent = 'Installing'; send({ t: 'libraries', install: l.name, search: $('wanted').value }); } }); return el('li', {}, el('div', {}, el('b', { textContent: `${l.name} ${l.version}` }), el('span', { textContent: l.about || '' })), b); }));
}

// ---- the capsule: time, and whatever needs attention
$('run').onclick = () => send({ t: 'mode', running: !mode.running });
menu($('speed'), () => SPEEDS.map(([speed, note]) => ({ label: `${speed}x`, note, checked: speed === mode.speed, run: () => send({ t: 'mode', speed }) })));
let notices = [], raying = '', rate = '', lost = false, faults = [], warnings = [], notesKey = '';
function notify(text) { notices.push(text); drawNotes(); setTimeout(() => { notices = notices.filter(n => n !== text); drawNotes(); }, 9000); }
function drawStatus() {
  const busy = Object.keys(builds).filter(id => builds[id].state === 'started'), s = $('status'), mine = builds[active]?.state === 'started';
  s.className = busy.length ? 'started' : ''; s.textContent = lost ? 'The simulator stopped. Start it again to go on.' : busy.length ? `Building ${busy.length > 1 ? `${busy.length} boards` : nameOf(busy[0])}` : raying || rate; $('build').classList.toggle('busy', mine); $('build').textContent = mine ? 'Building' : 'Upload'; drawNotes();
}
function drawNotes() {
  const about = text => { const id = text.match(/^([\w-]+)[ :]/)?.[1]; return bench.parts.has(id) && (() => bench.select(id)); };
  const saveNotes = [...drafts.values()].filter(d => d.conflict || (failedWrites.has(d.project) && d.error)).map(d => ({ text: `${d.project}: ${d.error}`, bad: true }));
  const keptNotes = [...flashNotes.entries()].map(([id, text]) => ({ text: `${id}: ${text}`, bad: false, go: () => bench.parts.has(id) && bench.select(id) }));
  const missingNotes = missingKindsWarning ? [{ text: missingKindsWarning, bad: false }] : [];
  const list = [...Object.entries(builds).filter(([, b]) => b.state === 'failed').map(([id, b]) => ({ text: `${id}: ${b.why || 'the build failed. The serial monitor shows why.'}`, bad: true, go: () => jump(id, b.line) })), ...faults.map(text => ({ text, bad: true, go: about(text) })), ...saveNotes, ...notices.map(text => ({ text, bad: true })), ...missingNotes, ...keptNotes, ...warnings.map(text => ({ text, go: about(text) }))];
  for (const n of list) n.text = n.text.replace(/^[\w-]+(?=[ :])/, id => nameOf(id));
  const key = JSON.stringify(list.map(n => n.text)); if (key === notesKey) return; if (list.some(n => !notesKey.includes(JSON.stringify(n.text)))) shut(false); notesKey = key;
  $('count').hidden = !list.length; $('count').lastChild.textContent = list.length; $('count').className = list.some(n => n.bad) ? 'plain bad' : 'plain'; $('count').title = 'Show or hide what needs attention';
  $('notes').replaceChildren(...list.map(n => { const line = el(n.go ? 'button' : 'div', { className: n.bad ? 'bad' : '' }, icon(n.bad ? 'circle-alert' : 'triangle-alert'), el('span', { textContent: n.text })); if (n.go) line.onclick = n.go; return el('li', {}, line); })); placeInspector(); wake();
}
function shut(on = !$('capsule').classList.contains('shut')) { $('capsule').classList.toggle('shut', on); $('count').ariaExpanded = !on; placeInspector(); wake(); }
$('count').onclick = () => shut();
const clock = ms => { const s = ms / 1000; return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${String(Math.floor(s % 60)).padStart(2, '0')} s`; };

// ---- guided-start events
const guideListeners = new Map();
function emitGuide(event, payload) {
  const set = guideListeners.get(event);
  if (!set?.size) return;
  for (const fn of [...set]) {
    try { fn(payload); } catch (e) { console.error(e); }
  }
}
function onGuide(event, fn) {
  if (typeof fn !== 'function') return () => {};
  let set = guideListeners.get(event);
  if (!set) { set = new Set(); guideListeners.set(event, set); }
  set.add(fn);
  return () => set.delete(fn);
}
function offGuide(event, fn) { guideListeners.get(event)?.delete(fn); }
function onceGuide(event, fn) { const stop = onGuide(event, p => { stop(); fn(p); }); return stop; }
function waitForGuide(event, predicate = () => true, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const stop = onGuide(event, payload => {
      let hit = false;
      try { hit = !!predicate(payload); } catch (e) { clearTimeout(timer); stop(); reject(e); return; }
      if (hit) { clearTimeout(timer); stop(); resolve(payload); }
    });
    const timer = setTimeout(() => { stop(); reject(new Error(`Timed out waiting for ${event}.`)); }, timeoutMs);
  });
}
/// A project name made from `title` that no project has yet.
async function freeName(title) {
  const taken = await get('/api/projects').catch(() => []), slug = String(title).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 55) || 'project';
  let name = slug; for (let n = 2; taken.includes(name); n++) name = `${slug}-${n}`; return name;
}
/// Opens `data` as a new project of its own.
async function openCopy(title, data) {
  if (project && drafts.get(project)?.conflict) throw new Error(`Resolve the disk conflict on ${project} first.`);
  const name = await freeName(title); if (!await open(name, data)) throw new Error(`Stayed in ${project}.`); return name;
}
async function createProjectFromExample(name, title) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,63}$/.test(name)) throw new Error('Invalid example name.');
  return openCopy(title || name, await get('/api/examples/' + encodeURIComponent(name)));
}
async function openFile(file) { if (file) try { const { name, data: next } = await readProjectFile(file); await openCopy(name, next); } catch (e) { notify(e.message); } }
whenDropped(openFile);

// ---- the simulator
const stale = m => elsewhere || clearing || (m.epoch !== undefined && m.epoch !== clearEpoch);
const HANDLERS = {
  hello(m) { hello(m.owner); },
  core(m) { emitGuide('core', m); },
  lan(m) { if (stale(m)) return; network.note(m); if (inspector.spec?.id === m.id) inspector.update(state[m.id]); },
  /// Somebody changed the router on its own settings page.
  props(m) {
    const spec = data.scene.parts.find(p => p.id === m.id); if (stale(m) || spec?.kind !== 'router') return;
    Object.assign(spec.props ??= {}, m.props); bench.build(spec); bench.changed();
    if (inspector.spec?.id === m.id) { inspector.show(spec); inspector.update(state[m.id]); }
  },
  flash(m) {
    if (stale(m) || loadingProject) return;
    const kind = data.scene.parts.find(p => p.id === m.id)?.kind, slot = slots.current(m.id), mine = slot?.token === m.gen;
    if (mine && !m.gone && (m.skipped || m.incompatible || m.rejected)) {
      const text = flashMessageText(m);
      if (text) { flashNotes.set(m.id, text); log(m.id, text + '\n', 'note'); drawNotes(); }
      if (m.rejected) slot.held = true;
      return;
    }
    if (mine && !slot.held && m.data !== undefined && !flashMatchesKind(kind, m.data)) {
      const text = `Ignored invalid saved data for ${m.id}.`;
      flashNotes.set(m.id, text); log(m.id, text + '\n', 'note'); drawNotes();
      return;
    }
    if (mine && !slot.held && flashNotes.delete(m.id)) drawNotes();
    const { changed, again } = slots.hear({ gen: m.gen, gone: m.gone, data: m.data && !hasStoredFlash(m.data) ? null : m.data });
    for (const [id, saved] of changed) if (digestOf(data.flash?.[id] ?? null) !== digestOf(saved)) keepFlash(id, saved);
    // An undo was quicker than the last words of its board, which starts again with them.
    for (const id of again) if (firmwareKind(id)) { giveFlash(id, true); if (builds[id]) { restart(id); build(id); } }
  },
  flushed_flash(m) {
    const entry = m.request && flashPending.get(m.request);
    if (!entry) return;
    clearTimeout(entry.timer);
    flashPending.delete(m.request);
    if (entry.all && !m.stale) missed = false;
    // The bench was cleared and this page did not hear of it.
    if (m.stale && !clearing) clearEpoch = m.epoch;
    entry.resolve({ ok: !m.stale, timedOut: false, stale: !!m.stale, changes: m.changes || 0 });
  },
  cleared(m) {
    // Another window opened its project. If this one asked for the bench too, that comes after.
    if (m.page && m.page !== pageId) { if (project && !clearing && !elsewhere) lostBench(); return; }
    clearEpoch = m.epoch ?? clearEpoch; clearing = Math.max(0, clearing - 1); chipSnapshot=null; telemetry={}; },
  state(m) {
    if (stale(m)) return;
    // a color display only sends its picture when that has changed
    for (const id in frames) if (!(id in m.parts)) delete frames[id];
    for (const [id, p] of Object.entries(m.parts)) if ('v' in p) { if (p.frame) frames[id] = p.frame; else if (frames[id]) p.frame = frames[id]; }
    telemetry = { ms:m.ms, rate:m.rate, frames:m.frames };
    if ((is8266(firmwareKind(active)) || isAvr(firmwareKind(active))) && chipSnapshot && !m.parts[active]?.powered) {
      chipSnapshot = null;
      if (drawer() && pane === 'chip') chip($('cores'),null);
    }
    state = m.parts; bench.applyState(m.parts); if (inspector.spec) inspector.update(state[inspector.spec.id]); overlay.update(); sing(state); $('clock').textContent = clock(m.ms);
    const slow = mode.running && m.rate < mode.speed * 0.9 ? `This computer manages ${m.rate.toFixed(2)}x` : ''; faults = Object.entries(m.parts).filter(([, p]) => p.fault).map(([id, p]) => `${id} stopped: ${p.fault}`); warnings = m.warnings; if (slow !== rate) { rate = slow; drawStatus(); } else drawNotes();
  },
  serial(m) { if (stale(m)) return; const text = m.text.replaceAll('\r', ''); log(m.id, text, m.note ? 'note' : ''); if (!m.note) { plot.feed(m.id, text, m.ms); markPython(m.id, text); } emitGuide('serial', { id: m.id, text, ms: m.ms, note: !!m.note, project }); },
  seen(m) { if (stale(m)) return; scope.feed(m); overlay.live(); }, chip(m) { if (stale(m)) return; if (m.id === active && drawer() && pane === 'chip') { chipSnapshot = m; chip($('cores'), m); } }, libraries,
  mode(m) { mode = m; setIcon($('run'), m.running ? 'pause' : 'play'); $('run').ariaLabel = $('run').title = m.running ? 'Pause' : 'Run'; $('speed').textContent = `${m.speed}x`; $('step').disabled = m.running; $('step-note').hidden = !m.running; if (!m.running) sing(state); emitGuide('running', { running: !!m.running, speed: m.speed, project, ms: telemetry.ms }); },
  build(m) {
    if (m.epoch !== undefined && stale(m) || m.born != null && m.born !== born.get(m.id)) return;
    if (m.state === 'started') builds[m.id] = { state: 'started' };
    if (m.line) { log(m.id, m.line + '\n', 'build'); for (const line of m.line.split(/\r?\n/)) mark(m.id, line); }
    if (m.state && m.state !== 'started') builds[m.id] = { ...builds[m.id], state: m.state };
    // the compiler's first error says most, and otherwise the reason that came with the result
    if (m.state === 'failed' && m.line) builds[m.id].why ??= m.line.split('\n', 1)[0].slice(0, 300);
    if (m.state) drawStatus();
  },
  saved,
  renamed(m) {
    pendingRenames.get(m.request)?.finish({ok:true});
    if (m.request) pendingRenames.delete(m.request);
    if (diskVersions.has(m.from)) { diskVersions.set(m.to, diskVersions.get(m.from)); diskVersions.delete(m.from); }
    if (lastRev.has(m.from)) { lastRev.set(m.to, Math.max(lastRev.get(m.to) || 0, lastRev.get(m.from))); lastRev.delete(m.from); }
    if (lastAckedRev.has(m.from)) { lastAckedRev.set(m.to, Math.max(lastAckedRev.get(m.to) || 0, lastAckedRev.get(m.from))); lastAckedRev.delete(m.from); }
    const timer = saveTimers.get(m.from);
    if (timer) { clearTimeout(timer); saveTimers.delete(m.from); }
    const hadDraft = drafts.get(m.from);
    const wasFailed = failedWrites.has(m.from);
    if (hadDraft) {
      const migrated = { ...hadDraft, project: m.to };
      clearDraft(m.from);
      persistDraft(migrated);
      if (hadDraft.conflict || wasFailed) failedWrites.add(m.to);
    }
    if (project === m.from) named(m.to);
    drawNotes();
    if (hadDraft && !hadDraft.conflict && ws?.readyState === WebSocket.OPEN) dispatchSave(m.to);
  },
  error(m) {
    if (m.op === 'rename') {
      const pending = m.request ? pendingRenames.get(m.request) : null;
      if (m.request) pendingRenames.delete(m.request);
      pending?.finish({ok:false, error:m.text});
      const from = m.from || pending?.from;
      if (from && drafts.has(from) && !drafts.get(from).conflict && ws?.readyState === WebSocket.OPEN) dispatchSave(from);
      notify(m.text);
      return;
    }
    if (m.id) log(m.id, m.text + '\n', 'build'); else notify(m.text);
  },
};
/// After a broken connection: brings what the boards stored meanwhile into the project, and then the
/// project back onto the bench. A switch to another project that did not happen comes back to it.
async function resume(owner) {
  if (resuming === ws) return;
  const socket = resuming = ws;
  try { await putBack(socket, owner); } finally { if (resuming === socket) resuming = null; }
}
let resuming = null;
async function putBack(socket, owner) {
  const activeName = project, going = () => ws === socket && project === activeName && behind && !elsewhere;
  const wait = () => { lostBench(); if (drafts.has(project)) dispatchSave(project); syncBackgroundDrafts(project); };
  if (elsewhere && !takeOver) return wait();
  elsewhere = false;
  // Another window took the simulator while the connection was gone. It still has this one's last words.
  if (owner && owner !== pageId && !takeOver) { if (await recoverFlash(going)) wait(); return; }
  const fetched = await fetchProject(activeName);
  // The bench kept running while the connection was gone: what its boards stored comes first.
  // After a restart of the simulator its answer is that it knows nothing about them.
  if (going() && await recoverFlash(going)) {
    const latestDraft = drafts.get(activeName);
    if (!latestDraft) {
      if (fetched.ok && fetched.version !== diskVersions.get(activeName)) {
        await open(activeName, undefined, { reload: true });
      } else if (!fetched.ok && fetched.status === 404 && diskVersions.get(activeName) !== 'absent') {
        const names = await get('/api/projects').catch(() => []);
        if (names.length) await open(names[0], undefined, { gone: true }); else await open('project1', EMPTY(), { gone: true });
      } else {
        if (fetched.ok) diskVersions.set(activeName, fetched.version);
        syncSimulator();
      }
    } else {
      const resolved = await reconcileDraftWithDisk(activeName, fetched);
      if (!going()) return;
      if (resolved.mode === 'recover') {
        syncSimulator();
        dispatchSave(activeName);
      } else if (resolved.mode === 'synced' || resolved.mode === 'conflict') {
        syncSimulator();
      }
    }
  }
  drawNotes();
  drawStatus();
  syncBackgroundDrafts(project);
}
const HEARD_ELSEWHERE = new Set(['hello', 'cleared', 'mode', 'saved', 'renamed', 'error', 'flushed_flash', 'libraries', 'core']);
function connect() {
  clearTimeout(reconnectTimer); reconnectTimer = null;
  const socket = new WebSocket(`ws://${location.host}/`);
  ws = socket;
  socket.onopen = async () => {
    if (ws !== socket) return;
    lost = false; clearing = 0;
    const owner = await new Promise(resolve => { hello = resolve; socketSend({ t: 'hello', page: pageId }); });
    await loadRecoveryStore();
    if (ws !== socket) return;
    if (project) return resume(owner);
    const names = await get('/api/projects').catch(() => []);
    if (ws !== socket) return;
    const want = decodeURIComponent(location.hash.slice(1)) || localStorage.getItem('lastProject');
    const target = (want && (names.includes(want) || drafts.has(want))) ? want : (names[0] || [...drafts.keys()][0] || 'project1');
    const createEmpty = !names.includes(target) && !drafts.has(target);
    await open(target, createEmpty ? EMPTY() : undefined);
    watch(); drawStatus();
    syncBackgroundDrafts(project);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    cancelFlashFlushes(); missed = behind = true; holding = false; hello(null); $('waiting')?.close();
    for (const request of [...pendingWrites.keys()]) saved({ request, ok: false }, true);
    for (const pending of pendingRenames.values()) pending.finish({ok:false, error:'Disconnected during rename. Inspect saved projects after reconnecting.'});
    pendingRenames.clear();
    lost = true; clearing = 0; for (const k in builds) delete builds[k]; drawStatus();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, takeOver ? 0 : 1500);
  };
  socket.onmessage = ev => { if (ws !== socket) return; const m = JSON.parse(ev.data);
    if (elsewhere && (!HEARD_ELSEWHERE.has(m.t) || m.t === 'error' && !m.op)) { if (m.t === 'state' && socket.readyState === WebSocket.OPEN) socket.send('{"t":"ack"}'); return; }
    // The server merges updates this page has no time for, so the bench never lags behind.
    try { HANDLERS[m.t]?.(m); } finally { if (m.t === 'state' && socket.readyState === WebSocket.OPEN) socket.send('{"t":"ack"}'); }
  };
}
addEventListener('hashchange', async () => { const want = decodeURIComponent(location.hash.slice(1)); if (!want || want === project) return; const list = await get('/api/projects'); if (list.includes(want)) open(want); });

// ---- keys
function bare() { body.classList.toggle('bare'); layout(); }
wiring(bench);
const KEYS = { w: () => $('wire-open').click(), h: bare, s: () => signals(), f: () => bench.fit(480), r: () => bench.rotateSelected(), p: () => over && scope.toggle(over), '/': () => shelf.open(), '?': () => window.labGuide.keys?.(), ' ': () => $('run').click(), delete: () => bench.deleteSelected(), backspace: () => bench.deleteSelected(), escape() { if (body.classList.contains('bare')) bare(); else if (bench.wireFrom) { bench.stopWire(); overlay.names(bench.selected || null); overlay.mark(); } else if (bench.selected || bench.selectedWire !== undefined) bench.select(null); else if (drawer()) signals(); } };
addEventListener('keydown', e => {
  if (e.target.closest('dialog, [popover]')) return;
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase(); if (ctrl && (key === 'e' || key === 'enter')) { e.preventDefault(); e.stopPropagation(); if (key === 'e') sheet(); else upload(); return; }
  const form = e.target.closest('input, select');
  const undoOnSwitch = ctrl && !e.altKey && ['z', 'y'].includes(key) && form?.matches('input[type="checkbox"]');
  if (e.target.closest('#editor, pre, textarea, [contenteditable=true]') || (form && !undoOnSwitch) || (key === ' ' && e.target.closest('button, summary, [role=button]'))) return;
  if (ctrl) { if (key === 'z' && !e.shiftKey) { e.preventDefault(); travel(past, future); } else if (key === 'y' || key === 'z') { e.preventDefault(); travel(future, past); } return; } if (e.altKey || !KEYS[key]) return; e.preventDefault(); KEYS[key]();
}, true);

// ---- start
const room = JSON.parse(localStorage.getItem('room') || 'null'); if (room) bench.stage.setRoom(room); scope.show(); daylight();
require.config({ paths: { vs: 'vendor/monaco/vs' } });
require(['vs/editor/editor.main'], () => {
  // the code has no colors: weight and tone tell its words apart, and the only dots of color are the wires
  const theme = (name, base, ink, mid, soft, line) => monaco.editor.defineTheme(name, { base, inherit: false, rules: [{ token: '', foreground: ink }, { token: 'comment', foreground: soft, fontStyle: 'italic' }, ...['keyword', 'type', 'tag'].map(token => ({ token, foreground: ink, fontStyle: 'bold' })), ...['string', 'delimiter', 'operator'].map(token => ({ token, foreground: mid })), { token: 'number', foreground: ink }], colors: { 'editor.background': '#00000000', 'editorGutter.background': '#00000000', 'editor.foreground': '#' + ink, 'editorLineNumber.foreground': '#' + soft, 'editorLineNumber.activeForeground': '#' + ink, 'editor.lineHighlightBackground': line, 'editor.lineHighlightBorder': '#00000000', 'editor.selectionBackground': '#7f949c55', 'editor.wordHighlightBackground': '#7f949c30', 'editorCursor.foreground': '#' + ink, 'editorIndentGuide.background1': line, 'editorBracketMatch.background': '#7f949c40', 'editorBracketMatch.border': '#00000000', 'editorWidget.background': base === 'vs' ? '#fafbfa' : '#1f2325', 'editorWidget.border': '#7f949c40', 'focusBorder': '#00000000', 'scrollbar.shadow': '#00000000', 'scrollbarSlider.background': '#7f949c40', 'scrollbarSlider.hoverBackground': '#7f949c70', 'scrollbarSlider.activeBackground': '#7f949c90', 'editorOverviewRuler.border': '#00000000' } });
  theme('day', 'vs', '15181a', '454d51', '5b6569', '#15181a0c'); theme('night', 'vs-dark', 'f4f6f5', 'b4bcbe', '98a2a5', '#ffffff0f');
  editor = monaco.editor.create($('editor'), { theme: root.dataset.room, fontFamily: 'JetBrains Mono', fontSize: 13, lineHeight: 21, minimap: { enabled: false }, wordWrap: 'on', wrappingIndent: 'indent', automaticLayout: true, scrollBeyondLastLine: false, model: null, padding: { top: 6 }, lineNumbersMinChars: 3, lineDecorationsWidth: 10, folding: false, glyphMargin: false, overviewRulerLanes: 0, hideCursorInOverviewRuler: true, bracketPairColorization: { enabled: false }, scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9, useShadows: false }, fixedOverflowWidgets: true, renderLineHighlight: 'line', renderLineHighlightOnlyWhenFocus: true, ariaLabel: 'Program' });
  pinDots = editor.createDecorationsCollection(); readPins();
  editor.onDidChangeModelContent(() => { if (!active) return; const c = codeOf(active), [field] = LANGS[c.lang]; if (editor.getModel() === models[`${active} ${field}`]) { c[field] = editor.getValue(); save(); } clearTimeout(dotTimer); dotTimer = setTimeout(dots, 200); });
  document.fonts.load('13px "JetBrains Mono"').then(() => monaco.editor.remeasureFonts()); Promise.all(['500 10px "Mona Sans"', '400 9px Barlow', '500 9px Barlow', '600 9px Barlow'].map(f => document.fonts.load(f))).then(connect, connect);
});
window.lab = { finishSaving, keepWorking: letGo, flushFlash, bench, scope, plot, overlay, get data() { return data; }, get fullData() { return fullProjectData(); }, get state() { return state; }, get mode() { return mode; }, get chip() { return chipSnapshot; } };
window.labGuide = {
  createProjectFromExample,
  hasArduinoCore: kind => installedCores.has(CORE_BY_KIND[kind] ?? kind),
  get guide() { return data.guide ?? null; },
  setGuide(patch) {
    if (patch === null) delete data.guide;
    else if (patch && typeof patch === 'object' && !Array.isArray(patch)) data.guide = { ...(data.guide && typeof data.guide === 'object' ? data.guide : {}), ...patch };
    else return;
    save(); layout(420);
  },
  on: onGuide,
  off: offGuide,
  once: onceGuide,
  waitFor: waitForGuide,
  refreshExamples: loadExamplesMeta,
  installCore: id => send({ t: 'core', install: id }),
  examples: () => exampleMeta.map(e => ({ ...e })),
  cores: () => [...installedCores],
  get coresReady() { return coresReady; },
  get coresKnown() { return coresKnown; },
  get arduinoCli() { return arduinoCliAvailable; },
  get project() { return project; },
  get running() { return !!mode.running; },
};

if (window.benchAgent) import('./agent.js').then(({registerAgent})=>registerAgent({
  bench,scope,plot,overlay,send,get,reloadBoards,open:(name,fresh)=>open(name,fresh,{ask:false}),rename:requestRename,finishSaving,flushFlash,save,show,codeOf,build,upload,edit,travel,past,future,
  EMPTY,boards,signals,sheet,daylight,bare,watch,tabs,call,models,logs,builds,frames,fetchProject,LANGS,
  get project(){return project;},get data(){return data;},get editor(){return editor;},get active(){return active;},
  get ms(){return telemetry.ms;},get rate(){return telemetry.rate;},get espNowFrames(){return telemetry.frames;},
  get chip(){return chipSnapshot;},get state(){return state;},get mode(){return mode;},get faults(){return faults;},get warnings(){return warnings;},
  ready:()=>ws?.readyState===1 && !loadingProject && !clearing && !elsewhere, get elsewhere(){return elsewhere;},
  conflict:()=>drafts.get(project)?.conflict,network,eraseFlash,flashRevision,
  revision:()=>sha256Hex(JSON.stringify([project,{...data,flash:undefined}]))
}));
import('./guide.js');
