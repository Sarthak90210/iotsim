// The panel beside a selected part: its settings from the catalogue, what it is doing, and its pins.
import { CATALOG, propsOf } from './parts/index.js';

const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
/// What a part reports about itself, in words.
const READINGS = {
  volts: ['Voltage', 'V'], ma: ['Current', 'mA'], usb: ['From USB', 'mA'], watts: ['Heat', 'W'], left: ['Charge left', '%'], rpm: ['Speed', 'rpm'], angle: ['Angle', '°'], us: ['Pulse', 'us'],
  hz: ['Tone', 'Hz'], lux: ['Light', 'lux'], cm: ['Distance', 'cm'], ppm: ['Smoke or gas', 'ppm'], g: ['Acceleration', 'g'], channel: ['Wi-Fi channel', ''], clients: ['Boards connected', ''], ip: ['Address', ''],
};
const say = v => (Array.isArray(v) ? v.map(x => (+x).toFixed(2)).join(', ') : typeof v === 'number' ? String(v) : v === null ? 'none' : v);
const setting = (c, v) => (c.log ? c.min * (c.max / c.min) ** v : c.min + (c.max - c.min) * v);

/// `on` has edit(spec), touch(id, value), probe(end), probed(end), rotate(), remove() and wires().
export class Inspector {
  constructor(root, on) { this.root = root; this.on = on; }

  show(spec, wire) {
    this.spec = spec; this.live = []; this.root.hidden = !spec && !wire; this.root.replaceChildren(); if (this.root.hidden) return;
    const row = el('div', { className: 'row' }), remove = el('button', { textContent: 'Delete', onclick: this.on.remove });
    if (!spec) { row.append(remove); this.root.append(el('h2', { textContent: 'Wire' }), el('p', { textContent: `${wire.a.replace('.', ' ')} to ${wire.b.replace('.', ' ')}` }), row); return; }
    const kind = CATALOG[spec.kind], params = Object.entries(kind.params), more = params.filter(([, p]) => p.more);
    row.append(el('button', { textContent: 'Rotate', onclick: this.on.rotate }), remove);
    this.root.append(el('h2', { textContent: kind.name }), el('p', { textContent: `${spec.id}. ${kind.note}` }), row, this.readings = el('dl'));
    if (kind.control) this.root.append(this.control(kind.control));
    if (kind.presets) this.root.append(this.presets(kind.presets));
    for (const [key, p] of params) if (!p.more) this.root.append(this.field(key, p));
    if (more.length) this.root.append(el('details', {}, el('summary', { textContent: 'More settings' }), ...more.map(([key, p]) => this.field(key, p))));
    if (kind.pins.length) this.root.append(this.pins(kind.pins));
  }
  set(changes) { Object.assign(this.spec.props, changes); this.on.edit(this.spec); }

  field(key, p) {
    const v = propsOf(this.spec)[key], kind = p.options ? 'select' : 'input', i = el(kind), label = el('label', {}, el('span', { textContent: p.label }), i);
    if (p.options) { i.append(...p.options.map(o => new Option(o, o, false, o === v))); i.onchange = () => this.set({ [key]: i.value }); }
    else if (typeof p.default === 'boolean') { i.type = 'checkbox'; i.checked = v; i.onchange = () => this.set({ [key]: i.checked }); }
    else if (typeof p.default === 'number') {
      i.type = 'number'; i.step = 'any'; i.value = v; if ('min' in p) i.min = p.min; if ('max' in p) i.max = p.max; if (p.unit) label.append(el('small', { textContent: p.unit }));
      i.onchange = () => { const n = i.value === '' ? p.default : Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, +i.value)); i.value = n; this.set({ [key]: n }); };
    } else { i.type = /^#[0-9a-f]{6}$/i.test(p.default) ? 'color' : 'text'; i.value = v; i.onchange = () => this.set({ [key]: i.value }); }
    return label;
  }
  presets({ label, options }) {
    const now = propsOf(this.spec), s = el('select'), same = options.findIndex(o => Object.entries(o.set).every(([k, v]) => now[k] === v));
    s.append(...options.map((o, i) => new Option(o.label, i, false, i === same)), ...(same < 0 ? [new Option('Own values', '', false, true)] : []));
    s.onchange = () => { if (s.value !== '') { this.set(options[s.value].set); this.show(this.spec); } }; return el('label', {}, el('span', { textContent: label }), s);
  }
  /// The same thing the mouse does on the model.
  control(c) {
    const i = el('input', { type: 'range', min: 0, max: 1, step: 0.001 }), out = el('output'), id = this.spec.id;
    const write = v => { const x = setting(c, v); out.textContent = c.unit ? `${+x.toPrecision(c.log ? 2 : 3)} ${c.unit}` : `${Math.round(v * 100)}%`; }; i.value = c.start ?? 0; write(+i.value);
    i.oninput = () => { write(+i.value); this.on.touch(id, +i.value); };
    this.live.push(s => { if (typeof s.value === 'number' && !i.matches(':active')) { i.value = s.value; write(s.value); } });
    return el('label', { className: 'slide' }, el('span', { textContent: c.label }), out, i);
  }
  pins(names) {
    const id = this.spec.id, ends = Object.groupBy(this.on.wires().flatMap(w => [[w.a, w.b], [w.b, w.a]]).filter(([a]) => a.startsWith(id + '.')), ([a]) => a.slice(id.length + 1));
    const line = n => {
      const volts = el('td', { className: 'volts' }), end = `${id}.${n}`, b = el('button', { textContent: 'Scope', onclick: () => { this.on.probe(end); b.setAttribute('aria-pressed', this.on.probed(end)); } });
      b.setAttribute('aria-pressed', this.on.probed(end)); b.title = 'Show this pin on the oscilloscope'; this.live.push(s => { const v = s.pins?.[n], t = v === undefined ? '' : `${v.toFixed(2)} V`; if (volts.textContent !== t) volts.textContent = t; });
      return el('tr', {}, el('th', { textContent: this.spec.kind === 'esp32' && /^\d+$/.test(n) ? `GPIO${n}` : n }), volts, el('td', { textContent: (ends[n] || []).map(([, to]) => to.replace('.', ' ')).join(', ') }), el('td', {}, b));
    };
    const wired = names.length > 8 ? names.filter(n => ends[n]) : names, rest = names.filter(n => !wired.includes(n)), table = list => el('table', {}, ...list.map(line));
    return el('div', { className: 'pins' }, el('h3', { textContent: 'Pins' }), table(wired), ...(rest.length ? [el('details', {}, el('summary', { textContent: `${wired.length ? 'Other pins' : 'All pins'} (${rest.length})` }), table(rest))] : []));
  }

  update(s) {
    if (!this.spec || this.root.hidden || !s) return;
    for (const f of this.live) f(s);
    const rows = Object.entries(READINGS).filter(([k]) => k in s && !(k === 'cm' && this.spec.kind !== 'sonar') && !(Array.isArray(s[k]) && k !== 'g'));
    if (this.readings.childElementCount !== rows.length) this.readings.replaceChildren(...rows.map(() => el('div', {}, el('dt'), el('dd'))));
    rows.forEach(([k, [name, unit]], i) => { const [dt, dd] = this.readings.children[i].children; dt.textContent = name; const t = `${say(s[k])}${unit ? ` ${unit}` : ''}`; if (dd.textContent !== t) dd.textContent = t; if (k === 'ip' && s.web && !dd.querySelector('a')) dd.replaceChildren(el('a', { href: `http://127.0.0.1:${s.web}`, target: '_blank', rel: 'noopener', textContent: t, title: 'Opens what the board serves on port 80' })); });
  }
}
