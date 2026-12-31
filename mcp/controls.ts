import { z } from 'zod';

const IdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const PinEndpointSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_.+-]{1,32}$/);
const CursorSchema = z.string().regex(/^(?:0|[1-9]\d{0,6})$/).max(12);
const LimitSchema = z.number().int().min(1).max(100).default(25);
const SpeedSchema = z.number().finite().min(0.01).max(4);
const Vec3Schema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const ScopeSpanSchema = z.union([
  z.literal(20),
  z.literal(100),
  z.literal(500),
  z.literal(1000),
  z.literal(5000),
  z.literal(10000),
  z.literal(20000),
  z.literal(50000),
  z.literal(100000),
  z.literal(500000),
  z.literal(1000000),
  z.literal(5000000),
  z.literal(10000000),
]);
const PlotSpanMsSchema = z.union([
  z.literal(2000),
  z.literal(10000),
  z.literal(60000),
  z.literal(300000),
]);
const RemoteKeySchema = z.enum([
  'CH-', 'CH', 'CH+',
  'PREV', 'NEXT', 'PLAY',
  '-', '+', 'EQ',
  '0', '100+', '200+',
  '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const ModeSchema = z.strictObject({
  running: z.boolean(),
  speed: z.number(),
});

// ---- control_simulation schemas ----

const SetInputActionSchema = z.discriminatedUnion('input_type', [
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('button'),
    pressed: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('board_button'),
    en: z.boolean().optional().describe('Hold or release EN on an ESP32, ESP32-S3 or ESP32-C3.'),
    boot: z.boolean().optional().describe('Hold or release BOOT on an ESP32.'),
    reset: z.boolean().optional().describe('Hold or release reset on a firmware-enabled Uno, Nano, Pro Mini, Mega, NodeMCU or D1 mini.'),
    flash: z.boolean().optional().describe('Hold or release GPIO0 on a firmware-enabled NodeMCU.'),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('slide'),
    side: z.enum(['A', 'B']),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('pot'),
    value: z.number().finite().min(0).max(1),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('light'),
    lux: z.number().finite().min(0.01).max(100000).optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('temperature'),
    celsius: z.number().finite().min(-55).max(125).optional(),
    value: z.number().finite().min(0).max(1).optional(),
    humidity: z.number().finite().min(0).max(100).optional(),
    hectopascals: z.number().finite().min(300).max(1100).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('distance'),
    cm: z.number().finite().min(0).max(1000).nullable().optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('motion'),
    level: z.number().finite().min(0).max(1).optional(),
    active: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('imu'),
    pitch: z.number().finite().min(-90).max(90).optional(),
    roll: z.number().finite().min(-90).max(90).optional(),
    g: z.tuple([
      z.number().finite().min(-16).max(16),
      z.number().finite().min(-16).max(16),
      z.number().finite().min(-16).max(16),
    ]).optional(),
    dps: z.tuple([
      z.number().finite().min(-2000).max(2000),
      z.number().finite().min(-2000).max(2000),
      z.number().finite().min(-2000).max(2000),
    ]).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('gas'),
    ppm: z.number().finite().min(10).max(10000).optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('joystick'),
    x: z.number().finite().min(-1).max(1),
    y: z.number().finite().min(-1).max(1),
    pressed: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('keypad'),
    key: z.union([
      z.number().int().min(0).max(15),
      z.enum(['1', '2', '3', 'A', '4', '5', '6', 'B', '7', '8', '9', 'C', '*', '0', '#', 'D']),
      z.null(),
    ]),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('encoder'),
    angle: z.number().finite().min(-36000).max(36000),
    pressed: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('servo'),
    angle: z.number().finite().min(0).max(360).nullable(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('supply'),
    on: z.boolean().optional(),
    volts: z.number().finite().min(0).max(30).optional(),
    amps: z.number().finite().min(0.01).max(10).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('manual_board'),
    usb: z.boolean().optional(),
    output: z.string().regex(/^[A-Za-z0-9_+-]{1,12}$/).optional(),
    level: z.string().min(1).max(24).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('soil'),
    percent: z.number().finite().min(0).max(100).optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('waterlevel'),
    depth_mm: z.number().finite().min(0).max(40).optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('remote'),
    key: z.union([z.number().int().min(0).max(20), RemoteKeySchema, z.null()]),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('tilt'),
    angle: z.number().finite().min(0).max(90).optional(),
    pitch: z.number().finite().min(-90).max(90).optional(),
    roll: z.number().finite().min(-90).max(90).optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('touchpad'),
    pressed: z.boolean().optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('rfid'),
    near: z.boolean().optional(),
    pressed: z.boolean().optional(),
    value: z.number().finite().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('meter'),
    mode: z.string().min(1).max(16),
  }),
  z.strictObject({
    type: z.literal('set_input'),
    part_id: IdSchema,
    input_type: z.literal('control'),
    value: z.number().finite().min(0).max(1).optional(),
    physical: z.number().finite().optional(),
    unit: z.string().min(1).max(16).optional(),
    pressed: z.boolean().optional(),
    key: z.union([z.number().int().min(0).max(63), z.string().min(1).max(16), z.null()]).optional(),
    mode: z.string().min(1).max(24).optional(),
  }),
]);

const PlotActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ type: z.literal('plot'), op: z.literal('configure'), span_ms: PlotSpanMsSchema }),
  z.strictObject({ type: z.literal('plot'), op: z.literal('clear'), board_id: IdSchema.optional() }),
]);

const ProbeActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ type: z.literal('probe'), op: z.literal('add'), endpoint: PinEndpointSchema }),
  z.strictObject({ type: z.literal('probe'), op: z.literal('remove'), endpoint: PinEndpointSchema }),
  z.strictObject({ type: z.literal('probe'), op: z.literal('set'), endpoints: z.array(PinEndpointSchema).max(6) }),
  z.strictObject({ type: z.literal('probe'), op: z.literal('clear') }),
  z.strictObject({ type: z.literal('probe'), op: z.literal('hold') }),
  z.strictObject({ type: z.literal('probe'), op: z.literal('live') }),
  z.strictObject({
    type: z.literal('probe'),
    op: z.literal('configure'),
    span_us: ScopeSpanSchema.optional(),
    trigger: z.union([z.literal('auto'), z.literal(''), PinEndpointSchema]).optional(),
  }),
]);

const DebugActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ type: z.literal('debug'), op: z.literal('watch'), board_id: IdSchema.optional() }),
  z.strictObject({ type: z.literal('debug'), op: z.literal('unwatch') }),
  z.strictObject({
    type: z.literal('debug'),
    op: z.literal('step'),
    board_id: IdSchema.optional(),
    count: z.number().int().min(1).max(100).optional(),
  }),
]);

const AtomicSimulationActionSchema = z.union([
  z.strictObject({ type: z.literal('pause') }),
  z.strictObject({ type: z.literal('run'), speed: SpeedSchema.optional() }),
  z.strictObject({ type: z.literal('speed'), speed: SpeedSchema }),
  z.strictObject({
    type: z.literal('run_for'),
    duration_ms: z.number().int().min(1).max(30000),
    speed: SpeedSchema.optional(),
    max_wall_ms: z.number().int().min(50).max(15000).optional(),
  }),
  z.strictObject({ type: z.literal('wait_ms'), ms: z.number().int().min(1).max(10000) }),
  z.strictObject({ type: z.literal('reset'), board_id: IdSchema.optional() }),
  z.strictObject({
    type: z.literal('step'),
    board_id: IdSchema.optional(),
    count: z.number().int().min(1).max(100).optional(),
  }),
  SetInputActionSchema,
  z.strictObject({
    type: z.literal('serial'),
    board_id: IdSchema.optional(),
    text: z.string().min(1).max(1024),
    append_newline: z.boolean().optional(),
  }),
  DebugActionSchema,
  ProbeActionSchema,
  PlotActionSchema,
  z.strictObject({ type: z.literal('clear_serial'), board_id: IdSchema.optional() }),
  z.strictObject({ type: z.literal('laptop'), op: z.literal('ping'), part_id: IdSchema, host: z.string().regex(/^[A-Za-z0-9._-]+$/).max(253).describe('An address, a name the router knows, or a .local name.') }),
  z.strictObject({
    type: z.literal('laptop'),
    op: z.literal('publish'),
    part_id: IdSchema,
    topic: z.string().min(1).max(256).regex(/^[^#+\0]+$/),
    message: z.string().max(4096).default(''),
    retain: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal('laptop'),
    op: z.literal('open_page'),
    part_id: IdSchema,
    url: z.string().max(2000).regex(/^http:\/\/[^\s]+$/).describe('For example http://sensor.local/ or http://router/ for the router settings.'),
    method: z.enum(['GET', 'POST']).default('GET'),
    body: z.string().max(16384).optional().describe('A URL-encoded form, for POST only.'),
  }),
  z.strictObject({ type: z.literal('erase_flash'), board_id: IdSchema.optional().describe('An ESP32, ESP8266, or AVR board. Empties its saved flash/EEPROM data and restarts it.') }),
  z.strictObject({ type: z.literal('undo') }),
  z.strictObject({ type: z.literal('redo') }),
]);

const ControlSimulationInput = z.strictObject({
  action: z.union([
    AtomicSimulationActionSchema,
    z.strictObject({
      type: z.literal('sequence'),
      steps: z.array(AtomicSimulationActionSchema).min(1).max(20),
    }),
  ]),
});

const TelemetryValueSchema = z.union([
  z.number(),
  z.boolean(),
  z.string().max(128),
  z.null(),
  z.array(z.union([z.number(), z.boolean(), z.string().max(32), z.array(z.number()).max(4)])).max(32),
]);

const InputLimitsSchema = z.strictObject({
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  unit: z.string().max(16).optional(),
  log: z.boolean().optional(),
  options: z.array(z.string().max(32)).max(64).optional(),
});

const SequenceStepResultSchema = z.strictObject({
  index: z.number().int().min(0),
  action: z.string(),
  applied: z.boolean(),
  summary: z.string(),
  part_id: z.string().optional(),
  board_id: z.string().optional(),
  applied_value: z.union([z.number(), z.boolean(), z.string().max(64), z.null()]).optional(),
  measured: z.record(z.string(), TelemetryValueSchema).optional(),
  error: z.string().optional(),
});

const ControlSimulationOutput = z.strictObject({
  tool: z.literal('control_simulation'),
  action: z.enum([
    'pause', 'run', 'speed', 'run_for', 'reset', 'step',
    'set_input', 'serial', 'clear_serial', 'debug', 'probe', 'plot', 'wait_ms',
    'undo', 'redo', 'sequence', 'laptop', 'erase_flash',
  ]),
  applied: z.boolean(),
  summary: z.string(),
  mode: ModeSchema,
  active_board: z.string().nullable(),
  probes: z.array(z.string()),
  sim_ms: z.number().nullable(),
  board_id: z.string().optional(),
  part_id: z.string().optional(),
  input_type: z.string().optional(),
  applied_value: z.union([z.number(), z.boolean(), z.string().max(64), z.null()]).optional(),
  measured: z.record(z.string(), TelemetryValueSchema).optional(),
  limits: InputLimitsSchema.optional(),
  steps_executed: z.number().int().min(0).optional(),
  duration_ms: z.number().optional(),
  elapsed_wall_ms: z.number().optional(),
  sim_ms_start: z.number().nullable().optional(),
  sim_ms_end: z.number().nullable().optional(),
  timing_source: z.enum(['sim_clock', 'wall_estimate']).optional(),
  completed: z.boolean().optional(),
  stop_reason: z.enum(['completed', 'wall_timeout', 'external_pause']).optional(),
  bytes_sent: z.number().int().min(0).optional(),
  ping: z.strictObject({ ip: z.string(), sent: z.number().int(), received: z.number().int(), average_ms: z.number().nullable() }).optional(),
  page: z.strictObject({
    status: z.number().int(),
    content_type: z.string().nullable(),
    bytes: z.number().int().min(0),
    text: z.string().max(16000),
    truncated: z.boolean(),
  }).optional(),
  scope_held: z.boolean().optional(),
  scope_span_us: ScopeSpanSchema.optional(),
  scope_trigger: z.string().optional(),
  plot_span_ms: PlotSpanMsSchema.optional(),
  undo_available: z.number().int().min(0).optional(),
  redo_available: z.number().int().min(0).optional(),
  sequence: z.array(SequenceStepResultSchema).optional(),
  notes: z.array(z.string()).optional(),
});

// ---- read_measurements schemas ----

const SummaryItemSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  fault: z.string().nullable(),
  readings: z.record(z.string(), TelemetryValueSchema),
  frame_present: z.boolean(),
});

const TelemetryItemSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  fault: z.string().nullable(),
  readings: z.record(z.string(), TelemetryValueSchema),
  frame_present: z.boolean(),
  pins: z.record(z.string(), z.number()).optional(),
});

const FaultItemSchema = z.strictObject({
  severity: z.enum(['fault', 'build_error', 'warning']),
  source: z.enum(['runtime', 'build', 'circuit']),
  part_id: z.string().nullable(),
  message: z.string(),
  line: z.number().int().positive().nullable(),
});

const SerialItemSchema = z.strictObject({
  channel: z.enum(['output', 'note', 'build']),
  text: z.string(),
});

const PlotItemSchema = z.strictObject({
  series: z.string(),
  t_ms: z.number(),
  value: z.number(),
});

const ScopeItemSchema = z.strictObject({
  endpoint: z.string(),
  t_us: z.number(),
  kind: z.enum(['volts', 'pwm']),
  volts: z.number().nullable(),
  hz: z.number().nullable(),
  duty_percent: z.number().nullable(),
  pulse_us: z.number().nullable(),
  phases: z.array(z.tuple([z.number(), z.number()])).max(16).nullable(),
});

const DebugItemSchema = z.strictObject({
  core: z.number().int().min(0),
  pc: z.string(),
  ps: z.string(),
  in_fn: z.string(),
  from_fn: z.string(),
  waiting: z.boolean(),
  registers: z.record(z.string(), z.string()),
  code: z.array(z.strictObject({ addr: z.string(), insn: z.string() })).max(20),
});

const EspNowItemSchema = z.strictObject({
  id: z.string(),
  kind: z.string().max(32),
  mac: z.string().max(17).nullable().optional(),
  received: z.number().int().min(0).optional(),
  rssi: z.number().nullable().optional(),
  radio_on: z.boolean(),
  channel: z.number().nullable(),
  ip: z.string().nullable(),
  tx_dbm: z.number().nullable(),
  radio_loss_percent: z.number().nullable(),
  connected_clients: z.number().int().min(0).nullable(),
});

const NetworkItemSchema = z.strictObject({
  record: z.enum(['router', 'device', 'laptop', 'event']),
  id: z.string(),
  text: z.string().max(512),
  ip: z.string().nullable(),
  mac: z.string().max(17).nullable(),
  rssi: z.number().nullable(),
  t_ms: z.number().nullable(),
});

const ReadMeasurementsInput = z.strictObject({
  source: z.enum([
    'summary',
    'telemetry',
    'faults',
    'serial',
    'plot',
    'scope',
    'debug',
    'esp_now',
    'network',
  ]).default('summary'),
  part_id: IdSchema.optional(),
  board_id: IdSchema.optional(),
  endpoint: PinEndpointSchema.optional(),
  series: z.string().min(1).max(64).optional(),
  include_pins: z.boolean().default(true),
  limit: LimitSchema,
  cursor: CursorSchema.optional(),
});

const ReadMeasurementsOutput = z.strictObject({
  tool: z.literal('read_measurements'),
  source: z.enum([
    'summary',
    'telemetry',
    'faults',
    'serial',
    'plot',
    'scope',
    'debug',
    'esp_now',
    'network',
  ]),
  available: z.boolean(),
  sim_ms: z.number().nullable(),
  rate: z.number().nullable(),
  mode: ModeSchema,
  active_board: z.string().nullable(),
  total: z.number().int().min(0),
  offset: z.number().int().min(0),
  limit: z.number().int().min(1).max(100),
  next_cursor: z.string().nullable(),
  truncated: z.boolean(),
  note: z.string().nullable(),
  counts: z.strictObject({
    parts: z.number().int().min(0),
    boards: z.number().int().min(0),
    faults: z.number().int().min(0),
    build_errors: z.number().int().min(0),
    warnings: z.number().int().min(0),
    probes: z.number().int().min(0),
  }).optional(),
  esp_now_total_frames: z.number().int().min(0).nullable().optional(),
  plot_span_ms: z.number().optional(),
  plot_series: z.array(z.strictObject({
    name: z.string(),
    count: z.number().int().min(0),
    latest_t_ms: z.number().nullable(),
    latest_value: z.number().nullable(),
  })).max(16).optional(),
  scope_now_us: z.number().optional(),
  scope_span_us: z.number().optional(),
  scope_held: z.boolean().optional(),
  scope_trigger: z.string().optional(),
  scope_channels: z.array(z.strictObject({
    endpoint: z.string(),
    event_count: z.number().int().min(0),
    latest_label: z.string(),
  })).max(6).optional(),
  debug_board_id: z.string().nullable().optional(),
  debug_mips: z.number().nullable().optional(),
  debug_cycles: z.number().nullable().optional(),
  debug_source: z.enum(['ctx', 'dom', 'unavailable']).optional(),
  items: z.array(z.union([
    SummaryItemSchema,
    TelemetryItemSchema,
    FaultItemSchema,
    SerialItemSchema,
    PlotItemSchema,
    ScopeItemSchema,
    DebugItemSchema,
    EspNowItemSchema,
    NetworkItemSchema,
  ])).max(100),
});

// ---- control_view schemas ----

const SchematicScalarSchema = z.union([z.string().max(120), z.number(), z.boolean(), z.null()]);
const SchematicNetSummarySchema = z.strictObject({
  id: z.string().max(120),
  label: z.string().max(64),
  customLabel: z.boolean(),
  kind: z.string().max(16),
  folded: z.boolean(),
  pins: z.array(z.string().max(100)).max(128),
  wireIndices: z.array(z.number().int().min(0)).max(128),
});

const ViewSnapshotSchema = z.strictObject({
  camera: z.strictObject({
    position: Vec3Schema,
    target: Vec3Schema,
    distance: z.number(),
  }).nullable(),
  room: z.strictObject({
    daylight: z.number().min(0).max(1),
    lamp: z.number().min(0).max(1),
  }).nullable(),
  ray_tracing: z.boolean(),
  ray_samples: z.number().int().min(0),
  ray_message: z.string().nullable(),
  sound_enabled: z.boolean().nullable(),
  selected_part: z.string().nullable(),
  selected_wire: z.number().int().min(0).nullable(),
  active_board: z.string().nullable(),
  panels: z.strictObject({
    signals_open: z.boolean(),
    signals_pane: z.enum(['scope', 'plot', 'chip']).nullable(),
    code_open: z.boolean(),
    bare: z.boolean(),
    wiring_open: z.boolean(),
    library_open: z.boolean(),
    room_popover_open: z.boolean(),
    notes_open: z.boolean(),
  }),
  schematic_available: z.boolean(),
  schematic_state: z.record(z.string(), SchematicScalarSchema).nullable(),
  schematic_nets: z.array(SchematicNetSummarySchema).max(200).optional(),
});

const SchematicActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ type: z.literal('schematic'), op: z.literal('open') }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('close') }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('fit') }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('layout') }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('get_state') }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('set_snap'), snap: z.boolean() }),
  z.strictObject({ type: z.literal('schematic'), op: z.literal('set_fold_rails'), fold_rails: z.boolean() }),
  z.strictObject({
    type: z.literal('schematic'),
    op: z.literal('label_net'),
    endpoint: PinEndpointSchema,
    text: z.string().max(24).refine(s => !CONTROL_OR_BIDI_RE.test(s), 'Label must not contain control or bidirectional characters.'),
    flag: z.enum(['', 'pwr', 'gnd']).default(''),
  }),
  z.strictObject({
    type: z.literal('schematic'),
    op: z.literal('fold_net'),
    endpoint: PinEndpointSchema,
    folded: z.boolean(),
  }),
]);

const ControlViewInput = z.strictObject({
  action: z.union([
    z.strictObject({ type: z.literal('get_state') }),
    z.strictObject({
      type: z.literal('fit'),
      duration_ms: z.number().int().min(0).max(2000).optional(),
    }),
    z.strictObject({
      type: z.literal('camera'),
      position: z.tuple([
        z.number().finite().min(-2000).max(2000),
        z.number().finite().min(1).max(2000),
        z.number().finite().min(-2000).max(2000),
      ]).optional(),
      target: z.tuple([
        z.number().finite().min(-2000).max(2000),
        z.number().finite().min(-2000).max(2000),
        z.number().finite().min(-2000).max(2000),
      ]).optional(),
    }),
    z.strictObject({
      type: z.literal('zoom'),
      factor: z.number().finite().min(0.2).max(5).optional(),
      distance: z.number().finite().min(28).max(1900).optional(),
    }),
    z.strictObject({
      type: z.literal('focus_part'),
      part_id: IdSchema,
      select: z.boolean().optional(),
      zoom_factor: z.number().finite().min(1.2).max(8).optional(),
    }),
    z.strictObject({
      type: z.literal('room'),
      daylight: z.number().finite().min(0).max(1).optional(),
      lamp: z.number().finite().min(0).max(1).optional(),
    }),
    z.strictObject({
      type: z.literal('render'),
      ray_tracing: z.boolean(),
    }),
    z.strictObject({
      type: z.literal('sound'),
      enabled: z.boolean(),
    }),
    z.strictObject({
      type: z.literal('panel'),
      panel: z.enum(['signals', 'code', 'bare', 'wiring', 'library', 'room_popover', 'notes']),
      state: z.enum(['open', 'closed', 'toggle']).optional(),
      pane: z.enum(['scope', 'plot', 'chip']).optional(),
      mode: z.enum(['schematic', 'pairs']).optional(),
    }),
    z.strictObject({
      type: z.literal('panel_size'),
      sheet_px: z.number().int().min(340).max(1200).optional(),
      console_px: z.number().int().min(90).max(600).optional(),
    }),
    z.strictObject({
      type: z.literal('select'),
      part_id: IdSchema.nullable().optional(),
      wire_index: z.number().int().min(0).optional(),
    }),
    z.strictObject({
      type: z.literal('select_board'),
      board_id: IdSchema,
      select: z.boolean().optional(),
    }),
    SchematicActionSchema,
  ]),
});

const ControlViewOutput = z.strictObject({
  tool: z.literal('control_view'),
  action: z.enum([
    'get_state',
    'fit',
    'camera',
    'zoom',
    'focus_part',
    'room',
    'render',
    'sound',
    'panel',
    'panel_size',
    'select',
    'select_board',
    'schematic',
  ]),
  applied: z.boolean(),
  summary: z.string(),
  view: ViewSnapshotSchema,
});

export const controls = {
  control_simulation: {
    input: ControlSimulationInput,
    output: ControlSimulationOutput,
    description:
      'Control simulation playback (pause, run, speed, bounded run_for, wait_ms, board reset, single-instruction step when paused), catalog-driven and typed sensor/actuator inputs (including soil, waterlevel, remote, tilt, touchpad, rfid, meter, and generic control with unit checks), serial input/clear, laptop network actions (ping, open_page, publish), erasing saved data of an ESP32, ESP8266, or AVR board, chip debug watch/unwatch/step, oscilloscope probes (up to 6 pins, hold/live, span, trigger), plotter span/clear, undo/redo, and bounded automation sequences.',
  },
  read_measurements: {
    input: ReadMeasurementsInput,
    output: ReadMeasurementsOutput,
    description:
      'Read bounded, paginated measurements from the simulation: summary, part telemetry (with optional pin voltages; raw display pixel blobs omitted), faults/build errors/warnings, serial logs, serial plotter points, oscilloscope events, chip core debug state, ESP-NOW/radio state (router password omitted), and the home network (router, devices with names and addresses, laptop, its pings, pages and MQTT messages). Uses limit (1..100, default 25) and opaque integer cursor.',
  },
  control_view: {
    input: ControlViewInput,
    output: ControlViewOutput,
    description:
      'Control the bench camera (fit, pose, zoom, focus_part), room lighting (daylight, lamp), ray-tracing render mode, piezo sound, workspace panels (signals scope/plot/chip, code, bare, wiring with mode schematic/pairs, library, room_popover, notes), panel sizes (sheet_px, console_px), part/wire/board selection, and the schematic view via window.labSchematic (open, close, fit, layout, get_state, set_snap, set_fold_rails, plus versioned project mutations label_net and fold_net).',
  },
} as const;

export type ControlToolName = keyof typeof controls;
