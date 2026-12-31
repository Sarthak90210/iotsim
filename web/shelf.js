// The shelf of parts at hand, and the library with all of them. A part is taken by dragging it onto
// the bench, or by a click that puts it down in a free place.
import { KINDS } from './parts/index.js';
import { $, el, iconButton, announce } from './ui.js';

/// The parts people reach for first. The rest is one key away.
const AT_HAND = ['esp32', 'breadboard', 'servo', 'fbservo', 'led', 'resistor', 'button', 'pot', 'sonar', 'dht', 'oled', 'buzzer', 'supply'];
const STEP = 66, REACH = 136, GROW = 0.62;
/// How much wider the shelf gets while the mouse is on it.
const LEAN = 78;

export class Shelf {
  /// `on` has add(kind), spawn(kind, event) and signals().
  constructor(root, on) {
    this.root = root; this.on = on; this.returnFocus = null; this.statusTimer = 0;
    this.name = el('div', { id: 'name', className: 'hud', hidden: true }); this.name.setAttribute('aria-hidden', 'true'); document.body.append(this.name);
    this.items = AT_HAND.filter(k => KINDS[k]).map(kind => {
      const b = el('button', { type: 'button', className: 'take' }, this.picture(kind));
      b.ariaLabel = `Add: ${KINDS[kind].name}`; b.dataset.kind = kind;
      this.takes(b, kind);
      b.onfocus = () => b.matches(':focus-visible') && this.say(b);
      b.onblur = () => { this.name.hidden = true; };
      b.addEventListener('keydown', e => { if (e.key === 'Escape') this.name.hidden = true; });
      return b;
    });
    const all = this.all = iconButton('layout-grid', 'All parts', () => this.open(), '/');
    const signals = this.signals = iconButton('audio-waveform', 'Signals', () => on.signals(), 'S');
    all.className = signals.className = 'icon more';
    all.ariaHasPopup = 'dialog'; all.setAttribute('aria-controls', 'library');
    signals.setAttribute('aria-controls', 'signals'); signals.ariaPressed = 'false';
    this.badge = el('span', { hidden: true }); this.badge.setAttribute('aria-hidden', 'true'); signals.append(this.badge);
    root.append(...this.items, el('hr'), all, signals); root.classList.add('rest');
    root.onpointermove = e => e.pointerType === 'mouse' && this.lean(e.clientX);
    root.onpointerleave = () => this.rest();
    addEventListener('resize', () => { this.name.hidden = true; });
    new ResizeObserver(() => this.fit()).observe(document.body);
    this.fit(); this.fill();
  }
  picture(kind) { return el('img', { src: `thumbs/${kind}.webp`, alt: '', draggable: false, onerror() { this.style.visibility = 'hidden'; } }); }
  count(n) {
    this.badge.hidden = !n;
    this.badge.textContent = n;
    this.signals.ariaLabel = n ? `Signals (${n} watched)` : 'Signals';
  }
  /// Shows as many parts as there is room for.
  fit() {
    const style = getComputedStyle(document.documentElement), gap = parseFloat(style.getPropertyValue('--gap')) || 16;
    const open = document.body.classList.contains('wide') ? (parseFloat(style.getPropertyValue('--sheet')) || 460) + gap : 0;
    const maxW = Math.min(parseFloat(getComputedStyle(this.root).maxWidth) || Infinity, innerWidth - open - 2 * gap);
    const room = maxW - 156 - LEAN, n = Math.max(0, Math.min(this.items.length, Math.floor(room / STEP)));
    if (Number.isFinite(room)) this.items.forEach((b, i) => { b.hidden = i >= n; });
  }

  /// The part under the mouse comes closer and its neighbours lean in with it.
  lean(x) {
    const shown = this.items.filter(b => !b.hidden), calm = matchMedia('(prefers-reduced-motion: reduce)').matches, wide = shown.length * STEP + 142, left = this.root.offsetLeft - wide / 2 + 12; this.root.classList.remove('rest'); let near = null, best = 40;
    shown.forEach((b, i) => { const d = Math.abs(x - (left + i * STEP + 30)), s = calm || d > REACH ? 1 : 1 + GROW * (0.5 + 0.5 * Math.cos(Math.PI * d / REACH)); b.style.setProperty('--s', s.toFixed(3)); if (d < best) { best = d; near = b; } }); if (near) this.say(near); else this.name.hidden = true;
  }
  rest() { this.root.classList.add('rest'); for (const b of this.items) b.style.removeProperty('--s'); this.name.hidden = true; }
  say(b) { const img = b.firstChild.getBoundingClientRect(); this.name.textContent = KINDS[b.dataset.kind].name; this.name.hidden = false; this.name.style.left = `${img.left + img.width / 2}px`; this.name.style.top = `${img.top - 8}px`; }

  /// A press that moves takes the part along; one that does not puts it on the bench.
  takes(b, kind, before = () => {}) {
    let from = null, taken = false;
    b.onpointerdown = e => { if (!e.button) { from = [e.clientX, e.clientY]; taken = false; } };
    b.addEventListener('pointermove', e => { if (!from || !e.buttons || Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 8) return; from = null; taken = true; before(); this.rest(); this.on.spawn(kind, e); });
    b.onpointerup = () => { from = null; };
    b.onclick = () => {
      if (taken) return;
      before();
      this.on.add(kind);
      announce(`Added ${KINDS[kind].name} to the bench`);
    };
  }

  // ---- the library
  fill() {
    const groups = Object.groupBy(Object.entries(KINDS), ([, k]) => k.group), kinds = $('kinds'), lib = $('library'), find = $('find'), status = $('library-status');
    let gid = 0;
    for (const [name, list] of Object.entries(groups)) {
      const heading = el('h2', { id: `kind-group-${++gid}`, textContent: name });
      const grid = el('div', {}, ...list.map(([kind, k]) => {
        const img = this.picture(kind); img.loading = 'lazy';
        const b = el('button', { type: 'button' }, img, el('b', { textContent: k.name }), el('span', { className: 'sr-only', textContent: ', ' }), el('small', { textContent: k.note }));
        b.dataset.words = `${kind} ${k.name} ${k.note} ${k.group}`.toLowerCase();
        this.takes(b, kind, () => lib.close());
        return b;
      }));
      const section = el('section', {}, heading, grid);
      section.setAttribute('aria-labelledby', heading.id);
      section.style.setProperty('--n', Math.min(6, list.length));
      kinds.append(section);
    }
    const none = el('p', { className: 'none', hidden: true }); kinds.append(none);
    const updateStatus = (text, immediate = false) => {
      if (!status) return;
      clearTimeout(this.statusTimer);
      if (immediate) status.textContent = text;
      else this.statusTimer = setTimeout(() => { status.textContent = text; }, 180);
    };
    const filter = (quiet = false) => {
      const q = find.value.trim(), words = q.toLowerCase().split(/\s+/).filter(Boolean);
      let matches = 0;
      for (const s of kinds.querySelectorAll('section')) {
        let some = false;
        for (const b of s.lastChild.children) {
          const hide = words.length > 0 && !words.every(w => b.dataset.words.includes(w));
          b.hidden = hide;
          if (!hide) { some = true; matches++; }
        }
        s.hidden = !some;
      }
      none.hidden = matches > 0;
      const msg = matches > 0 ? `${matches} ${matches === 1 ? 'part' : 'parts'} available.` : `There is no part called “${q}”.`;
      none.textContent = msg;
      if (quiet) updateStatus('', true);
      else updateStatus(msg);
    };
    find.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); lib.close(); } };
    find.oninput = () => filter(false);
    this._resetFilter = () => filter(true);
    lib.onkeydown = e => {
      const shown = [...kinds.querySelectorAll('button')].filter(b => b.offsetParent), at = shown.indexOf(document.activeElement);
      if (e.key === 'Enter' && at < 0) { e.preventDefault(); shown[0]?.click(); return; }
      if (e.key === 'Home' && at >= 0 && shown.length) { e.preventDefault(); shown[0].focus(); shown[0].scrollIntoView({ block: 'nearest' }); return; }
      if (e.key === 'End' && at >= 0 && shown.length) { e.preventDefault(); shown.at(-1).focus(); shown.at(-1).scrollIntoView({ block: 'nearest' }); return; }
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key) || (at < 0 && e.key !== 'ArrowDown') || !shown.length) return;
      e.preventDefault();
      if (at < 0) { shown[0].focus(); shown[0].scrollIntoView({ block: 'nearest' }); return; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const next = shown[at + (e.key === 'ArrowRight' ? 1 : -1)];
        if (next) { next.focus(); next.scrollIntoView({ block: 'nearest' }); }
        return;
      }
      // up and down go to the nearest part in the next row
      const here = shown[at].getBoundingClientRect(), down = e.key === 'ArrowDown';
      const rows = shown.map(b => [b, b.getBoundingClientRect()]).filter(([, r]) => (down ? r.top > here.top + 10 : r.top < here.top - 10));
      if (!rows.length) { if (!down) find.focus(); return; }
      const y = down ? Math.min(...rows.map(([, r]) => r.top)) : Math.max(...rows.map(([, r]) => r.top));
      const target = rows.filter(([, r]) => Math.abs(r.top - y) < 10).reduce((a, b) => (Math.abs(b[1].left - here.left) < Math.abs(a[1].left - here.left) ? b : a))[0];
      target.focus(); target.scrollIntoView({ block: 'nearest' });
    };
    lib.addEventListener('close', () => {
      clearTimeout(this.statusTimer);
      if (status) status.textContent = '';
      const back = this.returnFocus;
      this.returnFocus = null;
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target = back?.isConnected && back.offsetParent !== null && !back.disabled ? back : this.all;
        if (target?.isConnected && !target.hidden) target.focus();
      });
    });
    lib.onclick = e => { if (e.target === lib) lib.close(); };
  }
  open() {
    const lib = $('library');
    if (lib.open) return;
    const active = document.activeElement;
    this.returnFocus = active && active !== document.body && active !== document.documentElement ? active : this.all;
    $('find').value = '';
    this._resetFilter?.();
    lib.showModal();
    $('kinds').scrollTop = 0;
    $('find').focus();
  }
}
