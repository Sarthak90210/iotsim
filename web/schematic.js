// Zoomable, pannable SVG electrical schematic editor.
// Single source of truth: reads & edits bench.scene directly.
// Diagram layout metadata is stored on spec.schematic (outside spec.props and spec.pose).

import { KINDS } from './parts/index.js';
import { split, strip, isLoose } from './bench3d.js';
import { holes } from './parts/breadboard.js';
import { el, icon, nameOf, words, onDark } from './ui.js';
import {
  GRID, snap, normalizeRot, canonicalPin, placeSymbol, renderSymbol,
  renderGroundSymbol, renderPowerSymbol, renderNetLabel, s,
  partValueLabel, assignDesignators, disambiguateNames, readableStroke, flagBox,
} from './schematic-symbols.js';
import { extractNets, routeNets, computeAutoLayout, measureLayoutMetrics } from './schematic-router.js';
import { exportSchematicSvg, exportSchematicPng, downloadBlob } from './schematic-export.js';

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 4.0;
const FOCUS_MIN_ZOOM = 1.25; // >= 14 CSS px pin font when focused on a component

function cloneSchematic(val) {
  if (!val || typeof val !== 'object') return undefined;
  const out = {
    x: Number.isFinite(val.x) ? snap(val.x) : 0,
    y: Number.isFinite(val.y) ? snap(val.y) : 0,
    rot: normalizeRot(val.rot),
  };
  if (val.nets && Object.keys(val.nets).length) out.nets = { ...val.nets };
  if (val.flags && Object.keys(val.flags).length) out.flags = { ...val.flags };
  if (val.folded && Object.keys(val.folded).length) out.folded = { ...val.folded };
  return out;
}

function sameSchematic(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function deepFreeze(val) {
  if (!val || typeof val !== 'object') return val;
  if (!Object.isFrozen(val)) Object.freeze(val);
  for (const key of Object.keys(val)) deepFreeze(val[key]);
  return val;
}

function currentProjectName() {
  const pill = document.getElementById('project')?.querySelector('span')?.textContent?.trim();
  if (pill) return pill;
  if (location.hash && location.hash.length > 1) return decodeURIComponent(location.hash.slice(1));
  return 'Untitled';
}

export function createSchematicEditor(bench, ui) {
  const {
    dialog, stage, svgEl, bodyGrid, message, onExternalChange, onUndo, onRedo,
    canUndo, canRedo, holePicker, netPopover, sidePanel, sideList,
    sideMeta, sideCount, toolbar,
  } = ui;

  let zoom = 1;
  let pan = { x: 0, y: 0 };
  let snapEnabled = true;
  let foldRails = false;
  let wireListOpen = false; // collapsed by default so diagram gets full 1366x768 width
  let selectedPart = null;
  let selectedWire = null;
  let selectedNet = null;
  let pendingPin = null;
  let hoveredPin = null;
  let dragState = null;
  let spaceDown = false;
  let lastRender = {
    placed: new Map(), nets: [], junctions: [], crossings: [], looseWires: [],
    bounds: { minX: 0, minY: 0, maxX: 600, maxY: 400 },
    refs: new Map(), names: new Map(), metrics: null,
  };
  let liveCursor = { x: 0, y: 0 };
  let lastLiveHash = '';

  const layers = {
    grid: s('g', { class: 'sch-layer-grid' }, svgEl),
    wires: s('g', { class: 'sch-layer-wires' }, svgEl),
    crossings: s('g', { class: 'sch-layer-crossings' }, svgEl),
    parts: s('g', { class: 'sch-layer-parts' }, svgEl),
    junctions: s('g', { class: 'sch-layer-junctions' }, svgEl),
    flags: s('g', { class: 'sch-layer-flags' }, svgEl),
    preview: s('g', { class: 'sch-layer-preview' }, svgEl),
  };

  // Subtle repeating drafting grid
  const defs = s('defs', {}, svgEl);
  const patMinor = s('pattern', { id: 'sch-grid-minor', width: GRID, height: GRID, patternUnits: 'userSpaceOnUse' }, defs);
  for (const [cx, cy] of [[0, 0], [GRID, 0], [0, GRID], [GRID, GRID]]) {
    s('circle', { cx, cy, r: 0.85, class: 'sch-grid-dot' }, patMinor);
  }
  const patMajor = s('pattern', { id: 'sch-grid-major', width: GRID * 5, height: GRID * 5, patternUnits: 'userSpaceOnUse' }, defs);
  s('rect', { width: GRID * 5, height: GRID * 5, fill: 'url(#sch-grid-minor)' }, patMajor);
  s('path', { d: `M ${GRID * 5} 0 L 0 0 0 ${GRID * 5}`, class: 'sch-grid-line' }, patMajor);
  const gridRect = s('rect', { class: 'sch-grid-bg', fill: 'url(#sch-grid-major)' }, layers.grid);

  const say = text => { if (message) message.textContent = text; };
  const isNight = () => document.documentElement.dataset.room === 'night';
  const strokeOf = (hex, night = isNight()) => (night ? onDark(hex) : readableStroke(hex, false));
  const boardIds = () => new Set([...bench.parts.values()].filter(p => p.board).map(p => p.spec.id));
  const titleOf = spec => lastRender.names.get(spec.id) || nameOf(spec.id) || spec.id;
  const refOf = spec => lastRender.refs.get(spec.id) || spec.id;
  const wireName = ref => (isLoose(ref) ? 'Loose end' : words(ref));

  function viewportSize() {
    const r = stage.getBoundingClientRect();
    return { w: Math.max(320, r.width || 1100), h: Math.max(240, r.height || 580) };
  }

  function applyViewBox() {
    const { w, h } = viewportSize();
    const vw = w / zoom;
    const vh = h / zoom;
    svgEl.setAttribute('viewBox', `${pan.x} ${pan.y} ${vw} ${vh}`);
    gridRect.setAttribute('x', String(Math.floor((pan.x - 400) / 100) * 100));
    gridRect.setAttribute('y', String(Math.floor((pan.y - 400) / 100) * 100));
    gridRect.setAttribute('width', String(vw + 800));
    gridRect.setAttribute('height', String(vh + 800));
    if (toolbar.zoomLabel) toolbar.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }

  function clientToWorld(cx, cy) {
    const r = svgEl.getBoundingClientRect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    const vw = w / zoom;
    const vh = h / zoom;
    return {
      x: pan.x + ((cx - r.left) / w) * vw,
      y: pan.y + ((cy - r.top) / h) * vh,
    };
  }

  function currentNets() {
    return extractNets(bench.scene, bench.plugs?.() || [], boardIds(), strip);
  }

  function activeBoardHolesById(nets = [], looseWires = []) {
    const out = new Map();
    const boards = boardIds();
    const seen = new Map();
    const push = ref => {
      if (isLoose(ref)) return;
      const [id, pin] = split(ref);
      if (!boards.has(id)) return;
      if (!seen.has(id)) { seen.set(id, new Set()); out.set(id, []); }
      const set = seen.get(id);
      if (!set.has(pin)) { set.add(pin); out.get(id).push(pin); }
    };
    for (const net of nets) for (const ref of net.pins || []) push(ref);
    for (const lw of looseWires) { push(lw.wire.a); push(lw.wire.b); }
    return out;
  }

  function ensurePartPositions(autoPersist = false, extracted = null) {
    const parts = bench.scene.parts || [];
    const missing = parts.filter(p => !p.schematic || !Number.isFinite(p.schematic.x) || !Number.isFinite(p.schematic.y));
    if (!missing.length) return false;
    const { nets, looseWires } = extracted || currentNets();
    const holesMap = activeBoardHolesById(nets, looseWires);
    const connectedPlugs = nets.flatMap(n => n.plugs || []);
    const auto = computeAutoLayout(bench.scene, KINDS, holesMap, bench.scene.wires || [], { plugs: connectedPlugs });
    let changed = false;
    if (missing.length === parts.length) {
      for (const spec of parts) {
        const pos = auto.get(spec.id);
        if (pos) {
          spec.schematic = { ...(spec.schematic || {}), x: snap(pos.x), y: snap(pos.y), rot: normalizeRot(pos.rot) };
          changed = true;
        }
      }
    } else {
      for (const spec of missing) {
        const suggested = auto.get(spec.id) || { x: 200, y: 200, rot: 0 };
        let x = snap(suggested.x), y = snap(suggested.y);
        const taken = parts.filter(o => o !== spec && o.schematic && Number.isFinite(o.schematic.x));
        for (let tries = 0; tries < 32; tries++) {
          const hit = taken.some(o => Math.abs(o.schematic.x - x) < 120 && Math.abs(o.schematic.y - y) < 80);
          if (!hit) break;
          y += 100;
          if (tries % 6 === 5) { x += 160; y = snap(suggested.y); }
        }
        spec.schematic = { ...(spec.schematic || {}), x, y, rot: normalizeRot(spec.schematic?.rot ?? suggested.rot) };
        changed = true;
      }
    }
    if (changed && autoPersist) bench.changed();
    return changed;
  }

  function buildPlacedMap(nets = null, looseWires = []) {
    const extracted = nets ? { nets, looseWires } : currentNets();
    const holesMap = activeBoardHolesById(extracted.nets, extracted.looseWires);
    const placed = new Map();
    for (const spec of bench.scene.parts || []) {
      const cat = KINDS[spec.kind];
      if (!cat) continue;
      const sx = Number.isFinite(spec.schematic?.x) ? spec.schematic.x : 160;
      const sy = Number.isFinite(spec.schematic?.y) ? spec.schematic.y : 160;
      const rot = normalizeRot(spec.schematic?.rot ?? 0);
      const holesList = holesMap.get(spec.id) || [];
      placed.set(spec.id, placeSymbol(spec, cat, sx, sy, rot, holesList));
    }
    return placed;
  }

  function computeBounds(placed, nets) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of placed.values()) {
      minX = Math.min(minX, p.box.x - 42);
      minY = Math.min(minY, p.box.y - 34);
      maxX = Math.max(maxX, p.box.x + p.box.w + 42);
      maxY = Math.max(maxY, p.box.y + p.box.h + 38);
    }
    for (const n of nets) {
      for (const seg of n.segments || []) {
        minX = Math.min(minX, seg.x1 - 24, seg.x2 - 24);
        minY = Math.min(minY, seg.y1 - 28, seg.y2 - 28);
        maxX = Math.max(maxX, seg.x1 + 24, seg.x2 + 24);
        maxY = Math.max(maxY, seg.y1 + 32, seg.y2 + 32);
      }
      for (const fa of n.flagAnchors || []) {
        const fb = flagBox(fa.x, fa.y, fa.dir, n.kind, n.label, fa.reach || 0);
        minX = Math.min(minX, fb.x1 - 12);
        minY = Math.min(minY, fb.y1 - 10);
        maxX = Math.max(maxX, fb.x2 + 12);
        maxY = Math.max(maxY, fb.y2 + 12);
      }
      if (n.tagAnchor) {
        const tw = Math.max(24, n.label.length * 6.4 + 10) / 2;
        minX = Math.min(minX, n.tagAnchor.x - tw - 6);
        maxX = Math.max(maxX, n.tagAnchor.x + tw + 6);
        minY = Math.min(minY, n.tagAnchor.y - 12);
        maxY = Math.max(maxY, n.tagAnchor.y + 12);
      }
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 600, maxY: 400 };
    return { minX, minY, maxX, maxY };
  }

  function renderLayerData(targetLayers, data, { exportMode = false, night = isNight() } = {}) {
    const { placed, nets, looseWires, junctions, crossings, refs, names } = data;
    const findPin = ref => {
      for (const p of placed.values()) for (const pin of p.pins) if (pin.ref === ref) return pin;
      return null;
    };

    // 1. Wires
    targetLayers.wires.replaceChildren();
    for (const net of nets) {
      const isSel = !exportMode && (selectedNet === net.id || (selectedWire !== null && net.wireIndices.includes(selectedWire)));
      const ng = s('g', {
        class: `sch-net${isSel ? ' is-selected' : ''} is-${net.kind}${net.plugOnly ? ' is-plug-only' : ''}`,
        'data-net-id': net.id,
        'data-net-label': net.label,
        'data-plug-only': net.plugOnly ? 'true' : undefined,
      }, targetLayers.wires);
      const col = strokeOf(net.color, night);
      for (const seg of net.segments) {
        const attrs = { x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2, stroke: col, class: 'sch-wire-seg' };
        if (!exportMode) s('line', { ...attrs, class: 'sch-wire-hit' }, ng);
        s('line', attrs, ng);
      }
      if (!net.folded && net.tagAnchor) {
        const lbl = s('g', { class: 'sch-wire-tag', transform: `translate(${net.tagAnchor.x} ${net.tagAnchor.y})` }, ng);
        const w = Math.max(24, net.label.length * 6.4 + 10);
        s('rect', { x: -w / 2, y: -8, width: w, height: 14, rx: 3, stroke: col, class: 'sch-wire-tag-bg' }, lbl);
        const t = s('text', { x: 0, y: 2, 'text-anchor': 'middle', class: 'sch-wire-tag-text' }, lbl);
        t.textContent = net.label;
      }
    }

    for (const lw of looseWires) {
      const ref = !isLoose(lw.wire.a) ? lw.wire.a : !isLoose(lw.wire.b) ? lw.wire.b : null;
      if (!ref) continue;
      const p = findPin(ref);
      if (!p) continue;
      const ex = p.x + p.dir[0] * 24;
      const ey = p.y + p.dir[1] * 24;
      const col = strokeOf(lw.wire.color || '#8b9398', night);
      const g = s('g', { class: 'sch-loose-wire', 'data-wire-index': lw.index }, targetLayers.wires);
      s('line', { x1: p.x, y1: p.y, x2: ex, y2: ey, stroke: col, class: 'sch-wire-loose' }, g);
      s('circle', { cx: ex, cy: ey, r: 3, stroke: col, class: 'sch-loose-end' }, g);
    }

    // 2. Non-connected crossing bridges (never a dot)
    targetLayers.crossings.replaceChildren();
    for (const c of crossings) {
      const horizNet = nets.find(n => n.id === c.horizNetId);
      const col = strokeOf(horizNet?.color || '#454d51', night);
      s('line', { x1: c.x - 6, y1: c.y, x2: c.x + 6, y2: c.y, class: 'sch-cross-mask' }, targetLayers.crossings);
      s('path', { d: `M ${c.x - 5.5} ${c.y} A 5.5 5.5 0 0 1 ${c.x + 5.5} ${c.y}`, stroke: col, class: 'sch-cross-arc' }, targetLayers.crossings);
    }

    // 3. Symbols
    targetLayers.parts.replaceChildren();
    for (const spec of bench.scene.parts || []) {
      const p = placed.get(spec.id);
      if (!p) continue;
      renderSymbol(targetLayers.parts, p, spec, names.get(spec.id) || spec.id, KINDS[spec.kind], bench.state?.[spec.id], {
        selected: !exportMode && selectedPart === spec.id,
        pendingPin: exportMode ? null : pendingPin,
        hoveredPin: exportMode ? null : hoveredPin,
        refDes: refs.get(spec.id) || spec.id,
        userName: names.get(spec.id) || spec.id,
        exportMode,
      });
    }

    // 4. Junction dots strictly at connected vertices with degree >= 3
    targetLayers.junctions.replaceChildren();
    for (const j of junctions) {
      const net = nets.find(n => n.id === j.netId);
      s('circle', {
        cx: j.x, cy: j.y, r: 3.8,
        fill: strokeOf(net?.color || '#15181a', night),
        class: 'sch-junction-dot',
        'data-net-id': j.netId,
        'data-degree': j.degree,
      }, targetLayers.junctions);
    }

    // 5. Power / Ground / Net label symbols
    targetLayers.flags.replaceChildren();
    for (const net of nets) {
      const col = strokeOf(net.color, night);
      for (const fa of net.flagAnchors || []) {
        if (net.kind === 'gnd') {
          renderGroundSymbol(targetLayers.flags, fa.x, fa.y, fa.dir, col, net.label, net.id, fa.reach || 0);
        } else if (net.kind === 'pwr') {
          renderPowerSymbol(targetLayers.flags, fa.x, fa.y, fa.dir, col, net.label, net.id, fa.reach || 0);
        } else if (net.folded || net.customLabel) {
          renderNetLabel(targetLayers.flags, fa.x, fa.y, fa.dir, col, net.label, net.id);
        }
      }
    }
  }

  function renderPreview() {
    layers.preview.replaceChildren();
    if (!pendingPin) return;
    const from = findPinCoord(pendingPin);
    if (!from) return;
    const targetPin = hoveredPin && hoveredPin !== pendingPin ? findPinCoord(hoveredPin) : null;
    const tx = targetPin ? targetPin.x : (snapEnabled ? snap(liveCursor.x, GRID / 2) : liveCursor.x);
    const ty = targetPin ? targetPin.y : (snapEnabled ? snap(liveCursor.y, GRID / 2) : liveCursor.y);
    const midX = Math.abs(from.dir[0]) >= Math.abs(from.dir[1]) ? tx : from.x;
    const midY = Math.abs(from.dir[0]) >= Math.abs(from.dir[1]) ? from.y : ty;
    s('path', { d: `M ${from.x} ${from.y} L ${midX} ${midY} L ${tx} ${ty}`, class: 'sch-wire-preview' }, layers.preview);
    s('circle', { cx: from.x, cy: from.y, r: 5, class: 'sch-pin-preview' }, layers.preview);
    if (targetPin) s('circle', { cx: tx, cy: ty, r: 6.5, class: 'sch-pin-preview-target' }, layers.preview);
  }

  function findPinCoord(ref) {
    for (const p of lastRender.placed.values()) for (const pin of p.pins) if (pin.ref === ref) return pin;
    return null;
  }

  function renderSidebar() {
    const wires = bench.scene.wires || [];
    if (sideCount) sideCount.textContent = String(wires.length);
    if (toolbar.wireBadge) toolbar.wireBadge.textContent = String(wires.length);
    if (sidePanel) sidePanel.hidden = !wireListOpen;
    if (bodyGrid) bodyGrid.classList.toggle('is-side-collapsed', !wireListOpen);
    if (toolbar.wiresToggle) {
      toolbar.wiresToggle.setAttribute('aria-expanded', String(wireListOpen));
      toolbar.wiresToggle.setAttribute('aria-pressed', String(wireListOpen));
    }
    if (!sideList) return;

    if (sideMeta) {
      sideMeta.replaceChildren();
      const spec = selectedPart && bench.scene.parts.find(p => p.id === selectedPart);
      const net = selectedNet && lastRender.nets.find(n => n.id === selectedNet);
      if (spec) {
        const live = bench.state?.[spec.id];
        const val = partValueLabel(spec.kind, spec.props || {}, live);
        const card = el('div', { className: 'sch-meta-card' },
          el('strong', { textContent: `${refOf(spec)} · ${titleOf(spec)}` }),
          el('span', { className: 'sch-meta-sub', textContent: `${KINDS[spec.kind]?.name || spec.kind}${val ? ' · ' + val : ''}` }),
          el('small', { textContent: `Pos (${spec.schematic?.x ?? 0}, ${spec.schematic?.y ?? 0}) · ${normalizeRot(spec.schematic?.rot ?? 0)}°` }),
        );
        const actions = el('div', { className: 'sch-meta-actions' });
        const focusBtn = el('button', { type: 'button', className: 'soft', textContent: 'Focus' });
        focusBtn.onclick = () => focusPart(spec.id);
        actions.append(focusBtn);
        if (bench.parts.get(spec.id)?.board) {
          const btn = el('button', { type: 'button', className: 'soft', textContent: 'Wire hole…' });
          btn.onclick = () => openHolePicker(spec.id);
          actions.append(btn);
        }
        card.append(actions);
        sideMeta.append(card);
      } else if (net) {
        const plugCount = net.plugs?.length || 0;
        const subText = [
          `${net.pins.length} pins`,
          `${net.wires.length} wire${net.wires.length === 1 ? '' : 's'}`,
          plugCount ? `${plugCount} breadboard leg${plugCount === 1 ? '' : 's'}` : '',
          `${net.junctions.length} junction${net.junctions.length === 1 ? '' : 's'}`,
        ].filter(Boolean).join(' · ');
        const row = el('div', { className: 'sch-meta-card' },
          el('strong', { textContent: `Net: ${net.label}` }),
          el('span', { className: 'sch-meta-sub', textContent: subText }),
          net.plugOnly ? el('small', { textContent: 'Breadboard strip only (move the part on the bench to disconnect).' }) : '',
        );
        const btns = el('div', { className: 'sch-meta-actions' });
        const editBtn = el('button', { type: 'button', className: 'soft', textContent: 'Edit net label' });
        editBtn.onclick = () => openNetLabelEditor(net);
        const foldBtn = el('button', { type: 'button', className: 'soft', textContent: net.folded ? 'Route wire' : 'Use rail stub' });
        foldBtn.onclick = () => foldNet(net.anchorRef, !net.folded);
        btns.append(editBtn, foldBtn);
        row.append(btns);
        sideMeta.append(row);
      } else {
        sideMeta.append(el('p', { className: 'sch-meta-hint', textContent: 'Click a symbol to move, rotate or focus (Z). Click two pins to wire. Double-click a wire to label its net.' }));
      }
    }

    sideList.replaceChildren();
    const netByWireIdx = new Map();
    const seenPlugs = new Map();
    for (const n of lastRender.nets) {
      for (const idx of n.wireIndices) netByWireIdx.set(idx, n);
      for (let i = 0; i < (n.plugs || []).length; i++) {
        const idx = n.plugIndices?.[i] ?? `${n.id}:${i}`;
        if (!seenPlugs.has(idx)) seenPlugs.set(idx, { index: idx, plug: n.plugs[i], net: n });
      }
    }
    const plugItems = [...seenPlugs.values()].sort((a, b) => (typeof a.index === 'number' && typeof b.index === 'number' ? a.index - b.index : 0));
    if (!wires.length) {
      sideList.append(el('li', { className: 'sch-wire-empty', textContent: plugItems.length ? 'No jumper wires.' : 'No wires yet.' }));
    }
    wires.forEach((w, idx) => {
      const net = netByWireIdx.get(idx);
      const isSel = selectedWire === idx || (selectedNet && net?.id === selectedNet);
      const text = `${wireName(w.a)} → ${wireName(w.b)}`;
      const swatch = el('i', { className: 'sch-swatch' });
      swatch.style.backgroundColor = strokeOf(w.color || '#2a6fd6');
      const jump = el('button', { type: 'button', className: `sch-wire-item${isSel ? ' is-selected' : ''}`, title: text },
        swatch,
        el('span', {},
          el('b', { textContent: net?.label || 'Loose' }),
          el('small', { textContent: text }),
        ),
      );
      jump.onclick = () => {
        selectedPart = null;
        selectedWire = idx;
        selectedNet = net?.id ?? null;
        syncToolbar();
        render();
        say(net ? `Net ${net.label}: ${text}` : text);
      };
      const del = el('button', { type: 'button', className: 'icon', ariaLabel: `Remove ${text}` }, icon('trash-2'));
      del.onclick = () => removeWire(idx);
      sideList.append(el('li', {}, jump, del));
    });
    if (plugItems.length) {
      sideList.append(el('li', { className: 'sch-wire-empty sch-plug-head', textContent: `Breadboard connections (${plugItems.length})` }));
      for (const { plug, net } of plugItems) {
        const isSel = selectedNet && net?.id === selectedNet;
        const text = `${wireName(plug.a)} → ${wireName(plug.b)}`;
        const swatch = el('i', { className: 'sch-swatch' });
        swatch.style.backgroundColor = strokeOf(net?.color || '#2a6fd6');
        const jump = el('button', {
          type: 'button',
          className: `sch-wire-item${isSel ? ' is-selected' : ''}`,
          title: `${text} (breadboard connection; move the part on the bench to disconnect)`,
        },
          swatch,
          el('span', {},
            el('b', { textContent: `${net.label} · breadboard` }),
            el('small', { textContent: text }),
          ),
        );
        jump.onclick = () => {
          selectedPart = null;
          selectedWire = null;
          selectedNet = net.id;
          syncToolbar();
          render();
          say(`Net ${net.label}: ${text} (breadboard connection; move the part on the bench to disconnect).`);
        };
        sideList.append(el('li', { className: 'sch-plug-item' }, jump));
      }
    }
  }

  function syncToolbar() {
    const hasPart = !!(selectedPart && bench.scene.parts.some(p => p.id === selectedPart));
    const hasWire = selectedWire !== null && selectedWire >= 0 && selectedWire < bench.scene.wires.length;
    const hasNet = !!(selectedNet && lastRender.nets.some(n => n.id === selectedNet));
    if (toolbar.rotate) toolbar.rotate.disabled = !hasPart;
    if (toolbar.duplicate) toolbar.duplicate.disabled = !hasPart;
    if (toolbar.focus) toolbar.focus.disabled = !hasPart;
    if (toolbar.del) toolbar.del.disabled = !hasPart && !hasWire;
    if (toolbar.label) toolbar.label.disabled = !hasNet && !hasWire;
    if (toolbar.undo) toolbar.undo.disabled = !canUndo();
    if (toolbar.redo) toolbar.redo.disabled = !canRedo();
    if (toolbar.snap) toolbar.snap.setAttribute('aria-pressed', String(snapEnabled));
    if (toolbar.rails) toolbar.rails.setAttribute('aria-pressed', String(foldRails));
    if (toolbar.wiresToggle) {
      toolbar.wiresToggle.setAttribute('aria-expanded', String(wireListOpen));
      toolbar.wiresToggle.setAttribute('aria-pressed', String(wireListOpen));
    }
    if (toolbar.zoomLabel) toolbar.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }

  function render() {
    if (selectedPart && !bench.scene.parts.some(p => p.id === selectedPart)) selectedPart = null;
    if (selectedWire !== null && (selectedWire < 0 || selectedWire >= bench.scene.wires.length)) selectedWire = null;
    if (pendingPin && !bench.end(pendingPin)) pendingPin = null;

    const activeEl = document.activeElement;
    const focusedPinRef = activeEl && layers.parts.contains(activeEl)
      ? activeEl.closest?.('[data-pin-ref]')?.getAttribute('data-pin-ref') || null
      : null;

    const extracted = currentNets();
    ensurePartPositions(false, extracted);
    const placed = buildPlacedMap(extracted.nets, extracted.looseWires);
    const refs = assignDesignators(bench.scene.parts || []);
    const names = disambiguateNames(bench.scene.parts || [], id => nameOf(id) || id);
    const { nets, looseWires } = extracted;
    const routed = routeNets(placed, nets, { foldRails });
    if (selectedNet && !routed.nets.some(n => n.id === selectedNet)) selectedNet = null;
    const bounds = computeBounds(placed, routed.nets);
    const { w, h } = viewportSize();
    const metrics = measureLayoutMetrics(placed, routed, w + 90, h + 178);
    lastRender = { placed, nets: routed.nets, junctions: routed.junctions, crossings: routed.crossings, looseWires, bounds, refs, names, metrics };

    applyViewBox();
    renderLayerData(layers, lastRender, { exportMode: false, night: isNight() });
    if (focusedPinRef) {
      const nextPinEl = layers.parts.querySelector(`[data-pin-ref="${CSS.escape(focusedPinRef)}"]`);
      nextPinEl?.focus?.({ preventScroll: true });
    }
    renderPreview();
    renderSidebar();
    syncToolbar();
    stage.classList.toggle('is-empty', !(bench.scene.parts || []).length);
  }

  function fit() {
    const extracted = currentNets();
    ensurePartPositions(false, extracted);
    const placed = buildPlacedMap(extracted.nets, extracted.looseWires);
    const routed = routeNets(placed, extracted.nets, { foldRails });
    const b = computeBounds(placed, routed.nets);
    const { w, h } = viewportSize();
    const pad = 32;
    const bw = Math.max(120, b.maxX - b.minX);
    const bh = Math.max(90, b.maxY - b.minY);
    zoom = Math.max(MIN_ZOOM, Math.min(1.35, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)));
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    pan = { x: cx - (w / zoom) / 2, y: cy - (h / zoom) / 2 };
    render();
  }

  function focusPart(partId = selectedPart) {
    const id = partId || selectedPart;
    if (!id) { say('Select a component first to focus on it.'); return getState('schematic'); }
    ensurePartPositions(false);
    const placed = buildPlacedMap();
    const p = placed.get(id);
    if (!p) { say(`Component "${id}" not found.`); return getState('schematic'); }
    selectedPart = id;
    selectedWire = null;
    selectedNet = null;
    let minX = p.box.x - 40, maxX = p.box.x + p.box.w + 40;
    let minY = p.box.y - 40, maxY = p.box.y + p.box.h + 40;
    for (const pin of p.pins) {
      minX = Math.min(minX, pin.x - 30);
      maxX = Math.max(maxX, pin.x + 30);
      minY = Math.min(minY, pin.y - 30);
      maxY = Math.max(maxY, pin.y + 30);
    }
    const { w, h } = viewportSize();
    const fitZ = Math.min((w * 0.72) / Math.max(1, maxX - minX), (h * 0.72) / Math.max(1, maxY - minY));
    zoom = Math.max(FOCUS_MIN_ZOOM, Math.min(2.2, fitZ));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    pan = { x: cx - (w / zoom) / 2, y: cy - (h / zoom) / 2 };
    render();
    const spec = bench.scene.parts.find(s0 => s0.id === id);
    if (spec) say(`Focused on ${refOf(spec)} (${titleOf(spec)}) at ${Math.round(zoom * 100)}%.`);
    return getState('schematic');
  }

  function layout() {
    const extracted = currentNets();
    const holesMap = activeBoardHolesById(extracted.nets, extracted.looseWires);
    const connectedPlugs = extracted.nets.flatMap(n => n.plugs || []);
    const placements = computeAutoLayout(bench.scene, KINDS, holesMap, bench.scene.wires || [], { plugs: connectedPlugs });
    let changed = false;
    for (const spec of bench.scene.parts || []) {
      const pos = placements.get(spec.id);
      if (!pos) continue;
      const next = { ...(spec.schematic || {}), x: snap(pos.x), y: snap(pos.y), rot: normalizeRot(pos.rot) };
      if (!sameSchematic(spec.schematic, next)) {
        spec.schematic = next;
        changed = true;
      }
    }
    if (changed) {
      bench.changed();
      onExternalChange?.();
    }
    fit();
    say('Schematic auto-laid out and routed.');
  }

  function zoomBy(factor, clientX = null, clientY = null) {
    const rect = svgEl.getBoundingClientRect();
    const cx = clientX ?? (rect.left + rect.width / 2);
    const cy = clientY ?? (rect.top + rect.height / 2);
    const before = clientToWorld(cx, cy);
    zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
    const after = clientToWorld(cx, cy);
    pan.x += before.x - after.x;
    pan.y += before.y - after.y;
    applyViewBox();
  }

  function setSnap(v) {
    snapEnabled = !!v;
    syncToolbar();
    say(snapEnabled ? `Snap to ${GRID}px grid on.` : 'Grid snap off.');
    return getState('schematic');
  }

  function setFoldRails(v) {
    foldRails = !!v;
    render();
    say(foldRails ? 'Power & ground rails shown as schematic symbols.' : 'Power & ground rails routed as wires.');
    return getState('schematic');
  }

  function setWireListOpen(v) {
    wireListOpen = !!v;
    if (sidePanel) sidePanel.hidden = !wireListOpen;
    if (bodyGrid) bodyGrid.classList.toggle('is-side-collapsed', !wireListOpen);
    syncToolbar();
    applyViewBox();
    return getState('schematic');
  }

  function resolveNetByEndpoint(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint.includes('.')) {
      throw new Error('Expected endpoint "partId.pinName".');
    }
    const [id, pin] = split(endpoint);
    if (!id || !pin) throw new Error('Expected endpoint "partId.pinName".');
    const boards = boardIds();
    const partsById = new Map((bench.scene.parts || []).map(p => [p.id, p]));
    const { nets } = extractNets(bench.scene, bench.plugs?.() || [], boards, strip);
    const keyOf = ref => {
      const [rid, rpin] = split(ref);
      return boards.has(rid) ? `${rid}.${strip(rpin)}` : `${rid}.${canonicalPin(partsById.get(rid)?.kind, rpin)}`;
    };
    const targetKey = keyOf(endpoint);
    const net = nets.find(n => n.pins.some(ref => keyOf(ref) === targetKey));
    if (!net) throw new Error(`No routed net found for endpoint "${endpoint}".`);
    return net;
  }

  // Semantic net labeling: resolves endpoint afresh, explicit value, single undo step.
  function labelNet(endpoint, text, flag) {
    const net = resolveNetByEndpoint(endpoint);
    const clean = String(text ?? '').trim().slice(0, 24);
    if (flag !== undefined && flag !== '' && flag !== 'auto' && flag !== 'pwr' && flag !== 'gnd') {
      throw new Error('Flag must be "pwr", "gnd", "auto", or "".');
    }
    const [anchorId, anchorPin] = split(net.anchorRef);
    const spec = bench.scene.parts.find(p => p.id === anchorId);
    if (!spec) throw new Error(`Anchor part "${anchorId}" not found.`);

    const beforeMap = new Map();
    for (const ref of net.pins) {
      const [pid] = split(ref);
      if (beforeMap.has(pid)) continue;
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (ps) beforeMap.set(pid, cloneSchematic(ps.schematic));
    }

    // Read existing flag if caller omitted flag argument
    let existingFlag = '';
    for (const ref of net.pins) {
      const [pid, pname] = split(ref);
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (ps?.schematic?.flags?.[pname] && !existingFlag) existingFlag = ps.schematic.flags[pname];
    }
    const nextFlag = flag === undefined ? existingFlag : (flag === 'pwr' || flag === 'gnd' ? flag : '');

    // Clear old labels/flags on all pins of THIS net only
    for (const ref of net.pins) {
      const [pid, pname] = split(ref);
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (!ps?.schematic) continue;
      if (ps.schematic.nets?.[pname]) {
        delete ps.schematic.nets[pname];
        if (!Object.keys(ps.schematic.nets).length) delete ps.schematic.nets;
      }
      if (ps.schematic.flags?.[pname]) {
        delete ps.schematic.flags[pname];
        if (!Object.keys(ps.schematic.flags).length) delete ps.schematic.flags;
      }
    }
    const nextSch = cloneSchematic(spec.schematic || { x: 160, y: 160, rot: 0 });
    if (clean) nextSch.nets = { ...(nextSch.nets || {}), [anchorPin]: clean };
    if (nextFlag) nextSch.flags = { ...(nextSch.flags || {}), [anchorPin]: nextFlag };
    spec.schematic = nextSch;

    let changed = false;
    for (const [pid, prev] of beforeMap.entries()) {
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (!sameSchematic(prev, ps?.schematic)) { changed = true; break; }
    }
    if (changed) {
      bench.changed();
      onExternalChange?.();
    }
    render();
    say(clean ? `Net labeled "${clean}".` : 'Net label cleared.');
    return getState('schematic');
  }

  // Semantic net fold: explicit boolean (never a blind toggle), resolves endpoint afresh, single undo step.
  function foldNet(endpoint, folded) {
    const net = resolveNetByEndpoint(endpoint);
    const nextFolded = !!folded;
    const [anchorId, anchorPin] = split(net.anchorRef);
    const spec = bench.scene.parts.find(p => p.id === anchorId);
    if (!spec) throw new Error(`Anchor part "${anchorId}" not found.`);

    const beforeMap = new Map();
    for (const ref of net.pins) {
      const [pid] = split(ref);
      if (beforeMap.has(pid)) continue;
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (ps) beforeMap.set(pid, cloneSchematic(ps.schematic));
    }

    for (const ref of net.pins) {
      const [pid, pname] = split(ref);
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (!ps?.schematic?.folded?.[pname]) continue;
      delete ps.schematic.folded[pname];
      if (!Object.keys(ps.schematic.folded).length) delete ps.schematic.folded;
    }
    if (nextFolded) {
      const sch = cloneSchematic(spec.schematic || { x: 160, y: 160, rot: 0 });
      sch.folded = { ...(sch.folded || {}), [anchorPin]: true };
      spec.schematic = sch;
    }

    let changed = false;
    for (const [pid, prev] of beforeMap.entries()) {
      const ps = bench.scene.parts.find(p => p.id === pid);
      if (!sameSchematic(prev, ps?.schematic)) { changed = true; break; }
    }
    if (changed) {
      bench.changed();
      onExternalChange?.();
    }
    render();
    say(nextFolded ? `Net ${net.label} folded to rail symbols.` : `Net ${net.label} routed explicitly.`);
    return getState('schematic');
  }

  function buildExportSvg() {
    const extracted = currentNets();
    ensurePartPositions(false, extracted);
    const placed = buildPlacedMap(extracted.nets, extracted.looseWires);
    const refs = assignDesignators(bench.scene.parts || []);
    const names = disambiguateNames(bench.scene.parts || [], id => nameOf(id) || id);
    const { nets, looseWires } = extracted;
    const routed = routeNets(placed, nets, { foldRails });
    const bounds = computeBounds(placed, routed.nets);
    const project = currentProjectName();
    const plugSeen = new Set();
    for (const n of routed.nets) {
      for (let i = 0; i < (n.plugs || []).length; i++) {
        plugSeen.add(n.plugIndices?.[i] ?? `${n.plugs[i].a}|${n.plugs[i].b}`);
      }
    }
    const { xml, width, height } = exportSchematicSvg({
      layers,
      bounds,
      meta: {
        project,
        date: new Date().toISOString().slice(0, 10),
        sheet: '1 / 1',
        parts: (bench.scene.parts || []).length,
        wires: (bench.scene.wires || []).length,
        plugs: plugSeen.size,
        nets: routed.nets.length,
        foldRails,
      },
      renderExportContent(container) {
        const expLayers = {
          wires: s('g', {}, container),
          crossings: s('g', {}, container),
          parts: s('g', {}, container),
          junctions: s('g', {}, container),
          flags: s('g', {}, container),
        };
        renderLayerData(expLayers, {
          placed, nets: routed.nets, looseWires,
          junctions: routed.junctions, crossings: routed.crossings, refs, names,
        }, { exportMode: true, night: false });
      },
    });
    return { xml, width, height, project };
  }

  function downloadSvg() {
    try {
      const { xml, project } = buildExportSvg();
      const safe = project.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'schematic';
      downloadBlob(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }), `${safe}-schematic.svg`);
      say(`Exported ${safe}-schematic.svg.`);
    } catch (e) {
      say(`Export failed: ${e.message}`);
    }
  }

  async function downloadPng() {
    try {
      const { xml, width, height, project } = buildExportSvg();
      const { blob } = await exportSchematicPng(xml, width, height);
      const safe = project.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'schematic';
      downloadBlob(blob, `${safe}-schematic.png`);
      say(`Exported ${safe}-schematic.png.`);
    } catch (e) {
      say(`PNG export failed: ${e.message}`);
    }
  }

  function cancelPending() {
    if (!pendingPin) return false;
    pendingPin = null;
    layers.preview.replaceChildren();
    render();
    say('Wire cancelled.');
    return true;
  }

  function connectPins(a, b) {
    if (!bench.end(a) || !bench.end(b)) { render(); return false; }
    const plugs = bench.plugs();
    const occupied = new Set([...plugs, ...bench.scene.wires].flatMap(w => [w.a, w.b]));
    const key = ref => {
      const [id, pin] = split(plugs.find(p => p.a === ref)?.b || ref);
      return bench.parts.get(id)?.board ? `${id}.${strip(pin)}` : ref;
    };
    const linked = bench.wiresOf(b);
    if (key(a) === key(b) || [...bench.wiresOf(a)].some(w => linked.has(w))) {
      say('These pins are already connected.');
      return false;
    }
    for (const end of [a, b]) {
      const target = bench.free(end);
      if (occupied.has(target) && (bench.parts.get(split(target)[0])?.board || plugs.some(p => p.a === target))) {
        say('That breadboard strip is full. Free a hole first.');
        return false;
      }
    }
    bench.connect(a, b);
    const w = bench.scene.wires.at(-1);
    selectedWire = bench.scene.wires.length - 1;
    selectedPart = null;
    say(`Connected ${words(w.a)} to ${words(w.b)}.`);
    onExternalChange?.();
    render();
    return true;
  }

  function handlePinClick(ref) {
    if (!pendingPin) {
      pendingPin = ref;
      selectedPart = null;
      selectedWire = null;
      selectedNet = null;
      say(`${words(ref)} selected. Click another pin to connect.`);
      render();
      return;
    }
    if (pendingPin === ref) { cancelPending(); return; }
    const a = pendingPin;
    pendingPin = null;
    connectPins(a, ref);
  }

  function rotateSelected() {
    const spec = selectedPart && bench.scene.parts.find(p => p.id === selectedPart);
    if (!spec) return false;
    ensurePartPositions(false);
    spec.schematic = { ...(spec.schematic || { x: 160, y: 160 }), rot: normalizeRot((spec.schematic?.rot ?? 0) + 90) };
    bench.changed();
    onExternalChange?.();
    render();
    say(`Rotated ${refOf(spec)} (${titleOf(spec)}) to ${spec.schematic.rot}°.`);
    return true;
  }

  function removeWire(index) {
    if (index < 0 || index >= bench.scene.wires.length) return false;
    const w = bench.scene.wires[index];
    const label = `${wireName(w.a)} → ${wireName(w.b)}`;
    bench.select(null);
    bench.scene.wires.splice(index, 1);
    selectedWire = null;
    selectedNet = null;
    bench.changed();
    onExternalChange?.();
    render();
    say(`Removed ${label}.`);
    return true;
  }

  function deleteSelected() {
    if (selectedWire !== null && selectedWire >= 0 && selectedWire < bench.scene.wires.length) {
      return removeWire(selectedWire);
    }
    if (selectedPart && bench.scene.parts.some(p => p.id === selectedPart)) {
      const id = selectedPart;
      const spec = bench.scene.parts.find(p => p.id === id);
      const label = `${refOf(spec)} (${titleOf(spec)})`;
      selectedPart = null;
      bench.remove(id);
      onExternalChange?.();
      render();
      say(`Deleted ${label}.`);
      return true;
    }
    return false;
  }

  function duplicateSelected() {
    const src = selectedPart && bench.scene.parts.find(p => p.id === selectedPart);
    if (!src) return null;
    ensurePartPositions(false);
    const copy = bench.add(src.kind);
    if (src.props && Object.keys(src.props).length) {
      copy.props = structuredClone(src.props);
      bench.build(copy);
    }
    const base = src.schematic || { x: 160, y: 160, rot: 0 };
    copy.schematic = { x: snap(base.x + 80), y: snap(base.y + 80), rot: normalizeRot(base.rot) };
    selectedPart = copy.id;
    selectedWire = null;
    selectedNet = null;
    bench.changed(true);
    onExternalChange?.();
    render();
    say(`Duplicated ${titleOf(src)} as ${titleOf(copy)}.`);
    return copy;
  }

  function addComponent(kind) {
    if (!kind || !KINDS[kind]) return null;
    ensurePartPositions(false);
    const { w, h } = viewportSize();
    const cx = snap(pan.x + (w / zoom) / 2);
    const cy = snap(pan.y + (h / zoom) / 2);
    const part = bench.add(kind);
    let x = cx, y = cy;
    const others = bench.scene.parts.filter(p => p.id !== part.id && p.schematic);
    for (let i = 0; i < 20; i++) {
      if (!others.some(o => Math.abs(o.schematic.x - x) < 100 && Math.abs(o.schematic.y - y) < 80)) break;
      x = snap(cx + ((i % 4) + 1) * 40);
      y = snap(cy + Math.floor(i / 4) * 40);
    }
    part.schematic = { x, y, rot: 0 };
    selectedPart = part.id;
    selectedWire = null;
    selectedNet = null;
    bench.changed(true);
    onExternalChange?.();
    render();
    say(`${KINDS[kind].name} added.${KINDS[kind].leftCount && !KINDS[kind].params?.firmware ? ' Manual I/O only.' : ''}`);
    return part;
  }

  function openNetLabelEditor(net) {
    if (!net || !netPopover) return;
    netPopover.hidden = false;
    const input = netPopover.querySelector('input');
    const flagSel = netPopover.querySelector('select');
    if (input) {
      input.value = net.customLabel ? net.label : '';
      input.placeholder = net.label;
    }
    if (flagSel) {
      const [id, pin] = split(net.anchorRef || '');
      const spec = bench.scene.parts.find(p => p.id === id);
      flagSel.value = spec?.schematic?.flags?.[pin] || '';
    }
    netPopover.dataset.netId = net.id;
    input?.focus();
    input?.select();
  }

  function commitNetLabel(labelText, flagValue) {
    const netId = netPopover?.dataset.netId;
    if (netPopover) netPopover.hidden = true;
    const net = lastRender.nets.find(n => n.id === netId);
    if (!net || !net.anchorRef) return;
    try {
      labelNet(net.anchorRef, labelText, flagValue);
    } catch (e) {
      say(e.message);
    }
  }

  function openHolePicker(boardId) {
    if (!holePicker) return;
    const select = holePicker.querySelector('select');
    const search = holePicker.querySelector('input');
    const allHoles = holes();
    const fill = q => {
      const norm = q.trim().toLowerCase();
      select.replaceChildren(...allHoles
        .filter(h => !norm || h.name.toLowerCase().includes(norm))
        .slice(0, 120)
        .map(h => new Option(h.name, `${boardId}.${h.name}`)));
    };
    search.value = '';
    fill('');
    search.oninput = () => fill(search.value);
    holePicker.hidden = false;
    search.focus();
  }

  if (holePicker) {
    const pickBtn = holePicker.querySelector('[data-hole-pick]');
    const cancelBtn = holePicker.querySelector('[data-hole-cancel]');
    const select = holePicker.querySelector('select');
    pickBtn?.addEventListener('click', () => {
      const ref = select?.value;
      holePicker.hidden = true;
      if (ref) handlePinClick(ref);
    });
    cancelBtn?.addEventListener('click', () => { holePicker.hidden = true; });
  }

  if (netPopover) {
    const form = netPopover.querySelector('form');
    const cancelBtn = netPopover.querySelector('[data-net-cancel]');
    form?.addEventListener('submit', e => {
      e.preventDefault();
      commitNetLabel(netPopover.querySelector('input')?.value || '', netPopover.querySelector('select')?.value || '');
    });
    cancelBtn?.addEventListener('click', () => { netPopover.hidden = true; });
  }

  svgEl.addEventListener('pointerdown', e => {
    if (!dialog.open) return;
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      e.preventDefault();
      dragState = { type: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } };
      svgEl.setPointerCapture(e.pointerId);
      stage.classList.add('is-panning');
      return;
    }
    if (e.button !== 0) return;

    const pinNode = e.target.closest?.('[data-pin-ref]');
    if (pinNode) {
      e.stopPropagation();
      handlePinClick(pinNode.getAttribute('data-pin-ref'));
      return;
    }

    const flagNode = e.target.closest?.('[data-net-id].sch-flag, [data-net-id].sch-net-label');
    if (flagNode) {
      const nid = flagNode.getAttribute('data-net-id');
      const net = lastRender.nets.find(n => n.id === nid);
      selectedPart = null;
      selectedNet = nid;
      selectedWire = net?.wireIndices?.[0] ?? null;
      render();
      if (e.detail === 2 && net) openNetLabelEditor(net);
      return;
    }

    const partNode = e.target.closest?.('.sch-part');
    if (partNode) {
      const id = partNode.getAttribute('data-part-id');
      const spec = bench.scene.parts.find(p => p.id === id);
      if (!spec) return;
      ensurePartPositions(false);
      selectedPart = id;
      selectedWire = null;
      selectedNet = null;
      const world = clientToWorld(e.clientX, e.clientY);
      dragState = { type: 'part', id, startWorld: world, origX: spec.schematic?.x ?? 160, origY: spec.schematic?.y ?? 160, moved: false };
      svgEl.setPointerCapture(e.pointerId);
      render();
      return;
    }

    const netNode = e.target.closest?.('.sch-net');
    if (netNode) {
      const nid = netNode.getAttribute('data-net-id');
      const net = lastRender.nets.find(n => n.id === nid);
      selectedPart = null;
      selectedNet = nid;
      selectedWire = net?.wireIndices?.[0] ?? null;
      render();
      if (net) {
        say(net.plugOnly
          ? `Net ${net.label} selected (breadboard strip, no jumper wire). Double-click or press L to label.`
          : `Net ${net.label} selected. Double-click or press L to label.`);
      }
      return;
    }

    const looseNode = e.target.closest?.('.sch-loose-wire');
    if (looseNode) {
      selectedPart = null;
      selectedNet = null;
      selectedWire = Number(looseNode.getAttribute('data-wire-index'));
      render();
      return;
    }

    if (pendingPin) { cancelPending(); return; }
    selectedPart = null;
    selectedWire = null;
    selectedNet = null;
    dragState = { type: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } };
    svgEl.setPointerCapture(e.pointerId);
    stage.classList.add('is-panning');
    render();
  });

  svgEl.addEventListener('dblclick', e => {
    const netNode = e.target.closest?.('.sch-net, .sch-flag, .sch-net-label');
    if (netNode) {
      const nid = netNode.getAttribute('data-net-id');
      const net = lastRender.nets.find(n => n.id === nid);
      if (net) openNetLabelEditor(net);
      return;
    }
    const partNode = e.target.closest?.('.sch-part');
    if (partNode) {
      const id = partNode.getAttribute('data-part-id');
      if (bench.parts.get(id)?.board) openHolePicker(id);
      else focusPart(id);
    }
  });

  svgEl.addEventListener('pointermove', e => {
    const world = clientToWorld(e.clientX, e.clientY);
    liveCursor = world;
    if (dragState?.type === 'pan') {
      pan.x = dragState.origPan.x - (e.clientX - dragState.startX) / zoom;
      pan.y = dragState.origPan.y - (e.clientY - dragState.startY) / zoom;
      applyViewBox();
      return;
    }
    if (dragState?.type === 'part') {
      const spec = bench.scene.parts.find(p => p.id === dragState.id);
      if (!spec) return;
      const nx = snapEnabled ? snap(dragState.origX + (world.x - dragState.startWorld.x)) : Math.round(dragState.origX + (world.x - dragState.startWorld.x));
      const ny = snapEnabled ? snap(dragState.origY + (world.y - dragState.startWorld.y)) : Math.round(dragState.origY + (world.y - dragState.startWorld.y));
      if (nx !== spec.schematic?.x || ny !== spec.schematic?.y) {
        dragState.moved = true;
        spec.schematic = { ...(spec.schematic || { rot: 0 }), x: nx, y: ny };
        render();
      }
      return;
    }
    const pinNode = e.target.closest?.('[data-pin-ref]');
    const nextHover = pinNode ? pinNode.getAttribute('data-pin-ref') : null;
    if (nextHover !== hoveredPin) {
      hoveredPin = nextHover;
      if (pendingPin) renderPreview();
    } else if (pendingPin) renderPreview();
  });

  function endDrag() {
    if (!dragState) return;
    const d = dragState;
    dragState = null;
    stage.classList.remove('is-panning');
    if (d.type === 'part' && d.moved) {
      bench.changed();
      onExternalChange?.();
      render();
      const spec = bench.scene.parts.find(p => p.id === d.id);
      if (spec) say(`Moved ${refOf(spec)} (${titleOf(spec)}) to (${spec.schematic.x}, ${spec.schematic.y}).`);
    }
  }
  svgEl.addEventListener('pointerup', endDrag);
  svgEl.addEventListener('pointercancel', endDrag);

  svgEl.addEventListener('wheel', e => {
    if (!dialog.open) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY);
  }, { passive: false });

  toolbar.zoomIn?.addEventListener('click', () => zoomBy(1.25));
  toolbar.zoomOut?.addEventListener('click', () => zoomBy(1 / 1.25));
  toolbar.fit?.addEventListener('click', () => fit());
  toolbar.focus?.addEventListener('click', () => focusPart());
  toolbar.layout?.addEventListener('click', () => layout());
  toolbar.rotate?.addEventListener('click', () => rotateSelected());
  toolbar.duplicate?.addEventListener('click', () => duplicateSelected());
  toolbar.del?.addEventListener('click', () => deleteSelected());
  toolbar.undo?.addEventListener('click', () => { onUndo?.(); render(); });
  toolbar.redo?.addEventListener('click', () => { onRedo?.(); render(); });
  toolbar.snap?.addEventListener('click', () => setSnap(!snapEnabled));
  toolbar.rails?.addEventListener('click', () => setFoldRails(!foldRails));
  toolbar.wiresToggle?.addEventListener('click', () => setWireListOpen(!wireListOpen));
  toolbar.exportSvg?.addEventListener('click', () => downloadSvg());
  toolbar.exportPng?.addEventListener('click', () => { downloadPng(); });
  toolbar.label?.addEventListener('click', () => {
    const net = selectedNet ? lastRender.nets.find(n => n.id === selectedNet) : null;
    if (net) openNetLabelEditor(net);
  });

  function onKeyDown(e) {
    if (e.target.matches?.('input, select, textarea')) return;
    const pinNode = e.target.closest?.('[data-pin-ref]');
    if (pinNode && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const ref = pinNode.getAttribute('data-pin-ref');
      if (ref) {
        handlePinClick(ref);
        layers.parts.querySelector(`[data-pin-ref="${CSS.escape(ref)}"]`)?.focus?.({ preventScroll: true });
      }
      return;
    }
    const key = e.key.toLowerCase();
    if (key === ' ') { spaceDown = true; stage.classList.add('is-space'); return; }
    if ((e.ctrlKey || e.metaKey) && key === 'd') { e.preventDefault(); duplicateSelected(); return; }
    if (e.ctrlKey || e.metaKey) return;
    if (key === 'r' && selectedPart) { e.preventDefault(); rotateSelected(); }
    else if (key === 'z' && selectedPart) { e.preventDefault(); focusPart(selectedPart); }
    else if ((key === 'delete' || key === 'backspace') && (selectedPart || selectedWire !== null)) { e.preventDefault(); deleteSelected(); }
    else if (key === 'f') { e.preventDefault(); fit(); }
    else if (key === '+' || key === '=') { e.preventDefault(); zoomBy(1.2); }
    else if (key === '-') { e.preventDefault(); zoomBy(1 / 1.2); }
    else if (key === 'l' && selectedNet) {
      e.preventDefault();
      const net = lastRender.nets.find(n => n.id === selectedNet);
      if (net) openNetLabelEditor(net);
    }
  }
  function onKeyUp(e) {
    if (e.key === ' ') { spaceDown = false; stage.classList.remove('is-space'); }
  }
  function onCancel() {
    if (holePicker && !holePicker.hidden) { holePicker.hidden = true; return true; }
    if (netPopover && !netPopover.hidden) { netPopover.hidden = true; return true; }
    return cancelPending();
  }

  new ResizeObserver(() => {
    if (dialog.open) applyViewBox();
  }).observe(stage);

  function updateLiveReadouts() {
    for (const spec of bench.scene.parts || []) {
      const live = bench.state?.[spec.id];
      const partEl = layers.parts.querySelector(`.sch-part[data-part-id="${CSS.escape(spec.id)}"]`);
      if (!partEl) continue;
      const valEl = partEl.querySelector('.sch-val');
      if (valEl) {
        const nextText = partValueLabel(spec.kind, spec.props || {}, live);
        if (valEl.textContent !== nextText) valEl.textContent = nextText;
      }
      if (spec.kind === 'led') {
        const lit = live?.ma > 0.05;
        const halo = partEl.querySelector('.sch-led-halo');
        const die = partEl.querySelector('.sch-led-die');
        if (halo) halo.setAttribute('opacity', String(lit ? Math.min(0.45, 0.14 + live.ma / 40) : 0));
        if (die) die.setAttribute('fill-opacity', lit ? '0.85' : '0.3');
      }
    }
    if (selectedPart) {
      const spec = bench.scene.parts.find(p => p.id === selectedPart);
      const sub = sideMeta?.querySelector('.sch-meta-sub');
      if (spec && sub) {
        const val = partValueLabel(spec.kind, spec.props || {}, bench.state?.[spec.id]);
        sub.textContent = `${KINDS[spec.kind]?.name || spec.kind}${val ? ' · ' + val : ''}`;
      }
    }
  }

  new MutationObserver(() => {
    if (dialog.open && !stage.hidden) render();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-room'] });

  const liveTimer = setInterval(() => {
    if (!dialog.open || stage.hidden) return;
    const hash = JSON.stringify(Object.entries(bench.state || {}).map(([id, st]) => [id, st?.ma?.toFixed?.(1), st?.angle?.toFixed?.(0), st?.rpm?.toFixed?.(0), st?.text]));
    if (hash !== lastLiveHash) {
      lastLiveHash = hash;
      if (!dragState) updateLiveReadouts();
    }
  }, 500);
  dialog.addEventListener('close', () => { spaceDown = false; dragState = null; stage.classList.remove('is-panning', 'is-space'); }, { passive: true });
  void liveTimer;

  // Read-only serializable state snapshot for window.labSchematic.getState() and MCP agent.
  function getState(modeName) {
    const parts = [];
    for (const spec of bench.scene.parts || []) {
      const p = lastRender.placed.get(spec.id);
      parts.push({
        id: String(spec.id),
        kind: String(spec.kind),
        refDes: String(refOf(spec)),
        name: String(titleOf(spec)),
        value: String(partValueLabel(spec.kind, spec.props || {}, bench.state?.[spec.id])),
        x: p ? p.x : (spec.schematic?.x ?? 0),
        y: p ? p.y : (spec.schematic?.y ?? 0),
        rot: p ? p.rot : normalizeRot(spec.schematic?.rot ?? 0),
        w: p ? p.box.w : 0,
        h: p ? p.box.h : 0,
        schematic: cloneSchematic(spec.schematic) ?? null,
        pins: p ? p.pins.map(pin => ({
          name: String(pin.name),
          ref: String(pin.ref),
          x: pin.x,
          y: pin.y,
          dir: [pin.dir[0], pin.dir[1]],
          role: String(pin.role),
        })) : [],
      });
    }
    const netByWire = new Map();
    for (const n of lastRender.nets) for (const idx of n.wireIndices) netByWire.set(idx, n);
    const wires = (bench.scene.wires || []).map((w, index) => {
      const n = netByWire.get(index);
      return {
        index,
        a: String(w.a),
        b: String(w.b),
        color: String(w.color || ''),
        netId: n ? n.id : null,
        label: n ? n.label : null,
        loose: isLoose(w.a) || isLoose(w.b),
      };
    });
    const seenPlugs = new Map();
    for (const n of lastRender.nets) {
      for (let i = 0; i < (n.plugs || []).length; i++) {
        const idx = n.plugIndices?.[i] ?? `${n.id}:${i}`;
        if (!seenPlugs.has(idx)) {
          seenPlugs.set(idx, {
            index: typeof idx === 'number' ? idx : seenPlugs.size,
            a: String(n.plugs[i].a),
            b: String(n.plugs[i].b),
            netId: n.id,
            label: n.label,
          });
        }
      }
    }
    const plugs = [...seenPlugs.values()].sort((a, b) => a.index - b.index);
    const nets = lastRender.nets.map(n => ({
      id: n.id,
      label: n.label,
      customLabel: !!n.customLabel,
      kind: n.kind,
      color: n.color,
      folded: !!n.folded,
      plugOnly: !!n.plugOnly,
      pins: [...n.pins],
      wireIndices: [...n.wireIndices],
      plugIndices: [...(n.plugIndices || [])],
      plugs: (n.plugs || []).map(p => ({ a: String(p.a), b: String(p.b) })),
      segments: n.segments.map(sg => ({ x1: sg.x1, y1: sg.y1, x2: sg.x2, y2: sg.y2 })),
      junctions: n.junctions.map(j => ({ x: j.x, y: j.y, degree: j.degree })),
      crossings: n.crossings.map(c => ({ x: c.x, y: c.y })),
      flagAnchors: (n.flagAnchors || []).map(f => ({ x: f.x, y: f.y, dir: [f.dir[0], f.dir[1]], reach: f.reach || 0 })),
    }));
    const m = lastRender.metrics;
    return deepFreeze({
      open: !!dialog.open,
      mode: String(modeName || 'schematic'),
      zoom: Number(zoom.toFixed(4)),
      pan: { x: Number(pan.x.toFixed(2)), y: Number(pan.y.toFixed(2)) },
      grid: GRID,
      snap: !!snapEnabled,
      foldRails: !!foldRails,
      wireListOpen: !!wireListOpen,
      selectedPart: selectedPart ?? null,
      selectedWire: selectedWire ?? null,
      selectedNet: selectedNet ?? null,
      pendingPin: pendingPin ?? null,
      parts,
      wires,
      plugs,
      nets,
      plugCount: plugs.length,
      plugOnlyNetCount: nets.filter(n => n.plugOnly).length,
      junctionCount: lastRender.junctions.length,
      crossingCount: lastRender.crossings.length,
      symbolOverlapCount: m?.symbolOverlapCount ?? 0,
      wireBodyOverlapCount: m?.wireBodyOverlapCount ?? 0,
      pinClearanceViolations: m?.pinClearanceViolations ?? 0,
      wireOverlapCount: m?.wireOverlapCount ?? 0,
      nonOrthogonalCount: m?.nonOrthogonalCount ?? 0,
      totalWireLength: m?.totalWireLength ?? 0,
      minPinFontPx: Number((11.5 * zoom).toFixed(2)),
      canUndo: !!canUndo(),
      canRedo: !!canRedo(),
    });
  }

  return {
    render,
    fit,
    layout,
    focusPart,
    addComponent,
    rotateSelected,
    deleteSelected,
    duplicateSelected,
    cancelPending,
    onCancel,
    onKeyDown,
    onKeyUp,
    getState,
    ensurePartPositions,
    selectPart(id) { selectedPart = id; selectedWire = null; selectedNet = null; render(); },
    setFoldRails,
    setSnap,
    setWireListOpen,
    labelNet,
    foldNet,
    exportSvg: () => buildExportSvg().xml,
    exportPng: downloadPng,
    clearPopovers() {
      if (holePicker) holePicker.hidden = true;
      if (netPopover) netPopover.hidden = true;
    },
  };
}
