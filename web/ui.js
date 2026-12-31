// Small pieces every part of the page uses: elements, icons, menus, colors.

export const $ = id => document.getElementById(id);
export const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const SVG = 'http://www.w3.org/2000/svg';
export const svg = (tag, props = {}) => { const e = document.createElementNS(SVG, tag); for (const k in props) e.setAttribute(k, props[k]); return e; };
export function icon(name) { const s = svg('svg', { class: 'i', 'aria-hidden': 'true' }); s.append(svg('use', { href: `icons.svg#${name}` })); return s; }
export const setIcon = (button, name) => button.querySelector('use').setAttribute('href', `icons.svg#${name}`);

let announceTimer = 0;
let pendingPolite = [];
/// Sends a concise message to screen readers via the dedicated live region.
/// Coalesces polite messages that arrive in the same tick so none are dropped.
export function announce(text, assertive = false) {
  const target = $(assertive ? 'a11y-alert' : 'a11y-status');
  const msg = String(text || '').trim();
  if (!target || !msg) return;
  if (assertive) {
    target.textContent = '';
    requestAnimationFrame(() => { target.textContent = msg; });
    return;
  }
  if (!pendingPolite.includes(msg)) pendingPolite.push(msg);
  if (pendingPolite.length > 4) pendingPolite.shift();
  clearTimeout(announceTimer);
  target.textContent = '';
  announceTimer = setTimeout(() => {
    const joined = pendingPolite.join('. ');
    pendingPolite = [];
    target.textContent = joined;
  }, 30);
}

const keyShortcut = key => {
  if (!key) return '';
  return key.replace(/\bCtrl\b/g, 'Control').replace(/\bCmd\b/g, 'Meta');
};

/// A button that is only an icon. `label` is what it does, and `key` the key that does the same.
export function iconButton(name, label, onclick, key) {
  const b = el('button', { className: 'icon', type: 'button', title: key ? `${label} (${key})` : label, onclick }, icon(name));
  b.ariaLabel = label;
  if (key) b.setAttribute('aria-keyshortcuts', keyShortcut(key));
  return b;
}

/// Puts a popover under or over the thing it belongs to, inside the window.
export function place(pop, by) {
  const b = by.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight, below = b.bottom + 8 + h <= innerHeight - 8;
  pop.style.left = `${Math.round(Math.max(12, Math.min(innerWidth - w - 12, b.left + b.width / 2 > innerWidth / 2 ? b.right - w : b.left)))}px`;
  pop.style.top = `${Math.round(below ? b.bottom + 8 : Math.max(12, b.top - 8 - h))}px`;
}

let menuSeq = 0;
/// Makes `button` open a menu. `items()` gives rows of { label, note, checked, run }, or null for a gap.
export function menu(button, items) {
  let closed = 0, opening = false, openPop = null;
  button.ariaHasPopup = 'menu'; button.ariaExpanded = 'false';
  const show = async (focus = 'checked') => {
    if (openPop?.isConnected) { openPop.hidePopover(); return; }
    if (opening || performance.now() - closed < 200) return;
    opening = true;
    let list;
    try { list = await items(); } finally { opening = false; }
    if (!button.isConnected) return;
    const pop = el('div', { id: `menu-${++menuSeq}`, className: 'menu glass thick', popover: 'auto' });
    pop.role = 'menu';
    const label = button.ariaLabel || button.title || button.textContent.trim();
    if (label) pop.setAttribute('aria-label', label);
    let ranAction = false, restoreOnClose = true, closedByKey = false, cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      closed = closedByKey || ranAction ? 0 : performance.now();
      if (openPop === pop) openPop = null;
      button.ariaExpanded = 'false';
      button.removeAttribute('aria-controls');
      const shouldRestore = restoreOnClose && (ranAction || document.activeElement === document.body || pop.contains(document.activeElement));
      pop.remove();
      if (shouldRestore) queueMicrotask(() => {
        if (!button.isConnected || button.disabled) return;
        const active = document.activeElement;
        if (active === document.body || active === document.documentElement || !active) button.focus();
      });
    };
    const closePop = (fromKey = false) => {
      if (fromKey) closedByKey = true;
      try { if (pop.matches(':popover-open')) pop.hidePopover(); } catch {}
      cleanup();
    };
    for (const it of list) {
      if (!it) { const hr = el('hr'); hr.setAttribute('role', 'separator'); pop.append(hr); continue; }
      const b = el('button', {
        type: 'button',
        onclick() {
          ranAction = true;
          closePop(true);
          it.run();
        },
      }, el('span', { textContent: it.label }), ...(it.note ? [el('small', { textContent: it.note })] : []));
      b.role = 'checked' in it ? 'menuitemradio' : 'menuitem';
      if ('checked' in it) b.ariaChecked = !!it.checked;
      pop.append(b);
    }
    document.body.append(pop);
    openPop = pop;
    pop.showPopover(); place(pop, button);
    button.ariaExpanded = 'true';
    button.setAttribute('aria-controls', pop.id);
    const all = () => [...pop.querySelectorAll('button:not(:disabled)')];
    const start = () => {
      const enabled = all();
      if (!enabled.length) return;
      if (focus === 'first') enabled[0].focus();
      else if (focus === 'last') enabled.at(-1).focus();
      else (pop.querySelector('[aria-checked=true]:not(:disabled)') || enabled[0]).focus();
    };
    start();
    pop.onkeydown = e => {
      const enabled = all();
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); restoreOnClose = true; closePop(true); return; }
      if (e.key === 'Tab') { e.preventDefault(); restoreOnClose = true; closePop(true); return; }
      if (!enabled.length) return;
      const idx = enabled.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const next = idx < 0 ? (step > 0 ? 0 : enabled.length - 1) : (idx + step + enabled.length) % enabled.length;
        enabled[next].focus();
        return;
      }
      if (e.key === 'Home') { e.preventDefault(); enabled[0].focus(); return; }
      if (e.key === 'End') { e.preventDefault(); enabled.at(-1).focus(); return; }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ch = e.key.toLowerCase();
        for (let off = 1; off <= enabled.length; off++) {
          const cand = enabled[(Math.max(0, idx) + off) % enabled.length];
          if (cand.textContent.trim().toLowerCase().startsWith(ch)) { e.preventDefault(); cand.focus(); break; }
        }
      }
    };
    pop.ontoggle = e => { if (e.newState === 'closed') cleanup(); };
  };
  button.addEventListener('click', () => show('checked'));
  button.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      show(e.key === 'ArrowDown' ? 'first' : 'last');
    }
  });
}

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const light = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const made = new Map();
/// A wire's color as it has to be to read on a dark ground: black and brown wires become lighter.
export function onDark(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return '#c9d0d2'; if (made.has(hex)) return made.get(hex);
  let c = rgb(hex); for (let i = 0; i < 30 && light(c) < 0.24; i++) c = c.map(v => v + (255 - v) * 0.07);
  const out = '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''); made.set(hex, out); return out;
}
/// The names people gave their parts, by id. A part without one goes by its id.
export const names = new Map(), nameOf = id => names.get(id) || id;
/// How a pin is called in running text: `arm1 SIG`.
export const words = ref => { if (ref[0] === '@') return 'nothing yet'; const i = ref.indexOf('.'); return `${nameOf(ref.slice(0, i))} ${ref.slice(i + 1)}`; };
/// Lets the user type over a name where it stands. `done` gets the new name, or null when it stays.
export function retitle(node, name, done) {
  const i = el('input', { className: 'retitle', value: name, maxLength: 24, spellcheck: false }); i.ariaLabel = 'Name'; let over = false;
  const end = (keep, fromKey = false) => {
    if (over) return;
    over = true;
    i.onblur = null;
    const v = i.value.trim();
    const next = keep && v && v !== name ? v : null;
    done(next);
    if (fromKey && node.isConnected && (document.activeElement === document.body || document.activeElement === document.documentElement || !node.contains(document.activeElement))) {
      node.focus();
    }
    if (fromKey && next) announce(`Renamed to ${next}`);
  };
  i.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); end(true, true); }
    else if (e.key === 'Escape') { e.preventDefault(); end(false, true); }
  };
  i.onblur = () => end(true, false);
  i.onclick = i.ondblclick = e => e.stopPropagation();
  node.replaceChildren(i); i.style.width = `${Math.max(5, name.length + 2)}ch`; i.oninput = () => { i.style.width = `${Math.max(5, i.value.length + 2)}ch`; }; i.focus(); i.select();
}
