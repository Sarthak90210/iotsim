// The card of what is selected: what a part is doing, what can be changed about it, and its pins; or
// a wire and its color.
import { CATALOG, propsOf } from './parts/index.js';
import { WIRES } from './bench3d.js';
import { is8266, isAvr, programmable } from './firmware.js';
import { hasSavedFlash } from './flash.js';
import { panel } from './network.js';
import { el, icon, iconButton, words, nameOf, retitle } from './ui.js';

/// What a part reports about itself, in words.
const READINGS = {
  cpu: ['Processor', ''], adc: ['A0 reading', '/1023'], mac: ['Radio address', ''], received: ['Packets received', ''], rssi: ['Last signal', 'dBm'],
  volts: ['Voltage', 'V'], ma: ['Current', 'mA'], usb: ['From USB', 'mA'], watts: ['Heat', 'W'], left: ['Charge left', '%'], rpm: ['Speed', 'rpm'], angle: ['Angle', '°'], us: ['Pulse', 'us'],
  hz: ['Tone', 'Hz'], lux: ['Light', 'lux'], cm: ['Distance', 'cm'], ppm: ['Smoke or gas', 'ppm'], g: ['Acceleration', 'g'], channel: ['Wi-Fi channel', ''], clients: ['Devices joined', ''], wifi: ['Wi-Fi', ''], ip: ['Address', ''], asleep: ['Deep sleep', ''],
};
const say = v => (Array.isArray(v) ? v.map(x => (+x).toFixed(2)).join(', ') : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'yes' : 'no') : v === null ? 'none' : v);
const setting = (c, v) => (c.log ? c.min * (c.max / c.min) ** v : c.min + (c.max - c.min) * v);
const swatches = (list, now, pick) => { const row = el('div', { className: 'swatches' }, ...list.map(([label, color]) => { const b = el('button', { title: label, onclick() { pick(label, color); for (const o of row.children) o.ariaChecked = o === b; } }); b.role = 'radio'; b.ariaLabel = label; b.ariaChecked = label === now; b.style.setProperty('--c', color); return b; })); row.role = 'radiogroup'; return row; };

/// `on` has edit(spec), touch(id, value), watch(end), watched(end), color(end), rotate(), remove(), wires(),
/// paint(wire, color) and light(end or null).
export class Inspector {
  constructor(card, on) { this.card = card; this.root = card.appendChild(el('div', { className: 'in' })); this.on = on; }

  show(spec, wire) {
    this.spec = spec; this.live = []; this.card.hidden = !spec && !wire; this.root.replaceChildren(); this.root.scrollTop = 0; if (this.card.hidden) return;
    const remove = iconButton('trash-2', 'Delete', this.on.remove, 'Delete'), head = (name, note, ...buttons) => el('div', { className: 'head' }, el('h2', { textContent: name }), el('p', {}, note), el('div', {}, ...buttons));
    if (!spec) { this.root.append(head('Wire', `${words(wire.a)} to ${words(wire.b)}`, remove), swatches(Object.entries(WIRES).map(([n, c]) => [n[0].toUpperCase() + n.slice(1), c]), Object.entries(WIRES).filter(([, c]) => c === wire.color).map(([n]) => n[0].toUpperCase() + n.slice(1))[0], (_, color) => this.on.paint(wire, color))); return; }
    const kind = CATALOG[spec.kind]; if (!kind) { this.card.hidden = true; return; }
    const params = Object.entries(kind.params).filter(([key]) =>
      !kind.params.firmware || spec.props.firmware || !['tx_dbm','radio_loss_percent','antenna_loss_db','sensitivity_dbm'].includes(key)), more = params.filter(([, p]) => p.more);
    this.fault = el('p', { className: 'fault-line', hidden: true }, icon('circle-alert'), el('span')); const title = el('button', { className: 'plain name', textContent: nameOf(spec.id), title: 'Rename' }); title.onclick = () => retitle(title, nameOf(spec.id), name => { title.replaceChildren(nameOf(spec.id)); this.on.call(spec.id, name); });
    this.root.append(head(kind.name, title, iconButton('rotate-cw', 'Turn', this.on.rotate, 'R'), remove), this.fault, this.readings = el('dl', { className: 'reads' }));
    if (kind.control) this.root.append(this.control(kind.control));
    if (kind.presets) this.root.append(this.presets(kind.presets));
    for (const [key, p] of params) if (!p.more && !(spec.props.firmware && ['output','level'].includes(key))) this.root.append(this.field(key, p));
    if (spec.kind === 'laptop' || spec.kind === 'router') { const [box, update] = panel(spec, this.on.network); this.root.append(box); this.live.push(update); }
    if (hasSavedFlash(spec.kind) && programmable(spec)) {
      const title = is8266(spec.kind)
        ? 'Empties the EEPROM and the files that sketches keep in flash'
        : isAvr(spec.kind)
          ? 'Empties the EEPROM saved by sketches on this board'
          : 'Empties Preferences/NVS, EEPROM and saved filesystem data on this board';
      const erase = el('button', { className: 'soft wide', type: 'button', textContent: 'Erase saved data', title, onclick: () => this.on.erase(spec.id) });
      this.root.append(erase); this.live.push(() => { erase.disabled = !this.on.saved(spec.id); });
    }
    this.pinList = el('ul', { className: 'pins' }); this.root.append(this.pinList); this.pins();
    if (more.length) this.root.append(el('details', {}, el('summary', {}, 'More settings', icon('chevron-down')), ...more.map(([key, p]) => this.field(key, p))));
  }
  set(changes) { Object.assign(this.spec.props, changes); this.on.edit(this.spec);
    if ('firmware' in changes) this.show(this.spec);
  }

  field(key, p) {
    const v = propsOf(this.spec)[key], row = (...kids) => el('label', { className: 'set' }, el('span', { textContent: p.label }), ...kids);
    if (p.options) { const s = el('select', { className: 'field' }, ...p.options.map(o => new Option(o, o, false, o === v))); s.onchange = () => this.set({ [key]: s.value }); return row(s); }
    if (typeof p.default === 'boolean') return row(el('input', { type: 'checkbox', className: 'switch', checked: v, onchange: e => this.set({ [key]: e.target.checked }) }));
    if (typeof p.default === 'number') return row(this.number(p, v, n => this.set({ [key]: n })));
    const color = /^#[0-9a-f]{6}$/i.test(p.default); return row(el('input', { type: color ? 'color' : 'text', className: color ? '' : 'field', value: v, onchange: e => this.set({ [key]: e.target.value }) }));
  }
  /// A number to type, or to drag sideways.
  number(p, v, done) {
    const i = el('input', { type: 'text', inputMode: 'decimal', value: v, title: 'Drag sideways or type' }), low = p.min ?? -Infinity, high = p.max ?? Infinity, fit = n => Math.min(high, Math.max(low, n)); let now = v, drag = null;
    const commit = n => { n = Number.isFinite(n) ? fit(n) : now; i.value = n; if (n !== now) { now = n; done(n); } };
    i.onchange = () => commit(i.value.trim() === '' ? p.default : parseFloat(i.value.replace(',', '.')));
    i.onkeydown = e => { if (e.key === 'Enter') i.blur(); const up = { ArrowUp: 1, ArrowDown: -1 }[e.key]; if (up) { e.preventDefault(); commit(+(now + up * (Number.isInteger(now) && Math.abs(now) >= 1 ? 1 : 0.1)).toPrecision(8)); } };
    i.onpointerdown = e => { if (document.activeElement === i) return; e.preventDefault(); drag = { x: e.clientX, from: now, to: now, moved: false }; i.setPointerCapture(e.pointerId); };
    i.onpointermove = e => { if (!drag) return; const d = e.clientX - drag.x; drag.moved ||= Math.abs(d) > 3; if (!drag.moved) return; const wide = low > 0 && high / low > 1000, size = isFinite(high - low) ? (high - low) / 300 : Math.max(0.01, Math.abs(drag.from) / 100); drag.to = +fit(wide ? drag.from * 1.02 ** d : drag.from + d * size).toPrecision(3); i.value = drag.to; };
    i.onpointerup = () => { const d = drag; drag = null; if (!d) return; if (d.moved) commit(d.to); else { i.focus(); i.select(); } };
    return el('span', { className: 'num' }, i, el('small', { textContent: p.unit || '' }));
  }
  presets({ label, options }) {
    const now = propsOf(this.spec), same = options.find(o => Object.entries(o.set).every(([k, v]) => now[k] === v)), pick = name => { this.set(options.find(o => o.label === name).set); this.show(this.spec); };
    if (options.every(o => o.set.color)) return swatches(options.map(o => [o.label, o.set.color]), same?.label, pick);
    const s = el('select', { className: 'field' }, ...options.map(o => new Option(o.label, o.label, false, o === same)), ...(same ? [] : [new Option('Own values', '', false, true)])); s.onchange = () => { if (s.value) pick(s.value); };
    return el('label', { className: 'set' }, el('span', { textContent: label }), s);
  }
  /// The same thing the mouse does on the model.
  control(c) {
    const i = el('input', { type: 'range', min: 0, max: 1, step: 0.001 }), out = el('output'), id = this.spec.id;
    const write = v => { const x = setting(c, v); i.style.setProperty('--v', v); out.textContent = c.unit ? `${+x.toPrecision(c.log ? 2 : 3)} ${c.unit}` : `${Math.round(v * 100)}%`; }; i.value = c.start ?? 0; write(+i.value);
    i.oninput = () => { write(+i.value); this.on.touch(id, +i.value); };
    this.live.push(s => { if (typeof s.value === 'number' && !i.matches(':active')) { i.value = s.value; write(s.value); } });
    return el('label', { className: 'slide' }, i, el('span', { textContent: c.label }), out);
  }
  /// The pins with something on them, or all of them on a small part.
  pins() {
    if (!this.spec) return; const id = this.spec.id, names = CATALOG[this.spec.kind].pins, ends = Object.groupBy(this.on.wires().flatMap(w => [[w.a, w.b], [w.b, w.a]]).filter(([a]) => a.startsWith(id + '.')), ([a]) => a.slice(id.length + 1)); this.live = this.live.filter(f => !f.pin);
    this.pinList.replaceChildren(...(names.length > 8 ? names.filter(n => ends[n]) : names).map(n => {
      const end = `${id}.${n}`, volts = el('span', { className: 'volts' }), eye = iconButton('audio-waveform', `Watch ${n}`, () => { this.on.watch(end); eye.ariaPressed = this.on.watched(end); }), dot = el('i', { className: 'dot' }); dot.style.setProperty('--c', this.on.color(end) ?? 'transparent'); eye.ariaPressed = this.on.watched(end);
      this.live.push(Object.assign(s => { const v = s.pins?.[n], t = v === undefined ? '' : `${v.toFixed(2)} V`; if (volts.textContent !== t) volts.textContent = t; }, { pin: true }));
      return el('li', { onpointerenter: () => this.on.light(end), onpointerleave: () => this.on.light(null) }, dot, el('b', { textContent: n }), el('span', { className: 'to', textContent: (ends[n] || []).map(([, to]) => words(to)).join(', ') || 'Not wired' }), volts, eye);
    }));
  }

  update(s) {
    if (!this.spec || this.card.hidden || !s) return;
    for (const f of this.live) f(s); this.fault.hidden = !s.fault; if (s.fault) this.fault.lastChild.textContent = s.fault;
    const rows = Object.entries(READINGS).filter(([k]) => k in s && !(k === 'cm' && this.spec.kind !== 'sonar') && !(Array.isArray(s[k]) && k !== 'g'));
    if (this.readings.childElementCount !== rows.length) this.readings.replaceChildren(...rows.map(() => el('div', {}, el('dt'), el('dd'))));
    rows.forEach(([k, [name, unit]], i) => { const [dt, dd] = this.readings.children[i].children, v = say(s[k]); dt.textContent = name; if (dd.dataset.v === v) return; dd.dataset.v = v; dd.className = String(v).length > 11 ? 'long' : ''; dd.replaceChildren(k === 'ip' && s.web ? el('a', { href: `http://127.0.0.1:${s.web}`, target: '_blank', rel: 'noopener', textContent: v, title: 'Opens what the board serves on port 80' }) : v, ...(unit ? [el('small', { textContent: unit === '°' ? '°' : ` ${unit}` })] : [])); });
  }
}
