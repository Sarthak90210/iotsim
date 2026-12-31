// Transactional circuit editing for the local MCP server.
// Validates and plans against a staged clone so preview never mutates Bench3D,
// reuses Bench3D's routing/fit/color methods on a read-only view, and commits in one undoable bench.travel().
import * as THREE from 'three';
import { WIRES, split, strip, isLoose } from './bench3d.js';
import { CATALOG, KINDS, make, propsOf, nearestHole, holeAt, BOARD_TOP } from './parts/index.js';
import { MAT_W, MAT_D } from './stage.js';

const LIMITS = {
  maxOperations: 64,
  maxParts: 256,
  maxWires: 512,
  maxPropsPerOp: 64,
  maxPlugsPerPart: 64,
  maxWarnings: 128,
  minX: -MAT_W / 2,
  maxX: MAT_W / 2,
  minZ: -MAT_D / 2,
  maxZ: MAT_D / 2,
  minAngle: -Math.PI * 4,
  maxAngle: Math.PI * 4,
  minSchematicCoord: -10000,
  maxSchematicCoord: 10000,
  maxIdLength: 48,
  maxNameLength: 24,
  maxPropStringLength: 64,
};

const LEVEL = 0.05;
const VALID_SCHEMATIC_ROTS = new Set([0, 90, 180, 270]);
const UNSAFE_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const SAFE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const SAFE_KIND_RE = /^[a-z][a-z0-9_]{0,31}$/;
const SAFE_PROP_KEY_RE = /^[a-z][a-z0-9_]{0,47}$/;
const SAFE_PIN_REF_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}\.[A-Za-z0-9_+-]{1,12}(?:\.[0-9]{1,3})?$/;
const SAFE_HOLE_RE = /^[a-zA-Z0-9+-]{1,6}(?:\.[0-9]{1,3})?$/;
const SAFE_PIN_NAME_RE = /^[A-Za-z0-9_+-]{1,12}(?:\.[0-9]{1,3})?$/;
const LOOSE_REF_RE = /^@[a-z]{1,16},-?\d{1,7},-?\d{1,7},-?\d{1,7},-?\d{1,5},-?\d{1,5},-?\d{1,5}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoExtraKeys(obj, allowed, context) {
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    throw new Error(`${context}: symbol keys are not allowed.`);
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (UNSAFE_KEYS.has(key)) throw new Error(`${context}: unsafe key "${key}" is not allowed.`);
    if (!allowed.has(key)) throw new Error(`${context}: unexpected field "${key}".`);
  }
}

function round3(v) {
  const n = Math.round(v * 1000) / 1000;
  return Object.is(n, -0) ? 0 : n;
}

function normalizeZero(v) {
  return Object.is(v, -0) ? 0 : v;
}

function normalizeAngle(r) {
  const twoPi = Math.PI * 2;
  let a = r % twoPi;
  if (a < 0) a += twoPi;
  if (Math.abs(a - twoPi) < 1e-6) a = 0;
  return round3(a);
}

function yawQuat(r) {
  const half = r / 2;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

function tiltOfQuat(q) {
  const upY = 1 - 2 * (q[0] * q[0] + q[2] * q[2]);
  return Math.acos(Math.max(-1, Math.min(1, upY)));
}

function toWorldXZ(pose, lx, lz) {
  const r = pose.r || 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [pose.x + lx * c + lz * s, pose.z - lx * s + lz * c];
}

function toLocalXZ(pose, wx, wz) {
  const r = pose.r || 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const dx = wx - pose.x;
  const dz = wz - pose.z;
  return [dx * c - dz * s, dx * s + dz * c];
}

function assertFiniteRange(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  const n = normalizeZero(value);
  if (n < min || n > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }
  return n;
}

function assertSafeId(value, label) {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value) || UNSAFE_KEYS.has(value)) {
    throw new Error(`${label} "${String(value)}" is not a safe identifier.`);
  }
  return value;
}

function assertSafeName(value, label) {
  if (typeof value !== 'string' || value.length < 1 || value.length > LIMITS.maxNameLength) {
    throw new Error(`${label} must be a string between 1 and ${LIMITS.maxNameLength} characters.`);
  }
  if (value !== value.trim()) throw new Error(`${label} must not have leading or trailing whitespace.`);
  if (CONTROL_OR_BIDI_RE.test(value)) throw new Error(`${label} contains disallowed control or bidi characters.`);
  if (UNSAFE_KEYS.has(value)) throw new Error(`${label} "${value}" is not allowed.`);
  return value;
}

function assertSafePinRef(value, label) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 65 || !SAFE_PIN_REF_RE.test(value)) {
    throw new Error(`${label} "${String(value)}" is not a valid "<partId>.<pinName>" reference.`);
  }
  const [partId] = split(value);
  if (UNSAFE_KEYS.has(partId)) throw new Error(`${label} contains unsafe part ID "${partId}".`);
  return value;
}

function assertSafeWireEndRef(value, label) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 96) {
    throw new Error(`${label} is not a valid wire endpoint reference.`);
  }
  if (isLoose(value)) {
    if (!LOOSE_REF_RE.test(value)) throw new Error(`${label} is not a valid loose endpoint reference.`);
    return value;
  }
  return assertSafePinRef(value, label);
}

function resolveWireColor(value, label) {
  if (typeof value !== 'string') throw new Error(`${label} must be a wire color name or #rrggbb hex string.`);
  if (hasOwn(WIRES, value)) return WIRES[value].toLowerCase();
  if (HEX_COLOR_RE.test(value)) return value.toLowerCase();
  throw new Error(`${label} "${value}" is not a supported wire color.`);
}

function normalizeSchematicRot(r) {
  const n = Math.round((Number(r) || 0) / 90) * 90;
  return ((n % 360) + 360) % 360;
}

function validateSchematic(obj, context) {
  if (!isPlainObject(obj)) throw new Error(`${context} must be a plain object.`);
  assertNoExtraKeys(obj, new Set(['x', 'y', 'rot']), context);
  const x = round3(assertFiniteRange(obj.x, LIMITS.minSchematicCoord, LIMITS.maxSchematicCoord, `${context}.x`));
  const y = round3(assertFiniteRange(obj.y, LIMITS.minSchematicCoord, LIMITS.maxSchematicCoord, `${context}.y`));
  if (typeof obj.rot !== 'number' || !Number.isFinite(obj.rot) || !VALID_SCHEMATIC_ROTS.has(normalizeZero(obj.rot))) {
    throw new Error(`${context}.rot must be 0, 90, 180, or 270 degrees.`);
  }
  const rot = normalizeZero(obj.rot);
  return { x, y, rot };
}

function validateKind(kind, context) {
  if (typeof kind !== 'string' || !SAFE_KIND_RE.test(kind) || UNSAFE_KEYS.has(kind)) {
    throw new Error(`${context}: invalid part kind "${String(kind)}".`);
  }
  if (!hasOwn(CATALOG, kind) || !hasOwn(KINDS, kind)) {
    throw new Error(`${context}: unsupported part kind "${kind}".`);
  }
  return kind;
}

function validateCatalogProps(kind, rawProps, context, { requireNonEmpty = false } = {}) {
  if (!isPlainObject(rawProps)) throw new Error(`${context}: props must be a plain object.`);
  if (Object.getOwnPropertySymbols(rawProps).length > 0) {
    throw new Error(`${context}: symbol property keys are not allowed.`);
  }
  const keys = Object.getOwnPropertyNames(rawProps);
  if (requireNonEmpty && keys.length === 0) throw new Error(`${context}: props must not be empty.`);
  if (keys.length > LIMITS.maxPropsPerOp) {
    throw new Error(`${context}: at most ${LIMITS.maxPropsPerOp} properties per operation.`);
  }
  const params = CATALOG[kind].params || {};
  const validated = Object.create(null);
  for (const key of keys) {
    if (UNSAFE_KEYS.has(key) || !SAFE_PROP_KEY_RE.test(key)) {
      throw new Error(`${context}: unsafe property key "${key}".`);
    }
    if (!hasOwn(params, key)) {
      throw new Error(`${context}: unsupported property "${key}" for kind "${kind}".`);
    }
    const def = params[key];
    const value = rawProps[key];
    if (Array.isArray(def.options)) {
      if (typeof value !== 'string' || !def.options.includes(value)) {
        throw new Error(`${context}: property "${key}" must be one of ${def.options.join(', ')}.`);
      }
      validated[key] = value;
    } else if (typeof def.default === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new Error(`${context}: property "${key}" must be a boolean.`);
      }
      validated[key] = value;
    } else if (typeof def.default === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${context}: property "${key}" must be a finite number.`);
      }
      const num = normalizeZero(value);
      if (def.min !== undefined && num < def.min) {
        throw new Error(`${context}: property "${key}" must be >= ${def.min}.`);
      }
      if (def.max !== undefined && num > def.max) {
        throw new Error(`${context}: property "${key}" must be <= ${def.max}.`);
      }
      validated[key] = num;
    } else if (typeof def.default === 'string') {
      if (typeof value !== 'string' || value.length > LIMITS.maxPropStringLength) {
        throw new Error(`${context}: property "${key}" must be a string up to ${LIMITS.maxPropStringLength} characters.`);
      }
      if (CONTROL_OR_BIDI_RE.test(value)) {
        throw new Error(`${context}: property "${key}" contains disallowed control characters.`);
      }
      if (HEX_COLOR_RE.test(def.default)) {
        if (!HEX_COLOR_RE.test(value)) {
          throw new Error(`${context}: property "${key}" must be a #rrggbb hex color.`);
        }
        validated[key] = value.toLowerCase();
      } else {
        validated[key] = value;
      }
    } else {
      throw new Error(`${context}: property "${key}" has an unsupported catalog type.`);
    }
  }
  const out = {};
  for (const key of Object.keys(validated)) out[key] = validated[key];
  return out;
}

function cloneProps(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(raw).sort()) {
    if (UNSAFE_KEYS.has(key)) continue;
    const v = raw[key];
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string') {
      out[key] = normalizeZero(v);
    }
  }
  return out;
}

function clonePose(raw) {
  const out = {
    x: round3(normalizeZero(Number(raw?.x ?? 0))),
    z: round3(normalizeZero(Number(raw?.z ?? 0))),
    r: round3(normalizeZero(Number(raw?.r ?? 0))),
  };
  if (raw?.y !== undefined && Number.isFinite(raw.y) && Math.abs(raw.y) >= 0.001) {
    out.y = round3(normalizeZero(raw.y));
  } else if (raw && hasOwn(raw, 'y') && raw.y === 0) {
    out.y = 0;
  }
  if (typeof raw?.in === 'string' && raw.in) out.in = raw.in;
  if (Array.isArray(raw?.q) && raw.q.length === 4 && raw.q.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    out.q = raw.q.map((n) => normalizeZero(Math.round(n * 1e5) / 1e5));
  }
  return out;
}

function cloneSchematicMap(raw, accept) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  let count = 0;
  for (const key of Object.keys(raw).sort()) {
    if (UNSAFE_KEYS.has(key) || key.length < 1 || key.length > 32) continue;
    const mapped = accept(raw[key]);
    if (mapped === undefined) continue;
    out[key] = mapped;
    count++;
  }
  return count ? out : undefined;
}

function cloneSchematic(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {
    x: Number.isFinite(raw.x) ? round3(normalizeZero(raw.x)) : 0,
    y: Number.isFinite(raw.y) ? round3(normalizeZero(raw.y)) : 0,
    rot: normalizeSchematicRot(raw.rot),
  };
  const nets = cloneSchematicMap(raw.nets, (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 64) : undefined));
  const flags = cloneSchematicMap(raw.flags, (v) => (v === 'gnd' || v === 'pwr' ? v : undefined));
  const folded = cloneSchematicMap(raw.folded, (v) => (typeof v === 'boolean' ? v : undefined));
  if (nets) out.nets = nets;
  if (flags) out.flags = flags;
  if (folded) out.folded = folded;
  return out;
}

function clonePart(raw) {
  const part = {
    id: raw.id,
    kind: raw.kind,
    props: cloneProps(raw.props),
    pose: clonePose(raw.pose),
  };
  if (typeof raw.name === 'string' && raw.name && raw.name !== raw.id) part.name = raw.name;
  const schematic = cloneSchematic(raw.schematic);
  if (schematic) part.schematic = schematic;
  return part;
}

function cloneWire(raw) {
  return {
    a: String(raw.a),
    b: String(raw.b),
    color: String(raw.color).toLowerCase(),
    ...(raw.bend && { bend: [...raw.bend] }),
  };
}

function cloneScene(raw) {
  return {
    parts: (raw?.parts || []).map(clonePart),
    wires: (raw?.wires || []).map(cloneWire),
  };
}

const placed = (pins) => pins.map((pin) => ({ name: pin.name, at: [...pin.at] }));

function createPartProbeCache(bench) {
  const cache = new Map();
  return function getInfo(kind, plugged) {
    const key = `${kind}:${plugged ? 1 : 0}`;
    if (cache.has(key)) return cache.get(key);
    for (const p of bench.parts.values()) {
      if (p.spec.kind === kind && Boolean(p.plugged) === Boolean(plugged)) {
        const info = {
          board: !!p.board,
          legs: !!p.legs,
          pins: placed(p.pins || []),
          legPins: p.legPins && placed(p.legPins),
          singleRow: !!p.singleRow,
          hull: (p.hull || []).map((box) => [...box]),
        };
        cache.set(key, info);
        return info;
      }
    }
    const group = new THREE.Group();
    const spec = {
      id: '__probe__',
      kind,
      props: propsOf({ kind, props: {} }),
      pose: { x: 0, z: 0, r: 0, y: plugged ? BOARD_TOP : 0 },
    };
    const v = make(kind, group, spec);
    const info = {
      board: !!v.board,
      legs: !!v.legs,
      pins: placed(v.pins || []),
      legPins: v.legPins && placed(v.legPins),
      singleRow: !!v.singleRow,
      hull: (v.hull || []).map((box) => [...box]),
    };
    group.traverse((o) => {
      if (o.userData?.baked && o.geometry?.dispose) o.geometry.dispose();
    });
    cache.set(key, info);
    return info;
  };
}

function boxOfHull(pose, hull) {
  const q = pose.q || yawQuat(pose.r || 0);
  const y0 = pose.y || 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  if (!hull.length) {
    return { minX: pose.x - 5, maxX: pose.x + 5, minZ: pose.z - 5, maxZ: pose.z + 5 };
  }
  const level = tiltOfQuat(q) < LEVEL;
  const r = pose.r || 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  for (const [w, h, d, hx, hy, hz] of hull) {
    if (level) {
      const cx = pose.x + hx * c + hz * s;
      const cz = pose.z - hx * s + hz * c;
      const ex = Math.abs((w / 2) * c) + Math.abs((d / 2) * s);
      const ez = Math.abs((w / 2) * s) + Math.abs((d / 2) * c);
      minX = Math.min(minX, cx - ex);
      maxX = Math.max(maxX, cx + ex);
      minZ = Math.min(minZ, cz - ez);
      maxZ = Math.max(maxZ, cz + ez);
    } else {
      const corners = [];
      for (const sx of [-0.5, 0.5]) {
        for (const sy of [-0.5, 0.5]) {
          for (const sz of [-0.5, 0.5]) {
            const vx = hx + sx * w;
            const vy = hy + sy * h;
            const vz = hz + sz * d;
            // Rotate v by quaternion q.
            const tx = 2 * (q[1] * vz - q[2] * vy);
            const ty = 2 * (q[2] * vx - q[0] * vz);
            const tz = 2 * (q[0] * vy - q[1] * vx);
            corners.push([
              pose.x + vx + q[3] * tx + (q[1] * tz - q[2] * ty),
              y0 + vy + q[3] * ty + (q[2] * tx - q[0] * tz),
              pose.z + vz + q[3] * tz + (q[0] * ty - q[1] * tx),
            ]);
          }
        }
      }
      for (const [wx, , wz] of corners) {
        minX = Math.min(minX, wx);
        maxX = Math.max(maxX, wx);
        minZ = Math.min(minZ, wz);
        maxZ = Math.max(maxZ, wz);
      }
    }
  }
  return { minX, maxX, minZ, maxZ };
}

function makeVirtualGroup(pose) {
  const q = pose.q || yawQuat(pose.r || 0);
  const y = pose.y || 0;
  return {
    position: { x: pose.x, y, z: pose.z },
    quaternion: { x: q[0], y: q[1], z: q[2], w: q[3] },
    localToWorld(v) {
      const [wx, wz] = toWorldXZ(pose, v.x, v.z);
      return { x: wx, y: y + v.y, z: wz };
    },
    worldToLocal(v) {
      const [lx, lz] = toLocalXZ(pose, v.x, v.z);
      return { x: lx, y: v.y - y, z: lz };
    },
  };
}

function makeStageView(bench, stage, getInfo, onlyBoardId = null) {
  const partsMap = new Map();
  for (const spec of stage.parts) {
    if (onlyBoardId && spec.kind === 'breadboard' && spec.id !== onlyBoardId) continue;
    const plugged = spec.pose.in && stage.parts.some((p) => p.id === spec.pose.in && p.kind === 'breadboard')
      ? spec.pose.in
      : null;
    const info = getInfo(spec.kind, !!plugged);
    partsMap.set(spec.id, {
      spec,
      board: info.board,
      legs: info.legs,
      pins: info.pins,
      legPins: info.legPins,
      singleRow: info.singleRow,
      hull: info.hull,
      plugged,
      group: makeVirtualGroup(spec.pose),
    });
  }
  const view = {
    scene: stage,
    parts: partsMap,
    colorOf(ref) {
      return bench.colorOf.call(view, ref);
    },
    plugs() {
      const out = [];
      for (const p of partsMap.values()) {
        const b = p.plugged && partsMap.get(p.plugged);
        if (!b) continue;
        for (const pin of p.legPins || p.pins) {
          const worldPt = p.group.localToWorld({ x: pin.at[0], y: pin.at[1], z: pin.at[2] });
          const localPt = b.group.worldToLocal(worldPt);
          const h = nearestHole(localPt.x, localPt.z);
          if (h && h.d < 1) out.push({ a: `${p.spec.id}.${pin.name}`, b: `${b.spec.id}.${h.name}` });
        }
      }
      return out;
    },
  };
  return view;
}

function plugsForPart(part, board, info) {
  const pg = makeVirtualGroup(part.pose);
  const bg = makeVirtualGroup(board.pose);
  const out = [];
  for (const pin of info.legPins || info.pins) {
    const worldPt = pg.localToWorld({ x: pin.at[0], y: pin.at[1], z: pin.at[2] });
    const localPt = bg.worldToLocal(worldPt);
    const h = nearestHole(localPt.x, localPt.z);
    if (!h || h.d >= 1) return null;
    out.push({ a: `${part.id}.${pin.name}`, b: `${board.id}.${h.name}` });
  }
  return out;
}

function findOccupiedHoles(bench, stage, getInfo, excludePartId = null) {
  const view = makeStageView(bench, stage, getInfo);
  const occupied = new Set();
  for (const p of view.plugs()) {
    if (excludePartId && split(p.a)[0] === excludePartId) continue;
    occupied.add(p.b);
  }
  for (const w of stage.wires) {
    if (!isLoose(w.a)) {
      const [aid] = split(w.a);
      if (view.parts.get(aid)?.board) occupied.add(w.a);
    }
    if (!isLoose(w.b)) {
      const [bid] = split(w.b);
      if (view.parts.get(bid)?.board) occupied.add(w.b);
    }
  }
  return occupied;
}

function findAutoSpot(bench, stage, getInfo, kind, r) {
  const info = getInfo(kind, false);
  const probeBox = boxOfHull({ x: 0, z: 0, r }, info.hull);
  const W = probeBox.maxX - probeBox.minX + 8;
  const D = probeBox.maxZ - probeBox.minZ + 8;
  const offX = (probeBox.maxX + probeBox.minX) / 2;
  const offZ = (probeBox.maxZ + probeBox.minZ) / 2;
  const taken = stage.parts.map((p) => boxOfHull(p.pose, getInfo(p.kind, !!p.pose.in).hull));
  const target = bench.controls?.target || { x: 0, z: 0 };
  const tx = Number.isFinite(target.x) ? target.x : 0;
  const tz = Number.isFinite(target.z) ? target.z : 0;
  let best = null;
  for (let x = -MAT_W / 2 + W / 2; x <= MAT_W / 2 - W / 2; x += 8) {
    for (let z = -MAT_D / 2 + D / 2; z <= MAT_D / 2 - D / 2; z += 8) {
      const d = Math.hypot(x - tx, z - tz);
      if (best && d >= best.d) continue;
      const free = taken.every(
        (b) => x + W / 2 < b.minX || x - W / 2 > b.maxX || z + D / 2 < b.minZ || z - D / 2 > b.maxZ,
      );
      if (free) best = { x: round3(x - offX), z: round3(z - offZ), d };
    }
  }
  const fx = best ? best.x : Math.max(LIMITS.minX, Math.min(LIMITS.maxX, round3(tx)));
  const fz = best ? best.z : Math.max(LIMITS.minZ, Math.min(LIMITS.maxZ, round3(tz)));
  return { x: fx, z: fz };
}

function assertUniqueIdentity(stage, candidateId, candidateName, ignorePartId = null) {
  const idLower = candidateId.toLowerCase();
  const effectiveName = (candidateName ?? candidateId).toLowerCase();
  for (const p of stage.parts) {
    if (ignorePartId !== null && p.id === ignorePartId) continue;
    const otherId = p.id.toLowerCase();
    const otherName = (p.name || p.id).toLowerCase();
    if (idLower === otherId || idLower === otherName) {
      throw new Error(`Identifier "${candidateId}" conflicts with existing part "${p.id}".`);
    }
    if (effectiveName === otherId || effectiveName === otherName) {
      throw new Error(`Name "${candidateName ?? candidateId}" conflicts with existing part "${p.id}".`);
    }
  }
}

function validatePinExists(stage, ref, context) {
  const [id, pinName] = split(ref);
  const part = stage.parts.find((p) => p.id === id);
  if (!part) throw new Error(`${context}: part "${id}" does not exist.`);
  if (part.kind === 'breadboard') {
    if (!holeAt(pinName)) throw new Error(`${context}: breadboard hole "${pinName}" does not exist on "${id}".`);
  } else {
    const pins = CATALOG[part.kind]?.pins || [];
    if (!pins.includes(pinName)) {
      throw new Error(`${context}: pin "${pinName}" does not exist on "${id}" (${part.kind}).`);
    }
  }
  return part;
}

function findPartOrThrow(stage, id, context) {
  const part = stage.parts.find((p) => p.id === id);
  if (!part) throw new Error(`${context}: part "${id}" does not exist.`);
  return part;
}

function findWireIndex(stage, a, b, context) {
  if (a === b) throw new Error(`${context}: endpoints must differ.`);
  const matches = [];
  for (let i = 0; i < stage.wires.length; i++) {
    const w = stage.wires[i];
    if ((w.a === a && w.b === b) || (w.a === b && w.b === a)) matches.push(i);
  }
  if (matches.length === 0) throw new Error(`${context}: no wire connects "${a}" and "${b}".`);
  if (matches.length > 1) throw new Error(`${context}: multiple wires match "${a}" and "${b}".`);
  return matches[0];
}

function isBoardLevel(board) {
  return !board.pose.q || tiltOfQuat(board.pose.q) < LEVEL;
}

function tryPlugFit(bench, stage, getInfo, part, boardId, x, z, r, turnable) {
  const info = getInfo(part.kind, true);
  if (!info.legs) {
    throw new Error(`Part "${part.id}" (${part.kind}) cannot be plugged into a breadboard.`);
  }
  const view = makeStageView(bench, stage, getInfo, boardId || null);
  const virtualPart = view.parts.get(part.id);
  virtualPart.legs = true;
  Object.assign(virtualPart, { pins: info.pins, legPins: info.legPins, singleRow: info.singleRow });
  const fit = bench.findFit.call(view, virtualPart, x, z, r, turnable);
  if (!fit) return null;
  const board = stage.parts.find((p) => p.id === fit.board);
  if (!board) return null;
  const candidate = { ...part, pose: { x: round3(fit.x), y: round3(fit.y), z: round3(fit.z), r: normalizeAngle(fit.r), in: fit.board } };
  const plugs = plugsForPart(candidate, board, info);
  if (!plugs || plugs.length !== (info.legPins || info.pins).length) return null;
  const holeSet = new Set(plugs.map((p) => p.b));
  if (holeSet.size !== plugs.length) return null;
  const occupied = findOccupiedHoles(bench, stage, getInfo, part.id);
  const conflict = plugs.find((p) => occupied.has(p.b));
  if (conflict) return { conflict: conflict.b, board: fit.board };
  return { pose: candidate.pose, board: fit.board, plugs };
}

/** The wires on a module that now stands in the breadboard go into free holes of the same strips, as on the bench. */
function seatWires(bench, stage, getInfo, part) {
  if (!getInfo(part.kind, true).singleRow) return;
  const view = makeStageView(bench, stage, getInfo);
  for (const w of stage.wires) {
    for (const end of ['a', 'b']) if (!isLoose(w[end]) && split(w[end])[0] === part.id) w[end] = bench.free.call(view, w[end]);
  }
}

function unplugPart(part, nextPose = null) {
  const pose = nextPose ? { ...nextPose } : { x: part.pose.x, z: part.pose.z, r: part.pose.r };
  delete pose.in;
  delete pose.y;
  delete pose.q;
  part.pose = { x: round3(pose.x), z: round3(pose.z), r: normalizeAngle(pose.r) };
}

function moveRiders(stage, board, oldPose, newPose) {
  const deltaR = (newPose.r || 0) - (oldPose.r || 0);
  const y = (newPose.y || 0) + BOARD_TOP;
  const moved = [];
  for (const p of stage.parts) {
    if (p.pose.in !== board.id) continue;
    const [lx, lz] = toLocalXZ(oldPose, p.pose.x, p.pose.z);
    const [wx, wz] = toWorldXZ(newPose, lx, lz);
    if (Math.abs(wx) > LIMITS.maxX + 25 || Math.abs(wz) > LIMITS.maxZ + 25) {
      throw new Error(`Moving breadboard "${board.id}" would push plugged part "${p.id}" off the bench.`);
    }
    p.pose = {
      x: round3(wx),
      y: round3(y),
      z: round3(wz),
      r: normalizeAngle((p.pose.r || 0) + deltaR),
      in: board.id,
    };
    moved.push(p.id);
  }
  return moved;
}

function pushWarning(warnings, message) {
  if (warnings.length >= LIMITS.maxWarnings) return;
  const text = String(message);
  warnings.push(text.length > 256 ? `${text.slice(0, 253)}...` : text);
}

function validateAndApplyOperation(bench, stage, getInfo, rawOp, index, warnings) {
  const ctx = `operations[${index}]`;
  if (!isPlainObject(rawOp)) throw new Error(`${ctx} must be a plain object.`);
  if (typeof rawOp.op !== 'string') throw new Error(`${ctx}.op must be a string.`);
  const op = rawOp.op;

  if (op === 'add') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'kind', 'name', 'x', 'z', 'r', 'props', 'schematic']), ctx);
    if (stage.parts.length >= LIMITS.maxParts) {
      throw new Error(`${ctx}: scene part limit (${LIMITS.maxParts}) reached.`);
    }
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const kind = validateKind(rawOp.kind, ctx);
    const name = rawOp.name === undefined ? undefined : assertSafeName(rawOp.name, `${ctx}.name`);
    assertUniqueIdentity(stage, id, name);
    const hasX = rawOp.x !== undefined;
    const hasZ = rawOp.z !== undefined;
    if (hasX !== hasZ) throw new Error(`${ctx}: provide both x and z, or omit both.`);
    const r = rawOp.r === undefined ? 0 : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`));
    const spot = hasX
      ? {
          x: round3(assertFiniteRange(rawOp.x, LIMITS.minX, LIMITS.maxX, `${ctx}.x`)),
          z: round3(assertFiniteRange(rawOp.z, LIMITS.minZ, LIMITS.maxZ, `${ctx}.z`)),
        }
      : findAutoSpot(bench, stage, getInfo, kind, r);
    const props = rawOp.props === undefined ? {} : validateCatalogProps(kind, rawOp.props, ctx);
    const part = { id, kind, props, pose: { x: spot.x, z: spot.z, r } };
    if (name !== undefined && name !== id) part.name = name;
    if (rawOp.schematic !== undefined) part.schematic = validateSchematic(rawOp.schematic, `${ctx}.schematic`);
    stage.parts.push(part);
    const res = { index, op, id, kind };
    if (part.name) res.name = part.name;
    return res;
  }

  if (op === 'move') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'x', 'z', 'r']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const x = round3(assertFiniteRange(rawOp.x, LIMITS.minX, LIMITS.maxX, `${ctx}.x`));
    const z = round3(assertFiniteRange(rawOp.z, LIMITS.minZ, LIMITS.maxZ, `${ctx}.z`));
    const r = rawOp.r === undefined ? normalizeAngle(part.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`));
    if (part.kind === 'breadboard') {
      if (!isBoardLevel(part)) throw new Error(`${ctx}: cannot move tilted breadboard "${id}" with plugged parts.`);
      const oldPose = { ...part.pose };
      part.pose = { x, z, r };
      moveRiders(stage, part, oldPose, part.pose);
      return { index, op, id };
    }
    if (part.pose.in) {
      const fitted = tryPlugFit(bench, stage, getInfo, part, null, x, z, r, false);
      if (fitted && !fitted.conflict) {
        part.pose = fitted.pose;
        seatWires(bench, stage, getInfo, part);
        return { index, op, id, board: fitted.board, plugs: fitted.plugs };
      }
      if (fitted?.conflict) {
        throw new Error(`${ctx}: breadboard hole "${fitted.conflict}" is already occupied.`);
      }
      unplugPart(part, { x, z, r });
      pushWarning(warnings, `${ctx}: moved "${id}" off its breadboard and unplugged it.`);
      return { index, op, id, unplugged: [id] };
    }
    part.pose = { x, z, r };
    return { index, op, id };
  }

  if (op === 'rotate') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'r', 'delta']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const hasR = rawOp.r !== undefined;
    const hasDelta = rawOp.delta !== undefined;
    if (hasR === hasDelta) throw new Error(`${ctx}: provide exactly one of r or delta.`);
    const nextR = hasR
      ? normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`))
      : normalizeAngle((part.pose.r || 0) + assertFiniteRange(rawOp.delta, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.delta`));
    if (part.kind === 'breadboard') {
      if (!isBoardLevel(part)) throw new Error(`${ctx}: cannot rotate tilted breadboard "${id}".`);
      const oldPose = { ...part.pose };
      part.pose = { x: oldPose.x, z: oldPose.z, r: nextR };
      moveRiders(stage, part, oldPose, part.pose);
      return { index, op, id };
    }
    if (part.pose.in) {
      const fitted = tryPlugFit(bench, stage, getInfo, part, part.pose.in, part.pose.x, part.pose.z, nextR, false);
      if (fitted && !fitted.conflict) {
        part.pose = fitted.pose;
        seatWires(bench, stage, getInfo, part);
        return { index, op, id, board: fitted.board, plugs: fitted.plugs };
      }
      if (fitted?.conflict) {
        throw new Error(`${ctx}: rotating "${id}" would collide with occupied breadboard hole "${fitted.conflict}".`);
      }
      unplugPart(part, { x: part.pose.x, z: part.pose.z, r: nextR });
      pushWarning(warnings, `${ctx}: rotating "${id}" no longer fits its breadboard; unplugged it.`);
      return { index, op, id, unplugged: [id] };
    }
    part.pose = { x: part.pose.x, z: part.pose.z, r: nextR };
    return { index, op, id };
  }

  if (op === 'remove') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const beforeWires = stage.wires.length;
    stage.wires = stage.wires.filter((w) => (isLoose(w.a) || split(w.a)[0] !== id) && (isLoose(w.b) || split(w.b)[0] !== id));
    const removedWires = beforeWires - stage.wires.length;
    const unplugged = [];
    if (part.kind === 'breadboard') {
      for (const other of stage.parts) {
        if (other.id !== id && other.pose.in === id) {
          unplugPart(other);
          unplugged.push(other.id);
        }
      }
      if (unplugged.length) {
        pushWarning(warnings, `${ctx}: removed breadboard "${id}" and unplugged ${unplugged.join(', ')}.`);
      }
    }
    stage.parts = stage.parts.filter((p) => p.id !== id);
    const res = { index, op, id, removedWires };
    if (unplugged.length) res.unplugged = unplugged;
    return res;
  }

  if (op === 'duplicate') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'newId', 'name', 'x', 'z', 'r', 'schematic']), ctx);
    if (stage.parts.length >= LIMITS.maxParts) {
      throw new Error(`${ctx}: scene part limit (${LIMITS.maxParts}) reached.`);
    }
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const newId = assertSafeId(rawOp.newId, `${ctx}.newId`);
    const source = findPartOrThrow(stage, id, ctx);
    const name = rawOp.name === undefined ? undefined : assertSafeName(rawOp.name, `${ctx}.name`);
    assertUniqueIdentity(stage, newId, name);
    const hasX = rawOp.x !== undefined;
    const hasZ = rawOp.z !== undefined;
    if (hasX !== hasZ) throw new Error(`${ctx}: provide both x and z, or omit both.`);
    const r = rawOp.r === undefined ? normalizeAngle(source.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`));
    const spot = hasX
      ? {
          x: round3(assertFiniteRange(rawOp.x, LIMITS.minX, LIMITS.maxX, `${ctx}.x`)),
          z: round3(assertFiniteRange(rawOp.z, LIMITS.minZ, LIMITS.maxZ, `${ctx}.z`)),
        }
      : findAutoSpot(bench, stage, getInfo, source.kind, r);
    const copy = {
      id: newId,
      kind: source.kind,
      props: cloneProps(source.props),
      pose: { x: spot.x, z: spot.z, r },
    };
    if (name !== undefined && name !== newId) copy.name = name;
    if (rawOp.schematic !== undefined) copy.schematic = validateSchematic(rawOp.schematic, `${ctx}.schematic`);
    stage.parts.push(copy);
    const res = { index, op, id, newId, kind: copy.kind };
    if (copy.name) res.name = copy.name;
    return res;
  }

  if (op === 'rename') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'name']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const name = assertSafeName(rawOp.name, `${ctx}.name`);
    assertUniqueIdentity(stage, id, name, id);
    if (name === id) delete part.name;
    else part.name = name;
    return { index, op, id, name };
  }

  if (op === 'configure') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'props']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const props = validateCatalogProps(part.kind, rawOp.props, ctx, { requireNonEmpty: true });
    const changedProps = Object.keys(props);
    for (const key of changedProps) part.props[key] = props[key];
    return { index, op, id, changedProps };
  }

  if (op === 'connect') {
    assertNoExtraKeys(rawOp, new Set(['op', 'a', 'b', 'color']), ctx);
    if (stage.wires.length >= LIMITS.maxWires) {
      throw new Error(`${ctx}: scene wire limit (${LIMITS.maxWires}) reached.`);
    }
    const a = assertSafePinRef(rawOp.a, `${ctx}.a`);
    const b = assertSafePinRef(rawOp.b, `${ctx}.b`);
    if (a === b) throw new Error(`${ctx}: cannot connect pin "${a}" to itself.`);
    validatePinExists(stage, a, `${ctx}.a`);
    validatePinExists(stage, b, `${ctx}.b`);
    const view = makeStageView(bench, stage, getInfo);
    const plugs = view.plugs();
    const keyOf = (ref) => {
      const target = plugs.find((p) => p.a === ref)?.b || ref;
      const [id, pin] = split(target);
      return view.parts.get(id)?.board ? `${id}.${strip(pin)}` : ref;
    };
    const linkedB = bench.wiresOf.call(view, b);
    if (keyOf(a) === keyOf(b) || [...bench.wiresOf.call(view, a)].some((w) => linkedB.has(w))) {
      throw new Error(`${ctx}: "${a}" and "${b}" are already connected.`);
    }
    const occupied = new Set([...plugs, ...stage.wires].flatMap((w) => [w.a, w.b]));
    const routedA = bench.free.call(view, a);
    const routedB = bench.free.call(view, b);
    for (const [orig, target] of [[a, routedA], [b, routedB]]) {
      const isBoardTarget = !isLoose(target) && view.parts.get(split(target)[0])?.board;
      if (occupied.has(target) && (isBoardTarget || plugs.some((p) => p.a === target))) {
        throw new Error(`${ctx}: breadboard strip is full for "${orig}". Free a hole first.`);
      }
    }
    if (routedA === routedB) throw new Error(`${ctx}: endpoints resolve to the same hole "${routedA}".`);
    const color = rawOp.color === undefined
      ? String(bench.nextWire.call(view, a, b)).toLowerCase()
      : resolveWireColor(rawOp.color, `${ctx}.color`);
    const wire = { a: routedA, b: routedB, color };
    stage.wires.push(wire);
    return { index, op, wire: { ...wire } };
  }

  if (op === 'disconnect') {
    assertNoExtraKeys(rawOp, new Set(['op', 'a', 'b']), ctx);
    const a = assertSafeWireEndRef(rawOp.a, `${ctx}.a`);
    const b = assertSafeWireEndRef(rawOp.b, `${ctx}.b`);
    const wi = findWireIndex(stage, a, b, ctx);
    const [removed] = stage.wires.splice(wi, 1);
    return { index, op, wire: { ...removed } };
  }

  if (op === 'recolor') {
    assertNoExtraKeys(rawOp, new Set(['op', 'a', 'b', 'color']), ctx);
    const a = assertSafeWireEndRef(rawOp.a, `${ctx}.a`);
    const b = assertSafeWireEndRef(rawOp.b, `${ctx}.b`);
    const color = resolveWireColor(rawOp.color, `${ctx}.color`);
    const wi = findWireIndex(stage, a, b, ctx);
    stage.wires[wi].color = color;
    return { index, op, wire: { ...stage.wires[wi] } };
  }

  if (op === 'plug') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'board', 'hole', 'pin', 'x', 'z', 'r']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const info = getInfo(part.kind, true);
    if (!info.legs) {
      throw new Error(`${ctx}: part "${id}" (${part.kind}) cannot be plugged into a breadboard.`);
    }
    const boardId = rawOp.board === undefined ? null : assertSafeId(rawOp.board, `${ctx}.board`);
    let targetBoard = null;
    if (boardId !== null) {
      targetBoard = findPartOrThrow(stage, boardId, ctx);
      if (targetBoard.kind !== 'breadboard') {
        throw new Error(`${ctx}: target "${boardId}" is not a breadboard.`);
      }
      if (!isBoardLevel(targetBoard)) {
        throw new Error(`${ctx}: breadboard "${boardId}" is tilted and cannot accept plugged parts.`);
      }
    }
    const hasHole = rawOp.hole !== undefined;
    const hasPin = rawOp.pin !== undefined;
    const hasX = rawOp.x !== undefined;
    const hasZ = rawOp.z !== undefined;
    if (hasX !== hasZ) throw new Error(`${ctx}: provide both x and z, or omit both.`);
    if (hasHole && hasX) throw new Error(`${ctx}: provide either hole or x/z, not both.`);
    if (hasPin && !hasHole) throw new Error(`${ctx}: pin requires hole.`);
    if (hasHole && !targetBoard) throw new Error(`${ctx}: hole requires board.`);

    let result = null;
    if (hasHole) {
      if (typeof rawOp.hole !== 'string' || !SAFE_HOLE_RE.test(rawOp.hole) || !holeAt(rawOp.hole)) {
        throw new Error(`${ctx}: invalid breadboard hole "${String(rawOp.hole)}".`);
      }
      const [hx, hz] = holeAt(rawOp.hole);
      const legs = info.legPins || info.pins;
      const pinName = hasPin ? rawOp.pin : legs[0]?.name;
      if (typeof pinName !== 'string' || !SAFE_PIN_NAME_RE.test(pinName)) {
        throw new Error(`${ctx}: invalid pin name "${String(pinName)}".`);
      }
      const anchor = legs.find((p) => p.name === pinName);
      if (!anchor) throw new Error(`${ctx}: pin "${pinName}" does not exist on "${id}" (${part.kind}).`);
      const [hwx, hwz] = toWorldXZ(targetBoard.pose, hx, hz);
      const baseR = rawOp.r === undefined ? normalizeAngle(part.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`));
      const boardR = normalizeAngle(targetBoard.pose.r || 0);
      const angles = rawOp.r !== undefined
        ? [baseR]
        : [
            baseR,
            baseR + Math.PI / 2,
            baseR + (3 * Math.PI) / 2,
            baseR + Math.PI,
            ...(Math.abs(boardR - baseR) > 0.01 ? [boardR, boardR + Math.PI / 2, boardR + (3 * Math.PI) / 2, boardR + Math.PI] : []),
          ];
      let firstConflict = null;
      for (const a of angles) {
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const adx = anchor.at[0] * ca + anchor.at[2] * sa;
        const adz = -anchor.at[0] * sa + anchor.at[2] * ca;
        const candidate = tryPlugFit(bench, stage, getInfo, part, boardId, hwx - adx, hwz - adz, a, false);
        if (candidate && !candidate.conflict) {
          result = candidate;
          break;
        }
        if (candidate?.conflict && !firstConflict) firstConflict = candidate.conflict;
      }
      if (!result) {
        throw new Error(
          firstConflict
            ? `${ctx}: breadboard hole "${firstConflict}" is already occupied.`
            : `${ctx}: "${id}" does not fit onto "${boardId}" with pin "${pinName}" at hole "${rawOp.hole}".`,
        );
      }
    } else {
      const x = hasX ? assertFiniteRange(rawOp.x, LIMITS.minX, LIMITS.maxX, `${ctx}.x`) : part.pose.x;
      const z = hasZ ? assertFiniteRange(rawOp.z, LIMITS.minZ, LIMITS.maxZ, `${ctx}.z`) : part.pose.z;
      const r = rawOp.r === undefined ? normalizeAngle(part.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`));
      const turnable = rawOp.r === undefined;
      result = tryPlugFit(bench, stage, getInfo, part, boardId, x, z, r, turnable);
      if (!result) {
        throw new Error(`${ctx}: "${id}" does not fit into any${boardId ? ` hole pattern on "${boardId}"` : ' level breadboard'} at (${round3(x)}, ${round3(z)}).`);
      }
      if (result.conflict) {
        throw new Error(`${ctx}: breadboard hole "${result.conflict}" is already occupied.`);
      }
    }
    part.pose = result.pose;
    seatWires(bench, stage, getInfo, part);
    return { index, op, id, board: result.board, plugs: result.plugs };
  }

  if (op === 'unplug') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'x', 'z', 'r']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    if (!part.pose.in) throw new Error(`${ctx}: part "${id}" is not plugged into a breadboard.`);
    const hasX = rawOp.x !== undefined;
    const hasZ = rawOp.z !== undefined;
    if (hasX !== hasZ) throw new Error(`${ctx}: provide both x and z, or omit both.`);
    const board = part.pose.in;
    const nextPose = hasX
      ? {
          x: assertFiniteRange(rawOp.x, LIMITS.minX, LIMITS.maxX, `${ctx}.x`),
          z: assertFiniteRange(rawOp.z, LIMITS.minZ, LIMITS.maxZ, `${ctx}.z`),
          r: rawOp.r === undefined ? normalizeAngle(part.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`)),
        }
      : {
          x: part.pose.x,
          z: part.pose.z,
          r: rawOp.r === undefined ? normalizeAngle(part.pose.r || 0) : normalizeAngle(assertFiniteRange(rawOp.r, LIMITS.minAngle, LIMITS.maxAngle, `${ctx}.r`)),
        };
    unplugPart(part, nextPose);
    return { index, op, id, board, unplugged: [id] };
  }

  if (op === 'schematic') {
    assertNoExtraKeys(rawOp, new Set(['op', 'id', 'x', 'y', 'rot']), ctx);
    const id = assertSafeId(rawOp.id, `${ctx}.id`);
    const part = findPartOrThrow(stage, id, ctx);
    const next = validateSchematic({ x: rawOp.x, y: rawOp.y, rot: rawOp.rot }, ctx);
    const existing = part.schematic;
    if (existing?.nets) next.nets = { ...existing.nets };
    if (existing?.flags) next.flags = { ...existing.flags };
    if (existing?.folded) next.folded = { ...existing.folded };
    part.schematic = next;
    return { index, op, id };
  }

  throw new Error(`${ctx}: unsupported operation "${op}".`);
}

function summarize(results, preview) {
  const counts = {};
  for (const r of results) counts[r.op] = (counts[r.op] || 0) + 1;
  const parts = Object.entries(counts).map(([k, n]) => `${n} ${k}`);
  return `${preview ? 'Validated' : 'Applied'} ${results.length} operation${results.length === 1 ? '' : 's'} (${parts.join(', ')}).`;
}

function snapshotOutputScene(scene, plugs) {
  return {
    parts: scene.parts.map(clonePart),
    wires: scene.wires.map(cloneWire),
    plugs: plugs.map((p) => ({ a: String(p.a), b: String(p.b) })),
  };
}

export async function editCircuit(ctx, input, preview = false) {
  if (!ctx || typeof ctx !== 'object' || !ctx.bench || typeof ctx.bench !== 'object') {
    throw new Error('Invalid edit context: bench is required.');
  }
  const bench = ctx.bench;
  if (!bench.scene || !Array.isArray(bench.scene.parts) || !Array.isArray(bench.scene.wires)) {
    throw new Error('Invalid edit context: bench.scene is unavailable.');
  }
  if (
    typeof bench.travel !== 'function' ||
    typeof bench.free !== 'function' ||
    typeof bench.nextWire !== 'function' ||
    typeof bench.colorOf !== 'function' ||
    typeof bench.wiresOf !== 'function' ||
    typeof bench.findFit !== 'function' ||
    typeof bench.plugs !== 'function'
  ) {
    throw new Error('Invalid edit context: bench is missing required Bench3D methods.');
  }
  if (!isPlainObject(input)) throw new Error('Input must be a plain object with { operations }.');
  assertNoExtraKeys(input, new Set(['operations']), 'input');
  if (!Array.isArray(input.operations)) throw new Error('input.operations must be an array.');
  if (input.operations.length < 1 || input.operations.length > LIMITS.maxOperations) {
    throw new Error(`input.operations must contain between 1 and ${LIMITS.maxOperations} operations.`);
  }
  const isPreview = Boolean(preview);
  if (!isPreview && bench.drag) {
    throw new Error('Cannot commit circuit edits while a drag interaction is active.');
  }

  const getInfo = createPartProbeCache(bench);
  const stage = cloneScene(bench.scene);
  const warnings = [];
  const results = [];

  for (let i = 0; i < input.operations.length; i++) {
    const r = validateAndApplyOperation(bench, stage, getInfo, input.operations[i], i, warnings);
    results.push(r);
  }

  const finalView = makeStageView(bench, stage, getInfo);
  const plannedPlugs = finalView.plugs();

  if (warnings.length > LIMITS.maxWarnings) {
    warnings.length = LIMITS.maxWarnings;
  }

  if (isPreview) {
    const outScene = snapshotOutputScene(stage, plannedPlugs);
    return {
      ok: true,
      preview: true,
      committed: false,
      operationsApplied: results.length,
      summary: summarize(results, true),
      results,
      warnings,
      counts: {
        parts: outScene.parts.length,
        wires: outScene.wires.length,
        plugs: outScene.plugs.length,
      },
      scene: outScene,
    };
  }

  const prevScene = cloneScene(bench.scene);
  const commitScene = cloneScene(stage);

  try {
    bench.travel(commitScene);
  } catch (err) {
    try {
      bench.travel(prevScene);
    } catch {
      // Preserve original transaction failure.
    }
    throw err instanceof Error ? err : new Error(String(err));
  }

  const committedPlugs = bench.plugs();
  const outScene = snapshotOutputScene(bench.scene, committedPlugs);
  return {
    ok: true,
    preview: false,
    committed: true,
    operationsApplied: results.length,
    summary: summarize(results, false),
    results,
    warnings,
    counts: {
      parts: outScene.parts.length,
      wires: outScene.wires.length,
      plugs: outScene.plugs.length,
    },
    scene: outScene,
  };
}
