// Netlist extraction, connectivity-grouped auto-layout, orthogonal Manhattan routing,
// collision-free rail/net flag placement, and objective layout quality metrics.
// Pure JS (no DOM) so routing invariants and regressions are tested directly in Node.

import { GRID, snap, normalizeRot, pinRole, canonicalPin, placeSymbol, flagBox } from './schematic-symbols.js';

const STEP = 10; // half symbol grid for crisp routing channels
const STUB = 20; // straight exit clearance past pin ring before turning
const MAX_ASTAR = 14000;
const PIN_FONT_PX = 11.5;

const MCU_KINDS = new Set(['esp32', 'esp32s3', 'esp32c3', 'uno', 'nano', 'promini', 'mega', 'nodemcu', 'd1mini']);
const SOURCE_KINDS = new Set(['supply', 'battery9', 'aa4', 'funcgen']);
const PINLESS_KINDS = new Set(['router', 'laptop', 'remote']);
const TWO_PIN_PASSIVES = new Set(['resistor', 'cap', 'diode', 'led', 'ldr']);

const splitRef = ref => {
  const i = ref.indexOf('.');
  return i < 0 ? [ref, ''] : [ref.slice(0, i), ref.slice(i + 1)];
};
const isLooseRef = ref => typeof ref === 'string' && ref[0] === '@';
const normKey = (ref, partsById, boardIds, stripFn) => {
  const [id, pin] = splitRef(ref);
  if (boardIds.has(id) && stripFn) return `${id}.${stripFn(pin)}`;
  return `${id}.${canonicalPin(partsById.get(id)?.kind, pin)}`;
};
const pointKey = (x, y) => `${x},${y}`;

function rectsOverlap(a, b, pad = 0) {
  return a.x1 - pad < b.x2 && a.x2 + pad > b.x1 && a.y1 - pad < b.y2 && a.y2 + pad > b.y1;
}

function segmentHitsRect(sg, b) {
  const x1 = Math.min(sg.x1, sg.x2), x2 = Math.max(sg.x1, sg.x2);
  const y1 = Math.min(sg.y1, sg.y2), y2 = Math.max(sg.y1, sg.y2);
  if (sg.y1 === sg.y2) return sg.y1 > b.y1 && sg.y1 < b.y2 && x2 > b.x1 && x1 < b.x2;
  return sg.x1 > b.x1 && sg.x1 < b.x2 && y2 > b.y1 && y1 < b.y2;
}

function distToSeg(px, py, sg) {
  const dx = sg.x2 - sg.x1, dy = sg.y2 - sg.y1;
  const lenSq = dx * dx + dy * dy;
  if (!lenSq) return Math.hypot(px - sg.x1, py - sg.y1);
  const t = Math.max(0, Math.min(1, ((px - sg.x1) * dx + (py - sg.y1) * dy) / lenSq));
  return Math.hypot(px - (sg.x1 + t * dx), py - (sg.y1 + t * dy));
}

export function extractNets(scene, plugs = [], boardIds = new Set(), stripFn = null) {
  const parent = new Map();
  const find = x => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) {
      const n = parent.get(x);
      parent.set(x, r);
      x = n;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const partsById = new Map((scene.parts || []).map(p => [p.id, p]));
  const wireEntries = [];
  const plugEntries = [];

  for (let i = 0; i < (scene.wires || []).length; i++) {
    const w = scene.wires[i];
    if (isLooseRef(w.a) || isLooseRef(w.b)) {
      wireEntries.push({ index: i, wire: w, loose: true });
      continue;
    }
    const ka = normKey(w.a, partsById, boardIds, stripFn);
    const kb = normKey(w.b, partsById, boardIds, stripFn);
    union(ka, kb);
    union(w.a, ka);
    union(w.b, kb);
    wireEntries.push({ index: i, wire: w, loose: false, key: ka });
  }
  for (let i = 0; i < (plugs || []).length; i++) {
    const p = plugs[i];
    if (!p || isLooseRef(p.a) || isLooseRef(p.b)) continue;
    const ka = normKey(p.a, partsById, boardIds, stripFn);
    const kb = normKey(p.b, partsById, boardIds, stripFn);
    union(ka, kb);
    union(p.a, ka);
    union(p.b, kb);
    plugEntries.push({ index: i, plug: p, key: ka });
  }

  // Group concrete wire and seated-leg references strictly by electrical connectivity (never by label text).
  const groups = new Map();
  const ensureGroup = (root, color = '#2a6fd6') => {
    let g = groups.get(root);
    if (!g) {
      g = { root, wires: [], wireIndices: [], plugs: [], plugIndices: [], pins: new Set(), hasWireColor: false, color };
      groups.set(root, g);
    }
    return g;
  };
  for (const entry of wireEntries) {
    if (entry.loose) continue;
    const g = ensureGroup(find(entry.key), entry.wire.color || '#2a6fd6');
    if (!g.hasWireColor) { g.color = entry.wire.color || '#2a6fd6'; g.hasWireColor = true; }
    g.wires.push(entry.wire);
    g.wireIndices.push(entry.index);
    g.pins.add(entry.wire.a);
    g.pins.add(entry.wire.b);
  }
  for (const entry of plugEntries) {
    const g = ensureGroup(find(entry.key), '#2a6fd6');
    g.plugs.push(entry.plug);
    g.plugIndices.push(entry.index);
    g.pins.add(entry.plug.a);
    g.pins.add(entry.plug.b);
  }

  // Drop isolated seated legs that share no hole strip with any wire or other distinct component pin.
  const activeGroups = [...groups.values()].filter(g => {
    if (g.wires.length > 0) return true;
    const distinctNonBoard = new Set();
    for (const ref of g.pins) {
      const [id] = splitRef(ref);
      if (!boardIds.has(id)) distinctNonBoard.add(normKey(ref, partsById, boardIds, stripFn));
    }
    return distinctNonBoard.size >= 2;
  });

  // Sort deterministically by sorted pin refs so net IDs and disambiguation are stable.
  const orderedGroups = activeGroups.map(g => {
    const pinList = [...g.pins].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return { ...g, pinList };
  }).sort((a, b) => (a.pinList[0] || '').localeCompare(b.pinList[0] || '', undefined, { numeric: true }));

  const rawNets = [];
  let sigSeq = 1;
  for (const g of orderedGroups) {
    const pinList = g.pinList;
    let customLabel = '';
    let customFlag = '';
    let folded = false;
    for (const ref of pinList) {
      const [id, pin] = splitRef(ref);
      const sch = partsById.get(id)?.schematic;
      if (sch?.nets?.[pin] && !customLabel) customLabel = String(sch.nets[pin]).trim();
      if (sch?.flags?.[pin] && !customFlag) customFlag = sch.flags[pin];
      if (sch?.folded?.[pin]) folded = true;
    }

    const roles = pinList.map(r => pinRole(splitRef(r)[1]));
    let kind = 'sig';
    if (customFlag === 'gnd' || roles.includes('gnd')) kind = 'gnd';
    else if (customFlag === 'pwr' || roles.includes('pwr')) kind = 'pwr';

    let baseLabel = customLabel;
    if (!baseLabel) {
      if (kind === 'gnd') baseLabel = 'GND';
      else if (kind === 'pwr') {
        const names = pinList.map(r => splitRef(r)[1]);
        const rail = names.find(n => /^(5V\d*|3V3(?:_\d)?|12V|VIN|VCC|RAW)/i.test(n));
        if (rail) baseLabel = rail.replace(/_\d$/, '').toUpperCase().replace(/^3V3$/, '+3.3V').replace(/^5V\d*$/, '+5V').replace(/^12V$/, '+12V');
        else if (names.some(n => n === '+')) {
          const src = pinList.find(r => splitRef(r)[1] === '+');
          const p = src && partsById.get(splitRef(src)[0]);
          if (p?.kind === 'supply') baseLabel = `+${p.props?.volts ?? 5}V`;
          else if (p?.kind === 'battery9') baseLabel = '+9V';
          else if (p?.kind === 'aa4') baseLabel = '+6V';
          else baseLabel = 'VCC';
        } else baseLabel = 'VCC';
      } else {
        const names = pinList.map(r => splitRef(r)[1]);
        const named = names.find(n => /^(SDA|SCL|TX|RX|MOSI|MISO|SCK|CS|DC|RST|TRIG|ECHO|CLK|DIO|DIN|SIG|FB|DAT|OUT|IN\d*|VRX|VRY|SW|DT|A\d|DO|AO|PWM\d+)$/.test(n));
        baseLabel = named || `N${sigSeq++}`;
      }
    }

    const color = kind === 'gnd'
      ? (g.wires.find(w => w.color === '#1d2022')?.color || '#1c2126')
      : kind === 'pwr'
        ? (g.wires.find(w => w.color === '#c4281f')?.color || '#b3261e')
        : g.color;

    rawNets.push({
      id: `net_${rawNets.length + 1}`,
      label: baseLabel,
      baseLabel,
      customLabel: !!customLabel,
      kind,
      color,
      pins: pinList,
      wires: g.wires,
      wireIndices: g.wireIndices,
      plugs: g.plugs,
      plugIndices: g.plugIndices,
      plugOnly: g.wires.length === 0 && g.plugs.length > 0,
      folded,
      anchorRef: pinList[0] || '',
    });
  }

  // Disambiguate isolated auto-named grounds (GND_1, GND_2), power rails (+5V_1, +5V_2),
  // and repeated signal names (FB1, FB2, SIG1, SIG2) so unrelated nets never look joined.
  const countsByKey = new Map();
  for (const n of rawNets) {
    if (n.customLabel) continue;
    const key = `${n.kind}:${n.baseLabel}`;
    countsByKey.set(key, (countsByKey.get(key) || 0) + 1);
  }
  const seenByKey = new Map();
  for (const n of rawNets) {
    if (n.customLabel) continue;
    const key = `${n.kind}:${n.baseLabel}`;
    if ((countsByKey.get(key) || 0) > 1) {
      const idx = (seenByKey.get(key) || 0) + 1;
      seenByKey.set(key, idx);
      n.label = n.kind === 'sig' ? `${n.baseLabel}${idx}` : `${n.baseLabel}_${idx}`;
    }
    delete n.baseLabel;
  }
  for (const n of rawNets) delete n.baseLabel;

  const looseWires = wireEntries.filter(e => e.loose);
  return { nets: rawNets, looseWires };
}

function segmentBounds(seg) {
  return {
    x1: Math.min(seg.x1, seg.x2),
    x2: Math.max(seg.x1, seg.x2),
    y1: Math.min(seg.y1, seg.y2),
    y2: Math.max(seg.y1, seg.y2),
    horiz: seg.y1 === seg.y2,
  };
}

function compressPath(pts) {
  if (pts.length <= 2) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) continue;
    out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

export function routeNets(placedMap, nets, opts = {}) {
  const { foldRails = false } = opts;
  const boxes = [...placedMap.values()].map(p => ({
    id: p.id,
    x1: p.box.x - 14,
    y1: p.box.y - 14,
    x2: p.box.x + p.box.w + 14,
    y2: p.box.y + p.box.h + 14,
  }));

  // Reserve upright text-label boxes outside symbol bodies so wires never strike through R1 / D1 / values.
  const labelBoxes = [];
  for (const p of placedMap.values()) {
    const t = p.local?.type;
    const isLargeBox = ['ic', 'breadboard'].includes(t) && p.box.h >= 80 && p.box.w >= 100;
    if (isLargeBox) continue; // labels sit safely inside box
    if (['router', 'laptop', 'remote', 'relay'].includes(t)) {
      labelBoxes.push({ id: p.id, x1: p.box.x, y1: p.box.y - 26, x2: p.box.x + p.box.w, y2: p.box.y });
      labelBoxes.push({ id: p.id, x1: p.box.x, y1: p.box.y + p.box.h, x2: p.box.x + p.box.w, y2: p.box.y + p.box.h + 22 });
      continue;
    }
    const vertTwo = ['resistor', 'cap', 'diode', 'led', 'ldr', 'motor', 'buzzer'].includes(t) && (p.rot === 90 || p.rot === 270);
    if (vertTwo || ['supply', 'battery', 'npn', 'mosfet'].includes(t)) {
      labelBoxes.push({ id: p.id, x1: p.box.x + p.box.w + 4, y1: p.y - 20, x2: p.box.x + p.box.w + 68, y2: p.y + 20 });
    } else if (t === 'pot' && (p.rot === 90 || p.rot === 270)) {
      const wPin = p.pins.find(pin => pin.name === 'W');
      const wRight = (wPin?.dir?.[0] ?? 1) > 0;
      labelBoxes.push(wRight
        ? { id: p.id, x1: p.box.x - 68, y1: p.y - 20, x2: p.box.x - 4, y2: p.y + 20 }
        : { id: p.id, x1: p.box.x + p.box.w + 4, y1: p.y - 20, x2: p.box.x + p.box.w + 68, y2: p.y + 20 });
    } else if (t === 'pot') {
      labelBoxes.push({ id: p.id, x1: p.x - 30, y1: p.box.y + p.box.h + 2, x2: p.x + 30, y2: p.box.y + p.box.h + 32 });
    } else {
      // Horizontal discrete / 2-4 pin symbol: ref above, value below (keep clear of left/right pins).
      labelBoxes.push({ id: p.id, x1: p.x - 28, y1: p.box.y - 28, x2: p.x + 28, y2: p.box.y + 2 });
      labelBoxes.push({ id: p.id, x1: p.x - 32, y1: p.box.y + p.box.h - 2, x2: p.x + 32, y2: p.box.y + p.box.h + 24 });
    }
  }

  const pinLookup = new Map();
  const pinKeepoutOwner = new Map();
  for (const p of placedMap.values()) {
    for (const pin of p.pins) {
      pinLookup.set(pin.ref, pin);
      for (let ox = -STEP; ox <= STEP; ox += STEP) {
        for (let oy = -STEP; oy <= STEP; oy += STEP) {
          const pk = pointKey(pin.x + ox, pin.y + oy);
          let set = pinKeepoutOwner.get(pk);
          if (!set) { set = new Set(); pinKeepoutOwner.set(pk, set); }
          set.add(pin.ref);
        }
      }
    }
  }
  const hasForeignPinNear = (pk, netPinRefs) => {
    const owners = pinKeepoutOwner.get(pk);
    if (!owners) return false;
    for (const ref of owners) if (!netPinRefs.has(ref)) return true;
    return false;
  };

  const edgeOwner = new Map();
  const vertNet = new Map();
  const eKey = (x1, y1, x2, y2) => (x1 < x2 || (x1 === x2 && y1 < y2))
    ? `${x1},${y1}|${x2},${y2}`
    : `${x2},${y2}|${x1},${y1}`;

  const inBox = (x, y, pad = 0) => {
    for (const b of boxes) {
      if (x > b.x1 - pad && x < b.x2 + pad && y > b.y1 - pad && y < b.y2 + pad) return true;
    }
    return false;
  };
  const inLabelBox = (x, y) => {
    for (const b of labelBoxes) {
      if (x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2) return true;
    }
    return false;
  };

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b.x1);
    maxX = Math.max(maxX, b.x2);
    minY = Math.min(minY, b.y1);
    maxY = Math.max(maxY, b.y2);
  }
  if (!Number.isFinite(minX)) { minX = -200; maxX = 200; minY = -200; maxY = 200; }
  const margin = 140;
  const boundMinX = snap(minX - margin, STEP);
  const boundMaxX = snap(maxX + margin, STEP);
  const boundMinY = snap(minY - margin, STEP);
  const boundMaxY = snap(maxY + margin, STEP);

  function addEdge(x1, y1, x2, y2, netId) {
    const k = eKey(x1, y1, x2, y2);
    let s = edgeOwner.get(k);
    if (!s) { s = new Set(); edgeOwner.set(k, s); }
    s.add(netId);
    for (const pt of [[x1, y1], [x2, y2]]) {
      const pk = pointKey(pt[0], pt[1]);
      let ns = vertNet.get(pk);
      if (!ns) { ns = new Set(); vertNet.set(pk, ns); }
      ns.add(netId);
    }
  }

  function recordPolyline(pts, netId) {
    for (let i = 0; i < pts.length - 1; i++) {
      let [x, y] = pts[i];
      const [tx, ty] = pts[i + 1];
      const dx = Math.sign(tx - x) * STEP;
      const dy = Math.sign(ty - y) * STEP;
      if (dx === 0 && dy === 0) continue;
      if (dx !== 0 && dy !== 0) {
        recordPolyline([[x, y], [tx, y], [tx, ty]], netId);
        continue;
      }
      while (x !== tx || y !== ty) {
        const nx = x + dx, ny = y + dy;
        addEdge(x, y, nx, ny, netId);
        x = nx; y = ny;
      }
    }
  }

  function isForeignSegment(x1, y1, x2, y2, netId) {
    const owners = edgeOwner.get(eKey(x1, y1, x2, y2));
    if (!owners) return false;
    for (const o of owners) if (o !== netId) return true;
    return false;
  }

  function hasPerpendicularForeign(x, y, movingHoriz, netId) {
    const dirs = movingHoriz ? [[0, -STEP], [0, STEP]] : [[-STEP, 0], [STEP, 0]];
    for (const [dx, dy] of dirs) {
      if (isForeignSegment(x, y, x + dx, y + dy, netId)) return true;
    }
    return false;
  }

  function fallbackRoute(sx, sy, tx, ty, sDir) {
    if (sx === tx || sy === ty) return [[sx, sy], [tx, ty]];
    const clearY = Math.min(boundMinY + 20, Math.min(sy, ty) - 20);
    if (sDir[0] !== 0) {
      const midX = snap((sx + tx) / 2, STEP);
      if (!inBox(midX, sy) && !inBox(midX, ty)) return [[sx, sy], [midX, sy], [midX, ty], [tx, ty]];
      return [[sx, sy], [sx, clearY], [tx, clearY], [tx, ty]];
    }
    const midY = snap((sy + ty) / 2, STEP);
    if (!inBox(sx, midY) && !inBox(tx, midY)) return [[sx, sy], [sx, midY], [tx, midY], [tx, ty]];
    return [[sx, sy], [tx, sy], [tx, ty]];
  }

  function astar(startX, startY, targets, net, sDir, netPinRefs) {
    const netId = net.id;
    const targetSet = new Set(targets.map(([x, y]) => pointKey(x, y)));
    let lMinX = startX, lMaxX = startX, lMinY = startY, lMaxY = startY;
    for (const [tx, ty] of targets) {
      lMinX = Math.min(lMinX, tx); lMaxX = Math.max(lMaxX, tx);
      lMinY = Math.min(lMinY, ty); lMaxY = Math.max(lMaxY, ty);
    }
    const localPad = 240;
    const boxMinX = Math.max(boundMinX, snap(lMinX - localPad, STEP));
    const boxMaxX = Math.min(boundMaxX, snap(lMaxX + localPad, STEP));
    const boxMinY = Math.max(boundMinY, snap(lMinY - localPad, STEP));
    const boxMaxY = Math.min(boundMaxY, snap(lMaxY + localPad, STEP));
    const midY = (minY + maxY) / 2;

    const hFn = (x, y) => {
      let best = Infinity;
      for (const [tx, ty] of targets) {
        const d = Math.abs(tx - x) + Math.abs(ty - y);
        if (d < best) best = d;
      }
      return best / STEP;
    };

    const gScore = new Map();
    const came = new Map();
    const heap = new MinHeap();
    const dirs = [[STEP, 0, 0], [-STEP, 0, 1], [0, STEP, 2], [0, -STEP, 3]];

    const startState = `${startX},${startY},-1`;
    gScore.set(startState, 0);
    heap.push({ x: startX, y: startY, d: -1, g: 0, f: hFn(startX, startY), k: startState });

    let steps = 0;
    let bestEnd = null;
    while (heap.size && steps++ < MAX_ASTAR) {
      const cur = heap.pop();
      if (cur.g > (gScore.get(cur.k) ?? Infinity)) continue;
      if (targetSet.has(pointKey(cur.x, cur.y))) { bestEnd = cur; break; }
      for (const [dx, dy, di] of dirs) {
        const nx = cur.x + dx, ny = cur.y + dy;
        if (nx < boxMinX || nx > boxMaxX || ny < boxMinY || ny > boxMaxY) continue;
        if ((cur.d === 0 && di === 1) || (cur.d === 1 && di === 0) || (cur.d === 2 && di === 3) || (cur.d === 3 && di === 2)) continue;
        const nPk = pointKey(nx, ny);
        const isTarget = targetSet.has(nPk);
        if (isForeignSegment(cur.x, cur.y, nx, ny, netId)) continue;

        let cost = 1;
        if (cur.d !== -1 && cur.d !== di) cost += 5;
        if (!isTarget && inBox(nx, ny)) cost += 480;
        if (!isTarget && inLabelBox(nx, ny)) cost += 320;
        if (!isTarget && hasForeignPinNear(nPk, netPinRefs)) cost += 950;
        const owners = edgeOwner.get(eKey(cur.x, cur.y, nx, ny));
        if (owners?.has(netId)) cost = 0.25;
        const horiz = dy === 0;
        // Strongly avoid crossing signal wires with power/ground buses so rails go neatly around the outside.
        if (!isTarget && hasPerpendicularForeign(nx, ny, horiz, netId)) {
          cost += net.kind === 'sig' ? 35 : 140;
        }
        if (!isTarget && !owners?.has(netId)) {
          const vn = vertNet.get(nPk);
          if (vn && !vn.has(netId) && !hasPerpendicularForeign(nx, ny, horiz, netId)) cost += 45;
        }
        // Subtle drafting preference: supply rails bias upward, ground returns bias downward.
        if (horiz && !owners?.has(netId)) {
          if (net.kind === 'pwr' && ny > midY) cost += 0.35;
          if (net.kind === 'gnd' && ny < midY) cost += 0.35;
        }

        const nk = `${nx},${ny},${di}`;
        const ng = cur.g + cost;
        if (ng < (gScore.get(nk) ?? Infinity)) {
          gScore.set(nk, ng);
          came.set(nk, cur.k);
          heap.push({ x: nx, y: ny, d: di, g: ng, f: ng + hFn(nx, ny), k: nk });
        }
      }
    }

    if (!bestEnd) return fallbackRoute(startX, startY, targets[0][0], targets[0][1], sDir);
    const pts = [];
    let k = bestEnd.k;
    while (k) {
      const [xs, ys] = k.split(',');
      pts.push([Number(xs), Number(ys)]);
      k = came.get(k);
    }
    pts.reverse();
    return compressPath(pts);
  }

  // Signal nets first so they take crisp inner channels; power buses next, ground buses last.
  const ordered = [...nets].sort((a, b) => {
    const rank = n => (n.kind === 'sig' ? 0 : n.kind === 'pwr' ? 1 : 2);
    return rank(a) - rank(b) || a.pins.length - b.pins.length || a.id.localeCompare(b.id);
  });

  // Reserve space for folded rail symbols so signal wires route around +3.3V/+5V/GND flags.
  for (const net of ordered) {
    if (net.kind !== 'pwr' && net.kind !== 'gnd') continue;
    const resolved = net.pins.map(ref => pinLookup.get(ref)).filter(Boolean);
    const willFold = net.folded || (foldRails && resolved.length >= 2) || resolved.length < 2;
    if (!willFold) continue;
    for (const pin of resolved) {
      const fb = flagBox(pin.x, pin.y, pin.dir, net.kind, net.label, 0);
      labelBoxes.push({ id: pin.ref, x1: fb.x1 - 2, y1: fb.y1 - 2, x2: fb.x2 + 2, y2: fb.y2 + 2 });
    }
  }

  const routedNets = new Map();
  const stubPoint = pin => [snap(pin.x + pin.dir[0] * STUB, STEP), snap(pin.y + pin.dir[1] * STUB, STEP)];

  for (const net of ordered) {
    const resolvedPins = net.pins.map(ref => pinLookup.get(ref)).filter(Boolean);
    const shouldFold = net.folded || (foldRails && (net.kind === 'gnd' || net.kind === 'pwr') && resolvedPins.length >= 2);
    if (shouldFold || resolvedPins.length < 2) {
      routedNets.set(net.id, { ...net, folded: shouldFold, segments: [], junctions: [], crossings: [], flagAnchors: [], tagAnchor: null, _resolvedPins: resolvedPins });
      continue;
    }

    const netPinRefs = new Set(resolvedPins.map(p => p.ref));
    const netNodes = new Set();
    const netNodeCoords = [];

    const first = resolvedPins[0];
    const firstStub = stubPoint(first);
    recordPolyline([[first.x, first.y], firstStub], net.id);
    netNodes.add(pointKey(firstStub[0], firstStub[1]));
    netNodeCoords.push(firstStub);

    // Prim-order chaining for minimal total Manhattan length and clean trunks.
    const remaining = resolvedPins.slice(1);
    while (remaining.length) {
      let bestIdx = 0, bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const sp = stubPoint(remaining[i]);
        for (const [nx, ny] of netNodeCoords) {
          const d = Math.abs(sp[0] - nx) + Math.abs(sp[1] - ny);
          if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
      }
      const pin = remaining.splice(bestIdx, 1)[0];
      const sp = stubPoint(pin);
      const targets = [...netNodeCoords]
        .sort((a, b) => (Math.abs(a[0] - sp[0]) + Math.abs(a[1] - sp[1])) - (Math.abs(b[0] - sp[0]) + Math.abs(b[1] - sp[1])))
        .slice(0, 6);
      const path = astar(sp[0], sp[1], targets, net, pin.dir, netPinRefs);
      const full = compressPath([[pin.x, pin.y], sp, ...path]);
      recordPolyline(full, net.id);
      for (let i = 0; i < full.length - 1; i++) {
        let [x, y] = full[i];
        const [tx, ty] = full[i + 1];
        const dx = Math.sign(tx - x) * STEP;
        const dy = Math.sign(ty - y) * STEP;
        if (dx === 0 && dy === 0) continue;
        while (x !== tx || y !== ty) {
          const k = pointKey(x, y);
          if (!netNodes.has(k) && !inBox(x, y)) { netNodes.add(k); netNodeCoords.push([x, y]); }
          x += dx; y += dy;
        }
        const tk = pointKey(tx, ty);
        if (!netNodes.has(tk) && !inBox(tx, ty)) { netNodes.add(tk); netNodeCoords.push([tx, ty]); }
      }
    }

    // Prune dead-end stub whiskers (degree-1 vertices that are not real pin terminals).
    const pinCoordKeys = new Set(resolvedPins.map(p => pointKey(p.x, p.y)));
    const adjLocal = new Map();
    for (const [k, owners] of edgeOwner.entries()) {
      if (!owners.has(net.id)) continue;
      const [p1, p2] = k.split('|');
      if (!adjLocal.has(p1)) adjLocal.set(p1, new Set());
      if (!adjLocal.has(p2)) adjLocal.set(p2, new Set());
      adjLocal.get(p1).add(p2);
      adjLocal.get(p2).add(p1);
    }
    const queue = [];
    for (const [v, nbrs] of adjLocal.entries()) {
      if (nbrs.size === 1 && !pinCoordKeys.has(v)) queue.push(v);
    }
    while (queue.length) {
      const v = queue.pop();
      const nbrs = adjLocal.get(v);
      if (!nbrs || nbrs.size !== 1 || pinCoordKeys.has(v)) continue;
      const [u] = nbrs;
      nbrs.delete(u);
      adjLocal.get(u)?.delete(v);
      const [vx, vy] = v.split(',').map(Number);
      const [ux, uy] = u.split(',').map(Number);
      const ek = eKey(vx, vy, ux, uy);
      const set = edgeOwner.get(ek);
      if (set) {
        set.delete(net.id);
        if (!set.size) edgeOwner.delete(ek);
      }
      if (adjLocal.get(u)?.size === 1 && !pinCoordKeys.has(u)) queue.push(u);
    }

    const horizByY = new Map();
    const vertByX = new Map();
    for (const [k, owners] of edgeOwner.entries()) {
      if (!owners.has(net.id)) continue;
      const [p1, p2] = k.split('|');
      const [x1, y1] = p1.split(',').map(Number);
      const [x2, y2] = p2.split(',').map(Number);
      if (y1 === y2) {
        if (!horizByY.has(y1)) horizByY.set(y1, []);
        horizByY.get(y1).push([Math.min(x1, x2), Math.max(x1, x2)]);
      } else {
        if (!vertByX.has(x1)) vertByX.set(x1, []);
        vertByX.get(x1).push([Math.min(y1, y2), Math.max(y1, y2)]);
      }
    }
    const segments = [];
    const mergeIntervals = (list, horiz, fixed) => {
      list.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [s, e] of list) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
      }
      for (const [s, e] of merged) {
        segments.push(horiz ? { x1: s, y1: fixed, x2: e, y2: fixed } : { x1: fixed, y1: s, x2: fixed, y2: e });
      }
    };
    for (const [y, list] of horizByY) mergeIntervals(list, true, y);
    for (const [x, list] of vertByX) mergeIntervals(list, false, x);

    const deg = new Map();
    const bump = (x, y) => { const k = pointKey(x, y); deg.set(k, (deg.get(k) || 0) + 1); };
    for (const [k, owners] of edgeOwner.entries()) {
      if (!owners.has(net.id)) continue;
      const [p1, p2] = k.split('|');
      const [x1, y1] = p1.split(',').map(Number);
      const [x2, y2] = p2.split(',').map(Number);
      bump(x1, y1);
      bump(x2, y2);
    }
    const junctions = [];
    for (const [k, d] of deg.entries()) {
      if (d >= 3) {
        const [x, y] = k.split(',').map(Number);
        junctions.push({ x, y, netId: net.id, degree: d });
      }
    }
    routedNets.set(net.id, { ...net, folded: false, segments, junctions, crossings: [], flagAnchors: [], tagAnchor: null, _resolvedPins: resolvedPins });
  }

  // Place rail flags & net tags collision-free against boxes, pins, wires, and other flags.
  const placedFlagBoxes = [];
  const allSegments = [...routedNets.values()].flatMap(n => n.segments.map(sg => ({ ...sg, netId: n.id })));
  const flagClear = (fb, ownNetId, allowPins) => {
    for (const b of boxes) if (rectsOverlap(fb, b, 2)) return false;
    for (const lb of labelBoxes) if (rectsOverlap(fb, lb, 2)) return false;
    for (const prev of placedFlagBoxes) if (rectsOverlap(fb, prev, 4)) return false;
    for (const sg of allSegments) {
      if (sg.netId === ownNetId) continue;
      if (segmentHitsRect(sg, fb)) return false;
    }
    for (const pin of pinLookup.values()) {
      if (allowPins && allowPins.has(pin.ref)) continue;
      if (pin.x >= fb.x1 - 4 && pin.x <= fb.x2 + 4 && pin.y >= fb.y1 - 4 && pin.y <= fb.y2 + 4) return false;
    }
    return true;
  };

  for (const net of ordered) {
    const rn = routedNets.get(net.id);
    const resolvedPins = rn._resolvedPins || [];
    const pinRefs = new Set(resolvedPins.map(p => p.ref));
    if (!resolvedPins.length) continue;

    if (rn.folded || resolvedPins.length < 2) {
      if (rn.kind === 'gnd' || rn.kind === 'pwr' || rn.folded || rn.customLabel) {
        const flagHeadBox = (px, py, dir, kind, label, reach) => {
          const [dx, dy] = dir || (kind === 'pwr' ? [0, -1] : [0, 1]);
          const r = reach || (Math.abs(dx) > Math.abs(dy) ? 18 : 12);
          const tx = px + dx * r;
          const ty = py + dy * r;
          const txt = String(label || (kind === 'pwr' ? 'VCC' : 'GND'));
          const tw = Math.max(24, txt.length * 6.8 + 8);
          if (kind === 'pwr') {
            if (Math.abs(dx) > Math.abs(dy)) return { x1: tx - tw / 2, y1: ty - 24, x2: tx + tw / 2, y2: ty + 2 };
            return dy > 0 ? { x1: tx - tw / 2, y1: ty - 2, x2: tx + tw / 2, y2: ty + 18 } : { x1: tx - tw / 2, y1: ty - 18, x2: tx + tw / 2, y2: ty + 2 };
          }
          if (kind === 'gnd') {
            const extra = txt !== '' ? 16 : 0;
            if (Math.abs(dx) > Math.abs(dy)) return { x1: tx - Math.max(10, tw / 2), y1: ty, x2: tx + Math.max(10, tw / 2), y2: ty + 18 + extra };
            return dy < 0 ? { x1: tx - Math.max(10, tw / 2), y1: ty - 10 - extra, x2: tx + Math.max(10, tw / 2), y2: ty + 2 } : { x1: tx - Math.max(10, tw / 2), y1: ty - 2, x2: tx + Math.max(10, tw / 2), y2: ty + 10 + extra };
          }
          return flagBox(px, py, dir, kind, label, reach);
        };
        for (const pin of resolvedPins) {
          const candDirs = rn.kind === 'pwr'
            ? [pin.dir, [0, -1], [-1, 0], [1, 0], [0, 1]]
            : rn.kind === 'gnd'
              ? [pin.dir, [0, 1], [-1, 0], [1, 0], [0, -1]]
              : [pin.dir, [1, 0], [-1, 0]];
          let chosen = { ref: pin.ref, x: pin.x, y: pin.y, dir: pin.dir, reach: 0 };
          let found = false;
          for (const reach of [0, 22, 34, 52]) {
            for (const dir of candDirs) {
              const fb = flagBox(pin.x, pin.y, dir, rn.kind, rn.label, reach);
              if (flagClear(fb, net.id, pinRefs)) {
                chosen = { ref: pin.ref, x: pin.x, y: pin.y, dir, reach };
                placedFlagBoxes.push(fb);
                found = true;
                break;
              }
            }
            if (found) break;
          }
          // Fallback: if every path crosses a perpendicular signal wire, keep the flag head & text completely clear.
          if (!found) {
            for (const reach of [24, 38, 56, 74]) {
              for (const dir of candDirs) {
                const hb = flagHeadBox(pin.x, pin.y, dir, rn.kind, rn.label, reach);
                if (flagClear(hb, net.id, pinRefs)) {
                  chosen = { ref: pin.ref, x: pin.x, y: pin.y, dir, reach };
                  placedFlagBoxes.push(hb);
                  found = true;
                  break;
                }
              }
              if (found) break;
            }
          }
          if (!found) placedFlagBoxes.push(flagHeadBox(pin.x, pin.y, chosen.dir, rn.kind, rn.label, chosen.reach));
          rn.flagAnchors.push(chosen);
        }
      }
      continue;
    }

    if (rn.kind === 'gnd' || rn.kind === 'pwr') {
      const wantDown = rn.kind === 'gnd';
      const dy = wantDown ? 1 : -1;
      const hasEdgeDir = (vx, vy, dx, dyy) => !!edgeOwner.get(eKey(vx, vy, vx + dx * STEP, vy + dyy * STEP))?.has(net.id);
      const hSegs = rn.segments
        .filter(sg => sg.y1 === sg.y2 && Math.abs(sg.x2 - sg.x1) >= 2 * STEP)
        .sort((a, b) => (wantDown ? b.y1 - a.y1 : a.y1 - b.y1) || (Math.abs(b.x2 - b.x1) - Math.abs(a.x2 - a.x1)));

      let placed = null;
      for (const sg of hSegs) {
        const xs = [snap((sg.x1 + sg.x2) / 2, STEP), snap(sg.x1 + 20, STEP), snap(sg.x2 - 20, STEP), snap(sg.x1 + (sg.x2 - sg.x1) * 0.25, STEP), snap(sg.x1 + (sg.x2 - sg.x1) * 0.75, STEP)];
        for (const mx of xs) {
          if (mx < sg.x1 || mx > sg.x2) continue;
          if (hasEdgeDir(mx, sg.y1, 0, dy)) continue;
          for (const reach of [0, 22, 34, 48]) {
            const fb = flagBox(mx, sg.y1, [0, dy], rn.kind, rn.label, reach);
            if (flagClear(fb, net.id, pinRefs)) {
              placed = { ref: rn.anchorRef, x: mx, y: sg.y1, dir: [0, dy], reach, onWire: true };
              placedFlagBoxes.push(fb);
              break;
            }
          }
          if (placed) break;
        }
        if (placed) break;
      }
      if (!placed) {
        const sorted = [...resolvedPins].sort((a, b) => wantDown ? b.y - a.y : a.y - b.y);
        for (const p of sorted) {
          for (const dir of [[0, dy], p.dir, [1, 0], [-1, 0]]) {
            if (hasEdgeDir(p.x, p.y, dir[0], dir[1])) continue;
            const fb = flagBox(p.x, p.y, dir, rn.kind, rn.label, 0);
            if (flagClear(fb, rn.id, pinRefs)) {
              placed = { ref: p.ref, x: p.x, y: p.y, dir, reach: 0, onWire: true };
              placedFlagBoxes.push(fb);
              break;
            }
          }
          if (placed) break;
        }
      }
      if (!placed && hSegs.length) {
        // Last resort: place a clean right-angle drop or clear horizontal stem off the lowest/highest bus segment.
        const sg = hSegs[0];
        const mx = snap((sg.x1 + sg.x2) / 2, STEP);
        placed = { ref: rn.anchorRef, x: mx, y: sg.y1, dir: [0, dy], reach: 28, onWire: true };
        placedFlagBoxes.push(flagBox(mx, sg.y1, [0, dy], rn.kind, rn.label, 28));
      }
      if (!placed && resolvedPins[0]) {
        const p = [...resolvedPins].sort((a, b) => wantDown ? b.y - a.y : a.y - b.y)[0];
        placed = { ref: p.ref, x: p.x, y: p.y, dir: [0, dy], reach: 0, onWire: true };
        placedFlagBoxes.push(flagBox(p.x, p.y, placed.dir, rn.kind, rn.label, 0));
      }
      if (placed) rn.flagAnchors.push(placed);
    }

    // Compact net tag along longest clear horizontal segment for labeled or multi-pin signal nets.
    if (rn.segments.length && (rn.customLabel || (rn.kind === 'sig' && rn.pins.length >= 2))) {
      const hSegs = [...rn.segments]
        .filter(sg => sg.y1 === sg.y2 && Math.abs(sg.x2 - sg.x1) >= 40)
        .sort((a, b) => Math.abs(b.x2 - b.x1) - Math.abs(a.x2 - a.x1));
      const tw = Math.max(24, rn.label.length * 6.4 + 10);
      for (const sg of hSegs) {
        const mx = (sg.x1 + sg.x2) / 2;
        for (const oy of [-10, 12]) {
          const my = sg.y1 + oy;
          const tb = { x1: mx - tw / 2, y1: my - 8, x2: mx + tw / 2, y2: my + 6 };
          if (flagClear(tb, net.id, null)) {
            rn.tagAnchor = { x: mx, y: my };
            placedFlagBoxes.push(tb);
            break;
          }
        }
        if (rn.tagAnchor) break;
      }
    }
  }

  for (const rn of routedNets.values()) delete rn._resolvedPins;

  // Crossings strictly between DISTINCT nets.
  const netList = nets.map(n => routedNets.get(n.id));
  const allCrossings = [];
  const seenCross = new Set();
  for (let i = 0; i < netList.length; i++) {
    const na = netList[i];
    for (let j = i + 1; j < netList.length; j++) {
      const nb = netList[j];
      for (const sa of na.segments) {
        const ba = segmentBounds(sa);
        for (const sb of nb.segments) {
          const bb = segmentBounds(sb);
          if (ba.horiz === bb.horiz) continue;
          const h = ba.horiz ? ba : bb;
          const v = ba.horiz ? bb : ba;
          if (v.x1 > h.x1 && v.x1 < h.x2 && h.y1 > v.y1 && h.y1 < v.y2) {
            const ck = `${v.x1},${h.y1}|${na.id}|${nb.id}`;
            if (seenCross.has(ck)) continue;
            seenCross.add(ck);
            const cross = { x: v.x1, y: h.y1, horizNetId: ba.horiz ? na.id : nb.id, vertNetId: ba.horiz ? nb.id : na.id };
            allCrossings.push(cross);
            (ba.horiz ? na : nb).crossings.push({ x: cross.x, y: cross.y });
          }
        }
      }
    }
  }

  const allJunctions = netList.flatMap(n => n.junctions);
  return { nets: netList, junctions: allJunctions, crossings: allCrossings };
}

// Compute outer vertical/horizontal visual extent of a symbol including pins & label allowance.
function symbolExtent(spec, catalogEntry, rot, holes) {
  const p = placeSymbol(spec, catalogEntry, 0, 0, rot, holes);
  let minX = p.box.x, maxX = p.box.x + p.box.w, minY = p.box.y, maxY = p.box.y + p.box.h;
  let hasTopPin = false, hasBotPin = false;
  for (const pin of p.pins) {
    minX = Math.min(minX, pin.x);
    maxX = Math.max(maxX, pin.x);
    minY = Math.min(minY, pin.y);
    maxY = Math.max(maxY, pin.y);
    if (pin.dir[1] < 0) hasTopPin = true;
    if (pin.dir[1] > 0) hasBotPin = true;
  }
  // Reserve room for rail flags and ref/value text so stacked neighbors never overlap.
  const topPad = hasTopPin ? 26 : 18;
  const botPad = hasBotPin ? 30 : 20;
  return {
    rot,
    placed: p,
    minX: minX - 16,
    maxX: maxX + 16,
    minY: minY - topPad,
    maxY: maxY + botPad,
    w: (maxX - minX) + 32,
    h: (maxY - minY) + topPad + botPad,
  };
}

// Deterministic connectivity-grouped layout with left/right signal flow & candidate scoring.
export function computeAutoLayout(scene, catalog, activeBoardHolesById = new Map(), wires = [], opts = {}) {
  const parts = scene.parts || [];
  const placements = new Map();
  if (!parts.length) return placements;

  const byId = new Map(parts.map(p => [p.id, p]));
  const linkEdges = [...(wires || []), ...(opts?.plugs || [])];
  const realWires = linkEdges.filter(w => w && !isLooseRef(w.a) && !isLooseRef(w.b) && byId.has(splitRef(w.a)[0]) && byId.has(splitRef(w.b)[0]));

  // Adjacency lists
  const allAdj = new Map(parts.map(p => [p.id, []]));
  const sigAdj = new Map(parts.map(p => [p.id, []]));
  const pwrAdj = new Map(parts.map(p => [p.id, []]));
  const partPinRoles = new Map(parts.map(p => [p.id, { pwr: false, gnd: false, sig: false }]));
  for (const w of realWires) {
    const [aId, aPin] = splitRef(w.a);
    const [bId, bPin] = splitRef(w.b);
    if (aId === bId) continue;
    const ra = pinRole(aPin), rb = pinRole(bPin);
    const isRail = ra !== 'sig' || rb !== 'sig';
    allAdj.get(aId).push({ peer: bId, myPin: aPin, peerPin: bPin, isRail });
    allAdj.get(bId).push({ peer: aId, myPin: bPin, peerPin: aPin, isRail });
    if (isRail) {
      pwrAdj.get(aId).push({ peer: bId, myPin: aPin, peerPin: bPin });
      pwrAdj.get(bId).push({ peer: aId, myPin: bPin, peerPin: aPin });
    } else {
      sigAdj.get(aId).push({ peer: bId, myPin: aPin, peerPin: bPin });
      sigAdj.get(bId).push({ peer: aId, myPin: bPin, peerPin: aPin });
    }
    partPinRoles.get(aId)[ra] = true;
    partPinRoles.get(bId)[rb] = true;
  }

  // Decide crisp textbook rotations BEFORE measuring extents.
  const rotOf = new Map();
  const basePlaced = new Map(parts.map(spec => [
    spec.id,
    placeSymbol(spec, catalog[spec.kind], 0, 0, 0, activeBoardHolesById.get(spec.id) || []),
  ]));
  const pinSideOn = (id, pinName) => basePlaced.get(id)?.pins.find(p => p.name === pinName)?.side || '';
  for (const spec of parts) {
    if (spec.kind === 'pot') {
      const wLink = (sigAdj.get(spec.id) || []).find(e => e.myPin === 'W');
      const peerSide = wLink ? pinSideOn(wLink.peer, wLink.peerPin) : '';
      // Vertical divider: 2 UP (V+), 1 DOWN (GND), W RIGHT into MCU left bank!
      if (peerSide === 'left' || (partPinRoles.get(spec.id).pwr && partPinRoles.get(spec.id).gnd)) {
        rotOf.set(spec.id, 90);
      } else rotOf.set(spec.id, 0);
    } else if (TWO_PIN_PASSIVES.has(spec.kind)) {
      const links = allAdj.get(spec.id) || [];
      const hasPwr = partPinRoles.get(spec.id).pwr || links.some(e => pinRole(e.peerPin) === 'pwr');
      const hasGnd = partPinRoles.get(spec.id).gnd || links.some(e => pinRole(e.peerPin) === 'gnd');
      const hasSig = links.some(e => !e.isRail);
      // Shunt capacitor/resistor across supply rail & ground stands vertically (+ up, - down).
      if (hasPwr && hasGnd && !hasSig) rotOf.set(spec.id, 90);
      else rotOf.set(spec.id, 0);
    } else {
      rotOf.set(spec.id, 0);
    }
  }

  const extOf = new Map(parts.map(spec => [
    spec.id,
    symbolExtent(spec, catalog[spec.kind], rotOf.get(spec.id) || 0, activeBoardHolesById.get(spec.id) || []),
  ]));

  // Step 1: connected components using ALL wires, keeping pinless devices separate.
  const pinless = parts.filter(p => PINLESS_KINDS.has(p.kind)).sort((a, b) => a.id.localeCompare(b.id));
  const wiredParts = parts.filter(p => !PINLESS_KINDS.has(p.kind));
  const seen = new Set();
  const components = [];
  for (const spec of [...wiredParts].sort((a, b) => a.id.localeCompare(b.id))) {
    if (seen.has(spec.id)) continue;
    const comp = [];
    const stack = [spec.id];
    seen.add(spec.id);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const e of allAdj.get(cur) || []) {
        if (!PINLESS_KINDS.has(byId.get(e.peer)?.kind) && !seen.has(e.peer)) {
          seen.add(e.peer);
          stack.push(e.peer);
        }
      }
    }
    components.push(comp);
  }

  // Step 2: if a component contains >= 2 MCUs joined only by rails/ground, split into functional sub-groups per MCU.
  const rawGroups = [];
  for (const comp of components) {
    const mcus = comp.filter(id => MCU_KINDS.has(byId.get(id)?.kind)).sort((a, b) => a.localeCompare(b));
    if (mcus.length <= 1) {
      rawGroups.push({ ids: comp, anchor: mcus[0] || null });
      continue;
    }
    // Assign each non-MCU part to the MCU it has the strongest signal path to; fallback to rail links.
    const owner = new Map(mcus.map(id => [id, id]));
    const queue = [...mcus];
    while (queue.length) {
      const cur = queue.shift();
      for (const e of sigAdj.get(cur) || []) {
        if (comp.includes(e.peer) && !owner.has(e.peer)) {
          owner.set(e.peer, owner.get(cur));
          queue.push(e.peer);
        }
      }
    }
    for (const id of comp) {
      if (owner.has(id)) continue;
      const railMcu = (pwrAdj.get(id) || []).map(e => owner.get(e.peer)).find(Boolean);
      owner.set(id, railMcu || mcus[0]);
    }
    // Second pass for remaining sources attached via power rail to peripherals already owned.
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of comp) {
        if (owner.has(id)) continue;
        const n = (allAdj.get(id) || []).map(e => owner.get(e.peer)).find(Boolean);
        if (n) { owner.set(id, n); changed = true; }
      }
    }
    for (const mcuId of mcus) {
      rawGroups.push({ ids: comp.filter(id => owner.get(id) === mcuId), anchor: mcuId });
    }
  }

  // Build local layout box for each group (with coordinates relative to group origin 0,0).
  function layoutGroup(grp) {
    const local = new Map();
    const idSet = new Set(grp.ids);
    if (grp.ids.length === 1) {
      const id = grp.ids[0];
      const e = extOf.get(id);
      const ox = -snap(e.minX);
      const oy = -snap(e.minY);
      local.set(id, { x: ox, y: oy, rot: e.rot });
      return { local, minX: 0, maxX: e.maxX + ox, minY: 0, maxY: e.maxY + oy, w: e.w, h: e.h, ids: grp.ids };
    }

    const pickAnchor = () => {
      if (grp.anchor) return grp.anchor;
      const sorted = [...grp.ids].sort((a, b) => {
        const ka = byId.get(a).kind, kb = byId.get(b).kind;
        const ra = MCU_KINDS.has(ka) ? 0 : SOURCE_KINDS.has(ka) ? 1 : (ka === 'shift' || ka === 'l298n' || ka === 'pca9685' || ka === 'breadboard') ? 2 : 3;
        const rb = MCU_KINDS.has(kb) ? 0 : SOURCE_KINDS.has(kb) ? 1 : (kb === 'shift' || kb === 'l298n' || kb === 'pca9685' || kb === 'breadboard') ? 2 : 3;
        return ra - rb || (allAdj.get(b).length - allAdj.get(a).length) || a.localeCompare(b);
      });
      return sorted[0];
    };

    const anchorId = pickAnchor();
    const anchorExt = extOf.get(anchorId);
    const slotOf = new Map([[anchorId, 0]]);
    const hintY = new Map([[anchorId, 0]]);
    const queue = [anchorId];

    // BFS along signal edges first so chains flow straight left (-1,-2...) or right (+1,+2...).
    while (queue.length) {
      const cur = queue.shift();
      const curSlot = slotOf.get(cur);
      const curPlaced = extOf.get(cur).placed;
      for (const e of (sigAdj.get(cur) || []).filter(x => idSet.has(x.peer))) {
        if (slotOf.has(e.peer)) continue;
        const pin = curPlaced.pins.find(p => p.name === e.myPin);
        let dir = 1;
        if (curSlot < 0) dir = -1;
        else if (curSlot > 0) dir = 1;
        else if (pin?.side === 'left') dir = -1;
        else if (pin?.side === 'right') dir = 1;
        else if (SOURCE_KINDS.has(byId.get(cur).kind)) dir = 1;
        slotOf.set(e.peer, curSlot + dir);
        hintY.set(e.peer, (hintY.get(cur) || 0) + (pin ? pin.y : 0));
        queue.push(e.peer);
      }
    }

    // Place remaining parts (pure power sources, decoupling caps, rail-only loads) next to who they feed.
    for (const id of grp.ids.sort((a, b) => a.localeCompare(b))) {
      if (slotOf.has(id)) continue;
      const peers = (allAdj.get(id) || []).filter(e => idSet.has(e.peer) && slotOf.has(e.peer));
      if (SOURCE_KINDS.has(byId.get(id).kind)) {
        // Place supply next to the peripherals drawing its '+' rail (not opposite side of an unrelated MCU).
        const pwrSlots = peers.filter(e => pinRole(e.myPin) === 'pwr' && slotOf.get(e.peer) !== 0).map(e => slotOf.get(e.peer));
        if (pwrSlots.length) {
          const avg = pwrSlots.reduce((s, v) => s + v, 0) / pwrSlots.length;
          slotOf.set(id, avg >= 0 ? Math.max(...pwrSlots) + 1 : Math.min(...pwrSlots) - 1);
        } else slotOf.set(id, -1);
      } else if (peers.length) {
        const best = peers[0];
        const s = slotOf.get(best.peer);
        slotOf.set(id, s >= 0 ? s + 1 : s - 1);
        hintY.set(id, hintY.get(best.peer) || 0);
      } else {
        slotOf.set(id, 1);
      }
    }

    // Build ordered slot columns, wrapping tall columns (> 5 items) into compact sub-columns.
    const rawCols = new Map();
    for (const [id, slot] of slotOf.entries()) {
      if (!rawCols.has(slot)) rawCols.set(slot, []);
      rawCols.get(slot).push(id);
    }
    const maxPerCol = 5;
    const expandedCols = [];
    for (const slot of [...rawCols.keys()].sort((a, b) => a - b)) {
      const items = rawCols.get(slot).sort((a, b) => (hintY.get(a) ?? 0) - (hintY.get(b) ?? 0) || a.localeCompare(b));
      if (items.length <= maxPerCol || slot === 0) {
        expandedCols.push({ slot, items });
      } else {
        const num = Math.ceil(items.length / maxPerCol);
        const per = Math.ceil(items.length / num);
        for (let i = 0; i < num; i++) expandedCols.push({ slot, sub: i, items: items.slice(i * per, (i + 1) * per) });
      }
    }

    // Compute X positions outward from slot 0 (anchor at x=0, y=0).
    const colX = new Map();
    const anchorIdx = expandedCols.findIndex(c => c.slot === 0);
    colX.set(anchorIdx, 0);
    const chGap = itemsCount => itemsCount >= 3 ? 80 : 60;

    let rightEdge = anchorExt.maxX;
    for (let i = anchorIdx + 1; i < expandedCols.length; i++) {
      const items = expandedCols[i].items;
      const halfW = Math.max(...items.map(id => Math.abs(extOf.get(id).minX)));
      const gap = chGap(items.length);
      const cx = snap(rightEdge + gap + halfW);
      colX.set(i, cx);
      rightEdge = cx + Math.max(...items.map(id => extOf.get(id).maxX));
    }
    let leftEdge = anchorExt.minX;
    for (let i = anchorIdx - 1; i >= 0; i--) {
      const items = expandedCols[i].items;
      const halfW = Math.max(...items.map(id => extOf.get(id).maxX));
      const gap = chGap(items.length);
      const cx = snap(leftEdge - gap - halfW);
      colX.set(i, cx);
      leftEdge = cx + Math.min(...items.map(id => extOf.get(id).minX));
    }

    // Compute Y positions aligned to average target pin Y so wires stay horizontal!
    const colGapY = 28;
    for (let i = 0; i < expandedCols.length; i++) {
      const { items } = expandedCols[i];
      const cx = colX.get(i);
      if (i === anchorIdx) {
        local.set(anchorId, { x: 0, y: 0, rot: anchorExt.rot });
        continue;
      }
      const totalH = items.reduce((s, id) => s + extOf.get(id).h, 0) + colGapY * Math.max(0, items.length - 1);
      const avgTargetY = items.reduce((s, id) => s + (hintY.get(id) ?? 0), 0) / items.length;
      let curY = snap(avgTargetY - totalH / 2);
      for (const id of items) {
        const e = extOf.get(id);
        const cy = snap(curY - e.minY);
        local.set(id, { x: cx, y: cy, rot: e.rot });
        curY += e.h + colGapY;
      }
    }

    // Compute tight group bounds.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [id, pos] of local.entries()) {
      const e = extOf.get(id);
      minX = Math.min(minX, pos.x + e.minX);
      maxX = Math.max(maxX, pos.x + e.maxX);
      minY = Math.min(minY, pos.y + e.minY);
      maxY = Math.max(maxY, pos.y + e.maxY);
    }
    // Shift group origin so its top-left bounding corner sits at (0, 0).
    const ox = -snap(minX);
    const oy = -snap(minY);
    for (const pos of local.values()) { pos.x = snap(pos.x + ox); pos.y = snap(pos.y + oy); }
    return { local, minX: 0, maxX: maxX + ox, minY: 0, maxY: maxY + oy, w: maxX - minX, h: maxY - minY, ids: grp.ids };
  }

  const laidGroups = rawGroups
    .map(layoutGroup)
    .sort((a, b) => b.ids.length - a.ids.length || (a.ids[0] || '').localeCompare(b.ids[0] || ''));

  // Pack pinless network/IR devices neatly in a compact companion block.
  if (pinless.length) {
    const local = new Map();
    const gap = 28;
    const cols = pinless.length <= 2 ? 1 : 2;
    let cx = 0, cy = 0, colW = 0, maxW = 0, maxH = 0;
    pinless.forEach((spec, idx) => {
      const e = extOf.get(spec.id);
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const px = snap(col === 0 ? -e.minX : maxW + gap - e.minX);
      const py = snap(row === 0 ? -e.minY : cy + gap - e.minY);
      local.set(spec.id, { x: px, y: py, rot: e.rot });
      colW = Math.max(colW, e.w);
      if (col === 0) maxW = Math.max(maxW, px + e.maxX);
      if (col === cols - 1 || idx === pinless.length - 1) cy = Math.max(cy, py + e.maxY);
      cx = Math.max(cx, px + e.maxX);
      maxH = Math.max(maxH, py + e.maxY);
    });
    laidGroups.push({ local, minX: 0, maxX: cx, minY: 0, maxY: maxH, w: cx, h: maxH, ids: pinless.map(p => p.id), pinless: true });
  }

  // Score candidate row-packings of groups to maximize legible Fit zoom on a 1366x768 canvas (~1212x526 usable).
  const gGapX = 80;
  const gGapY = 56;
  const targetStageW = 1212;
  const targetStageH = 526;
  const packCandidate = numCols => {
    const out = new Map();
    const rows = [];
    for (let i = 0; i < laidGroups.length; i += numCols) rows.push(laidGroups.slice(i, i + numCols));
    let curY = 80;
    let maxW = 0;
    for (const row of rows) {
      const rowH = Math.max(...row.map(g => g.h));
      let curX = 80;
      for (const g of row) {
        const oy = snap(curY + (rowH - g.h) / 2);
        for (const [id, pos] of g.local.entries()) {
          out.set(id, { x: snap(curX + pos.x), y: snap(oy + pos.y), rot: pos.rot });
        }
        curX += g.w + gGapX;
      }
      maxW = Math.max(maxW, curX - gGapX);
      curY += rowH + gGapY;
    }
    const totalW = Math.max(1, maxW - 80);
    const totalH = Math.max(1, curY - gGapY - 80);
    const fitZ = Math.min(targetStageW / totalW, targetStageH / totalH);
    // Estimate wire Manhattan length (cross-group wires penalized cleanly).
    let wireLen = 0;
    for (const w of realWires) {
      const a = out.get(splitRef(w.a)[0]);
      const b = out.get(splitRef(w.b)[0]);
      if (a && b) wireLen += (Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) * 0.0002;
    }
    // Lower score = higher fitZoom (larger pin font!) + shorter wires + compact area.
    return { out, score: -fitZ + wireLen + (totalW * totalH) * 1e-8 };
  };

  let best = null;
  const maxCols = Math.min(laidGroups.length, 12);
  for (let c = 1; c <= maxCols; c++) {
    const cand = packCandidate(c);
    if (!best || cand.score < best.score) best = cand;
  }
  const chosen = best ? best.out : packCandidate(1).out;

  // Normalize margin nicely near (100, 100).
  let minX = Infinity, minY = Infinity;
  for (const [id, pos] of chosen.entries()) {
    const e = extOf.get(id);
    minX = Math.min(minX, pos.x + e.minX);
    minY = Math.min(minY, pos.y + e.minY);
  }
  const sx = snap(80 - minX);
  const sy = snap(80 - minY);
  for (const [id, pos] of chosen.entries()) {
    placements.set(id, { x: snap(pos.x + sx), y: snap(pos.y + sy), rot: normalizeRot(pos.rot) });
  }
  return placements;
}

// Objective schematic quality metrics used by unit tests, E2E ratchets, and getState().
export function measureLayoutMetrics(placedMap, routed, viewportW = 1366, viewportH = 768) {
  const parts = [...placedMap.values()];
  let symbolOverlapCount = 0;
  for (let i = 0; i < parts.length; i++) {
    const a = { x1: parts[i].box.x, y1: parts[i].box.y, x2: parts[i].box.x + parts[i].box.w, y2: parts[i].box.y + parts[i].box.h };
    for (let j = i + 1; j < parts.length; j++) {
      const b = { x1: parts[j].box.x, y1: parts[j].box.y, x2: parts[j].box.x + parts[j].box.w, y2: parts[j].box.y + parts[j].box.h };
      if (rectsOverlap(a, b, 0)) symbolOverlapCount++;
    }
  }

  let wireBodyOverlapCount = 0;
  let pinClearanceViolations = 0;
  let nonOrthogonalCount = 0;
  let totalWireLength = 0;
  let wireOverlapCount = 0;
  const allPins = parts.flatMap(p => p.pins);
  const nets = routed.nets || [];

  for (const net of nets) {
    const netPins = new Set(net.pins || []);
    for (const sg of net.segments || []) {
      if (sg.x1 !== sg.x2 && sg.y1 !== sg.y2) nonOrthogonalCount++;
      totalWireLength += Math.abs(sg.x2 - sg.x1) + Math.abs(sg.y2 - sg.y1);
      for (const p of parts) {
        const bb = { x1: p.box.x + 1, y1: p.box.y + 1, x2: p.box.x + p.box.w - 1, y2: p.box.y + p.box.h - 1 };
        if (segmentHitsRect(sg, bb)) wireBodyOverlapCount++;
      }
      for (const pin of allPins) {
        if (netPins.has(pin.ref)) continue;
        if (distToSeg(pin.x, pin.y, sg) < 19) pinClearanceViolations++;
      }
    }
  }

  // Distinct-net collinear overlap check
  for (let i = 0; i < nets.length; i++) {
    for (let j = i + 1; j < nets.length; j++) {
      for (const sa of nets[i].segments || []) {
        const ba = segmentBounds(sa);
        for (const sb of nets[j].segments || []) {
          const bb = segmentBounds(sb);
          if (ba.horiz !== bb.horiz) continue;
          if (ba.horiz && ba.y1 === bb.y1 && Math.max(ba.x1, bb.x1) < Math.min(ba.x2, bb.x2)) wireOverlapCount++;
          if (!ba.horiz && ba.x1 === bb.x1 && Math.max(ba.y1, bb.y1) < Math.min(ba.y2, bb.y2)) wireOverlapCount++;
        }
      }
    }
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of parts) {
    minX = Math.min(minX, p.box.x - 42);
    minY = Math.min(minY, p.box.y - 34);
    maxX = Math.max(maxX, p.box.x + p.box.w + 42);
    maxY = Math.max(maxY, p.box.y + p.box.h + 38);
  }
  for (const n of nets) {
    for (const sg of n.segments || []) {
      minX = Math.min(minX, sg.x1 - 24, sg.x2 - 24);
      minY = Math.min(minY, sg.y1 - 28, sg.y2 - 28);
      maxX = Math.max(maxX, sg.x1 + 24, sg.x2 + 24);
      maxY = Math.max(maxY, sg.y1 + 32, sg.y2 + 32);
    }
    for (const fa of n.flagAnchors || []) {
      const fb = flagBox(fa.x, fa.y, fa.dir, n.kind, n.label, fa.reach || 0);
      minX = Math.min(minX, fb.x1 - 8);
      minY = Math.min(minY, fb.y1 - 8);
      maxX = Math.max(maxX, fb.x2 + 8);
      maxY = Math.max(maxY, fb.y2 + 8);
    }
  }
  const bw = Number.isFinite(minX) ? Math.max(120, maxX - minX) : 600;
  const bh = Number.isFinite(minY) ? Math.max(90, maxY - minY) : 400;
  // Usable SVG stage on a 1366x768 window with collapsed sidebar (~1276 x 590).
  const stageW = Math.max(320, viewportW - 90);
  const stageH = Math.max(240, viewportH - 178);
  const pad = 32;
  const fitZoom = Math.max(0.2, Math.min(1.35, Math.min((stageW - pad * 2) / bw, (stageH - pad * 2) / bh)));

  return {
    partCount: parts.length,
    netCount: nets.length,
    crossingCount: (routed.crossings || []).length,
    junctionCount: (routed.junctions || []).length,
    symbolOverlapCount,
    wireBodyOverlapCount,
    pinClearanceViolations,
    wireOverlapCount,
    nonOrthogonalCount,
    totalWireLength,
    fitZoom: Number(fitZoom.toFixed(4)),
    minPinFontPx: Number((PIN_FONT_PX * fitZoom).toFixed(2)),
    bounds: Number.isFinite(minX) ? { minX, minY, maxX, maxY, w: bw, h: bh } : { minX: 0, minY: 0, maxX: 600, maxY: 400, w: 600, h: 400 },
  };
}
