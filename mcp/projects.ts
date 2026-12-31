import { z } from 'zod';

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
const MAX_LABEL_LEN = 80;
const MAX_GUIDE_TEXT_LEN = 400;
const MAX_CURSOR_LEN = 64;
const MAX_BUILD_WAIT_MS = 30000;
const B64_SECTOR_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const base64DecodedBytes = (s: string): number => {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
};

const UTF8 = new TextEncoder();
const utf8Bytes = (text: string): number => UTF8.encode(text).length;

const isSafePinName = (pin: string): boolean =>
  !FORBIDDEN_KEYS.has(pin) &&
  PIN_NAME_RE.test(pin) &&
  !pin.startsWith('.') &&
  !pin.endsWith('.') &&
  !pin.includes('..');

const isSafeEndpoint = (value: string): boolean => {
  if (!value || value.length > 100) return false;
  if (value.startsWith('@')) return LOOSE_END_RE.test(value);
  const dot = value.indexOf('.');
  if (dot <= 0 || dot === value.length - 1) return false;
  const partId = value.slice(0, dot);
  const pin = value.slice(dot + 1);
  if (!PROJECT_NAME_RE.test(partId)) return false;
  return isSafePinName(pin);
};

const safeProjectNameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(PROJECT_NAME_RE, 'Name must contain only ASCII letters, digits, underscores, or hyphens')
  .refine(s => !RESERVED_NAME_RE.test(s), 'Reserved device name is not allowed');

const safeIdSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(PROJECT_NAME_RE, 'ID must contain only ASCII letters, digits, underscores, or hyphens');

const safeEndpointSchema = z
  .string()
  .min(3)
  .max(100)
  .refine(isSafeEndpoint, 'Invalid pin or loose wire endpoint');

const safeProbeSchema = z
  .string()
  .min(3)
  .max(100)
  .refine(s => !s.startsWith('@') && isSafeEndpoint(s), 'Invalid probe pin reference');

const sourceSchema = z
  .string()
  .max(MAX_SOURCE_BYTES)
  .refine(s => !s.includes('\0') && utf8Bytes(s) <= MAX_SOURCE_BYTES, `Source must be valid text up to ${MAX_SOURCE_BYTES} UTF-8 bytes without NUL`);

const cursorSchema = z
  .string()
  .max(MAX_CURSOR_LEN)
  .regex(CURSOR_RE, 'Invalid pagination cursor');

const checkpointIdSchema = z
  .string()
  .regex(CHECKPOINT_ID_RE, 'Checkpoint ID must match cp-<number>');

const labelSchema = z
  .string()
  .max(MAX_LABEL_LEN)
  .refine(s => !CONTROL_CHAR_RE.test(s), 'Label must not contain control characters');

const safePropKeySchema = z
  .string()
  .min(1)
  .max(MAX_PROP_KEY_LEN)
  .refine(k => !FORBIDDEN_KEYS.has(k) && !CONTROL_CHAR_RE.test(k), 'Invalid property key');

const safePropValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(MAX_PROP_STRING_LEN).refine(s => !s.includes('\0'), 'Property string must not contain NUL'),
]);

const wireSchema = z
  .object({
    a: safeEndpointSchema,
    b: safeEndpointSchema,
    bend: z.array(z.number().finite().min(-180).max(180)).length(2).optional(),
    color: z
      .string()
      .refine(c => c === '' || WIRE_COLOR_RE.test(c), 'Color must be empty or #RRGGBB')
      .optional(),
  })
  .strict();

const poseSchema = z
  .object({
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    z: z.number().finite().optional(),
    r: z.number().finite().optional(),
    q: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
    in: safeIdSchema.optional(),
  })
  .strict();

const safePinKeySchema = z
  .string()
  .min(1)
  .max(32)
  .refine(isSafePinName, 'Invalid schematic pin name');

const schematicSchema = z
  .object({
    x: z.number().finite().min(-MAX_SCHEMATIC_COORD).max(MAX_SCHEMATIC_COORD),
    y: z.number().finite().min(-MAX_SCHEMATIC_COORD).max(MAX_SCHEMATIC_COORD),
    rot: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    nets: z
      .record(
        safePinKeySchema,
        z
          .string()
          .min(1)
          .max(MAX_SCHEMATIC_NET_LEN)
          .refine(s => s.trim().length > 0 && !CONTROL_CHAR_RE.test(s), 'Net label must be non-empty printable text'),
      )
      .refine(obj => Object.keys(obj).length <= MAX_SCHEMATIC_MAP_ENTRIES, `At most ${MAX_SCHEMATIC_MAP_ENTRIES} net labels per part`)
      .optional(),
    flags: z
      .record(safePinKeySchema, z.enum(['gnd', 'pwr']))
      .refine(obj => Object.keys(obj).length <= MAX_SCHEMATIC_MAP_ENTRIES, `At most ${MAX_SCHEMATIC_MAP_ENTRIES} pin flags per part`)
      .optional(),
    folded: z
      .record(safePinKeySchema, z.boolean())
      .refine(obj => Object.keys(obj).length <= MAX_SCHEMATIC_MAP_ENTRIES, `At most ${MAX_SCHEMATIC_MAP_ENTRIES} folded pins per part`)
      .optional(),
  })
  .strict();

const partSchema = z
  .object({
    id: safeIdSchema,
    kind: z.string().min(1).max(32).regex(PART_KIND_RE, 'Invalid part kind'),
    name: z
      .string()
      .max(MAX_PART_NAME_LEN)
      .refine(s => !CONTROL_CHAR_RE.test(s), 'Part name must not contain control characters')
      .optional(),
    props: z
      .record(safePropKeySchema, safePropValueSchema)
      .refine(obj => Object.keys(obj).length <= MAX_PROPS_PER_PART, `At most ${MAX_PROPS_PER_PART} props per part`)
      .optional(),
    pose: poseSchema.optional(),
    schematic: schematicSchema.optional(),
  })
  .strict();

const codeEntrySchema = z
  .object({
    lang: z.enum(['arduino', 'python']).optional(),
    source: sourceSchema.optional(),
    python: sourceSchema.optional(),
    path: z.literal('').nullable().optional(),
  })
  .strict();

// The shape of the saved memory. The page checks sizes against the kind of the board (web/agent-projects.js).
const savedBytes = (most: number) => z.string().regex(B64_SECTOR_RE, 'Must be canonical base64').refine(s => base64DecodedBytes(s) <= most, `At most ${most} bytes`);
const sectorMapSchema = z.record(z.string().regex(/^(?:0|[1-9]\d{0,3})$/), savedBytes(4096));
const espFlashSchema = z.object({ kind: z.enum(['esp32', 'esp32s3', 'esp32c3']), layout: z.string().regex(/^[0-9a-f]{64}$/), sectors: sectorMapSchema }).strict();
const avrFlashSchema = z.object({ kind: z.enum(['uno', 'nano', 'promini', 'mega']), eeprom: savedBytes(4096), flash: z.record(z.string().regex(/^(?:0|[1-9]\d{0,3})$/), savedBytes(256)).optional(), image: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();

const guideTextSchema = z
  .string()
  .max(MAX_GUIDE_TEXT_LEN)
  .refine(s => !CONTROL_CHAR_RE.test(s), 'Guide text must not contain control characters');

const guideSchema = z
  .object({
    title: guideTextSchema.optional(),
    goal: guideTextSchema.optional(),
    try: guideTextSchema.optional(),
    look: guideTextSchema.optional(),
    closed: z.boolean().optional(),
  })
  .strict();

const exampleAboutSchema = z
  .object({
    title: guideTextSchema.optional(),
    goal: guideTextSchema.optional(),
    needs: z.union([guideTextSchema, z.array(guideTextSchema).max(16)]).optional(),
    try: guideTextSchema.optional(),
    look: guideTextSchema.optional(),
  })
  .strict();

const projectDataSchema = z
  .object({
    scene: z
      .object({
        parts: z.array(partSchema).max(MAX_PARTS),
        wires: z.array(wireSchema).max(MAX_WIRES),
        plugs: z.array(wireSchema).max(MAX_PLUGS).optional(),
      })
      .strict(),
    code: z
      .record(safeIdSchema, codeEntrySchema)
      .refine(obj => Object.keys(obj).length <= MAX_CODE_BOARDS, `At most ${MAX_CODE_BOARDS} boards in code`)
      .optional(),
    probes: z.array(safeProbeSchema).max(MAX_PROBES).nullable().optional(),
    flash: z
      .record(
        z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
        z.union([espFlashSchema, avrFlashSchema, sectorMapSchema]),
      )
      .refine(obj => Object.keys(obj).length <= MAX_CODE_BOARDS, `At most ${MAX_CODE_BOARDS} boards in flash`)
      .optional()
      .describe('What the boards keep without power: a plain base64 sector map for ESP8266, {kind,layout,sectors} for ESP32 boards, {kind,eeprom,flash?,image?} for AVR boards; at most 512 KiB decoded each. Copy it as it is.'),
    guide: guideSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const byId = new Map<string, string>();
    for (const part of val.scene.parts) {
      if (byId.has(part.id)) {
        ctx.addIssue({ code: 'custom', message: `Duplicate part id "${part.id}"` });
        return;
      }
      byId.set(part.id, part.kind);
    }
    if (val.flash) {
      for (const [boardId, entry] of Object.entries(val.flash)) {
        const partKind = byId.get(boardId);
        if (!partKind) {
          ctx.addIssue({ code: 'custom', message: `flash entry "${boardId}" does not match any part in scene.parts` });
          return;
        }
        const lx106 = partKind === 'nodemcu' || partKind === 'd1mini';
        if (lx106 ? 'kind' in entry : entry.kind !== partKind) {
          ctx.addIssue({ code: 'custom', message: `The flash entry of "${boardId}" is not that of a ${partKind}` });
          return;
        }
      }
    }
    if (utf8Bytes(JSON.stringify(val)) > MAX_PROJECT_BYTES) {
      ctx.addIssue({ code: 'custom', message: `Project data exceeds ${MAX_PROJECT_BYTES} UTF-8 bytes` });
    }
  });

const manageActionEnum = z.enum([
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

export const projects = {
  list_projects: {
    description: 'List saved projects and/or built-in examples with cursor pagination (default limit 25, max 100). Read-only.',
    input: z
      .object({
        scope: z.enum(['projects', 'examples', 'all']).optional(),
        limit: z.number().int().min(1).max(100).default(25),
        cursor: cursorSchema.optional(),
      })
      .strict(),
    output: z
      .object({
        items: z.array(
          z
            .object({
              name: z.string(),
              kind: z.enum(['project', 'example']),
              active: z.boolean(),
              about: exampleAboutSchema.optional(),
            })
            .strict(),
        ),
        activeProject: z.string().nullable(),
        total: z.number().int().min(0),
        nextCursor: z.string().nullable(),
        cores: z.array(z.string().max(64)).max(32).optional(),
        arduinoCli: z.boolean().optional(),
      })
      .strict(),
  },

  inspect_project: {
    description: 'Inspect the currently active project (boards, firmware status, scene summary, checkpoints, optional scene items and bounded log tail). Never exposes file-mode paths or writes to logs.',
    input: z
      .object({
        board: safeIdSchema.optional(),
        includeCode: z.boolean().optional(),
        includeScene: z.boolean().optional(),
        includeLogs: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).default(25),
        cursor: cursorSchema.optional(),
        section: z.enum(['boards', 'parts', 'wires', 'checkpoints']).optional(),
      })
      .strict(),
    output: z
      .object({
        name: z.string(),
        activeBoard: z.string().nullable(),
        mode: z
          .object({
            running: z.boolean(),
            speed: z.number(),
          })
          .strict(),
        summary: z
          .object({
            boardCount: z.number().int().min(0),
            partCount: z.number().int().min(0),
            wireCount: z.number().int().min(0),
            plugCount: z.number().int().min(0),
            probeCount: z.number().int().min(0),
            checkpointCount: z.number().int().min(0),
            undoDepth: z.number().int().min(0),
            redoDepth: z.number().int().min(0),
            faultCount: z.number().int().min(0),
          })
          .strict(),
        fileModeBlocked: z.boolean(),
        guide: guideSchema.nullable().optional(),
        probes: z.array(z.string()),
        faults: z.array(z.string()),
        boards: z.array(
          z
            .object({
              id: z.string(),
              name: z.string(),
              active: z.boolean(),
              lang: z.enum(['arduino', 'python', 'file', 'unknown']),
              fileMode: z.boolean(),
              hasExternalPath: z.boolean(),
              sourceBytes: z.number().int().min(0),
              sourceTruncated: z.boolean(),
              source: z.string().nullable(),
              build: z
                .object({
                  state: z.enum(['idle', 'started', 'done', 'failed']),
                  why: z.string().nullable(),
                  line: z.number().int().min(1).nullable(),
                })
                .strict(),
              logCount: z.number().int().min(0),
              recentLogs: z
                .array(
                  z
                    .object({
                      kind: z.string(),
                      text: z.string(),
                    })
                    .strict(),
                )
                .nullable(),
              hasSavedFlash: z.boolean().optional(),
            })
            .strict(),
        ),
        parts: z.array(
          z
            .object({
              id: z.string(),
              kind: z.string(),
              name: z.string().nullable(),
              x: z.number(),
              y: z.number(),
              z: z.number(),
              r: z.number(),
              pluggedIn: z.string().nullable(),
              schematic: schematicSchema.optional(),
            })
            .strict(),
        ),
        wires: z.array(
          z
            .object({
              a: z.string(),
              b: z.string(),
              color: z.string().nullable(),
            })
            .strict(),
        ),
        checkpoints: z.array(
          z
            .object({
              id: z.string(),
              label: z.string(),
              createdAt: z.string(),
              boardCount: z.number().int().min(0),
              partCount: z.number().int().min(0),
              wireCount: z.number().int().min(0),
            })
            .strict(),
        ),
        section: z.enum(['boards', 'parts', 'wires', 'checkpoints']),
        total: z.number().int().min(0),
        nextCursor: z.string().nullable(),
      })
      .strict(),
  },

  create_project: {
    description: 'Create, open, and save a new project (empty, from a built-in example, or from validated inline JSON). Rejects existing names, unsafe names, and file-mode paths.',
    input: z
      .object({
        name: safeProjectNameSchema,
        example: safeProjectNameSchema.optional(),
        data: projectDataSchema.optional(),
      })
      .strict()
      .superRefine((val, ctx) => {
        if (val.example !== undefined && val.data !== undefined) {
          ctx.addIssue({ code: 'custom', message: 'Specify at most one of example or data' });
        }
      }),
    output: z
      .object({
        ok: z.boolean(),
        preview: z.boolean(),
        applied: z.boolean(),
        name: z.string(),
        source: z.enum(['empty', 'example', 'data']),
        example: z.string().nullable(),
        activeProject: z.string().nullable(),
        saved: z.boolean(),
        boardCount: z.number().int().min(0),
        partCount: z.number().int().min(0),
        wireCount: z.number().int().min(0),
        summary: z.string(),
      })
      .strict(),
  },

  manage_project: {
    description: 'Manage projects without deleting: open, save, duplicate, rename, checkpoint, restore, scene undo/redo, and safe inline JSON export/import. Rejects file-mode boards, external paths, and network URLs.',
    input: z
      .object({
        action: manageActionEnum,
        target: safeProjectNameSchema.optional(),
        label: labelSchema.optional(),
        checkpointId: checkpointIdSchema.optional(),
        data: projectDataSchema.optional(),
      })
      .strict()
      .superRefine((val, ctx) => {
        const needsTarget = val.action === 'open' || val.action === 'duplicate' || val.action === 'rename';
        const allowsTarget = needsTarget || val.action === 'import_json';
        if (needsTarget && val.target === undefined) {
          ctx.addIssue({ code: 'custom', message: `${val.action} requires target` });
        }
        if (!allowsTarget && val.target !== undefined) {
          ctx.addIssue({ code: 'custom', message: `${val.action} does not accept target` });
        }
        if (val.action !== 'checkpoint' && val.label !== undefined) {
          ctx.addIssue({ code: 'custom', message: `${val.action} does not accept label` });
        }
        if (val.action === 'restore' && val.checkpointId === undefined) {
          ctx.addIssue({ code: 'custom', message: 'restore requires checkpointId' });
        }
        if (val.action !== 'restore' && val.checkpointId !== undefined) {
          ctx.addIssue({ code: 'custom', message: `${val.action} does not accept checkpointId` });
        }
        if (val.action === 'import_json' && val.data === undefined) {
          ctx.addIssue({ code: 'custom', message: 'import_json requires data' });
        }
        if (val.action !== 'import_json' && val.data !== undefined) {
          ctx.addIssue({ code: 'custom', message: `${val.action} does not accept data` });
        }
      }),
    output: z
      .object({
        ok: z.boolean(),
        preview: z.boolean(),
        applied: z.boolean(),
        action: manageActionEnum,
        project: z.string().nullable(),
        activeProject: z.string().nullable(),
        target: z.string().nullable(),
        checkpointId: z.string().nullable(),
        saved: z.boolean(),
        undoDepth: z.number().int().min(0),
        redoDepth: z.number().int().min(0),
        boardCount: z.number().int().min(0),
        partCount: z.number().int().min(0),
        wireCount: z.number().int().min(0),
        exported: projectDataSchema.nullable(),
        summary: z.string(),
      })
      .strict(),
  },

  edit_firmware: {
    description: 'Replace Arduino C++ or MicroPython source on a board in the active project. Automatically creates a checkpoint before applying. Rejects file-mode boards and external paths.',
    input: z
      .object({
        board: safeIdSchema.optional(),
        lang: z.enum(['arduino', 'python']).optional(),
        source: sourceSchema,
        select: z.boolean().optional(),
        save: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        preview: z.boolean(),
        applied: z.boolean(),
        project: z.string(),
        board: z.string(),
        lang: z.enum(['arduino', 'python']),
        previousLang: z.enum(['arduino', 'python']).nullable(),
        previousBytes: z.number().int().min(0),
        nextBytes: z.number().int().min(0),
        changed: z.boolean(),
        checkpointId: z.string().nullable(),
        saved: z.boolean(),
        summary: z.string(),
      })
      .strict(),
  },

  build_and_run: {
    description: 'Build and run the current Arduino C++ or MicroPython sketch on an ESP32, ESP32-S3 or ESP32-C3, or Arduino C++ on a firmware-enabled Uno, Nano, Pro Mini, Mega, NodeMCU or D1 mini. Rejects file-mode boards, external paths, library installs, and real hardware.',
    input: z
      .object({
        board: safeIdSchema.optional(),
        startSimulation: z.boolean().optional(),
        timeoutMs: z.number().int().min(0).max(MAX_BUILD_WAIT_MS).optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        preview: z.boolean(),
        applied: z.boolean(),
        project: z.string(),
        board: z.string(),
        lang: z.enum(['arduino', 'python']),
        target: z.literal('simulator'),
        sourceBytes: z.number().int().min(0),
        simulationRunning: z.boolean(),
        buildState: z.enum(['idle', 'requested', 'started', 'done', 'failed']),
        why: z.string().nullable(),
        line: z.number().int().min(1).nullable(),
        summary: z.string(),
      })
      .strict(),
  },
} as const;

export type ProjectToolName = keyof typeof projects;
