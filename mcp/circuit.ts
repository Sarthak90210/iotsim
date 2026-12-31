import { z } from 'zod';

export const CIRCUIT_LIMITS = {
  maxOperations: 64,
  maxParts: 256,
  maxWires: 512,
  maxPropsPerOp: 64,
  maxPlugsPerPart: 64,
  maxWarnings: 128,
  minX: -620,
  maxX: 620,
  minZ: -420,
  maxZ: 420,
  minAngle: -Math.PI * 4,
  maxAngle: Math.PI * 4,
  minSchematicCoord: -10000,
  maxSchematicCoord: 10000,
  maxIdLength: 48,
  maxNameLength: 24,
  maxOutputNameLength: 64,
  maxPropStringLength: 64,
} as const;

export const WIRE_COLOR_NAMES = [
  'black',
  'brown',
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'violet',
  'grey',
  'white',
] as const;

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

const safeIdSchema = z
  .string()
  .min(1)
  .max(CIRCUIT_LIMITS.maxIdLength)
  .regex(SAFE_ID_RE, 'ID must start with a letter and use only letters, digits, _ or -.')
  .refine((v) => !UNSAFE_KEYS.has(v), 'Unsafe identifier.');

const kindSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(SAFE_KIND_RE, 'Part kind must use lowercase letters, digits, or _.');

const safeNameSchema = z
  .string()
  .min(1)
  .max(CIRCUIT_LIMITS.maxNameLength)
  .refine((v) => v === v.trim(), 'Name must not have leading or trailing whitespace.')
  .refine((v) => !CONTROL_OR_BIDI_RE.test(v), 'Name must not contain control or bidirectional characters.')
  .refine((v) => !UNSAFE_KEYS.has(v), 'Unsafe name.');

const outputNameSchema = z.string().min(1).max(CIRCUIT_LIMITS.maxOutputNameLength);

const safePropKeySchema = z
  .string()
  .min(1)
  .max(48)
  .regex(SAFE_PROP_KEY_RE, 'Property key must start with a lowercase letter and use only lowercase letters, digits, or _.')
  .refine((v) => !UNSAFE_KEYS.has(v), 'Unsafe property key.');

const propValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z
    .string()
    .max(CIRCUIT_LIMITS.maxPropStringLength)
    .refine((v) => !CONTROL_OR_BIDI_RE.test(v), 'Property string must not contain control characters.'),
]);

const propsRecordSchema = z
  .record(safePropKeySchema, propValueSchema)
  .refine((o) => Object.keys(o).length <= CIRCUIT_LIMITS.maxPropsPerOp, {
    message: `At most ${CIRCUIT_LIMITS.maxPropsPerOp} properties per operation.`,
  });

const nonEmptyPropsRecordSchema = propsRecordSchema.refine((o) => Object.keys(o).length >= 1, {
  message: 'At least one property is required.',
});

const coordXSchema = z
  .number()
  .finite()
  .min(CIRCUIT_LIMITS.minX)
  .max(CIRCUIT_LIMITS.maxX)
  .describe('X position on the bench mat in mm (-620..620).');

const coordZSchema = z
  .number()
  .finite()
  .min(CIRCUIT_LIMITS.minZ)
  .max(CIRCUIT_LIMITS.maxZ)
  .describe('Z position on the bench mat in mm (-420..420).');

const angleSchema = z
  .number()
  .finite()
  .min(CIRCUIT_LIMITS.minAngle)
  .max(CIRCUIT_LIMITS.maxAngle)
  .describe('Angle in radians (normalized to [0, 2*pi)).');

const schematicCoordSchema = z
  .number()
  .finite()
  .min(CIRCUIT_LIMITS.minSchematicCoord)
  .max(CIRCUIT_LIMITS.maxSchematicCoord)
  .describe('Schematic coordinate (-10000..10000).');

const schematicRotSchema = z
  .literal([0, 90, 180, 270])
  .describe('Schematic rotation in degrees (0, 90, 180, or 270).');

const schematicSchema = z
  .object({
    x: schematicCoordSchema,
    y: schematicCoordSchema,
    rot: schematicRotSchema,
  })
  .strict();

const schematicSnapshotSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    rot: schematicRotSchema,
    nets: z.record(z.string().min(1).max(32), z.string().min(1).max(64)).optional(),
    flags: z.record(z.string().min(1).max(32), z.enum(['gnd', 'pwr'])).optional(),
    folded: z.record(z.string().min(1).max(32), z.boolean()).optional(),
  })
  .strict();

const pinRefSchema = z
  .string()
  .min(3)
  .max(65)
  .regex(SAFE_PIN_REF_RE, 'Pin reference must be "<partId>.<pinName>".')
  .refine((ref) => !UNSAFE_KEYS.has(ref.slice(0, ref.indexOf('.'))), 'Unsafe part ID in pin reference.');

const wireEndRefSchema = z
  .string()
  .min(3)
  .max(96)
  .refine((ref) => SAFE_PIN_REF_RE.test(ref) || LOOSE_REF_RE.test(ref), 'Invalid wire endpoint reference.')
  .refine(
    (ref) => ref.startsWith('@') || !UNSAFE_KEYS.has(ref.slice(0, ref.indexOf('.'))),
    'Unsafe part ID in wire endpoint reference.',
  );

const hexColorSchema = z.string().regex(HEX_COLOR_RE, 'Color must be a #rrggbb hex string.');

const wireColorSchema = z.union([z.enum(WIRE_COLOR_NAMES), hexColorSchema]);

const addOp = z
  .object({
    op: z.literal('add'),
    id: safeIdSchema,
    kind: kindSchema,
    name: safeNameSchema.optional(),
    x: coordXSchema.optional(),
    z: coordZSchema.optional(),
    r: angleSchema.optional(),
    props: propsRecordSchema.optional(),
    schematic: schematicSchema.optional(),
  })
  .strict()
  .refine((o) => (o.x === undefined) === (o.z === undefined), {
    message: 'Provide both x and z, or omit both for automatic placement.',
  });

const moveOp = z
  .object({
    op: z.literal('move'),
    id: safeIdSchema,
    x: coordXSchema,
    z: coordZSchema,
    r: angleSchema.optional(),
  })
  .strict();

const rotateOp = z
  .object({
    op: z.literal('rotate'),
    id: safeIdSchema,
    r: angleSchema.optional(),
    delta: angleSchema.optional(),
  })
  .strict()
  .refine((o) => (o.r !== undefined) !== (o.delta !== undefined), {
    message: 'Provide exactly one of r (absolute radians) or delta (relative radians).',
  });

const removeOp = z
  .object({
    op: z.literal('remove'),
    id: safeIdSchema,
  })
  .strict();

const duplicateOp = z
  .object({
    op: z.literal('duplicate'),
    id: safeIdSchema,
    newId: safeIdSchema,
    name: safeNameSchema.optional(),
    x: coordXSchema.optional(),
    z: coordZSchema.optional(),
    r: angleSchema.optional(),
    schematic: schematicSchema.optional(),
  })
  .strict()
  .refine((o) => (o.x === undefined) === (o.z === undefined), {
    message: 'Provide both x and z, or omit both for automatic placement.',
  });

const renameOp = z
  .object({
    op: z.literal('rename'),
    id: safeIdSchema,
    name: safeNameSchema,
  })
  .strict();

const configureOp = z
  .object({
    op: z.literal('configure'),
    id: safeIdSchema,
    props: nonEmptyPropsRecordSchema,
  })
  .strict();

const connectOp = z
  .object({
    op: z.literal('connect'),
    a: pinRefSchema,
    b: pinRefSchema,
    color: wireColorSchema.optional(),
  })
  .strict();

const disconnectOp = z
  .object({
    op: z.literal('disconnect'),
    a: wireEndRefSchema,
    b: wireEndRefSchema,
  })
  .strict();

const recolorOp = z
  .object({
    op: z.literal('recolor'),
    a: wireEndRefSchema,
    b: wireEndRefSchema,
    color: wireColorSchema,
  })
  .strict();

const plugOp = z
  .object({
    op: z.literal('plug'),
    id: safeIdSchema,
    board: safeIdSchema.optional(),
    hole: z.string().min(2).max(10).regex(SAFE_HOLE_RE, 'Invalid breadboard hole name.').optional(),
    pin: z.string().min(1).max(12).regex(SAFE_PIN_NAME_RE, 'Invalid pin name.').optional(),
    x: coordXSchema.optional(),
    z: coordZSchema.optional(),
    r: angleSchema.optional(),
  })
  .strict()
  .refine((o) => (o.x === undefined) === (o.z === undefined), {
    message: 'Provide both x and z, or omit both.',
  })
  .refine((o) => !(o.hole !== undefined && o.x !== undefined), {
    message: 'Provide either hole or x/z coordinates, not both.',
  })
  .refine((o) => !(o.pin !== undefined && o.hole === undefined), {
    message: 'pin requires hole.',
  })
  .refine((o) => !(o.hole !== undefined && o.board === undefined), {
    message: 'hole requires board.',
  });

const unplugOp = z
  .object({
    op: z.literal('unplug'),
    id: safeIdSchema,
    x: coordXSchema.optional(),
    z: coordZSchema.optional(),
    r: angleSchema.optional(),
  })
  .strict()
  .refine((o) => (o.x === undefined) === (o.z === undefined), {
    message: 'Provide both x and z, or omit both.',
  });

const schematicOp = z
  .object({
    op: z.literal('schematic'),
    id: safeIdSchema,
    x: schematicCoordSchema,
    y: schematicCoordSchema,
    rot: schematicRotSchema,
  })
  .strict();

const operationSchema = z.discriminatedUnion('op', [
  addOp,
  moveOp,
  rotateOp,
  removeOp,
  duplicateOp,
  renameOp,
  configureOp,
  connectOp,
  disconnectOp,
  recolorOp,
  plugOp,
  unplugOp,
  schematicOp,
]);

export const circuitInput = z
  .object({
    operations: z.array(operationSchema).min(1).max(CIRCUIT_LIMITS.maxOperations),
  })
  .strict();

const poseSnapshotSchema = z
  .object({
    x: z.number().finite(),
    z: z.number().finite(),
    r: z.number().finite(),
    y: z.number().finite().optional(),
    in: safeIdSchema.optional(),
    q: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
  })
  .strict();

const partSnapshotSchema = z
  .object({
    id: safeIdSchema,
    kind: kindSchema,
    name: outputNameSchema.optional(),
    props: propsRecordSchema,
    pose: poseSnapshotSchema,
    schematic: schematicSnapshotSchema.optional(),
  })
  .strict();

const wireSnapshotSchema = z
  .object({
    a: wireEndRefSchema,
    b: wireEndRefSchema,
    color: hexColorSchema,
  })
  .strict();

const plugSnapshotSchema = z
  .object({
    a: pinRefSchema,
    b: pinRefSchema,
  })
  .strict();

const operationResultSchema = z
  .object({
    index: z.number().int().min(0).max(CIRCUIT_LIMITS.maxOperations - 1),
    op: z.enum([
      'add',
      'move',
      'rotate',
      'remove',
      'duplicate',
      'rename',
      'configure',
      'connect',
      'disconnect',
      'recolor',
      'plug',
      'unplug',
      'schematic',
    ]),
    id: safeIdSchema.optional(),
    newId: safeIdSchema.optional(),
    kind: kindSchema.optional(),
    name: safeNameSchema.optional(),
    board: safeIdSchema.optional(),
    wire: wireSnapshotSchema.optional(),
    removedWires: z.number().int().min(0).max(CIRCUIT_LIMITS.maxWires).optional(),
    unplugged: z.array(safeIdSchema).max(CIRCUIT_LIMITS.maxParts).optional(),
    changedProps: z.array(safePropKeySchema).max(CIRCUIT_LIMITS.maxPropsPerOp).optional(),
    plugs: z.array(plugSnapshotSchema).max(CIRCUIT_LIMITS.maxPlugsPerPart).optional(),
  })
  .strict();

export const circuitOutput = z
  .object({
    ok: z.literal(true),
    preview: z.boolean(),
    committed: z.boolean(),
    operationsApplied: z.number().int().min(1).max(CIRCUIT_LIMITS.maxOperations),
    summary: z.string().min(1).max(2048),
    results: z.array(operationResultSchema).min(1).max(CIRCUIT_LIMITS.maxOperations),
    warnings: z.array(z.string().max(256)).max(CIRCUIT_LIMITS.maxWarnings),
    counts: z
      .object({
        parts: z.number().int().min(0).max(CIRCUIT_LIMITS.maxParts),
        wires: z.number().int().min(0).max(CIRCUIT_LIMITS.maxWires),
        plugs: z.number().int().min(0).max(CIRCUIT_LIMITS.maxParts * CIRCUIT_LIMITS.maxPlugsPerPart),
      })
      .strict(),
    scene: z
      .object({
        parts: z.array(partSnapshotSchema).max(CIRCUIT_LIMITS.maxParts),
        wires: z.array(wireSnapshotSchema).max(CIRCUIT_LIMITS.maxWires),
        plugs: z.array(plugSnapshotSchema).max(CIRCUIT_LIMITS.maxParts * CIRCUIT_LIMITS.maxPlugsPerPart),
      })
      .strict(),
  })
  .strict();

export type CircuitInput = z.infer<typeof circuitInput>;
export type CircuitOperation = z.infer<typeof operationSchema>;
export type CircuitOutput = z.infer<typeof circuitOutput>;

export const circuitDescription =
  'Apply 1..64 circuit editing operations to the active bench as one atomic, undoable transaction (or dry-run validate when previewed). ' +
  'Operations: add (explicit safe id, catalog kind, optional name/x/z/r/props/schematic; auto-places when x,z omitted), ' +
  'move (x,z in mm on [-620,620]x[-420,420], optional r; riders move with a breadboard; plugged parts re-seat or unplug), ' +
  'rotate (exact one of absolute r or relative delta in radians), ' +
  'remove (removes part, attached wires, and unplugs breadboard riders), ' +
  'duplicate (id -> explicit safe newId, optional name/x/z/r/schematic; copies props, starts unplugged), ' +
  'rename (unique display name, 1..24 chars), ' +
  'configure (typed catalog props validated against catalog min/max/options/types), ' +
  'connect (a and b as "<partId>.<pinName>", optional wire color name or #rrggbb; auto-routes free breadboard strip holes and picks color via bench rules; rejects invalid, duplicate, already-linked, same-strip, or full-strip pins), ' +
  'disconnect (removes wire matching a and b in either order), ' +
  'recolor (changes wire color for wire matching a and b), ' +
  'plug (seats leg-bearing part into a breadboard by board+hole[+pin], board+x/z, board at current pose, or auto board), ' +
  'unplug (removes part from breadboard with optional desk x/z/r), ' +
  'schematic (sets part.schematic = {x,y,rot} with x,y in [-10000,10000] and rot in degrees 0, 90, 180, or 270; preserves existing nets/flags/folded metadata). ' +
  'Rejects unsafe IDs, prototype keys, conflicting names, unsupported props, out-of-range numbers, and oversized arrays. No files, firmware, URLs, library installs, or code execution.';
