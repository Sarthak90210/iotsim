// What stands on the bench without being on it: the names of the pins of the part in hand, and the
// live signals on the pins being watched, each in the color of its wire.
import { split } from './bench3d.js';
import { el, icon, svg, onDark, words } from './ui.js';
import { mini, level, strength } from './instruments.js';
import { drops } from './glass.js';

/// Moves places that are in order just far enough apart that each has `room`: one number, or one for each.
export function spread(at, room) {
  let end = 0; const off = at.map((_, i) => (Array.isArray(room) ? (end += room[i]) - room[i] : i * room));
  const out = []; at.forEach((x, i) => { const g = { sum: x - off[i], n: 1 }; while (out.length && out.at(-1).sum / out.at(-1).n > g.sum / g.n) { const p = out.pop(); g.sum += p.sum; g.n += p.n; } out.push(g); });
  return out.flatMap(g => Array(g.n).fill(g.sum / g.n)).map((q, i) => q + off[i]);
}
const TAG = { h: 34, gap: 24, rise: 46 }, FLAG = 26;

export class Overlay {
  /// `on` has free() (what the panels leave of the window), state(), watch(end) and wired(a, b).
  constructor(bench, scope, on) { Object.assign(this, { bench, scope, on }); this.leads = document.getElementById('leads'); this.tagRoot = document.getElementById('tags'); this.flagRoot = document.getElementById('flags'); this.tags = new Map(); this.faults = new Map(); this.flags = []; this.part = null; this.glass = drops(this.tagRoot, 'dark', 16, { frost: 12, shadow: 0.3 }); }

  /// The pins to name: those of the selected part, or of the one a wire is being pulled to.
  names(id) { if (this.part === id) return; this.part = id; this.build(); this.bench.redraw(); }
  build() {
    this.flags.forEach(f => { f.root.remove(); f.lead.remove(); }); this.flags = []; const p = this.part && this.bench.parts.get(this.part); if (!p || p.board) return;
    this.flags = p.pins.map(pin => {
      const ref = `${this.part}.${pin.name}`, color = this.bench.colorOf(ref), dot = el('i', { className: 'dot' }), volts = el('span', { className: 'volts' }), root = el('button', { className: 'flag', title: 'Click to start a wire here' }, ...(color ? [dot] : []), pin.name, volts), lead = svg('path');
      dot.style.setProperty('--c', color); lead.style.stroke = color || 'var(--ink)'; lead.style.opacity = color ? 1 : 0.4; root.dataset.pinRef = ref; root.tabIndex = -1; root.hidden = true;
      if (pin.socketLength) root.setAttribute('aria-label', pin.label);
      root.onclick = () => { const b = this.bench, from = b.wireFrom; if (!from) b.wireFrom = ref; else { b.stopWire(); if (from !== ref) b.connect(from, ref); } this.mark(); };
      root.onpointerenter = () => this.bench.trace(this.bench.wiresOf(ref)); root.onpointerleave = () => this.bench.trace(null);
      this.flagRoot.append(root); this.leads.append(lead); return { ref, name: pin.name, root, volts, lead, wired: !!color };
    });
  }
  mark() { for (const f of this.flags) f.root.classList.toggle('from', f.ref === this.bench.wireFrom); }
  /// Volts change with the simulation, places with the camera.
  update() {
    const s = this.on.state(); for (const f of this.flags) { const v = s[this.part]?.pins?.[f.name], t = v === undefined ? '' : `${v.toFixed(1)} V`; if (f.volts.textContent !== t) f.volts.textContent = t; }
    const bad = Object.entries(s).filter(([id, p]) => p.fault && this.bench.parts.has(id)); for (const [id, f] of this.faults) if (!bad.some(([b]) => b === id)) { f.remove(); this.faults.delete(id); }
    for (const [id, p] of bad) if (!this.faults.has(id)) { const f = el('div', { className: 'tag hud fault' }, icon('circle-alert'), el('span', { textContent: p.fault })); this.tagRoot.append(f); this.faults.set(id, f); this.bench.redraw(); }
  }

  /// One tag for every pin the scope listens to.
  watch() {
    const want = new Set(this.scope.channels.map(c => c.end)); for (const [end, t] of this.tags) if (!want.has(end)) { this.glass.remove(t.root); t.root.remove(); t.stem.remove(); t.ring.remove(); this.tags.delete(end); this.bench.glow(this.bench.wiresOf(end), 0); }
    for (const c of this.scope.channels) if (!this.tags.has(c.end)) {
      const value = el('span', { className: 'value' }), canvas = el('canvas', { width: 104, height: 40 }), root = el('button', { className: 'tag hud', title: 'Open the scope' }, el('b', { textContent: words(c.end) }), value, canvas), stem = svg('path', { class: 'stem' }), ring = svg('circle', { r: 4.5 }); root.hidden = true;
      root.onclick = () => this.on.watch(c.end); this.tagRoot.append(root); this.glass.add(root); this.leads.append(stem, ring); this.tags.set(c.end, { root, value, g: canvas.getContext('2d'), stem, ring, y: null });
    }
    this.paint(); this.live(); this.bench.redraw();
  }
  /// Refreshes watched-pin tag labels after a part is renamed.
  rename() { let changed = false; for (const [end, t] of this.tags) { const b = t.root.querySelector('b'), label = words(end); if (b.textContent !== label) { b.textContent = label; t.w = 0; changed = true; } } if (changed) this.bench.redraw(); }
  /// The color of a watched pin, which changes when it is wired differently.
  paint() { this.wires = new Map([...this.tags.keys()].map(end => [end, this.bench.wiresOf(end)])); for (const [end, t] of this.tags) { t.color = onDark(this.bench.colorOf(end)); t.stem.style.stroke = t.ring.style.stroke = t.color; } }
  /// The tag says what the signal does, and the wire on the bench burns as bright as its volts.
  live() { for (const c of this.scope.channels) { const t = this.tags.get(c.end); if (!t) continue; this.bench.glow(this.wires.get(c.end), strength(c.events, this.scope.now)); const says = level(c.events, this.scope.now); if (t.value.textContent !== says) { t.value.textContent = says; t.root.classList.toggle('quiet', !c.events.length); t.w = 0; } mini(t.g, 104, 40, c.events, this.scope.now, t.color); } }

  rectOf(id, pad = 6) {
    const n = document.getElementById(id); if (!n || n.hidden) return null; const r = n.getBoundingClientRect(); if (!r.width || !r.height) return null;
    return { left: r.left - pad, right: r.right + pad, top: r.top - pad, bottom: r.bottom + pad, over: n.classList.contains('over') };
  }
  frame() { const free = this.on.free(); this.inspRect = this.rectOf('inspector'); this.capRect = this.rectOf('capsule'); this.taken = [this.inspRect, this.capRect].filter(Boolean); this.layFlags(free); this.layTags(free); this.layFaults(); }
  layFaults() { for (const [id, f] of this.faults) { const b = this.bench.partOnScreen(id); f.hidden = !b; if (b) f.style.transform = `translate(${Math.round((b.left + b.right) / 2 - f.offsetWidth / 2)}px, ${Math.round(Math.max(70, b.top - f.offsetHeight - 10))}px)`; } }
  layTags(free) {
    const items = this.scope.channels.map(c => ({ t: this.tags.get(c.end), at: this.bench.pinOnScreen(c.end) })).filter(i => i.t); for (const i of items) { const off = !i.at || i.at.x < free.left || i.at.x > free.right || i.at.y < free.top || i.at.y > free.bottom; i.t.root.hidden = off; i.t.stem.style.display = i.t.ring.style.display = off ? 'none' : ''; i.off = off; }
    // pins at about the same height share one row of tags
    const rows = []; for (const i of items.filter(i => !i.off).sort((a, b) => a.at.y - b.at.y)) { const r = rows.at(-1); if (r && i.at.y - r[0].at.y < TAG.h + TAG.rise) r.push(i); else rows.push([i]); }
    for (const row of rows) {
      row.sort((a, b) => a.at.x - b.at.x); for (const { t } of row) t.w ||= t.root.offsetWidth;
      const minPinY = Math.min(...row.map(i => i.at.y)), rowW = row.reduce((s, i) => s + i.t.w, 0) + TAG.gap * (row.length - 1);
      let y = Math.max(free.top + 8, minPinY - TAG.rise - TAG.h), leftBound = free.left + 8, rightBound = free.right - 8;
      const xs = spread(row.map(i => i.at.x - i.t.w / 2), row.map(i => i.t.w + TAG.gap));
      const baseOver = Math.max(0, xs.at(-1) + row.at(-1).t.w - rightBound), baseUnder = Math.max(0, leftBound - xs[0]);
      const baseLeft = xs[0] - baseOver + baseUnder, baseRight = xs.at(-1) + row.at(-1).t.w - baseOver + baseUnder;
      const insp = this.inspRect;
      if (insp && insp.top < y + TAG.h && insp.bottom > y && insp.left < baseRight && insp.right > baseLeft) {
        const nextLeft = insp.over ? leftBound : Math.max(leftBound, insp.right + 2), nextRight = insp.over ? Math.min(rightBound, insp.left - 2) : rightBound;
        if (rowW <= nextRight - nextLeft) { leftBound = nextLeft; rightBound = nextRight; }
      }
      const over = Math.max(0, xs.at(-1) + row.at(-1).t.w - rightBound), under = Math.max(0, leftBound - xs[0]);
      const rowLeft = xs[0] - over + under, rowRight = xs.at(-1) + row.at(-1).t.w - over + under, cap = this.capRect;
      if (cap && cap.top < y + TAG.h && cap.bottom > y && cap.left < rowRight && cap.right > rowLeft && cap.bottom + 2 + TAG.h <= minPinY - 8) y = cap.bottom + 2;
      row.forEach(({ t, at }, k) => { const x = xs[k] - over + under, foot = Math.max(x + 17, Math.min(x + t.w - 17, at.x)), end = y + TAG.h, hide = this.taken.some(b => b.left < x + t.w && b.right > x && b.top < y + TAG.h && b.bottom > y); t.root.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`; t.root.hidden = hide; t.stem.style.display = t.ring.style.display = hide ? 'none' : ''; t.stem.setAttribute('d', `M${foot} ${end} V${end + 10} L${at.x} ${at.y - 16} V${at.y - 5}`); t.ring.setAttribute('cx', at.x); t.ring.setAttribute('cy', at.y); });
    }
  }
  layFlags(free) {
    if (!this.flags.length) return; const d = this.bench.drag, busy = d?.type === 'part' && d.moved, box = !busy && this.bench.partOnScreen(this.part), pins = box ? this.flags.map(f => ({ f, at: this.bench.pinOnScreen(f.ref) })).filter(p => p.at) : [];
    const X = pins.map(p => p.at.x), Y = pins.map(p => p.at.y), wide = Math.max(...X) - Math.min(...X), tall = Math.max(...Y) - Math.min(...Y), along = V => V.slice(1).reduce((s, v, i) => s + Math.min(60, Math.abs(v - V[i])), 0), flat = pins.length > 8 && along(X) > along(Y), half = Math.ceil(pins.length / 2), all = pins.length <= 8 || !!this.bench.wireFrom || !pins.some(p => p.f.wired) || (flat ? wide : tall) > half * FLAG * 0.62, show = pins.filter(p => all || p.f.wired || p.f.ref === this.bench.wireFrom), seen = new Set(show.map(p => p.f));
    for (const f of this.flags) { f.root.hidden = !seen.has(f); f.lead.style.display = seen.has(f) ? '' : 'none'; } if (!show.length) return;
    const mid = flat ? (Math.max(...Y) + Math.min(...Y)) / 2 : (Math.max(...X) + Math.min(...X)) / 2, first = show.filter(p => (flat ? p.at.y : p.at.x) < mid - 0.01), last = show.filter(p => !first.includes(p));
    for (const side of [first, last]) {
      if (!side.length) continue; const before = side === first;
      if (flat) {
        side.sort((a, b) => a.at.x - b.at.x); const xs = spread(side.map(p => p.at.x), FLAG), edge = before ? Math.min(...Y) - 18 : Math.max(...Y) + 18;
        this.taken.push({ left: xs[0] - 14, right: xs.at(-1) + 60, top: before ? edge - 90 : edge, bottom: before ? edge : edge + 90 });
        side.forEach(({ f, at }, k) => { f.root.style.transform = `translate(${xs[k].toFixed(1)}px, ${edge.toFixed(1)}px) rotate(${before ? -62 : 62}deg) translateY(-50%)`; f.lead.setAttribute('d', `M${at.x} ${at.y} L${xs[k]} ${edge}`); });
      } else {
        side.sort((a, b) => a.at.y - b.at.y || (before ? b.at.x - a.at.x : a.at.x - b.at.x));
        const edge = before ? Math.min(...X) - 26 : Math.max(...X) + 26, estW = Math.max(90, ...side.map(p => p.f.wide || p.f.root.offsetWidth || 0));
        const colLeft = before ? edge - estW : edge, colRight = before ? edge : edge + estW, hitsCap = this.capRect && colLeft < this.capRect.right && colRight > this.capRect.left;
        const topBound = Math.max(free.top + 12, hitsCap ? this.capRect.bottom + 12 : 0), avail = Math.max(0, free.bottom - (topBound - 12));
        const step = side.length > 1 ? Math.min(FLAG, Math.max(24, Math.floor(avail / side.length))) : FLAG, ys = spread(side.map(p => p.at.y), step);
        let shift = Math.max(0, ys.at(-1) + 12 - free.bottom); if (ys[0] - shift < topBound) shift = ys[0] - topBound;
        let topTaken = Infinity, botTaken = -Infinity;
        side.forEach(({ f, at }, k) => { const y = ys[k] - shift, off = y + 12 > free.bottom + 0.5 || y - 12 < topBound - 12.5; f.root.hidden = off; f.lead.style.display = off ? 'none' : ''; if (off) return; const w = f.wide ??= 0; f.wide = f.root.offsetWidth || w; f.root.style.transform = `translate(${(before ? edge - f.wide : edge).toFixed(1)}px, ${(y - 12).toFixed(1)}px)`; f.lead.setAttribute('d', `M${at.x} ${at.y} L${before ? edge + 10 : edge - 10} ${y} H${edge}`); topTaken = Math.min(topTaken, y - 14); botTaken = Math.max(botTaken, y + 14); });
        if (topTaken < botTaken) this.taken.push({ left: before ? edge - 110 : edge, right: before ? edge : edge + 110, top: topTaken, bottom: botTaken });
      }
    }
  }
}
