// The wiring dialog edits the same endpoints as a plug dragged on the bench.
// Default mode is an electrical schematic editor; the searchable pin-pair view remains available.
import { $, el, svg, icon, nameOf, words } from './ui.js';
import { split, strip, isLoose } from './bench3d.js';
import { KINDS } from './parts/index.js';
import { holes } from './parts/breadboard.js';
import { createSchematicEditor } from './schematic.js';

export function wiring(bench) {
  const dialog = $('wiring'), message = $('wire-message'), list = $('wire-list'), lines = $('wire-lines');
  const schPane = $('wire-schematic-view'), pairsPane = $('wire-pairs-view');
  const tabSch = $('wire-mode-schematic'), tabPairs = $('wire-mode-pairs');
  let mode = 'schematic';
  let pending, frame;

  const sides = ['from', 'to'].map(id => ({
    part: $(id + '-part'), search: $(id + '-filter'), pins: $(id + '-pins'), buttons: new Map(),
  }));
  const say = text => { message.textContent = text; };
  const title = p => nameOf(p.spec.id) + ' · ' + KINDS[p.spec.kind].name;
  const wireName = ref => isLoose(ref) ? 'Loose end' : words(ref);

  function cancel() {
    pending?.button.setAttribute('aria-pressed', 'false');
    pending = null;
    if (mode === 'pairs') say('Choose one pin on each side to route a wire.');
  }
  function choose(side, ref, button) {
    if (!pending || pending.side === side) {
      const same = pending?.button === button;
      cancel();
      if (same) return;
      pending = { side, ref, button };
      button.setAttribute('aria-pressed', 'true');
      say(words(ref) + ' selected. Choose a pin on the opposite side.');
      return;
    }
    const a = pending.ref, b = ref;
    cancel();
    if (!bench.end(a) || !bench.end(b)) return refresh();
    const plugs = bench.plugs(), occupied = new Set([...plugs, ...bench.scene.wires].flatMap(w => [w.a, w.b]));
    const key = ref => {
      const [id, pin] = split(plugs.find(p => p.a === ref)?.b || ref);
      return bench.parts.get(id)?.board ? id + '.' + strip(pin) : ref;
    };
    const linked = bench.wiresOf(b);
    if (key(a) === key(b) || [...bench.wiresOf(a)].some(w => linked.has(w)))
      return say('These pins are already connected.');
    for (const end of [a, b]) {
      const target = bench.free(end);
      if (occupied.has(target) && (bench.parts.get(split(target)[0])?.board || plugs.some(p => p.a === target)))
        return say('That breadboard strip is full. Free a hole first.');
    }
    bench.connect(a, b);
    const w = bench.scene.wires.at(-1);
    say('Connected ' + words(w.a) + ' to ' + words(w.b) + '.');
    render();
    list.scrollTop = list.scrollHeight;
  }
  function filter(s) {
    const q = s.search.value.trim().toLowerCase();
    for (const b of s.buttons.values()) b.hidden = !b.textContent.toLowerCase().includes(q);
    if (pending?.side === s && pending.button.hidden) cancel();
    s.pins.scrollTop = 0;
    redraw();
  }
  function show(s) {
    if (pending?.side === s) cancel();
    s.buttons.clear();
    s.pins.replaceChildren();
    s.search.value = '';
    const p = bench.parts.get(s.part.value);
    if (!p) return;
    for (const pin of p.board ? holes() : p.pins) {
      const ref = p.spec.id + '.' + pin.name;
      const b = el('button', { type: 'button', title: pin.label || pin.name },
        el('code', {}, pin.name), el('small', {}, pin.label === pin.name ? '' : pin.label || ''), el('i'));
      b.setAttribute('aria-pressed', 'false');
      b.dataset.ref = ref;
      b.onclick = () => choose(s, ref, b);
      s.buttons.set(ref, b);
      s.pins.append(b);
    }
    s.pins.scrollTop = 0;
  }
  function redraw() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!dialog.open || mode !== 'pairs') return;
      const rect = lines.getBoundingClientRect(), width = rect.width;
      lines.replaceChildren();
      for (const { a, b, color } of bench.scene.wires) {
        const [left, right] = sides;
        const [l, r] = left.buttons.has(a) ? [left.buttons.get(a), right.buttons.get(b)] : [left.buttons.get(b), right.buttons.get(a)];
        if (!l || !r || l.hidden || r.hidden || l.dataset.ref === r.dataset.ref) continue;
        const [y, z] = [l, r].map(btn => { const box = btn.getBoundingClientRect(); return box.top + box.height / 2 - rect.top; });
        const mid = width / 2;
        lines.append(svg('path', { d: 'M0 ' + y + ' C' + mid + ' ' + y + ' ' + mid + ' ' + z + ' ' + width + ' ' + z, stroke: color, fill: 'none', 'stroke-width': 3 }));
      }
    });
  }
  function render() {
    const wires = bench.scene.wires;
    $('wire-total').textContent = wires.length;
    list.replaceChildren();
    const colors = new Map();
    for (const [i, w] of wires.entries()) {
      colors.set(w.a, w.color); colors.set(w.b, w.color);
      const text = wireName(w.a) + ' → ' + wireName(w.b);
      const jump = el('button', { className: 'jump', title: text }, el('i'), el('span', {}, wireName(w.a), el('br'), wireName(w.b)));
      jump.firstChild.style.backgroundColor = w.color;
      jump.disabled = isLoose(w.a) || isLoose(w.b);
      jump.onclick = () => {
        cancel();
        for (const [j, ref] of [w.a, w.b].entries()) {
          const s = sides[j]; s.part.value = split(ref)[0]; show(s);
          s.buttons.get(ref)?.scrollIntoView({ block: 'center' });
        }
        render(); say(text);
      };
      const remove = el('button', { className: 'icon', ariaLabel: 'Remove ' + text }, icon('trash-2'));
      remove.onclick = () => {
        const index = bench.scene.wires.indexOf(w);
        if (index < 0) return refresh();
        bench.select(null);
        bench.scene.wires.splice(index, 1);
        bench.changed(); cancel(); render(); say('Removed ' + text);
        (list.children[Math.min(i, list.children.length - 1)]?.lastChild || $('wire-done')).focus();
      };
      list.append(el('li', {}, jump, remove));
    }
    if (!wires.length) list.append(el('li', {}, 'No wires yet.'));
    for (const s of sides) for (const [ref, b] of s.buttons) b.lastChild.style.backgroundColor = colors.get(ref) || '';
    redraw();
  }
  function refreshPairs(added) {
    cancel();
    const parts = [...bench.parts.values()].filter(p => p.board || p.pins.length);
    for (const [i, s] of sides.entries()) {
      const prev = s.part.value;
      s.part.replaceChildren(...parts.map(p => new Option(title(p), p.spec.id)));
      const preferred = added ? (i ? added : prev) : i ? prev : bench.selected || prev;
      s.part.value = parts.find(p => p.spec.id === preferred && (!i || preferred !== sides[0].part.value))?.spec.id
        ?? parts.find(p => !i || p.spec.id !== sides[0].part.value)?.spec.id ?? parts[0]?.spec.id ?? '';
      show(s);
    }
    if (parts.length < 2) say('Add parts from the library to start wiring.');
    render();
  }

  const schematic = createSchematicEditor(bench, {
    dialog,
    stage: $('sch-stage'),
    svgEl: $('sch-svg'),
    bodyGrid: $('sch-body-grid'),
    message,
    onExternalChange: () => render(),
    onUndo: () => { $('undo').click(); refreshPairs(); },
    onRedo: () => { $('redo').click(); refreshPairs(); },
    canUndo: () => !$('undo').disabled,
    canRedo: () => !$('redo').disabled,
    holePicker: $('sch-hole-popover'),
    netPopover: $('sch-net-popover'),
    sidePanel: $('sch-side'),
    sideMeta: $('sch-meta'),
    sideList: $('sch-wire-list'),
    sideCount: $('sch-wire-total'),
    toolbar: {
      undo: $('sch-undo'),
      redo: $('sch-redo'),
      rotate: $('sch-rotate'),
      duplicate: $('sch-duplicate'),
      del: $('sch-delete'),
      label: $('sch-label'),
      layout: $('sch-layout'),
      fit: $('sch-fit'),
      focus: $('sch-focus'),
      snap: $('sch-snap'),
      rails: $('sch-rails'),
      exportSvg: $('sch-export-svg'),
      exportPng: $('sch-export-png'),
      wiresToggle: $('sch-wires-toggle'),
      wireBadge: $('sch-wire-badge'),
      zoomIn: $('sch-zoom-in'),
      zoomOut: $('sch-zoom-out'),
      zoomLabel: $('sch-zoom-label'),
    },
  });

  function setMode(next, autoFit = false) {
    mode = next === 'pairs' ? 'pairs' : 'schematic';
    const isSch = mode === 'schematic';
    if (schPane) schPane.hidden = !isSch;
    if (pairsPane) pairsPane.hidden = isSch;
    tabSch?.setAttribute('aria-selected', String(isSch));
    tabPairs?.setAttribute('aria-selected', String(!isSch));
    if (tabSch) tabSch.tabIndex = isSch ? 0 : -1;
    if (tabPairs) tabPairs.tabIndex = isSch ? -1 : 0;
    schematic.clearPopovers();
    if (isSch) {
      cancel();
      if (autoFit) schematic.fit();
      else schematic.render();
      const n = bench.scene.parts.length;
      say(n < 2 ? 'Add parts to start wiring.' : 'Click a symbol to move or rotate, click pins to wire.');
    } else {
      schematic.cancelPending();
      refreshPairs();
      say('Choose one pin on each side to route a wire.');
    }
  }

  function refresh(added, autoFit = false) {
    refreshPairs(added);
    if (mode === 'schematic') {
      if (autoFit) schematic.fit();
      else schematic.render();
    }
  }

  function openDialog(nextMode = 'schematic') {
    if (bench.drag) return;
    bench.stopWire();
    if (!dialog.open) dialog.showModal();
    setMode(nextMode, nextMode === 'schematic');
    if (nextMode === 'schematic') {
      requestAnimationFrame(() => schematic.fit());
    }
  }

  function closeDialog() {
    if (dialog.open) dialog.close();
  }

  for (const s of sides) {
    s.part.onchange = () => { show(s); render(); };
    s.search.oninput = () => filter(s);
    s.pins.onscroll = redraw;
  }

  tabSch?.addEventListener('click', () => setMode('schematic', false));
  tabPairs?.addEventListener('click', () => setMode('pairs', false));
  for (const [a, b] of [[tabSch, tabPairs], [tabPairs, tabSch]]) {
    a?.addEventListener('keydown', e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        b?.click();
        b?.focus();
      }
    });
  }

  const add = $('wire-add');
  for (const [name, items] of Object.entries(Object.groupBy(Object.entries(KINDS), ([, part]) => part.group))) {
    const group = el('optgroup', { label: name });
    for (const [kind, part] of items) group.append(new Option(part.name, kind));
    add.append(group);
  }
  add.onchange = () => {
    if (!add.value) return;
    const kind = add.value;
    add.value = '';
    if (mode === 'schematic') {
      const part = schematic.addComponent(kind);
      if (part) {
        bench.fit();
        refreshPairs(part.id);
      }
    } else {
      const part = bench.add(kind);
      bench.fit();
      refreshPairs(part.id);
      schematic.ensurePartPositions(false);
      say(KINDS[part.kind].name + ' added.' + (KINDS[part.kind].leftCount && !KINDS[part.kind].params?.firmware ? ' Manual I/O only.' : ''));
    }
  };

  new ResizeObserver(redraw).observe(lines);
  $('wire-open').onclick = () => {
    if (bench.drag || dialog.open) return;
    openDialog('schematic');
  };
  $('wire-done').onclick = closeDialog;
  dialog.oncancel = e => {
    if (mode === 'schematic' && schematic.onCancel()) { e.preventDefault(); return; }
    if (pending) { e.preventDefault(); cancel(); }
  };
  dialog.onkeydown = e => {
    if (mode === 'schematic') {
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (ctrl && !e.target.matches('input, select, textarea') && ['z', 'y'].includes(key)) {
        e.preventDefault();
        $(key === 'z' && !e.shiftKey ? 'undo' : 'redo').click();
        refresh();
        return;
      }
      schematic.onKeyDown(e);
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.target.matches('input')) return;
    const key = e.key.toLowerCase();
    if (!['z', 'y'].includes(key)) return;
    e.preventDefault();
    $(key === 'z' && !e.shiftKey ? 'undo' : 'redo').click();
    refresh();
  };
  dialog.onkeyup = e => { if (mode === 'schematic') schematic.onKeyUp(e); };
  dialog.onclose = () => {
    cancel();
    schematic.cancelPending();
    schematic.clearPopovers();
  };

  // MCP automation handle (read-only serializable snapshot in getState, semantic mutations via shared editor controller)
  window.labSchematic = {
    open: () => { openDialog('schematic'); return schematic.getState(mode); },
    close: () => { closeDialog(); return schematic.getState(mode); },
    fit: () => { schematic.fit(); return schematic.getState(mode); },
    layout: () => { schematic.layout(); return schematic.getState(mode); },
    focus: id => schematic.focusPart(id),
    setSnap: v => schematic.setSnap(v),
    setFoldRails: v => schematic.setFoldRails(v),
    setWireListOpen: v => schematic.setWireListOpen(v),
    labelNet: (endpoint, text, flag) => schematic.labelNet(endpoint, text, flag),
    foldNet: (endpoint, folded) => schematic.foldNet(endpoint, folded),
    exportSvg: () => schematic.exportSvg(),
    getState: () => schematic.getState(mode),
  };
}
