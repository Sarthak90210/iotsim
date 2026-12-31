// The instruments under the bench: oscilloscope, plotter for numbers a program prints, and a look
// inside the chip.

import { el, iconButton, words, nameOf } from './ui.js';

/// Colors for the plotter's lines, told apart by people with any color vision on the dark panel. The
/// scope does not need them: there, a line has the color of its wire.
const SERIES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#8f79e8'];
const FAINT = '#a5afb2', GRID = 'rgb(255 255 255 / .07)', LINE = 'rgb(255 255 255 / .24)';
const swatch = color => { const s = el('i', { className: 'dot' }); s.style.setProperty('--c', color); return s; };
const freeSlot = list => SERIES.findIndex((_, i) => !list.some(c => c.slot === i));

/// Microseconds in the largest unit that keeps it readable.
export function time(us) {
  const a = Math.abs(us); if (a < 1e-9) return '0';
  const [v, unit] = a >= 1e6 ? [us / 1e6, 's'] : a >= 1e3 ? [us / 1e3, 'ms'] : [us, 'us']; return `${+v.toPrecision(4)} ${unit}`;
}
const hertz = hz => (hz >= 1e6 ? `${+(hz / 1e6).toPrecision(4)} MHz` : hz >= 1e3 ? `${+(hz / 1e3).toPrecision(4)} kHz` : `${+hz.toPrecision(4)} Hz`);

/// A canvas that follows its size on the page, with a hairline under the mouse.
class Chart {
  constructor(canvas, tip) {
    this.canvas = canvas; this.tip = tip; this.g = canvas.getContext('2d'); this.mouse = null;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('pointermove', e => { this.mouse = { x: e.offsetX, y: e.offsetY, px: e.clientX, py: e.clientY }; this.draw(); });
    canvas.addEventListener('pointerleave', () => { this.mouse = null; this.tip.hidden = true; this.draw(); });
  }
  begin() {
    const k = devicePixelRatio, w = this.canvas.clientWidth, h = this.canvas.clientHeight; if (!w || !h) return false;
    if (this.canvas.width !== Math.round(w * k) || this.canvas.height !== Math.round(h * k)) { this.canvas.width = Math.round(w * k); this.canvas.height = Math.round(h * k); }
    this.g.setTransform(k, 0, 0, k, 0, 0); this.g.clearRect(0, 0, w, h); this.g.font = '12px "Mona Sans", sans-serif'; this.w = w; this.h = h; return true;
  }
  text(t, x, y, align = 'left', color = FAINT) { this.g.fillStyle = color; this.g.textAlign = align; this.g.textBaseline = 'middle'; this.g.fillText(t, x, y); }
  rule(x0, y0, x1, y1, color = GRID) { const g = this.g; g.strokeStyle = color; g.lineWidth = 1; g.beginPath(); g.moveTo(Math.round(x0) + 0.5, Math.round(y0) + 0.5); g.lineTo(Math.round(x1) + 0.5, Math.round(y1) + 0.5); g.stroke(); }
  /// What the lines say at the hairline.
  say(title, rows) {
    this.tip.replaceChildren(el('div', { textContent: title }), ...rows.map(([color, value, name]) => el('div', { className: 'row' }, swatch(color), el('b', { textContent: value }), el('span', { textContent: name }))));
    this.tip.hidden = false; const left = this.mouse.px + 16 + this.tip.offsetWidth > innerWidth;
    this.tip.style.left = `${left ? this.mouse.px - this.tip.offsetWidth - 40 : this.mouse.px}px`; this.tip.style.top = `${this.mouse.py - this.tip.offsetHeight - 24}px`;
  }
}

const at = (events, t) => { let a = 0, b = events.length; while (a < b) { const m = (a + b) >> 1; if (events[m].t <= t) a = m + 1; else b = m; } return a - 1; };
/// Goes through a signal between two times: `each(from, to, volts)`, or `each(from, to, low, high)`
/// where a PWM signal repeats faster than `fine`.
function walk(events, t0, t1, fine, each) {
  for (let i = Math.max(0, at(events, t0)); i < events.length && events[i].t < t1; i++) {
    const e = events[i], a = Math.max(e.t, t0), b = Math.min(events[i + 1]?.t ?? Infinity, t1); if (b <= a) continue;
    if (!e.phases) { each(a, b, e.v); continue; }
    const period = 1e6 / e.hz, volts = e.phases.map(p => p[1]);
    if (period < fine) { each(a, b, Math.min(...volts), Math.max(...volts)); continue; }
    for (let k = Math.floor(a / period), from = k * period; k * period < b; k++) for (const [end, v] of e.phases) { const to = (k + end) * period, p = Math.max(from, a), q = Math.min(to, b); if (q > p) each(p, q, v); from = to; }
  }
}
/// The times a signal rises through `level`, and how long it stays above it in all.
function rises(events, t0, t1, level) {
  const out = []; let was = true, high = 0;
  walk(events, t0, t1, (t1 - t0) / 5000, (a, b, v, top) => { if (top !== undefined) { was = true; return; } if (v > level) { if (!was) out.push(a); high += b - a; } was = v > level; });
  return { times: out, high };
}

/// What a signal is at its latest, in a word: volts, or for PWM how much of the time it is high. A
/// servo reads the length of the pulse, so slow PWM says that.
export function level(events) {
  const e = events.at(-1); if (!e) return 'No signal'; if (!e.phases) return `${e.v.toFixed(2)} V`;
  const volts = e.phases.map(p => p[1]), mid = (Math.min(...volts) + Math.max(...volts)) / 2; let from = 0, high = 0; for (const [end, v] of e.phases) { if (v > mid) high += end - from; from = end; }
  const ms = high * 1e3 / e.hz; return e.hz < 400 && ms < 3 ? `${ms.toFixed(2)} ms` : `${Math.round(high * 100)}%`;
}
/// How strong a signal is right now, 0 to 1 of 3.3 V. PWM too quick to see counts as its average.
export function strength(events, now) {
  const e = events.at(-1); if (!e) return 0; const part = v => Math.max(0, Math.min(1, v / 3.3)); if (!e.phases) return part(e.v);
  let v = 0, from = 0; const at = (now - e.t) / 1e6 * e.hz % 1, slow = now - (events.seenAt ?? now) < 3e5 / e.hz; events.seenAt = now;
  for (const [end, volts] of e.phases) { if (slow && at >= from && at < end) return part(volts); v += volts * (end - from); from = end; } return part(v);
}
/// The same signal as a small picture: two periods of PWM, or the last second of anything else.
export function mini(g, w, h, events, now, color) {
  g.clearRect(0, 0, w, h); const last = events.at(-1), pad = 5; if (!last) return; const Y = v => h - pad - (v - low) / (high - low) * (h - 2 * pad); let low = 0, high = 3.3, pen = false; g.beginPath();
  const reach = v => { low = Math.min(low, v); high = Math.max(high, v); }, line = (a, b, v) => { if (pen) g.lineTo(a, Y(v)); else g.moveTo(a, Y(v)); g.lineTo(b, Y(v)); pen = true; };
  if (last.phases) { for (const p of last.phases) reach(p[1]); for (let k = 0; k < 2; k++) { let from = 0; for (const [end, v] of last.phases) { line((k + from) / 2 * w, (k + end) / 2 * w, v); from = end; } } }
  else {
    const span = 1e6, t0 = now - span, X = t => (t - t0) / span * w, bits = []; walk(events, t0, now, span, (a, b, v, top) => { reach(v); if (top !== undefined) reach(top); bits.push([a, b, v, top]); });
    for (const [a, b, v, top] of bits) if (top === undefined) line(X(a), X(b), v); else { g.rect(X(a), Y(top), X(b) - X(a), Y(v) - Y(top)); pen = false; }
  }
  g.strokeStyle = color; g.lineWidth = 3; g.lineJoin = 'round'; g.lineCap = 'round'; g.stroke();
}

const SPANS = [20, 100, 500, 1e3, 5e3, 1e4, 2e4, 5e4, 1e5, 5e5, 1e6, 5e6, 1e7];
const TOPS = [0.5, 1, 2, 3.5, 5.5, 10, 13, 25, 50];
/// Room for the volts at the left of the traces.
const GUTTER = 46;

/// An oscilloscope for up to six pins. It gets every edge with its exact time, so nothing is lost
/// between samples and any time scale can be looked at afterwards.
export class Scope extends Chart {
  constructor(root, tip, changed, color) {
    super(root.querySelector('canvas'), tip);
    this.root = root; this.changed = changed; this.color = color; this.channels = []; this.now = 0; this.span = 5e4; this.held = null; this.trigger = 'auto';
    const q = s => root.querySelector(s); this.lanes = q('ul'); this.adder = q('.add'); this.spans = q('.span'); this.triggers = q('.trigger'); this.hold = q('.hold');
    this.spans.append(...SPANS.map(s => new Option(time(s), s, false, s === this.span)));
    this.spans.onchange = () => { this.span = +this.spans.value; this.draw(); };
    this.triggers.onchange = () => { this.trigger = this.triggers.value; this.draw(); };
    this.adder.onchange = () => { if (this.adder.value) this.toggle(this.adder.value); this.adder.value = ''; };
    this.hold.onclick = () => this.freeze(this.held === null);
    this.canvas.addEventListener('wheel', e => { e.preventDefault(); const i = SPANS.indexOf(this.span) + Math.sign(e.deltaY); if (!SPANS[i]) return; const [t0] = this.view(), part = (e.offsetX - GUTTER) / (this.w - GUTTER), under = t0 + this.span * part; this.span = SPANS[i]; this.spans.value = this.span; if (this.held !== null) this.held = under + this.span * (1 - part); this.draw(); }, { passive: false });
    this.canvas.addEventListener('pointerdown', e => { this.freeze(true); const x = e.clientX, end = this.held; this.canvas.setPointerCapture(e.pointerId); const move = m => { this.held = Math.min(this.now, end - (m.clientX - x) / (this.w - GUTTER) * this.span); }; this.canvas.addEventListener('pointermove', move); this.canvas.addEventListener('pointerup', () => this.canvas.removeEventListener('pointermove', move), { once: true }); });
  }
  freeze(on) { this.held = on ? this.view()[1] : null; this.hold.setAttribute('aria-pressed', on); this.draw(); }
  has(end) { return this.channels.some(c => c.end === end); }
  /// Puts a probe on a pin, or takes it off.
  toggle(end) {
    if (this.has(end)) this.channels = this.channels.filter(c => c.end !== end); else if (this.channels.length < 6) this.channels.push({ end, events: [] }); else return;
    this.show(); this.changed(this.channels.map(c => c.end));
  }
  /// Every pin there is to probe, as [part, [pins]].
  offer(parts) {
    this.adder.replaceChildren(new Option('Choose a pin', ''), ...parts.map(([id, pins]) => { const g = el('optgroup', { label: nameOf(id) }); g.append(...pins.map(p => new Option(`${nameOf(id)} ${p}`, `${id}.${p}`))); return g; }));
    const all = new Set(parts.flatMap(([id, pins]) => pins.map(p => `${id}.${p}`))), kept = this.channels.filter(c => all.has(c.end));
    if (kept.length !== this.channels.length) { this.channels = kept; this.show(); this.changed(kept.map(c => c.end)); }
  }
  show() {
    this.lanes.replaceChildren(...this.channels.map(c => {
      c.says = el('span'); const off = iconButton('x', `Stop watching ${words(c.end)}`, () => this.toggle(c.end));
      return el('li', {}, swatch(this.color(c.end)), el('b', { textContent: words(c.end) }), off, c.says);
    }));
    this.triggers.replaceChildren(new Option('First pin', 'auto'), new Option('Off', ''), ...this.channels.map(c => new Option(words(c.end), c.end)));
    if (this.trigger !== 'auto' && !this.has(this.trigger)) this.trigger = 'auto'; this.triggers.value = this.trigger;
    this.root.classList.toggle('unused', !this.channels.length); this.draw();
  }
  reset() { for (const c of this.channels) c.events = []; this.now = 0; if (this.held !== null) this.freeze(false); }
  feed({ events, pins, us }) {
    this.now = us;
    for (const [i, t, v, phases] of events) this.channels.find(c => c.end === pins[i])?.events.push(phases ? { t, hz: v, phases } : { t, v });
    for (const c of this.channels) if (c.events.length > 4e5) c.events.splice(0, 2e5);
    if (this.held === null) this.draw();
  }
  range(c, t0, t1) { let low = Infinity, high = -Infinity; walk(c.events, t0, t1, Infinity, (a, b, v, top = v) => { low = Math.min(low, v); high = Math.max(high, top); }); return [low, high]; }
  /// The stretch of time on the screen, and where in it the trigger is.
  view() {
    if (this.held !== null) return [this.held - this.span, this.held, null];
    const c = this.trigger === 'auto' ? this.channels[0] : this.channels.find(k => k.end === this.trigger), last = this.now - this.span * 0.9;
    if (c && this.span <= 2e5) { const [low, high] = this.range(c, last - this.span, this.now); if (high - low > 0.2) { const e = rises(c.events, last - this.span * 2, last, (low + high) / 2).times.at(-1); if (e !== undefined) return [e - this.span * 0.1, e + this.span * 0.9, e]; } }
    return [this.now - this.span, this.now, null];
  }
  draw() {
    if (!this.channels.length || !this.begin()) return;
    const g = this.g, n = this.channels.length, foot = 20, H = (this.h - foot) / n, W = this.w - GUTTER, [t0, t1, edge] = this.view(), X = t => GUTTER + (t - t0) / this.span * W, zero = edge ?? t1, ranges = this.channels.map(c => this.range(c, t0, t1));
    const peak = Math.max(0.4, ...ranges.map(r => r[1]).filter(isFinite)), dip = Math.min(0, ...ranges.map(r => r[0]).filter(isFinite)), top = TOPS.find(v => v >= peak) ?? Math.ceil(peak * 1.1), bottom = dip < -0.1 ? -(TOPS.find(v => v >= -dip) ?? Math.ceil(-dip * 1.1)) : 0;
    for (let i = 0; i <= 10; i++) { const x = GUTTER + i / 10 * W; this.rule(Math.min(x, this.w - 1), 0, Math.min(x, this.w - 1), this.h - foot); if (i % 2 === 0) { const t = t0 + this.span * i / 10 - zero; this.text(edge === null && i === 10 ? (this.held === null ? 'now' : '0') : time(Math.round(t * 1e3) / 1e3), Math.min(this.w - 2, x), this.h - foot / 2, i === 0 ? 'left' : i === 10 ? 'right' : 'center'); } }
    this.channels.forEach((c, i) => {
      const y0 = i * H, Y = v => y0 + 10 + (top - v) / (top - bottom) * (H - 18); this.rule(GUTTER, Y(0), this.w, Y(0), LINE); this.rule(GUTTER, Y(top), this.w, Y(top)); 
      for (const v of bottom ? [top, 0, bottom] : [top, 0]) this.text(`${v} V`, GUTTER - 8, Y(v), 'right');
      const color = this.color(c.end); g.strokeStyle = color; g.fillStyle = color + '55'; g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
      // levels that share a pixel become one upright stroke
      let px = -1, low = 0, high = 0, pen = false; const flush = () => { if (px >= 0 && high !== low) { g.moveTo(px + 0.5, Y(low)); g.lineTo(px + 0.5, Y(high)); } };
      walk(c.events, t0, t1, this.span / W * 3, (a, b, v, band) => {
        const x = X(a), to = X(b);
        if (band !== undefined) { flush(); px = -1; g.fillRect(x, Y(band), Math.max(1, to - x), Y(v) - Y(band)); g.moveTo(x, Y(v)); g.lineTo(to, Y(v)); g.moveTo(x, Y(band)); g.lineTo(to, Y(band)); pen = false; return; }
        if (to - x < 1 && Math.floor(x) === px) { low = Math.min(low, v); high = Math.max(high, v); return; }
        flush(); if (pen) g.lineTo(x, Y(v)); else g.moveTo(x, Y(v)); g.lineTo(to, Y(v)); pen = true; px = to - x < 1 ? Math.floor(x) : -1; low = high = v;
      });
      flush(); g.stroke();
      const [lo, hi] = ranges[i], pwm = c.events[at(c.events, t1)], level = (lo + hi) / 2, volts = v => v.toFixed(2); let says = isFinite(lo) ? (hi - lo < 0.02 ? `${volts(hi)} V` : `${volts(lo)} to ${volts(hi)} V`) : 'Waiting';
      if (pwm?.phases) { let from = 0, high = 0; for (const [end, v] of pwm.phases) { if (v > level) high += end - from; from = end; } says += `, ${hertz(pwm.hz)}, high ${+(high * 100).toPrecision(3)}%, ${time(high * 1e6 / pwm.hz)}`; }
      else if (hi - lo > 0.2) { const { times } = rises(c.events, t0, t1, level); if (times.length > 1) { const T = (times.at(-1) - times[0]) / (times.length - 1), { high } = rises(c.events, times[0], times.at(-1), level); says += `, ${hertz(1e6 / T)}, high ${(high / (times.at(-1) - times[0]) * 100).toFixed(1)}%`; } }
      if (c.says.textContent !== says) c.says.textContent = says;
    });
    if (!this.mouse || this.mouse.x < GUTTER) { this.tip.hidden = true; return; }
    const t = t0 + (this.mouse.x - GUTTER) / W * this.span; this.rule(this.mouse.x, 0, this.mouse.x, this.h - foot, FAINT);
    this.say(time(Math.round((t - zero) * 1e3) / 1e3), this.channels.map(c => { let v = null; walk(c.events, t, t + 1e-3, 0, (a, b, x) => { v ??= x; }); return [this.color(c.end), v === null ? 'no data' : `${v.toFixed(2)} V`, words(c.end)]; }));
  }
}

const NUMBER = '-?\\d+(?:\\.\\d+)?(?:e[-+]?\\d+)?';
const NAMED = new RegExp(`(?<![A-Za-z0-9_])([A-Za-z_][\\w %/.()-]*?)\\s*[:=]\\s*(${NUMBER})`, 'gi'), PLAIN = new RegExp(`^\\s*${NUMBER}(?:[\\s,;]+${NUMBER})*[\\s,;]*$`, 'i');
/// The numbers in a line a program printed: `name: 12.5, other: 3`, or just numbers. Hexadecimal numbers and times are not values.
export function numbers(line) {
  if (PLAIN.test(line)) return line.trim().split(/[\s,;]+/).filter(Boolean).map((v, i) => [`value ${i + 1}`, +v]);
  return [...line.matchAll(NAMED)].filter(m => !/^(x[\da-f]|:\d)/i.test(line.slice(m.index + m[0].length))).map(m => [m[1].trim(), +m[2]]);
}

/// Draws the numbers one board prints, over the bench's own time.
export class Plot extends Chart {
  constructor(root, tip) { super(root.querySelector('canvas'), tip); this.root = root; this.legend = root.querySelector('ul'); this.boards = {}; this.span = 10e3; const s = root.querySelector('.span'); s.onchange = () => { this.span = +s.value * 1e3; this.draw(); }; }
  feed(id, text, ms) {
    const b = this.boards[id] ??= { series: [], rest: '', then: ms }, lines = (b.rest + text).split('\n'); b.rest = lines.pop();
    // the chip's own start messages, from `ets` to `entry`, are not data; lines that came in one go were printed since the last ones
    const from = Math.max(b.then, ms - 50); b.then = ms;
    lines.forEach((l, i) => { if (/ets [A-Z][a-z]{2} +\d+ \d{4}/.test(l)) b.boot = true; if (b.boot) { b.boot = !/^entry 0x/.test(l); return; } const t = from + (ms - from) * (i + 1) / lines.length; for (const [name, v] of numbers(l)) { let s = b.series.find(s => s.name === name); if (!s) { const slot = freeSlot(b.series); if (slot < 0) continue; b.series.push(s = { name, slot, points: [] }); } s.points.push([t, v]); if (s.points.length > 2e4) s.points.splice(0, 1e4); } });
    if (id === this.id) this.draw();
  }
  show(id) { this.id = id; this.draw(); }
  clear(id) { delete this.boards[id]; this.draw(); }
  draw() {
    const all = this.boards[this.id]?.series ?? []; this.root.classList.toggle('unused', !all.length); if (!all.length || !this.begin()) return;
    const now = Math.max(...all.map(s => s.points.at(-1)[0])), t0 = now - this.span, left = 56, foot = 20, shown = all.map(s => s.points.filter(p => p[0] >= t0)), values = shown.flat().map(p => p[1]);
    let low = Math.min(...values), high = Math.max(...values); if (high === low) { low -= 1; high += 1; }
    const step = [1, 2, 5, 10].map(k => k * 10 ** Math.floor(Math.log10((high - low) / 4))).find(s => (high - low) / s <= 5); low = Math.floor(low / step) * step; high = Math.ceil(high / step) * step;
    const g = this.g, X = t => left + (t - t0) / this.span * (this.w - left - 8), Y = v => 8 + (high - v) / (high - low) * (this.h - foot - 14);
    for (let v = low; v <= high + step / 2; v += step) { this.rule(left, Y(v), this.w, Y(v)); this.text(String(+v.toPrecision(6)), left - 8, Y(v), 'right'); }
    for (let i = 0; i <= 5; i++) this.text(i === 5 ? 'latest' : `${+((i - 5) * this.span / 5e3).toFixed(1)} s`, X(t0 + this.span * i / 5), this.h - foot / 2, i === 5 ? 'right' : i ? 'center' : 'left');
    all.forEach((s, i) => { g.strokeStyle = SERIES[s.slot]; g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath(); shown[i].forEach(([t, v], k) => (k ? g.lineTo(X(t), Y(v)) : g.moveTo(X(t), Y(v)))); g.stroke(); });
    if (this.legend.childElementCount !== all.length) this.legend.replaceChildren(...all.map(s => el('li', {}, swatch(SERIES[s.slot]), el('span', { textContent: s.name }), el('b')))); all.forEach((s, i) => { this.legend.children[i].children[1].textContent = s.name; this.legend.children[i].lastChild.textContent = s.points.at(-1)[1]; });
    if (!this.mouse || this.mouse.x < left) { this.tip.hidden = true; return; }
    const t = t0 + (this.mouse.x - left) / (this.w - left - 8) * this.span, near = shown.map(ps => ps.reduce((a, p) => (!a || Math.abs(p[0] - t) < Math.abs(a[0] - t) ? p : a), null)), snap = near.find(Boolean)?.[0]; if (snap === undefined) return;
    this.rule(X(snap), 0, X(snap), this.h - foot, FAINT); this.say(`${((snap - now) / 1e3).toFixed(2)} s`, all.flatMap((s, i) => (near[i] ? [[SERIES[s.slot], String(near[i][1]), s.name]] : [])));
  }
}

/// Processor state for the selected board.
export function chip(root, m) {
  if (!m) { root.replaceChildren(el('p', { className: 'none', textContent: 'The board is off or has no program yet.' })); return; }
  const isAvrArch = m.arch === 'ATmega328P' || m.arch === 'ATmega2560';
  const isRv32 = m.arch === 'RV32IMC' || Array.isArray(m.cores?.[0]?.x);
  root.replaceChildren(...m.cores.map((c, i) => {
    const code = el('pre', { className: 'code' }, ...c.code.map(([a, t], k) => el('span', { className: k ? '' : 'next', textContent: `${a}  ${t}\n` })));
    const regs = isAvrArch
      ? el('pre', { className: 'regs' }, ...c.a.map((v, k) => `r${k}`.padEnd(4) + v + (k % 8 === 7 ? '\n' : ' ')), `pc  ${c.pc}  sp  ${c.sp}  sreg  ${c.sreg}`)
      : isRv32
        ? el('pre', { className: 'regs' }, ...c.x.map((v, k) => `x${k}`.padEnd(4) + v + (k % 4 === 3 ? '\n' : '  ')), `pc  ${c.pc}  mstatus  ${c.mstatus}`)
        : el('pre', { className: 'regs' }, ...c.a.map((v, k) => `a${k}`.padEnd(4) + v + (k % 4 === 3 ? '\n' : '  ')), `pc  ${c.pc}  ps  ${c.ps}`);
    const waitText = c.waiting ? (m.arch === 'LX106' ? ', waiting' : `, asleep${c.sleep ? ' (' + c.sleep + ')' : ' until an interrupt'}`) : '';
    return el('section', {}, el('h3', { textContent: `Core ${i}${m.arch ? ' · ' + m.arch : ''}${waitText}` }), el('p', { textContent: `In ${c.in || 'unknown code'}${c.from ? `, called from ${c.from}` : ''}` }), el('div', {}, code, regs));
  }), el('p', { className: 'sum', textContent: `${m.mips.toFixed(1)} million instructions a second, ${m.cycles.toLocaleString('en')} cycles of ${m.hz ?? (m.arch === 'LX106' ? 80 : 240)} MHz since the start` }));
}
