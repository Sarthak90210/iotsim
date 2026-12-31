import {arduinoOnly, isEsp32, programmable} from './firmware.js';
// Agent-facing project, firmware, checkpoint, and simulator build actions using existing app.js services.
// Pure ESM with zero filesystem, shell, network, or logging side effects.

const PROJECT_NAME_RE = /^[A-Za-z0-9_-]{1,63}$/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PART_KIND_RE = /^[a-z0-9_-]{1,32}$/;
const PIN_NAME_RE = /^[A-Za-z0-9_+.-]{1,32}$/;
const LOOSE_END_RE = /^@[a-z]{1,16},-?\d{1,6},-?\d{1,6},-?\d{1,6},-?\d{1,5},-?\d{1,5},-?\d{1,5}$/;
const WIRE_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CHECKPOINT_ID_RE = /^cp-[1-9]\d{0,9}$/;
const CURSOR_RE = /^c:(0|[1-9]\d{0,8})$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOP_KEYS = new Set(['scene', 'code', 'probes', 'flash', 'guide']);
const ALLOWED_GUIDE_KEYS = new Set(['title', 'goal', 'try', 'look', 'closed']);
const ALLOWED_ABOUT_KEYS = new Set(['title', 'goal', 'needs', 'try', 'look']);
const ALLOWED_SCENE_KEYS = new Set(['parts', 'wires', 'plugs']);
const ALLOWED_PART_KEYS = new Set(['id', 'kind', 'name', 'props', 'pose', 'schematic']);
const ALLOWED_POSE_KEYS = new Set(['x', 'y', 'z', 'r', 'q', 'in']);
const ALLOWED_SCHEMATIC_KEYS = new Set(['x', 'y', 'rot', 'nets', 'flags', 'folded']);
const VALID_SCHEMATIC_ROTS = new Set([0, 90, 180, 270]);
const VALID_SCHEMATIC_FLAGS = new Set(['gnd', 'pwr']);
const ALLOWED_WIRE_KEYS = new Set(['a', 'b', 'color', 'bend']);
const ALLOWED_CODE_KEYS = new Set(['lang', 'source', 'python', 'path']);
const ALLOWED_LANGS = new Set(['arduino', 'python']);
const LANG_FIELDS = { arduino: 'source', python: 'python' };

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_PROJECT_BYTES = 1024 * 1024;
const MAX_PARTS = 200;
const MAX_WIRES = 500;
const MAX_PLUGS = 500;
const MAX_PROBES = 6;
const MAX_CODE_BOARDS = 32;
const MAX_PROPS_PER_PART = 64;
const MAX_PROP_KEY_LEN = 64;
const MAX_PROP_STRING_LEN = 256;
const MAX_PART_NAME_LEN = 64;
const MAX_SCHEMATIC_COORD = 100000;
const MAX_SCHEMATIC_MAP_ENTRIES = 64;
const MAX_SCHEMATIC_NET_LEN = 64;
const MAX_CHECKPOINTS_PER_PROJECT = 50;
const MAX_LABEL_LEN = 80;
const MAX_GUIDE_TEXT_LEN = 400;
const MAX_CURSOR_LEN = 64;
const MAX_LOG_ENTRIES = 20;
const MAX_LOG_CHARS = 4000;
const MAX_RENAME_WAIT_MS = 3000;
const MAX_BUILD_WAIT_MS = 30000;
// What the server keeps for each kind of board; the limits are those of lab/src/bench/persistent.rs.
const MAX_FLASH_BYTES = 512 * 1024, MAX_ALL_FLASH_BYTES = 2 * 1024 * 1024;
const ESP_SECTORS = { esp32: 1024, esp32s3: 2048, esp32c3: 1024 }, LX106_SECTORS = 1024;
const AVR_MEMORY = { uno: { eeprom: 1024, pages: 256, page: 128 }, nano: { eeprom: 1024, pages: 256, page: 128 }, promini: { eeprom: 1024, pages: 256, page: 128 }, mega: { eeprom: 4096, pages: 1024, page: 256 } };
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const base64DecodedBytes = s => {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
};
const isCatalogArduinoOnly = (kind, cat) => arduinoOnly(kind) || (Boolean(cat?.params?.firmware) && !isEsp32(kind) && !/MicroPython/i.test(cat?.note || ''));
const isCatalogProgrammable = (part, cat) => programmable(part) || (Boolean(cat?.params?.firmware) && part?.props?.firmware === true);
const POLL_INTERVAL_MS = 20;

const UTF8 = new TextEncoder();
const DEFAULT_STORE_KEY = {};
const STORES = new WeakMap();

const VALID_TOOLS = new Set([
  'list_projects',
  'inspect_project',
  'create_project',
  'manage_project',
  'edit_firmware',
  'build_and_run',
]);

const MANAGE_ACTIONS = new Set([
  'open',
  'save',
  'duplicate',
  'rename',
  'checkpoint',
  'restore',
  'undo',
  'redo',
  'export_json',
  'import_json',
]);

const utf8Bytes = text => UTF8.encode(text).length;

function truncateUtf8(text, maxBytes) {
  if (utf8Bytes(text) <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = utf8Bytes(ch);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownKeys(obj) {
  return Object.keys(obj);
}

function assertSafeKeys(obj, label, allowed = null) {
  for (const key of ownKeys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`${label} contains forbidden key "${key}".`);
    if (allowed && !allowed.has(key)) throw new Error(`${label} contains unexpected key "${key}".`);
  }
}

function isSafeProjectName(value) {
  return typeof value === 'string' && PROJECT_NAME_RE.test(value) && !RESERVED_NAME_RE.test(value);
}

function assertSafeProjectName(value, label = 'Project name') {
  if (!isSafeProjectName(value)) {
    throw new Error(`${label} must be 1-63 ASCII letters, digits, underscores, or hyphens and not a reserved device name.`);
  }
  return value;
}

function assertSafeId(value, label = 'ID') {
  if (typeof value !== 'string' || !PROJECT_NAME_RE.test(value)) {
    throw new Error(`${label} must be 1-63 ASCII letters, digits, underscores, or hyphens.`);
  }
  return value;
}

function isSafePinName(pin) {
  return (
    typeof pin === 'string' &&
    !FORBIDDEN_KEYS.has(pin) &&
    PIN_NAME_RE.test(pin) &&
    !pin.startsWith('.') &&
    !pin.endsWith('.') &&
    !pin.includes('..')
  );
}

function isSafeEndpoint(value) {
  if (typeof value !== 'string' || !value || value.length > 100) return false;
  if (value.startsWith('@')) return LOOSE_END_RE.test(value);
  const dot = value.indexOf('.');
  if (dot <= 0 || dot === value.length - 1) return false;
  const partId = value.slice(0, dot);
  const pin = value.slice(dot + 1);
  if (!PROJECT_NAME_RE.test(partId)) return false;
  return isSafePinName(pin);
}

function assertSafeSource(value, label = 'Source') {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`);
  const bytes = utf8Bytes(value);
  if (bytes > MAX_SOURCE_BYTES) throw new Error(`${label} exceeds ${MAX_SOURCE_BYTES} bytes.`);
  return bytes;
}

function assertSafeLabel(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new Error('Checkpoint label must be a string.');
  if (value.length > MAX_LABEL_LEN) throw new Error(`Checkpoint label must be at most ${MAX_LABEL_LEN} characters.`);
  if (CONTROL_CHAR_RE.test(value)) throw new Error('Checkpoint label must not contain control characters.');
  return value.trim();
}

function assertPlainArgs(args) {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) throw new Error('Arguments must be a plain object.');
  assertSafeKeys(args, 'Arguments');
  return args;
}

function assertNoExtraArgs(args, allowed) {
  for (const key of ownKeys(args)) {
    if (!allowed.has(key)) throw new Error(`Unexpected argument "${key}".`);
  }
}

function parseLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}.`);
  }
  return value;
}

function parseCursor(value, total) {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || value.length > MAX_CURSOR_LEN || !CURSOR_RE.test(value)) {
    throw new Error('Invalid pagination cursor.');
  }
  const offset = Number(value.slice(2));
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) {
    throw new Error('Pagination cursor is out of range.');
  }
  return offset;
}

function paginate(items, limit, cursor) {
  const offset = parseCursor(cursor, items.length);
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    items: page,
    total: items.length,
    nextCursor: nextOffset < items.length ? `c:${nextOffset}` : null,
  };
}

function sanitizeFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function validateWire(wire, label) {
  if (!isPlainObject(wire)) throw new Error(`${label} must be an object.`);
  assertSafeKeys(wire, label, ALLOWED_WIRE_KEYS);
  if (!isSafeEndpoint(wire.a)) throw new Error(`${label}.a is not a valid pin or loose wire endpoint.`);
  if (!isSafeEndpoint(wire.b)) throw new Error(`${label}.b is not a valid pin or loose wire endpoint.`);
  const out = { a: wire.a, b: wire.b };
  if (wire.bend !== undefined) {
    if (!Array.isArray(wire.bend) || wire.bend.length !== 2 || !wire.bend.every(n => Number.isFinite(n) && Math.abs(n) <= 180)) {
      throw new Error(`${label}.bend must contain two offsets within 180 mm.`);
    }
    out.bend = [...wire.bend];
  }
  if (wire.color !== undefined) {
    if (typeof wire.color !== 'string' || (wire.color !== '' && !WIRE_COLOR_RE.test(wire.color))) {
      throw new Error(`${label}.color must be empty or a #RRGGBB hex color.`);
    }
    out.color = wire.color;
  }
  return out;
}

function validateSchematicMap(raw, label, validateValue) {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  assertSafeKeys(raw, label);
  const keys = ownKeys(raw);
  if (keys.length > MAX_SCHEMATIC_MAP_ENTRIES) {
    throw new Error(`${label} exceeds ${MAX_SCHEMATIC_MAP_ENTRIES} entries.`);
  }
  const out = {};
  for (const pin of keys) {
    if (!isSafePinName(pin)) {
      throw new Error(`${label} contains invalid pin key "${pin}".`);
    }
    out[pin] = validateValue(raw[pin], `${label}.${pin}`);
  }
  return out;
}

function validateSchematic(raw, label) {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  assertSafeKeys(raw, label, ALLOWED_SCHEMATIC_KEYS);
  const x = sanitizeFiniteNumber(raw.x, `${label}.x`);
  const y = sanitizeFiniteNumber(raw.y, `${label}.y`);
  if (x < -MAX_SCHEMATIC_COORD || x > MAX_SCHEMATIC_COORD) {
    throw new Error(`${label}.x must be between -${MAX_SCHEMATIC_COORD} and ${MAX_SCHEMATIC_COORD}.`);
  }
  if (y < -MAX_SCHEMATIC_COORD || y > MAX_SCHEMATIC_COORD) {
    throw new Error(`${label}.y must be between -${MAX_SCHEMATIC_COORD} and ${MAX_SCHEMATIC_COORD}.`);
  }
  const rot = sanitizeFiniteNumber(raw.rot, `${label}.rot`);
  if (!VALID_SCHEMATIC_ROTS.has(rot)) {
    throw new Error(`${label}.rot must be 0, 90, 180, or 270.`);
  }
  const out = { x, y, rot };
  if (raw.nets !== undefined) {
    out.nets = validateSchematicMap(raw.nets, `${label}.nets`, (v, field) => {
      if (typeof v !== 'string' || !v.trim() || v.length > MAX_SCHEMATIC_NET_LEN || CONTROL_CHAR_RE.test(v)) {
        throw new Error(`${field} must be a non-empty printable string up to ${MAX_SCHEMATIC_NET_LEN} characters.`);
      }
      return v;
    });
  }
  if (raw.flags !== undefined) {
    out.flags = validateSchematicMap(raw.flags, `${label}.flags`, (v, field) => {
      if (typeof v !== 'string' || !VALID_SCHEMATIC_FLAGS.has(v)) {
        throw new Error(`${field} must be "gnd" or "pwr".`);
      }
      return v;
    });
  }
  if (raw.folded !== undefined) {
    out.folded = validateSchematicMap(raw.folded, `${label}.folded`, (v, field) => {
      if (typeof v !== 'boolean') {
        throw new Error(`${field} must be a boolean.`);
      }
      return v;
    });
  }
  return out;
}

function validateGuide(raw, label = 'guide') {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  assertSafeKeys(raw, label, ALLOWED_GUIDE_KEYS);
  const out = {};
  for (const key of ['title', 'goal', 'try', 'look']) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || raw[key].length > MAX_GUIDE_TEXT_LEN || CONTROL_CHAR_RE.test(raw[key])) {
      throw new Error(`${label}.${key} must be printable text up to ${MAX_GUIDE_TEXT_LEN} characters.`);
    }
    out[key] = raw[key];
  }
  if (raw.closed !== undefined) {
    if (typeof raw.closed !== 'boolean') throw new Error(`${label}.closed must be a boolean.`);
    out.closed = raw.closed;
  }
  return out;
}

function sanitizeExampleAbout(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  for (const key of ['title', 'goal', 'try', 'look']) {
    if (typeof raw[key] === 'string' && !CONTROL_CHAR_RE.test(raw[key]) && ALLOWED_ABOUT_KEYS.has(key)) {
      out[key] = raw[key].slice(0, MAX_GUIDE_TEXT_LEN);
    }
  }
  if (typeof raw.needs === 'string' && !CONTROL_CHAR_RE.test(raw.needs)) {
    out.needs = raw.needs.slice(0, MAX_GUIDE_TEXT_LEN);
  } else if (Array.isArray(raw.needs)) {
    const cleanNeeds = raw.needs
      .filter(n => typeof n === 'string' && !CONTROL_CHAR_RE.test(n))
      .slice(0, 16)
      .map(n => n.slice(0, MAX_GUIDE_TEXT_LEN));
    if (cleanNeeds.length) out.needs = cleanNeeds;
  }
  return ownKeys(out).length ? out : undefined;
}

function validatePart(part, label, seenIds, knownKinds) {
  if (!isPlainObject(part)) throw new Error(`${label} must be an object.`);
  assertSafeKeys(part, label, ALLOWED_PART_KEYS);
  const id = assertSafeId(part.id, `${label}.id`);
  if (seenIds.has(id)) throw new Error(`Duplicate part id "${id}".`);
  seenIds.add(id);

  if (typeof part.kind !== 'string' || !PART_KIND_RE.test(part.kind)) {
    throw new Error(`${label}.kind must be a valid part identifier.`);
  }
  if (knownKinds && !knownKinds.has(part.kind)) {
    throw new Error(`Unknown part kind "${part.kind}".`);
  }

  const out = { id, kind: part.kind };
  if (part.name !== undefined) {
    if (typeof part.name !== 'string' || part.name.length > MAX_PART_NAME_LEN || CONTROL_CHAR_RE.test(part.name)) {
      throw new Error(`${label}.name must be a string up to ${MAX_PART_NAME_LEN} printable characters.`);
    }
    out.name = part.name;
  }

  const props = {};
  if (part.props !== undefined) {
    if (!isPlainObject(part.props)) throw new Error(`${label}.props must be an object.`);
    assertSafeKeys(part.props, `${label}.props`);
    const propKeys = ownKeys(part.props);
    if (propKeys.length > MAX_PROPS_PER_PART) {
      throw new Error(`${label}.props exceeds ${MAX_PROPS_PER_PART} entries.`);
    }
    for (const k of propKeys) {
      if (k.length === 0 || k.length > MAX_PROP_KEY_LEN || CONTROL_CHAR_RE.test(k)) {
        throw new Error(`${label}.props contains invalid key.`);
      }
      const v = part.props[k];
      if (typeof v === 'boolean') {
        props[k] = v;
      } else if (typeof v === 'number') {
        props[k] = sanitizeFiniteNumber(v, `${label}.props.${k}`);
      } else if (typeof v === 'string') {
        if (v.length > MAX_PROP_STRING_LEN || v.includes('\0')) {
          throw new Error(`${label}.props.${k} exceeds ${MAX_PROP_STRING_LEN} characters or contains NUL.`);
        }
        props[k] = v;
      } else {
        throw new Error(`${label}.props.${k} must be a boolean, finite number, or string.`);
      }
    }
  }
  out.props = props;

  const pose = {};
  if (part.pose !== undefined) {
    if (!isPlainObject(part.pose)) throw new Error(`${label}.pose must be an object.`);
    assertSafeKeys(part.pose, `${label}.pose`, ALLOWED_POSE_KEYS);
    for (const axis of ['x', 'y', 'z', 'r']) {
      if (part.pose[axis] !== undefined) {
        pose[axis] = sanitizeFiniteNumber(part.pose[axis], `${label}.pose.${axis}`);
      }
    }
    if (part.pose.q !== undefined) {
      if (!Array.isArray(part.pose.q) || part.pose.q.length !== 4) {
        throw new Error(`${label}.pose.q must be an array of 4 finite numbers.`);
      }
      pose.q = part.pose.q.map((v, i) => sanitizeFiniteNumber(v, `${label}.pose.q[${i}]`));
    }
    if (part.pose.in !== undefined) {
      pose.in = assertSafeId(part.pose.in, `${label}.pose.in`);
    }
  }
  out.pose = pose;
  if (part.schematic !== undefined) {
    out.schematic = validateSchematic(part.schematic, `${label}.schematic`);
  }
  return out;
}

export function validateAndCloneProjectData(raw, options = {}) {
  const knownKinds = options.knownKinds instanceof Set
    ? options.knownKinds
    : Array.isArray(options.knownKinds)
      ? new Set(options.knownKinds)
      : null;

  if (!isPlainObject(raw)) throw new Error('Project data must be a plain object.');
  assertSafeKeys(raw, 'Project data', ALLOWED_TOP_KEYS);

  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new Error('Project data is not valid JSON.');
  }
  if (typeof serialized !== 'string' || utf8Bytes(serialized) > MAX_PROJECT_BYTES) {
    throw new Error(`Project data exceeds ${MAX_PROJECT_BYTES} bytes.`);
  }

  if (!isPlainObject(raw.scene)) throw new Error('Project data.scene must be an object.');
  assertSafeKeys(raw.scene, 'Project data.scene', ALLOWED_SCENE_KEYS);
  if (!Array.isArray(raw.scene.parts)) throw new Error('Project data.scene.parts must be an array.');
  if (!Array.isArray(raw.scene.wires)) throw new Error('Project data.scene.wires must be an array.');
  if (raw.scene.parts.length > MAX_PARTS) throw new Error(`Project exceeds ${MAX_PARTS} parts.`);
  if (raw.scene.wires.length > MAX_WIRES) throw new Error(`Project exceeds ${MAX_WIRES} wires.`);

  const seenIds = new Set();
  const parts = raw.scene.parts.map((part, i) => validatePart(part, `scene.parts[${i}]`, seenIds, knownKinds));
  const wires = raw.scene.wires.map((wire, i) => validateWire(wire, `scene.wires[${i}]`));
  const scene = { parts, wires };

  if (raw.scene.plugs !== undefined) {
    if (!Array.isArray(raw.scene.plugs)) throw new Error('Project data.scene.plugs must be an array.');
    if (raw.scene.plugs.length > MAX_PLUGS) throw new Error(`Project exceeds ${MAX_PLUGS} plugs.`);
    scene.plugs = raw.scene.plugs.map((plug, i) => validateWire(plug, `scene.plugs[${i}]`));
  }

  const code = {};
  if (raw.code !== undefined) {
    if (!isPlainObject(raw.code)) throw new Error('Project data.code must be an object.');
    assertSafeKeys(raw.code, 'Project data.code');
    const boardKeys = ownKeys(raw.code);
    if (boardKeys.length > MAX_CODE_BOARDS) {
      throw new Error(`Project code exceeds ${MAX_CODE_BOARDS} boards.`);
    }
    for (const boardId of boardKeys) {
      assertSafeId(boardId, `code board id "${boardId}"`);
      const entry = raw.code[boardId];
      if (!isPlainObject(entry)) throw new Error(`code.${boardId} must be an object.`);
      assertSafeKeys(entry, `code.${boardId}`, ALLOWED_CODE_KEYS);

      if (entry.path !== undefined && entry.path !== null) {
        if (typeof entry.path !== 'string') {
          throw new Error(`code.${boardId}.path must be a string.`);
        }
        if (entry.path.length > 0) {
          throw new Error(`File-mode path on board "${boardId}" is rejected.`);
        }
      }

      const lang = entry.lang === undefined ? 'arduino' : entry.lang;
      if (lang === 'file') {
        throw new Error(`File-mode board "${boardId}" is rejected.`);
      }
      if (!ALLOWED_LANGS.has(lang)) {
        throw new Error(`Unsupported firmware language "${String(lang)}" on board "${boardId}".`);
      }

      const cleanEntry = { lang };
      if (entry.source !== undefined) {
        assertSafeSource(entry.source, `code.${boardId}.source`);
        cleanEntry.source = entry.source;
      }
      if (entry.python !== undefined) {
        assertSafeSource(entry.python, `code.${boardId}.python`);
        cleanEntry.python = entry.python;
      }
      code[boardId] = cleanEntry;
    }
  }

  const clean = { scene, code };
  if (raw.probes !== undefined) {
    if (raw.probes === null) {
      clean.probes = null;
    } else {
      if (!Array.isArray(raw.probes)) throw new Error('Project data.probes must be an array or null.');
      if (raw.probes.length > MAX_PROBES) throw new Error(`Project exceeds ${MAX_PROBES} probes.`);
      clean.probes = raw.probes.map((probe, i) => {
        if (typeof probe !== 'string' || probe.startsWith('@') || !isSafeEndpoint(probe)) {
          throw new Error(`probes[${i}] is not a valid pin reference.`);
        }
        return probe;
      });
    }
  }

  // The saved memory of the boards: a plain sector map for the ESP8266, {kind, layout, sectors} for the ESP32,
  // {kind, eeprom, flash?} for the AVRs. Trailing 0xff bytes of a sector are left out, so a sector can be empty.
  if (raw.flash !== undefined) {
    if (!isPlainObject(raw.flash)) throw new Error('Project data.flash must be an object.');
    assertSafeKeys(raw.flash, 'Project data.flash');
    if (ownKeys(raw.flash).length > MAX_CODE_BOARDS) throw new Error(`Project flash exceeds ${MAX_CODE_BOARDS} boards.`);
    const kindsById = new Map(parts.map(p => [p.id, p.kind]));
    clean.flash = {};
    let allBytes = 0;
    for (const boardId of ownKeys(raw.flash)) {
      assertSafeId(boardId, `flash board id "${boardId}"`);
      const entry = raw.flash[boardId], at = `flash.${boardId}`, kind = kindsById.get(boardId);
      if (!isPlainObject(entry)) throw new Error(`${at} must be an object.`);
      if (!kind) throw new Error(`${at} does not match any part in scene.parts.`);
      let bytes = 0;
      const data = (text, where, least, most) => {
        const size = typeof text === 'string' && BASE64_RE.test(text) ? base64DecodedBytes(text) : -1;
        if (size < least || size > most) throw new Error(`${where} must be base64 of ${least === most ? most : `${least} to ${most}`} bytes.`);
        if ((bytes += size) > MAX_FLASH_BYTES) throw new Error(`${at} exceeds ${MAX_FLASH_BYTES} decoded bytes.`);
        return text;
      };
      const blocks = (map, where, count, least, most) => {
        if (!isPlainObject(map)) throw new Error(`${where} must be an object.`);
        assertSafeKeys(map, where);
        return Object.fromEntries(ownKeys(map).map(n => {
          if (!/^(?:0|[1-9]\d{0,4})$/.test(n) || +n >= count) throw new Error(`${where} has an invalid number "${n}".`);
          return [n, data(map[n], `${where}["${n}"]`, least, most)];
        }));
      };
      if (ESP_SECTORS[kind] || AVR_MEMORY[kind]) {
        if (entry.kind !== kind) throw new Error(`${at} must be tagged with the kind of its board, "${kind}".`);
      } else if (kind !== 'nodemcu' && kind !== 'd1mini') {
        throw new Error(`Part "${boardId}" (${kind}) does not support saved flash data.`);
      } else if (Object.hasOwn(entry, 'kind')) {
        throw new Error(`${at} must be a plain sector map, as "${boardId}" is an ESP8266 board.`);
      }
      if (ESP_SECTORS[kind]) {
        assertSafeKeys(entry, at, new Set(['kind', 'layout', 'sectors']));
        if (typeof entry.layout !== 'string' || !/^[0-9a-f]{64}$/.test(entry.layout)) throw new Error(`${at}.layout must be the 64 hexadecimal digits of a partition layout.`);
        clean.flash[boardId] = { kind, layout: entry.layout, sectors: blocks(entry.sectors, `${at}.sectors`, ESP_SECTORS[kind], 0, 4096) };
      } else if (AVR_MEMORY[kind]) {
        assertSafeKeys(entry, at, new Set(['kind', 'eeprom', 'flash', 'image']));
        const chip = AVR_MEMORY[kind], kept = clean.flash[boardId] = { kind, eeprom: data(entry.eeprom, `${at}.eeprom`, 0, chip.eeprom) };
        if (entry.flash !== undefined) kept.flash = blocks(entry.flash, `${at}.flash`, chip.pages, chip.page, chip.page);
        if (entry.image !== undefined) {
          if (typeof entry.image !== 'string' || !/^[0-9a-f]{64}$/.test(entry.image)) throw new Error(`${at}.image must be the 64 hexadecimal digits that name a program.`);
          kept.image = entry.image;
        }
      } else {
        clean.flash[boardId] = blocks(entry, at, LX106_SECTORS, 0, 4096);
      }
      if ((allBytes += bytes) > MAX_ALL_FLASH_BYTES) throw new Error(`Project data.flash exceeds ${MAX_ALL_FLASH_BYTES} decoded bytes.`);
    }
  }

  if (raw.guide !== undefined) {
    clean.guide = validateGuide(raw.guide, 'Project data.guide');
  }

  const cleanBytes = utf8Bytes(JSON.stringify(clean));
  if (cleanBytes > MAX_PROJECT_BYTES) {
    throw new Error(`Sanitized project data exceeds ${MAX_PROJECT_BYTES} bytes.`);
  }
  return clean;
}

function getStore(ctx) {
  const key = ctx?.bench && typeof ctx.bench === 'object' ? ctx.bench : DEFAULT_STORE_KEY;
  let store = STORES.get(key);
  if (!store) {
    store = { seq: 0, byProject: new Map() };
    STORES.set(key, store);
  }
  return store;
}

function projectCheckpoints(ctx, projectName) {
  return getStore(ctx).byProject.get(projectName) || [];
}

function migrateCheckpoints(ctx, fromName, toName) {
  const store = getStore(ctx);
  const list = store.byProject.get(fromName);
  if (!list) return;
  store.byProject.delete(fromName);
  const existing = store.byProject.get(toName) || [];
  const merged = [...existing, ...list.map(cp => ({ ...cp, project: toName }))];
  while (merged.length > MAX_CHECKPOINTS_PER_PROJECT) merged.shift();
  store.byProject.set(toName, merged);
}



function boardsOf(ctx) {
  const parts = ctx.data?.scene?.parts;
  const fromCatalog = Array.isArray(parts)
    ? parts.filter(p => isCatalogProgrammable(p, ctx.catalog?.[p?.kind]) && typeof p.id === 'string').map(p => p.id)
    : [];
  if (typeof ctx.boards === 'function') {
    const list = ctx.boards();
    if (Array.isArray(list)) {
      const merged = new Set(list.filter(id => typeof id === 'string'));
      for (const id of fromCatalog) merged.add(id);
      return [...merged];
    }
  }
  return fromCatalog;
}

function dataCounts(data, catalog = null) {
  const parts = Array.isArray(data?.scene?.parts) ? data.scene.parts : [];
  const wires = Array.isArray(data?.scene?.wires) ? data.scene.wires : [];
  const plugs = Array.isArray(data?.scene?.plugs) ? data.scene.plugs : [];
  const probes = Array.isArray(data?.probes) ? data.probes : [];
  const boardCount = parts.filter(p => isCatalogProgrammable(p, catalog?.[p?.kind])).length;
  return {
    boardCount,
    partCount: parts.length,
    wireCount: wires.length,
    plugCount: plugs.length,
    probeCount: probes.length,
  };
}

function assertCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new Error('Context object is required.');
}

function assertActiveProject(ctx, expectedProject = undefined, allowEmpty = false) {
  const active = typeof ctx.project === 'string' ? ctx.project : '';
  if (expectedProject !== undefined) {
    assertSafeProjectName(expectedProject, 'project');
    if (active && active !== expectedProject) {
      throw new Error(`Active project "${active}" does not match requested project "${expectedProject}".`);
    }
    if (!allowEmpty && active !== expectedProject) {
      throw new Error(`Requested project "${expectedProject}" is not the active project.`);
    }
  }
  if (!allowEmpty) {
    if (!active) throw new Error('No active project is open.');
    assertSafeProjectName(active, 'Active project');
  } else if (active) {
    assertSafeProjectName(active, 'Active project');
  }
  return active;
}

function assertSafeApiPath(path) {
  if (
    path === '/api/projects' ||
    path === '/api/examples' ||
    path === '/api/examples?meta=1' ||
    /^\/api\/(projects|examples)\/[A-Za-z0-9_-]{1,63}$/.test(path)
  ) {
    return path;
  }
  throw new Error('Blocked unsafe API path.');
}

async function fetchExampleList(ctx) {
  try {
    const raw = await fetchJson(ctx, '/api/examples?meta=1');
    if (isPlainObject(raw) && Array.isArray(raw.examples)) {
      const byName = new Map();
      for (const entry of raw.examples) {
        if (!isPlainObject(entry) || !isSafeProjectName(entry.name)) continue;
        const about = sanitizeExampleAbout(entry.about);
        byName.set(entry.name, about ? { name: entry.name, about } : { name: entry.name });
      }
      const items = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
      const cores = Array.isArray(raw.cores)
        ? raw.cores.filter(c => typeof c === 'string' && !CONTROL_CHAR_RE.test(c)).slice(0, 32).map(c => c.slice(0, 64))
        : undefined;
      const arduinoCli = typeof raw.arduinoCli === 'boolean' ? raw.arduinoCli : undefined;
      return { items, cores, arduinoCli };
    }
    if (Array.isArray(raw)) {
      const items = [...new Set(raw.filter(isSafeProjectName))].sort().map(name => ({ name }));
      return { items, cores: undefined, arduinoCli: undefined };
    }
  } catch {
    // Older server without meta endpoint: fall back to the plain list below.
  }
  const names = await fetchNameList(ctx, '/api/examples');
  return { items: names.map(name => ({ name })), cores: undefined, arduinoCli: undefined };
}

async function fetchJson(ctx, path) {
  assertSafeApiPath(path);
  if (typeof ctx.get !== 'function') throw new Error('Context get() service is unavailable.');
  return ctx.get(path);
}

async function fetchNameList(ctx, path) {
  const raw = await fetchJson(ctx, path);
  if (!Array.isArray(raw)) throw new Error(`Expected array from ${path}.`);
  return [...new Set(raw.filter(isSafeProjectName))].sort();
}

function buildStatusOf(ctx, boardId) {
  const raw = ctx.builds?.[boardId];
  if (!raw || typeof raw !== 'object') return { state: 'idle', why: null, line: null };
  const state = ['started', 'done', 'failed'].includes(raw.state) ? raw.state : 'idle';
  const why = typeof raw.why === 'string' ? raw.why.slice(0, 512) : null;
  const line = Number.isInteger(raw.line) && raw.line >= 1 ? raw.line : null;
  return { state, why, line };
}

function inspectCodeEntry(data, boardId) {
  const raw = isPlainObject(data?.code) && Object.prototype.hasOwnProperty.call(data.code, boardId)
    ? data.code[boardId]
    : null;
  if (!isPlainObject(raw)) {
    return {
      exists: false,
      lang: 'arduino',
      fileMode: false,
      hasExternalPath: false,
      field: 'source',
      text: null,
      bytes: 0,
    };
  }
  const hasExternalPath = typeof raw.path === 'string' && raw.path.length > 0;
  const rawLang = raw.lang === undefined ? 'arduino' : raw.lang;
  const fileMode = rawLang === 'file' || hasExternalPath;
  const lang = rawLang === 'arduino' || rawLang === 'python' || rawLang === 'file' ? rawLang : 'unknown';
  const field = lang === 'python' ? 'python' : 'source';
  const text = !fileMode && typeof raw[field] === 'string' ? raw[field] : null;
  return {
    exists: true,
    lang,
    fileMode,
    hasExternalPath,
    field,
    text,
    bytes: text === null ? 0 : utf8Bytes(text),
  };
}

function sanitizeLogs(rawLogs) {
  if (!Array.isArray(rawLogs)) return { logCount: 0, recentLogs: [] };
  const tail = rawLogs.slice(-MAX_LOG_ENTRIES);
  const out = [];
  let budget = MAX_LOG_CHARS;
  for (let i = tail.length - 1; i >= 0 && budget > 0; i--) {
    const entry = tail[i];
    const text = Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0] : '';
    const kind = Array.isArray(entry) && typeof entry[1] === 'string' ? entry[1].slice(0, 32) : 'serial';
    const slice = text.length > budget ? text.slice(text.length - budget) : text;
    budget -= slice.length;
    out.unshift({ kind, text: slice });
  }
  return { logCount: rawLogs.length, recentLogs: out };
}

function sanitizeFaults(rawFaults) {
  if (!Array.isArray(rawFaults)) return [];
  return rawFaults
    .filter(f => typeof f === 'string')
    .slice(0, MAX_LIMIT)
    .map(f => f.slice(0, 512));
}

function hasFileModeBoard(data) {
  if (!isPlainObject(data?.code)) return false;
  for (const boardId of ownKeys(data.code)) {
    const entry = data.code[boardId];
    if (!isPlainObject(entry)) continue;
    if (entry.lang === 'file') return true;
    if (typeof entry.path === 'string' && entry.path.length > 0) return true;
  }
  return false;
}

function assertBoardExists(ctx, requestedBoard) {
  const boardIds = boardsOf(ctx);
  if (!boardIds.length) throw new Error('Enable firmware on a board in the active project first.');
  const boardId = requestedBoard === undefined ? ctx.active : requestedBoard;
  if (typeof boardId !== 'string' || !boardId) {
    throw new Error('No active board is selected; specify board.');
  }
  assertSafeId(boardId, 'board');
  if (!boardIds.includes(boardId)) {
    throw new Error(`Board "${boardId}" does not exist in active project.`);
  }
  return boardId;
}

function syncModelsForCode(ctx, codeMap, partIds) {
  const models = ctx.models;
  if (!isPlainObject(models)) return;
  for (const key of ownKeys(models)) {
    const space = key.indexOf(' ');
    if (space <= 0) continue;
    const boardId = key.slice(0, space);
    const field = key.slice(space + 1);
    const model = models[key];
    const entry = codeMap[boardId];
    if (entry && partIds.has(boardId) && (field === 'source' || field === 'python')) {
      if (typeof entry[field] === 'string' && typeof model?.setValue === 'function') {
        if (typeof model.getValue !== 'function' || model.getValue() !== entry[field]) {
          model.setValue(entry[field]);
        }
      }
    } else {
      if (typeof model?.dispose === 'function') model.dispose();
      delete models[key];
    }
  }
}

function applySnapshot(ctx, cleanData, preferredActiveBoard) {
  if (!ctx.bench || typeof ctx.bench.travel !== 'function') {
    throw new Error('Context bench.travel() service is unavailable.');
  }
  if (!ctx.data || typeof ctx.data !== 'object') {
    throw new Error('Context data is unavailable.');
  }

  // Update data.code before calling model.setValue so editor change listeners see the restored state.
  const nextCode = {};
  for (const boardId of ownKeys(cleanData.code)) {
    const src = cleanData.code[boardId];
    nextCode[boardId] = {
      lang: src.lang,
      source: src.source ?? '',
      python: src.python ?? '',
      path: '',
    };
  }
  // What the boards that go away had stays until the scene changes, so that undo can bring it back.
  const kinds = new Map(cleanData.scene.parts.map(p => [p.id, p.kind])), partIds = new Set(kinds.keys()), nextFlash = JSON.parse(JSON.stringify(cleanData.flash ?? {}));
  const was = { code: ctx.data.code ?? {}, flash: ctx.data.flash ?? {} };
  // A board that another kind replaces under its name goes away as well.
  const leaving = new Map((ctx.data.scene?.parts ?? []).filter(p => kinds.get(p.id) !== p.kind).map(p => [p.id, { code: nextCode[p.id], flash: nextFlash[p.id] }]));
  const put = (all, id, value) => { if (value) all[id] = value; else delete all[id]; };
  for (const id of leaving.keys()) { put(nextCode, id, was.code[id]); put(nextFlash, id, was.flash[id]); }
  const keepFlash = () => { if (ownKeys(nextFlash).length) ctx.data.flash = nextFlash; else delete ctx.data.flash; };
  ctx.data.code = nextCode;
  keepFlash();
  if (cleanData.guide !== undefined) {
    ctx.data.guide = { ...cleanData.guide };
  } else {
    delete ctx.data.guide;
  }
  syncModelsForCode(ctx, nextCode, partIds);

  ctx.bench.travel(JSON.parse(JSON.stringify(cleanData.scene)));
  ctx.data.code = nextCode;
  for (const [id, own] of leaving) { put(nextCode, id, own.code); put(nextFlash, id, own.flash); }
  syncModelsForCode(ctx, nextCode, partIds);
  keepFlash();
  // The boards start again with the code and the saved data of the snapshot.
  ctx.reloadBoards?.();

  if (ctx.scope && Array.isArray(ctx.scope.channels) && typeof ctx.scope.toggle === 'function') {
    const desired = Array.isArray(cleanData.probes) ? cleanData.probes : [];
    const desiredSet = new Set(desired);
    for (const ch of [...ctx.scope.channels]) {
      if (ch && typeof ch.end === 'string' && !desiredSet.has(ch.end)) {
        ctx.scope.toggle(ch.end);
      }
    }
    const currentSet = new Set(ctx.scope.channels.map(ch => ch?.end));
    for (const end of desired) {
      if (!currentSet.has(end)) ctx.scope.toggle(end);
    }
  }

  const nextBoards = boardsOf(ctx);
  const nextActive = preferredActiveBoard && nextBoards.includes(preferredActiveBoard)
    ? preferredActiveBoard
    : (nextBoards[0] ?? null);
  if (nextActive && typeof ctx.show === 'function') ctx.show(nextActive);
  if (nextActive && typeof ctx.edit === 'function') ctx.edit();
}

async function flushSave(ctx) {
  if (typeof ctx.save === 'function') ctx.save();
  if (typeof ctx.finishSaving !== 'function') {
    throw new Error('Context finishSaving() service is unavailable.');
  }
  return Boolean(await ctx.finishSaving());
}

function makeUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function manageBaseOutput(action, project, activeProject, overrides = {}) {
  return {
    ok: true,
    preview: false,
    applied: false,
    action,
    project: project || null,
    activeProject: activeProject || null,
    target: null,
    checkpointId: null,
    saved: false,
    undoDepth: 0,
    redoDepth: 0,
    boardCount: 0,
    partCount: 0,
    wireCount: 0,
    exported: null,
    summary: '',
    ...overrides,
  };
}

/**
 * Synchronously captures an in-memory checkpoint of the active project's scene, code, and probes.
 * Returns the checkpoint ID (e.g. "cp-1"). Never mutates ctx or ctx.data.
 */
export function checkpoint(ctx, label = '') {
  assertCtx(ctx);
  const projectName = assertActiveProject(ctx);
  const cleanLabel = assertSafeLabel(label) || 'auto';
  const cleanData = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
  const counts = dataCounts(cleanData, ctx.catalog);
  const store = getStore(ctx);
  const id = `cp-${++store.seq}`;
  const entry = {
    id,
    project: projectName,
    label: cleanLabel,
    createdAt: new Date().toISOString(),
    activeBoard: typeof ctx.active === 'string' && ctx.active ? ctx.active : null,
    boardCount: counts.boardCount,
    partCount: counts.partCount,
    wireCount: counts.wireCount,
    data: cleanData,
  };
  let list = store.byProject.get(projectName);
  if (!list) {
    list = [];
    store.byProject.set(projectName, list);
  }
  list.push(entry);
  while (list.length > MAX_CHECKPOINTS_PER_PROJECT) list.shift();
  return id;
}

async function handleListProjects(ctx, args) {
  assertNoExtraArgs(args, new Set(['scope', 'limit', 'cursor']));
  const scope = args.scope === undefined ? 'projects' : args.scope;
  if (scope !== 'projects' && scope !== 'examples' && scope !== 'all') {
    throw new Error('scope must be "projects", "examples", or "all".');
  }
  const limit = parseLimit(args.limit);
  const activeProject = typeof ctx.project === 'string' && ctx.project ? ctx.project : null;

  const entries = [];
  let exampleCores;
  let exampleArduinoCli;
  if (scope === 'projects' || scope === 'all') {
    const names = await fetchNameList(ctx, '/api/projects');
    for (const name of names) {
      entries.push({ name, kind: 'project', active: name === activeProject });
    }
  }
  if (scope === 'examples' || scope === 'all') {
    const ex = await fetchExampleList(ctx);
    exampleCores = ex.cores;
    exampleArduinoCli = ex.arduinoCli;
    for (const entry of ex.items) {
      const row = { name: entry.name, kind: 'example', active: false };
      if (entry.about) row.about = entry.about;
      entries.push(row);
    }
  }

  const page = paginate(entries, limit, args.cursor);
  const out = {
    items: page.items,
    activeProject,
    total: page.total,
    nextCursor: page.nextCursor,
  };
  if (exampleCores !== undefined) out.cores = exampleCores;
  if (exampleArduinoCli !== undefined) out.arduinoCli = exampleArduinoCli;
  return out;
}

function handleInspectProject(ctx, args) {
  assertNoExtraArgs(args, new Set(['project', 'version', 'board', 'includeCode', 'includeScene', 'includeLogs', 'limit', 'cursor', 'section']));
  const projectName = assertActiveProject(ctx, args.project);
  const includeCode = args.includeCode === undefined ? true : Boolean(args.includeCode);
  const includeScene = args.includeScene === undefined ? false : Boolean(args.includeScene);
  const includeLogs = args.includeLogs === undefined ? false : Boolean(args.includeLogs);
  const limit = parseLimit(args.limit);
  const section = args.section === undefined ? 'boards' : args.section;
  if (!['boards', 'parts', 'wires', 'checkpoints'].includes(section)) {
    throw new Error('section must be "boards", "parts", "wires", or "checkpoints".');
  }

  const data = ctx.data;
  if (!isPlainObject(data) || !isPlainObject(data.scene)) {
    throw new Error('Active project data is unavailable.');
  }

  const allBoardIds = boardsOf(ctx);
  let targetBoardIds = allBoardIds;
  if (args.board !== undefined) {
    assertSafeId(args.board, 'board');
    if (!allBoardIds.includes(args.board)) {
      throw new Error(`Board "${args.board}" does not exist in active project.`);
    }
    targetBoardIds = [args.board];
  }

  const rawParts = Array.isArray(data.scene.parts) ? data.scene.parts : [];
  const rawWires = Array.isArray(data.scene.wires) ? data.scene.wires : [];
  const rawPlugs = Array.isArray(data.scene.plugs) ? data.scene.plugs : [];
  const rawProbes = Array.isArray(data.probes) ? data.probes.filter(p => typeof p === 'string').slice(0, MAX_PROBES) : [];
  const partNameMap = new Map(rawParts.map(p => [p?.id, typeof p?.name === 'string' && p.name ? p.name : p?.id]));

  const allCheckpoints = [...projectCheckpoints(ctx, projectName)].reverse().map(cp => ({
    id: cp.id,
    label: cp.label,
    createdAt: cp.createdAt,
    boardCount: cp.boardCount,
    partCount: cp.partCount,
    wireCount: cp.wireCount,
  }));

  const buildBoardRow = id => {
    const info = inspectCodeEntry(data, id);
    const logInfo = sanitizeLogs(ctx.logs?.[id]);
    let source = null;
    let truncated = info.text !== null && info.bytes > MAX_SOURCE_BYTES;
    if (includeCode && info.text !== null) {
      const sliced = truncateUtf8(info.text, MAX_SOURCE_BYTES);
      source = sliced.text;
      truncated = sliced.truncated;
    }
    return {
      id,
      name: String(partNameMap.get(id) || id),
      active: id === ctx.active,
      lang: info.lang,
      fileMode: info.fileMode,
      hasExternalPath: info.hasExternalPath,
      sourceBytes: info.bytes,
      sourceTruncated: truncated,
      source,
      build: buildStatusOf(ctx, id),
      logCount: logInfo.logCount,
      recentLogs: includeLogs ? logInfo.recentLogs : null,
      hasSavedFlash: Boolean(data?.flash?.[id]),
    };
  };

  const buildPartRow = p => {
    const row = {
      id: String(p?.id ?? ''),
      kind: String(p?.kind ?? ''),
      name: typeof p?.name === 'string' && p.name ? p.name : null,
      x: Number.isFinite(p?.pose?.x) ? p.pose.x : 0,
      y: Number.isFinite(p?.pose?.y) ? p.pose.y : 0,
      z: Number.isFinite(p?.pose?.z) ? p.pose.z : 0,
      r: Number.isFinite(p?.pose?.r) ? p.pose.r : 0,
      pluggedIn: typeof p?.pose?.in === 'string' && p.pose.in ? p.pose.in : null,
    };
    if (isPlainObject(p?.schematic)) {
      try {
        row.schematic = validateSchematic(p.schematic, 'schematic');
      } catch {
        // Omit malformed schematic metadata rather than failing inspection.
      }
    }
    return row;
  };

  const buildWireRow = w => ({
    a: String(w?.a ?? ''),
    b: String(w?.b ?? ''),
    color: typeof w?.color === 'string' && w.color ? w.color : null,
  });

  let boards = [];
  let parts = [];
  let wires = [];
  let checkpoints = [];
  let total = 0;
  let nextCursor = null;

  if (section === 'boards') {
    const page = paginate(targetBoardIds, limit, args.cursor);
    boards = page.items.map(buildBoardRow);
    total = page.total;
    nextCursor = page.nextCursor;
    parts = includeScene ? rawParts.slice(0, limit).map(buildPartRow) : [];
    wires = includeScene ? rawWires.slice(0, limit).map(buildWireRow) : [];
    checkpoints = allCheckpoints.slice(0, limit);
  } else if (section === 'parts') {
    const page = paginate(rawParts, limit, args.cursor);
    parts = page.items.map(buildPartRow);
    total = page.total;
    nextCursor = page.nextCursor;
    boards = targetBoardIds.slice(0, limit).map(buildBoardRow);
    wires = includeScene ? rawWires.slice(0, limit).map(buildWireRow) : [];
    checkpoints = allCheckpoints.slice(0, limit);
  } else if (section === 'wires') {
    const page = paginate(rawWires, limit, args.cursor);
    wires = page.items.map(buildWireRow);
    total = page.total;
    nextCursor = page.nextCursor;
    boards = targetBoardIds.slice(0, limit).map(buildBoardRow);
    parts = includeScene ? rawParts.slice(0, limit).map(buildPartRow) : [];
    checkpoints = allCheckpoints.slice(0, limit);
  } else {
    const page = paginate(allCheckpoints, limit, args.cursor);
    checkpoints = page.items;
    total = page.total;
    nextCursor = page.nextCursor;
    boards = targetBoardIds.slice(0, limit).map(buildBoardRow);
    parts = includeScene ? rawParts.slice(0, limit).map(buildPartRow) : [];
    wires = includeScene ? rawWires.slice(0, limit).map(buildWireRow) : [];
  }

  const faults = sanitizeFaults(ctx.faults);
  const modeRunning = Boolean(ctx.mode?.running);
  const modeSpeed = Number.isFinite(ctx.mode?.speed) ? ctx.mode.speed : 1;

  // Deliberately omits `version` (host adds it to inspect_project output).
  return {
    name: projectName,
    activeBoard: typeof ctx.active === 'string' && ctx.active ? ctx.active : null,
    mode: { running: modeRunning, speed: modeSpeed },
    summary: {
      boardCount: allBoardIds.length,
      partCount: rawParts.length,
      wireCount: rawWires.length,
      plugCount: rawPlugs.length,
      probeCount: rawProbes.length,
      checkpointCount: allCheckpoints.length,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      faultCount: faults.length,
    },
    fileModeBlocked: hasFileModeBoard(data),
    guide: data.guide !== undefined ? validateGuide(data.guide, 'Project data.guide') : null,
    probes: rawProbes,
    faults,
    boards,
    parts,
    wires,
    checkpoints,
    section,
    total,
    nextCursor,
  };
}

async function handleCreateProject(ctx, args, preview) {
  assertNoExtraArgs(args, new Set(['name', 'example', 'data', 'confirm', 'previewToken']));
  const name = assertSafeProjectName(args.name, 'name');
  if (args.example !== undefined && args.data !== undefined) {
    throw new Error('Specify at most one of "example" or "data", not both.');
  }

  const existing = await fetchNameList(ctx, '/api/projects');
  if (existing.includes(name)) {
    throw new Error(`Project "${name}" already exists.`);
  }

  let source = 'empty';
  let exampleName = null;
  let payload;
  if (args.example !== undefined) {
    exampleName = assertSafeProjectName(args.example, 'example');
    const examples = await fetchNameList(ctx, '/api/examples');
    if (!examples.includes(exampleName)) {
      throw new Error(`Example "${exampleName}" was not found.`);
    }
    const rawExample = await fetchJson(ctx, `/api/examples/${encodeURIComponent(exampleName)}`);
    payload = validateAndCloneProjectData(rawExample, { knownKinds: ctx.knownKinds });
    source = 'example';
  } else if (args.data !== undefined) {
    payload = validateAndCloneProjectData(args.data, { knownKinds: ctx.knownKinds });
    source = 'data';
  } else {
    const empty = typeof ctx.EMPTY === 'function' ? ctx.EMPTY() : { scene: { parts: [], wires: [] }, code: {} };
    payload = validateAndCloneProjectData(empty, { knownKinds: ctx.knownKinds });
  }

  const counts = dataCounts(payload, ctx.catalog);
  if (preview) {
    return {
      ok: true,
      preview: true,
      applied: false,
      name,
      source,
      example: exampleName,
      activeProject: typeof ctx.project === 'string' && ctx.project ? ctx.project : null,
      saved: false,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Would create and open project "${name}" from ${exampleName ? `example "${exampleName}"` : source}.`,
    };
  }

  if (typeof ctx.open !== 'function') throw new Error('Context open() service is unavailable.');
  await openProject(ctx, name, payload);
  if (typeof ctx.finishSaving !== 'function') {
    throw new Error('Context finishSaving() service is unavailable.');
  }
  const saved = Boolean(await ctx.finishSaving());
  if (!saved) {
    throw new Error(`Project "${name}" was opened but could not be confirmed saved.`);
  }
  const activeProject = typeof ctx.project === 'string' && ctx.project ? ctx.project : null;
  return {
    ok: true,
    preview: false,
    applied: true,
    name,
    source,
    example: exampleName,
    activeProject,
    saved,
    boardCount: counts.boardCount,
    partCount: counts.partCount,
    wireCount: counts.wireCount,
    summary: `Created and saved project "${name}" from ${exampleName ? `example "${exampleName}"` : source}.`,
  };
}

/// Opens a project, or says why not: the page can refuse, or another switch can come first.
async function openProject(ctx, name, payload) {
  const opened = await ctx.open(name, payload);
  if (opened === false || ctx.project !== name) throw new Error(`Project "${name}" was not opened. "${ctx.project}" is still open.`);
  // The next request may come at once, so the bench is empty and waiting before this one is answered.
  for (let i = 0; i < 100 && ctx.ready?.() === false; i++) await new Promise(r => setTimeout(r, 50));
}

async function handleManageProject(ctx, args, preview) {
  assertNoExtraArgs(args, new Set(['action', 'target', 'label', 'checkpointId', 'data', 'project', 'version', 'confirm', 'previewToken']));
  const action = args.action;
  if (typeof action !== 'string' || !MANAGE_ACTIONS.has(action)) {
    throw new Error('Unsupported manage_project action.');
  }

  const activeBefore = assertActiveProject(ctx, args.project, action === 'open');
  const undoBefore = Array.isArray(ctx.past) ? ctx.past.length : 0;
  const redoBefore = Array.isArray(ctx.future) ? ctx.future.length : 0;
  // A copy of the project has what its boards stored until this moment.
  if (!preview && ['checkpoint', 'duplicate', 'export_json', 'import_json', 'restore'].includes(action) && typeof ctx.flushFlash === 'function') {
    const stored = await ctx.flushFlash();
    if (stored && stored.ok === false) throw new Error('The simulator did not report what the boards saved last, so nothing was changed. Try again.');
  }

  if (action === 'open') {
    assertNoExtraArgs(args, new Set(['action', 'target', 'project', 'version', 'confirm', 'previewToken']));
    const target = assertSafeProjectName(args.target, 'target');
    const existing = await fetchNameList(ctx, '/api/projects');
    if (!existing.includes(target)) {
      throw new Error(`Project "${target}" was not found.`);
    }
    const rawTarget = await fetchJson(ctx, `/api/projects/${encodeURIComponent(target)}`);
    const cleanTarget = validateAndCloneProjectData(rawTarget, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(cleanTarget, ctx.catalog);

    if (preview) {
      return manageBaseOutput('open', activeBefore, activeBefore, {
        preview: true,
        target,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would open project "${target}" (${counts.partCount} parts, ${counts.wireCount} wires, ${counts.boardCount} boards).`,
      });
    }

    if (typeof ctx.open !== 'function') throw new Error('Context open() service is unavailable.');
    await openProject(ctx, target);
    if (hasFileModeBoard(ctx.data)) {
      throw new Error(`Opened project "${target}" contains a file-mode board or external path (e.g. from a local recovery draft).`);
    }
    const afterCounts = dataCounts(ctx.data, ctx.catalog);
    return manageBaseOutput('open', target, typeof ctx.project === 'string' && ctx.project ? ctx.project : null, {
      applied: true,
      target,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: afterCounts.boardCount,
      partCount: afterCounts.partCount,
      wireCount: afterCounts.wireCount,
      summary: `Opened project "${target}".`,
    });
  }

  if (action === 'save') {
    assertNoExtraArgs(args, new Set(['action', 'project', 'version', 'confirm', 'previewToken']));
    const clean = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clean, ctx.catalog);
    if (preview) {
      return manageBaseOutput('save', activeBefore, activeBefore, {
        preview: true,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would save active project "${activeBefore}".`,
      });
    }
    const saved = await flushSave(ctx);
    if (!saved) {
      throw new Error(`Could not confirm save for project "${activeBefore}".`);
    }
    return manageBaseOutput('save', activeBefore, activeBefore, {
      applied: true,
      saved: true,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Saved project "${activeBefore}".`,
    });
  }

  if (action === 'duplicate') {
    assertNoExtraArgs(args, new Set(['action', 'target', 'project', 'version', 'confirm', 'previewToken']));
    const target = assertSafeProjectName(args.target, 'target');
    const existing = await fetchNameList(ctx, '/api/projects');
    if (existing.includes(target)) {
      throw new Error(`Project "${target}" already exists.`);
    }
    const clone = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clone, ctx.catalog);
    if (preview) {
      return manageBaseOutput('duplicate', activeBefore, activeBefore, {
        preview: true,
        target,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would duplicate project "${activeBefore}" to "${target}" and switch to it.`,
      });
    }
    if (typeof ctx.open !== 'function') throw new Error('Context open() service is unavailable.');
    await openProject(ctx, target, clone);
    if (typeof ctx.finishSaving !== 'function') {
      throw new Error('Context finishSaving() service is unavailable.');
    }
    const saved = Boolean(await ctx.finishSaving());
    if (!saved) {
      throw new Error(`Duplicated project "${target}" could not be confirmed saved.`);
    }
    return manageBaseOutput('duplicate', activeBefore, typeof ctx.project === 'string' && ctx.project ? ctx.project : null, {
      applied: true,
      target,
      saved: true,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Duplicated project "${activeBefore}" to "${target}".`,
    });
  }

  if (action === 'rename') {
    assertNoExtraArgs(args, new Set(['action', 'target', 'project', 'version', 'confirm', 'previewToken']));
    const target = assertSafeProjectName(args.target, 'target');
    if (target === activeBefore) {
      throw new Error(`Target name "${target}" matches the active project name.`);
    }
    const existing = await fetchNameList(ctx, '/api/projects');
    if (existing.includes(target)) {
      throw new Error(`Project "${target}" already exists.`);
    }
    const clean = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clean, ctx.catalog);
    if (preview) {
      return manageBaseOutput('rename', activeBefore, activeBefore, {
        preview: true,
        target,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would rename active project "${activeBefore}" to "${target}".`,
      });
    }
    if (typeof ctx.finishSaving !== 'function') {
      throw new Error('Context finishSaving() service is unavailable.');
    }
    const savedFirst = Boolean(await ctx.finishSaving());
    if (!savedFirst) {
      throw new Error(`Could not rename "${activeBefore}": pending edits could not be saved first.`);
    }
    if (typeof ctx.rename === 'function') {
      const res = await ctx.rename(target);
      if (res === false || (res && typeof res === 'object' && res.ok === false)) {
        throw new Error(res?.error || `Could not rename "${activeBefore}" to "${target}".`);
      }
      if (ctx.project !== target) {
        throw new Error(`Rename of "${activeBefore}" to "${target}" did not complete.`);
      }
    } else {
      if (typeof ctx.send !== 'function') throw new Error('Context send() service is unavailable.');
      const request = makeUuid();
      ctx.send({ t: 'rename', project: activeBefore, to: target, request });
      const deadline = Date.now() + MAX_RENAME_WAIT_MS;
      while (ctx.project !== target && Date.now() < deadline) {
        await delay(POLL_INTERVAL_MS);
      }
      if (ctx.project !== target) {
        const afterList = await fetchNameList(ctx, '/api/projects').catch(() => []);
        if (!afterList.includes(target) || afterList.includes(activeBefore)) {
          throw new Error(`Rename of "${activeBefore}" to "${target}" was not confirmed.`);
        }
      }
    }
    migrateCheckpoints(ctx, activeBefore, target);
    const activeAfter = typeof ctx.project === 'string' && ctx.project ? ctx.project : null;
    return manageBaseOutput('rename', activeBefore, activeAfter, {
      applied: true,
      target,
      saved: true,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Renamed project "${activeBefore}" to "${target}".`,
    });
  }

  if (action === 'checkpoint') {
    assertNoExtraArgs(args, new Set(['action', 'label', 'project', 'version', 'confirm', 'previewToken']));
    const label = assertSafeLabel(args.label) || 'manual';
    const clean = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clean, ctx.catalog);
    if (preview) {
      return manageBaseOutput('checkpoint', activeBefore, activeBefore, {
        preview: true,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would create checkpoint "${label}" for project "${activeBefore}".`,
      });
    }
    const checkpointId = checkpoint(ctx, label);
    return manageBaseOutput('checkpoint', activeBefore, activeBefore, {
      applied: true,
      checkpointId,
      undoDepth: undoBefore,
      redoDepth: redoBefore,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Created checkpoint "${checkpointId}" (${label}) for project "${activeBefore}".`,
    });
  }

  if (action === 'restore') {
    assertNoExtraArgs(args, new Set(['action', 'checkpointId', 'project', 'version', 'confirm', 'previewToken']));
    if (typeof args.checkpointId !== 'string' || !CHECKPOINT_ID_RE.test(args.checkpointId)) {
      throw new Error('checkpointId must be a valid checkpoint ID (e.g. "cp-1").');
    }
    const entry = projectCheckpoints(ctx, activeBefore).find(cp => cp.id === args.checkpointId);
    if (!entry) {
      throw new Error(`Checkpoint "${args.checkpointId}" was not found for project "${activeBefore}".`);
    }
    const cleanSnap = validateAndCloneProjectData(entry.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(cleanSnap, ctx.catalog);
    if (preview) {
      return manageBaseOutput('restore', activeBefore, activeBefore, {
        preview: true,
        checkpointId: entry.id,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would restore checkpoint "${entry.id}" (${entry.label}) into project "${activeBefore}".`,
      });
    }
    applySnapshot(ctx, cleanSnap, entry.activeBoard);
    const saved = await flushSave(ctx);
    if (!saved) {
      throw new Error(`Restored checkpoint "${entry.id}" but could not confirm save for "${activeBefore}".`);
    }
    return manageBaseOutput('restore', activeBefore, activeBefore, {
      applied: true,
      checkpointId: entry.id,
      saved: true,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Restored checkpoint "${entry.id}" (${entry.label}) into project "${activeBefore}".`,
    });
  }

  if (action === 'undo' || action === 'redo') {
    assertNoExtraArgs(args, new Set(['action', 'project', 'version', 'confirm', 'previewToken']));
    const isUndo = action === 'undo';
    if (!Array.isArray(ctx.past) || !Array.isArray(ctx.future)) {
      throw new Error('Context undo/redo stacks are unavailable.');
    }
    const stack = isUndo ? ctx.past : ctx.future;
    if (!stack.length) {
      throw new Error(`Nothing to ${action} for project "${activeBefore}".`);
    }
    const counts = dataCounts(ctx.data, ctx.catalog);
    if (preview) {
      return manageBaseOutput(action, activeBefore, activeBefore, {
        preview: true,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Would ${action} the last scene edit on project "${activeBefore}" (scene only; firmware edits use checkpoints).`,
      });
    }
    if (typeof ctx.travel !== 'function') throw new Error('Context travel() service is unavailable.');
    if (isUndo) ctx.travel(ctx.past, ctx.future);
    else ctx.travel(ctx.future, ctx.past);
    const saved = await flushSave(ctx);
    if (!saved) {
      throw new Error(`Performed ${action} on "${activeBefore}" but could not confirm save.`);
    }
    const afterCounts = dataCounts(ctx.data, ctx.catalog);
    return manageBaseOutput(action, activeBefore, activeBefore, {
      applied: true,
      saved: true,
      undoDepth: ctx.past.length,
      redoDepth: ctx.future.length,
      boardCount: afterCounts.boardCount,
      partCount: afterCounts.partCount,
      wireCount: afterCounts.wireCount,
      summary: `Performed scene ${action} on project "${activeBefore}".`,
    });
  }

  if (action === 'export_json') {
    assertNoExtraArgs(args, new Set(['action', 'project', 'version', 'confirm', 'previewToken']));
    const clean = validateAndCloneProjectData(ctx.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clean, ctx.catalog);
    return manageBaseOutput('export_json', activeBefore, activeBefore, {
      preview: Boolean(preview),
      applied: !preview,
      undoDepth: undoBefore,
      redoDepth: redoBefore,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      exported: clean,
      summary: preview
        ? `Would export sanitized JSON for project "${activeBefore}" (${counts.partCount} parts, ${counts.wireCount} wires, ${counts.boardCount} boards).`
        : `Exported sanitized JSON for project "${activeBefore}".`,
    });
  }

  if (action === 'import_json') {
    assertNoExtraArgs(args, new Set(['action', 'target', 'data', 'project', 'version', 'confirm', 'previewToken']));
    if (args.data === undefined) throw new Error('import_json requires "data".');
    const clean = validateAndCloneProjectData(args.data, { knownKinds: ctx.knownKinds });
    const counts = dataCounts(clean, ctx.catalog);
    let target = null;
    if (args.target !== undefined) {
      target = assertSafeProjectName(args.target, 'target');
      const existing = await fetchNameList(ctx, '/api/projects');
      if (existing.includes(target)) {
        throw new Error(`Project "${target}" already exists.`);
      }
    }
    if (preview) {
      return manageBaseOutput('import_json', activeBefore, activeBefore, {
        preview: true,
        target,
        undoDepth: undoBefore,
        redoDepth: redoBefore,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: target
          ? `Would import JSON into new project "${target}" (${counts.partCount} parts, ${counts.wireCount} wires, ${counts.boardCount} boards).`
          : `Would import JSON into active project "${activeBefore}" after creating an automatic checkpoint.`,
      });
    }
    if (target) {
      if (typeof ctx.open !== 'function') throw new Error('Context open() service is unavailable.');
      await openProject(ctx, target, clean);
      if (typeof ctx.finishSaving !== 'function') {
        throw new Error('Context finishSaving() service is unavailable.');
      }
      const saved = Boolean(await ctx.finishSaving());
      if (!saved) {
        throw new Error(`Imported project "${target}" could not be confirmed saved.`);
      }
      return manageBaseOutput('import_json', activeBefore, typeof ctx.project === 'string' && ctx.project ? ctx.project : null, {
        applied: true,
        target,
        saved: true,
        undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
        redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
        boardCount: counts.boardCount,
        partCount: counts.partCount,
        wireCount: counts.wireCount,
        summary: `Imported JSON into new project "${target}".`,
      });
    }
    const checkpointId = checkpoint(ctx, 'before import_json');
    applySnapshot(ctx, clean, null);
    const saved = await flushSave(ctx);
    if (!saved) {
      throw new Error(`Imported JSON into "${activeBefore}" (checkpoint "${checkpointId}") but could not confirm save.`);
    }
    return manageBaseOutput('import_json', activeBefore, activeBefore, {
      applied: true,
      checkpointId,
      saved: true,
      undoDepth: Array.isArray(ctx.past) ? ctx.past.length : 0,
      redoDepth: Array.isArray(ctx.future) ? ctx.future.length : 0,
      boardCount: counts.boardCount,
      partCount: counts.partCount,
      wireCount: counts.wireCount,
      summary: `Imported JSON into active project "${activeBefore}" (saved rollback checkpoint "${checkpointId}").`,
    });
  }

  throw new Error('Unsupported manage_project action.');
}

async function handleEditFirmware(ctx, args, preview) {
  assertNoExtraArgs(args, new Set(['board', 'lang', 'source', 'select', 'save', 'project', 'version', 'confirm', 'previewToken']));
  const projectName = assertActiveProject(ctx, args.project);
  const boardId = assertBoardExists(ctx, args.board);
  const nextBytes = assertSafeSource(args.source, 'source');

  const existing = inspectCodeEntry(ctx.data, boardId);
  if (existing.fileMode) {
    throw new Error(`Board "${boardId}" uses file mode or an external path and cannot be edited.`);
  }

  const nextLang = args.lang === undefined ? existing.lang : args.lang;
  if(nextLang!=='arduino' && ctx.data.scene.parts.some(p=>p.id===boardId && isCatalogArduinoOnly(p.kind, ctx.catalog?.[p.kind])))throw Error('This board requires Arduino C++.');
  if (!ALLOWED_LANGS.has(nextLang)) {
    throw new Error('lang must be "arduino" or "python".');
  }
  const field = LANG_FIELDS[nextLang];
  const rawPrev = isPlainObject(ctx.data?.code?.[boardId]) ? ctx.data.code[boardId] : null;
  const prevTargetText = typeof rawPrev?.[field] === 'string' ? rawPrev[field] : '';
  const previousLang = existing.exists ? existing.lang : null;
  const previousBytes = existing.bytes;
  const changed = previousLang !== nextLang || prevTargetText !== args.source;

  if (preview) {
    return {
      ok: true,
      preview: true,
      applied: false,
      project: projectName,
      board: boardId,
      lang: nextLang,
      previousLang,
      previousBytes,
      nextBytes,
      changed,
      checkpointId: null,
      saved: false,
      summary: `Would update ${nextLang} firmware on board "${boardId}" (${previousBytes} -> ${nextBytes} bytes) after creating a checkpoint.`,
    };
  }

  await ctx.flushFlash?.();
  const checkpointId = checkpoint(ctx, `before edit_firmware ${boardId}`);
  if (typeof ctx.codeOf !== 'function') throw new Error('Context codeOf() service is unavailable.');
  const entry = ctx.codeOf(boardId);
  entry.lang = nextLang;
  entry[field] = args.source;
  entry.path = '';

  const model = ctx.models?.[`${boardId} ${field}`];
  if (model && typeof model.setValue === 'function') {
    if (typeof model.getValue !== 'function' || model.getValue() !== args.source) {
      model.setValue(args.source);
    }
  }

  const shouldSelect = args.select !== false;
  if (shouldSelect && typeof ctx.show === 'function' && ctx.active !== boardId) {
    ctx.show(boardId);
  }
  if (ctx.active === boardId && typeof ctx.edit === 'function') {
    ctx.edit();
  }

  const shouldSave = args.save !== false;
  let saved = false;
  if (shouldSave) {
    saved = await flushSave(ctx);
    if (!saved) {
      throw new Error(`Updated firmware on "${boardId}" (checkpoint "${checkpointId}") but could not confirm save.`);
    }
  } else if (typeof ctx.save === 'function') {
    ctx.save();
  }

  return {
    ok: true,
    preview: false,
    applied: true,
    project: projectName,
    board: boardId,
    lang: nextLang,
    previousLang,
    previousBytes,
    nextBytes,
    changed,
    checkpointId,
    saved,
    summary: `Updated ${nextLang} firmware on board "${boardId}" (checkpoint "${checkpointId}").`,
  };
}

async function handleBuildAndRun(ctx, args, preview) {
  assertNoExtraArgs(args, new Set(['board', 'startSimulation', 'timeoutMs', 'project', 'version', 'confirm', 'previewToken']));
  const projectName = assertActiveProject(ctx, args.project);
  const boardId = assertBoardExists(ctx, args.board);
  const startSimulation = args.startSimulation !== false;
  const timeoutMs = args.timeoutMs === undefined ? 0 : args.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_BUILD_WAIT_MS) {
    throw new Error(`timeoutMs must be an integer between 0 and ${MAX_BUILD_WAIT_MS}.`);
  }

  const codeInfo = inspectCodeEntry(ctx.data, boardId);
  if (codeInfo.fileMode) {
    throw new Error(`Board "${boardId}" uses file mode or an external path; build_and_run rejects file mode.`);
  }
  if (!ALLOWED_LANGS.has(codeInfo.lang)) {
    throw new Error(`Board "${boardId}" has unsupported firmware language "${codeInfo.lang}".`);
  }
  if (typeof codeInfo.text !== 'string' || !codeInfo.text.trim()) {
    throw new Error(`Board "${boardId}" has no ${codeInfo.lang} source to build.`);
  }
  assertSafeSource(codeInfo.text, `code.${boardId}.${codeInfo.field}`);

  const currentBuild = buildStatusOf(ctx, boardId);
  if (currentBuild.state === 'started') {
    throw new Error(`Build is already in progress for board "${boardId}".`);
  }

  const simRunning = Boolean(ctx.mode?.running);
  if (preview) {
    return {
      ok: true,
      preview: true,
      applied: false,
      project: projectName,
      board: boardId,
      lang: codeInfo.lang,
      target: 'simulator',
      sourceBytes: codeInfo.bytes,
      simulationRunning: simRunning,
      buildState: currentBuild.state,
      why: currentBuild.why,
      line: currentBuild.line,
      summary: `Would build and run current ${codeInfo.lang} sketch on simulated board "${boardId}" (${codeInfo.bytes} bytes).`,
    };
  }

  let startedSim = false;
  if (startSimulation && ctx.mode && ctx.mode.running === false && typeof ctx.send === 'function') {
    ctx.send({ t: 'mode', running: true });
    startedSim = true;
  }

  if (typeof ctx.upload === 'function' && (ctx.active === boardId || typeof ctx.show === 'function')) {
    if (ctx.active !== boardId) ctx.show(boardId);
    ctx.upload();
  } else if (typeof ctx.build === 'function') {
    ctx.build(boardId);
  } else {
    throw new Error('Context upload()/build() service is unavailable.');
  }

  if (timeoutMs > 0) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = buildStatusOf(ctx, boardId).state;
      if (s === 'done' || s === 'failed') break;
      await delay(POLL_INTERVAL_MS);
    }
  }

  const afterBuild = buildStatusOf(ctx, boardId);
  const buildState = afterBuild.state === 'idle' ? 'requested' : afterBuild.state;
  return {
    ok: afterBuild.state !== 'failed',
    preview: false,
    applied: true,
    project: projectName,
    board: boardId,
    lang: codeInfo.lang,
    target: 'simulator',
    sourceBytes: codeInfo.bytes,
    simulationRunning: Boolean(ctx.mode?.running) || startedSim,
    buildState,
    why: afterBuild.why,
    line: afterBuild.line,
    summary: buildState === 'failed'
      ? `Build failed for simulated board "${boardId}": ${afterBuild.why || 'see build output'}.`
      : `Submitted ${codeInfo.lang} build for simulated board "${boardId}" (${buildState}).`,
  };
}

/**
 * Executes or previews a project tool action against the app.js context.
 * Returns plain JSON matching the corresponding schema in mcp/projects.ts.
 */
export async function projectAction(ctx, tool, args = {}, preview = false) {
  assertCtx(ctx);
  if (typeof tool !== 'string' || !VALID_TOOLS.has(tool)) {
    throw new Error(`Unknown project tool "${String(tool)}".`);
  }
  const safeArgs = assertPlainArgs(args);
  const isPreview = Boolean(preview);

  switch (tool) {
    case 'list_projects':
      return handleListProjects(ctx, safeArgs);
    case 'inspect_project':
      return handleInspectProject(ctx, safeArgs);
    case 'create_project':
      return handleCreateProject(ctx, safeArgs, isPreview);
    case 'manage_project':
      return handleManageProject(ctx, safeArgs, isPreview);
    case 'edit_firmware':
      return handleEditFirmware(ctx, safeArgs, isPreview);
    case 'build_and_run':
      return handleBuildAndRun(ctx, safeArgs, isPreview);
  }
}
