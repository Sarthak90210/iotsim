// The way in: a gallery of examples that says what each one shows and needs, and a small card in an opened
// example with one thing to try. There is no tour. Both can be closed and come back from the project menu.
import { $, announce, el, icon, iconButton } from './ui.js';

const guide = window.labGuide, CORES = { 'esp32:esp32': 'the Arduino ESP32 core', 'arduino:avr': 'the Arduino AVR core', 'esp8266:esp8266': 'the Arduino ESP8266 core' };
/// Roughly what Arduino CLI downloads for each core, so nobody starts it on a phone connection by accident.
const SIZES = { 'esp32:esp32': '1.5 GB', 'arduino:avr': '50 MB', 'esp8266:esp8266': '110 MB' };
const missing = about => (about?.needs ?? []).filter(core => !guide.hasArduinoCore(core));
/// What a sketch needs from this computer before it can be built, in words.
function needs(about) {
  if (!about?.needs?.length) return { text: 'Runs without Arduino', ok: true };
  if (guide.coresKnown && !guide.arduinoCli) return { text: `Install Arduino CLI and ${about.needs.map(c => CORES[c] ?? c).join(' and ')} first`, ok: false };
  const gone = guide.coresKnown ? missing(about) : [];
  return gone.length ? { text: `Install ${gone.map(c => CORES[c] ?? c).join(' and ')} first`, ok: false } : { text: `Uses ${about.needs.map(c => CORES[c] ?? c).join(' and ')}`, ok: true };
}

// ---- the gallery
const cards = el('ul', { className: 'cards' }), how = el('div', { className: 'how', hidden: true }), gallery = el('dialog', { id: 'gallery', className: 'glass thick' });
gallery.setAttribute('aria-labelledby', 'gallery-title');
gallery.append(
  el('div', { className: 'head' }, el('h2', { id: 'gallery-title', textContent: 'Examples' }), iconButton('x', 'Close', () => gallery.close())),
  el('p', { className: 'say', textContent: 'Each one opens as your own copy, so change anything you like.' }), how, cards);
gallery.onclick = e => { if (e.target === gallery) gallery.close(); };
document.body.append(gallery);
let opening = false;
function card({ name, about }) {
  const title = about?.title ?? name.replaceAll('-', ' '), need = needs(about), picture = el('img', { src: `thumbs/examples/${name}.webp`, alt: '', width: 480, height: 300, decoding: 'async' });
  picture.onerror = () => { picture.style.visibility = 'hidden'; };
  const b = el('button', { type: 'button', async onclick() {
    if (opening) return;
    opening = true; cards.inert = true; b.classList.add('busy');
    try { await guide.createProjectFromExample(name, title); gallery.close(); const need = needs(about); announce(need.ok ? `${title} is open and starts running.` : `${title} is open, but cannot run yet. ${need.text}.`); }
    catch (e) { how.hidden = false; how.textContent = e.message; }
    finally { opening = cards.inert = false; b.classList.remove('busy'); }
  } }, picture, el('b', { textContent: title }), el('span', { textContent: about?.goal ?? '' }), ...(about?.try ? [el('em', { textContent: `Try: ${about.try}` })] : []), el('small', { className: need.ok ? '' : 'bad' }, ...(need.ok ? [] : [icon('triangle-alert')]), need.text));
  b.dataset.example = name;
  return el('li', {}, b);
}
let installing = '', step = '';
function draw() {
  const list = guide.examples(), gone = [...new Set(guide.coresKnown ? list.flatMap(e => missing(e.about)) : [])];
  cards.replaceChildren(...list.map(card)); how.hidden = !gone.length;
  if (!gone.length) return;
  if (!guide.arduinoCli) return how.replaceChildren('Arduino examples need Arduino CLI. Get it from arduino.github.io/arduino-cli, start this app again and install the cores here.');
  how.replaceChildren(...gone.map(id => {
    const b = el('button', { type: 'button', className: 'soft', disabled: !!installing, textContent: installing === id ? 'Installing' : `Install ${CORES[id] ?? id} (${SIZES[id] ?? 'large'} download)`, onclick() { installing = id; step = 'Starting Arduino CLI'; guide.installCore(id); draw(); } });
    b.dataset.core = id; return b;
  }), el('span', { role: 'status', textContent: step }));
}
guide.on('core', async m => {
  if (!m.done) step = m.line;
  else { installing = ''; step = m.error ? `It did not work: ${m.error}` : ''; await guide.refreshExamples(); announce(m.error ? step : `${CORES[m.id] ?? m.id} is installed.`); }
  if (gallery.open) { const line = how.querySelector('span'); if (m.done || !line) draw(); else line.textContent = step; }
});
async function browse() {
  draw(); if (!gallery.open) gallery.showModal(); cards.querySelector('button')?.focus({ preventScroll: true });
  await guide.refreshExamples?.(); if (gallery.open && !opening) { const at = document.activeElement?.dataset?.example; draw(); cards.querySelector(at ? `[data-example="${at}"]` : 'button')?.focus({ preventScroll: true }); }
}

// ---- the card of an opened example
const note = el('section', { id: 'guide', className: 'glass', hidden: true }); note.setAttribute('aria-labelledby', 'guide-title');
$('inspector').after(note);
function show(on = true) {
  const g = guide.guide; note.hidden = !g || !on;
  if (note.hidden) return note.replaceChildren();
  const row = (name, text) => text ? [el('dt', { textContent: name }), el('dd', { textContent: text })] : [];
  note.replaceChildren(
    el('div', { className: 'head' }, el('h2', { id: 'guide-title', textContent: g.title ?? 'About this project' }), iconButton('x', 'Close', () => { guide.setGuide({ closed: true }); show(false); announce('Closed. The project menu brings it back.'); })),
    el('p', { textContent: g.goal ?? '' }), el('dl', {}, ...row('Try', g.try), ...row('Look at', g.look)),
    el('button', { type: 'button', className: 'soft', textContent: 'More examples', onclick: browse }));
}
guide.on('opened', () => show(!guide.guide?.closed));
Object.assign(guide, { browse, keys: () => keys.showModal(), show: () => { guide.setGuide({ closed: false }); show(); } });
show(!guide.guide?.closed);

// ---- the keys
const keys = el('dialog', { id: 'keys', className: 'glass thick' }); keys.setAttribute('aria-labelledby', 'keys-title');
keys.append(el('div', { className: 'head' }, el('h2', { id: 'keys-title', textContent: 'Keys' }), iconButton('x', 'Close', () => keys.close())), el('dl', {}, ...[
  ['Space', 'Run or pause'], ['Ctrl+E', 'Show the code'], ['Ctrl+Enter', 'Upload it'], ['W', 'Wiring diagram'], ['S', 'Instruments'], ['P', 'Watch the pin under the pointer'], ['/', 'Find a part'],
  ['R', 'Turn the selected part'], ['Delete', 'Remove what is selected'], ['Esc', 'Drop the wire in your hand'], ['Ctrl+Z', 'Undo'], ['Ctrl+Y', 'Redo'], ['F', 'Show everything'], ['H', 'Hide the controls'], ['?', 'This list'],
].flatMap(([key, does]) => [el('dt', {}, ...key.split('+').flatMap((k, i) => [i ? ' + ' : '', el('kbd', { textContent: k })])), el('dd', { textContent: does })])));
keys.onclick = e => { if (e.target === keys) keys.close(); }; document.body.append(keys);

// ---- the empty bench
const start = $('lesson');
if (start) start.onclick = async () => { start.disabled = true; try { await guide.createProjectFromExample('first-light', 'Blink an LED'); } finally { start.disabled = false; } };
