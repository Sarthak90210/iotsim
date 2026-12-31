// Standard electrical schematic symbols, functional pin banks, designators, and SVG renderers.
// All pin offsets are exact multiples of GRID so pins stay snapped at 0/90/180/270 deg.

export const GRID = 20;
export const snap = (v, step = GRID) => Math.round(v / step) * step;

export const normalizeRot = r => {
  const n = Math.round((Number(r) || 0) / 90) * 90;
  return ((n % 360) + 360) % 360;
};

export function rotPoint(x, y, rot) {
  switch (normalizeRot(rot)) {
    case 90: return [-y, x];
    case 180: return [-x, -y];
    case 270: return [y, -x];
    default: return [x, y];
  }
}

export function pinRole(name) {
  const n = String(name || '');
  if (/^(GND\d*|G\d+|GT|−|-|[ul]-\.\d+)$/i.test(n)) return 'gnd';
  if (/^(V\+\d*|VT|VIN|VCC|RAW|IOREF|5V\d*|3V3(?:_\d)?|12V|P\d+|\+|[ul]\+\.\d+)$/i.test(n)) return 'pwr';
  return 'sig';
}

// Intra-part copper pin aliases verified against the solver source:
// lab/src/fabric.rs (esp32, esp32s3, esp32c3), lab/src/avr/boards.rs & mod.rs (uno, nano, promini, mega),
// lab/src/parts/power.rs & esp8266/board.rs (nodemcu, d1mini), lab/src/parts/matrix.rs (matrix),
// lab/src/parts/pca9685.rs (pca9685), lab/src/parts/displays.rs (digit), and lab/src/parts/basic.rs (button).
// Never alias pins across different parts (e.g. separate board USB grounds stay separate).
const PCA_ALIASES = {
  VT: 'V+',
  GT: 'GND',
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`P${i}`, 'V+'])),
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`G${i}`, 'GND'])),
};
export const PIN_ALIASES = {
  esp32: { GND2: 'GND' },
  esp32s3: { GND2: 'GND', GND3: 'GND', GND4: 'GND', '3V3_2': '3V3' },
  esp32c3: {},
  uno: { GND2: 'GND', GND3: 'GND', IOREF: '5V', SDA: 'A4', SCL: 'A5' },
  nano: { GND2: 'GND', RESET2: 'RESET' },
  promini: { GND2: 'GND', RESET2: 'RESET' },
  mega: { GND2: 'GND', GND3: 'GND', GND4: 'GND', GND5: 'GND', '5V2': '5V', '5V3': '5V', IOREF: '5V', SDA: 'D20', SCL: 'D21' },
  nodemcu: { GND2: 'GND', GND3: 'GND', GND4: 'GND', '3V3_2': '3V3', '3V3_3': '3V3' },
  d1mini: {},
  matrix: { 'V+2': 'V+', GND2: 'GND', CS2: 'CS', CLK2: 'CLK' },
  pca9685: PCA_ALIASES,
  digit: { K2: 'K1' },
  button: { '1b': '1', '2b': '2' },
};
export function canonicalPin(kind, pin) {
  const table = kind && PIN_ALIASES[kind];
  return (table && Object.hasOwn(table, pin)) ? table[pin] : pin;
}

// High-contrast wire stroke for light drafting paper (bright yellow/cyan darken cleanly).
export function readableStroke(hex, night = false) {
  const raw = String(hex || '#2a6fd6').toLowerCase();
  if (night) return raw;
  if (raw === '#efbf1f' || raw === '#f5c518' || raw === '#ffd21f') return '#a97700';
  if (raw === '#f4f6f5' || raw === '#ffffff') return '#4f5a62';
  if (raw === '#e5e7eb') return '#5b656e';
  if (raw === '#1d2022') return '#1c2126';
  if (raw === '#c4281f') return '#b3261e';
  return hex || '#2a6fd6';
}

export function formatResistance(ohms) {
  const v = Number(ohms);
  if (!Number.isFinite(v)) return '';
  if (v >= 1e6) return `${+(v / 1e6).toPrecision(3)} MΩ`;
  if (v >= 1e3) return `${+(v / 1e3).toPrecision(3)} kΩ`;
  return `${+v.toPrecision(3)} Ω`;
}

export function formatCapacitance(uf) {
  const v = Number(uf);
  if (!Number.isFinite(v)) return '';
  if (v >= 1000) return `${+(v / 1000).toPrecision(3)} mF`;
  return `${+v.toPrecision(3)} µF`;
}

export function partDesignatorPrefix(kind) {
  const map = {
    resistor: 'R', cap: 'C', led: 'D', diode: 'D', rgb: 'D',
    npn: 'Q', mosfet: 'Q', button: 'SW', slide: 'SW', tilt: 'SW', touchpad: 'SW',
    pot: 'RV', ldr: 'LDR', buzzer: 'BZ', motor: 'M', stepper: 'M',
    servo: 'M', fbservo: 'M', relay: 'K', supply: 'V', funcgen: 'FG',
    battery9: 'BT', aa4: 'BT', meter: 'MM', router: 'RT', laptop: 'PC',
    remote: 'TX', breadboard: 'BB',
    esp32: 'U', uno: 'U', nano: 'U', promini: 'U', mega: 'U', nodemcu: 'U', d1mini: 'U',
    shift: 'U', l298n: 'U', rtc: 'U', pca9685: 'U', rfid: 'U', loadcell: 'U',
    oled: 'DS', lcd: 'DS', tft: 'DS', clock4: 'DS', digit: 'DS', matrix: 'DS', ring: 'DS',
    tmp36: 'U', dht: 'U', ds18b20: 'U', bme280: 'U', mpu: 'U',
    sonar: 'U', pir: 'U', gas: 'U', soil: 'U', waterlevel: 'U',
    flame: 'U', sound: 'U', hall: 'U', irrx: 'U',
    joystick: 'J', keypad: 'SW', encoder: 'ENC',
  };
  return map[kind] || 'J';
}

// Assign deterministic reference designators (U1, R1, D1, M1, ...) independent of drag position.
export function assignDesignators(parts) {
  const byPrefix = new Map();
  const sorted = [...(parts || [])].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  const map = new Map();
  for (const spec of sorted) {
    const prefix = partDesignatorPrefix(spec.kind);
    const n = (byPrefix.get(prefix) || 0) + 1;
    byPrefix.set(prefix, n);
    map.set(spec.id, `${prefix}${n}`);
  }
  return map;
}

// Disambiguate repeated user names stably (e.g. two parts both named "Servo").
export function disambiguateNames(parts, rawNameOf) {
  const counts = new Map();
  const base = new Map();
  for (const spec of parts || []) {
    const n = String(rawNameOf(spec.id) || spec.id).trim();
    base.set(spec.id, n);
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  const seen = new Map();
  const out = new Map();
  for (const spec of [...(parts || [])].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))) {
    const n = base.get(spec.id);
    if ((counts.get(n) || 0) <= 1) out.set(spec.id, n);
    else {
      const k = (seen.get(n) || 0) + 1;
      seen.set(n, k);
      out.set(spec.id, `${n} (${k})`);
    }
  }
  return out;
}

export function partValueLabel(kind, props = {}, live = null) {
  if (kind === 'resistor') return formatResistance(props.ohms ?? 220);
  if (kind === 'cap') return `${formatCapacitance(props.uf ?? 100)} ${props.max_volts ?? 16}V`;
  if (kind === 'pot') return formatResistance(props.ohms ?? 10000);
  if (kind === 'supply') return `${+(props.volts ?? 5).toPrecision(3)}V${live?.ma ? ` ${live.ma.toFixed(0)}mA` : ` ${+(props.amps ?? 3).toPrecision(2)}A`}`;
  if (kind === 'battery9') return `${+(props.volts ?? 9.4).toPrecision(2)}V`;
  if (kind === 'aa4') return `${+(props.volts ?? 6.4).toPrecision(2)}V`;
  if (kind === 'led') return live?.ma > 0.05 ? `${live.ma.toFixed(1)}mA` : `LED ${props.vf ?? 1.8}V`;
  if (kind === 'diode') return '1N4007';
  if (kind === 'rgb') return 'RGB CC';
  if (kind === 'ldr') return 'LDR';
  if (kind === 'button') return 'Tactile';
  if (kind === 'slide') return 'SPDT';
  if (kind === 'npn') return 'S8050';
  if (kind === 'mosfet') return 'IRLZ44N';
  if (kind === 'shift') return '74HC595';
  if (kind === 'l298n') return 'L298N';
  if (kind === 'oled') return `SSD1306 ${props.address || '0x3C'}`;
  if (kind === 'lcd') return `LCD16x2 ${props.address || '0x27'}`;
  if (kind === 'bme280') return `BME280 ${props.address || '0x76'}`;
  if (kind === 'tmp36') return 'TMP36';
  if (kind === 'dht') return 'DHT22';
  if (kind === 'sonar') return 'HC-SR04';
  if (kind === 'pir') return 'HC-SR501';
  if (kind === 'mpu') return 'MPU-6050';
  if (kind === 'ds18b20') return 'DS18B20';
  if (kind === 'gas') return 'MQ-2';
  if (kind === 'soil') return 'SEN0193';
  if (kind === 'waterlevel') return 'Water level';
  if (kind === 'flame') return 'LM393 IR';
  if (kind === 'sound') return 'KY-037';
  if (kind === 'hall') return 'A3144';
  if (kind === 'tilt') return 'SW-520D';
  if (kind === 'touchpad') return 'TTP223';
  if (kind === 'irrx') return 'VS1838B';
  if (kind === 'remote') return 'NEC 21-key';
  if (kind === 'rtc') return live?.time ? String(live.time) : 'DS3231';
  if (kind === 'matrix') return 'MAX7219 8×8';
  if (kind === 'pca9685') return `PCA9685 ${props.address || '0x40'}`;
  if (kind === 'loadcell') return 'HX711 5kg';
  if (kind === 'rfid') return 'RC522';
  if (kind === 'meter') return live?.text ? `${live.text} ${live.unit || ''}`.trim() : (props.mode || 'DMM');
  if (kind === 'funcgen') return props.hertz ? `${props.shape || 'sine'} ${props.hertz}Hz` : 'Sig Gen';
  if (kind === 'servo') return live?.angle !== undefined ? `SG90 ${Math.round(live.angle)}°` : 'SG90';
  if (kind === 'fbservo') return live?.angle !== undefined ? `FB ${Math.round(live.angle)}°` : 'FB Servo';
  if (kind === 'tft') return 'ILI9341';
  if (kind === 'clock4') return 'TM1637';
  if (kind === 'ring') return `WS2812×${props.leds ?? 16}`;
  if (kind === 'digit') return '5161AS';
  if (kind === 'esp32') return 'ESP32 DevKit';
  if (kind === 'esp32s3') return 'ESP32-S3 DevKitC-1';
  if (kind === 'esp32c3') return 'ESP32-C3 SuperMini';
  if (kind === 'uno') return 'Arduino Uno';
  if (kind === 'nano') return 'Arduino Nano';
  if (kind === 'promini') return 'Pro Mini 5V';
  if (kind === 'mega') return 'Arduino Mega 2560';
  if (kind === 'nodemcu') return 'NodeMCU';
  if (kind === 'd1mini') return 'D1 mini';
  if (kind === 'stepper') return '28BYJ-48';
  if (kind === 'motor') return live?.rpm ? `${Math.round(live.rpm)} rpm` : 'DC Motor';
  if (kind === 'relay') return 'Relay SPDT';
  if (kind === 'buzzer') return 'Piezo';
  if (kind === 'joystick') return 'Joystick';
  if (kind === 'keypad') return '4×4 Keys';
  if (kind === 'encoder') return 'EC11';
  if (kind === 'router') return props.ssid ? `Wi-Fi "${props.ssid}"` : 'Wi-Fi AP';
  if (kind === 'laptop') return props.hostname ? `${props.hostname} · MQTT` : 'Wi-Fi · MQTT';
  return '';
}

// Whether a pin takes input, outputs a signal, or is bidirectional (used for module arrows).
function pinDirArrow(kind, name) {
  if (pinRole(name) !== 'sig') return '';
  if (['esp32', 'esp32s3', 'esp32c3', 'uno', 'nano', 'promini', 'mega', 'nodemcu', 'd1mini', 'breadboard'].includes(kind)) return '';
  if (/^(OUT\d*|AO|DO|FB|DAT|ECHO|TX|TXO|MISO|DOUT|SQW|32K|DT|Q\d|Q7S|VRX|VRY|CLK|SW|SIG|IRQ)$/.test(name)) {
    if (kind === 'servo' || kind === 'encoder' && name === 'CLK' || kind === 'clock4' && name === 'CLK') return 'in';
    if (kind === 'ring' || kind === 'matrix' && name === 'CLK') return 'in';
    if (kind === 'rtc' && name === 'SQW') return 'out';
    if (kind === 'rtc' && name === '32K') return 'out';
    if (kind === 'rfid' && name === 'MISO') return 'out';
    if (kind === 'rfid' && name === 'IRQ') return 'out';
    if (kind === 'funcgen' && name === 'OUT') return 'out';
    if (kind === 'shift' && /^(Q\d|Q7S)$/.test(name)) return 'out';
    if (kind === 'l298n' && /^OUT\d$/.test(name)) return 'out';
    if (kind === 'servo') return 'in';
    return 'out';
  }
  if (/^(IN\d*|DIN|TRIG|CS\d*|DC|RST|SCK|MOSI|SCL|EN|ENA|ENB|OE|MR|SH|ST|DS|LED|PWM\d+|CLK\d*)$/.test(name)) return 'in';
  if (/^(SDA|DIO|I2C)$/.test(name)) return 'bidir';
  return '';
}

// 4-sided KiCad-style IC box: power rails on TOP, ground pins on BOTTOM, signals on LEFT/RIGHT.
function icPinsFromBanks4(left = [], right = [], top = [], bottom = [], opts = {}) {
  const {
    minHalfW = 40,
    minHalfH = 40,
    centerPad = 56,
    topStep = top.length > 4 ? GRID : GRID * 2,
    botStep = bottom.length > 4 ? GRID : GRID * 2,
    verticalTopBotLabels = top.length > 4 || bottom.length > 4,
    type = 'ic',
    dip = false,
    glyph = null,
    pinArrows = false,
    kind = '',
  } = opts;

  const sideRows = Math.max(left.length, right.length, 0);
  const longestLeft = left.reduce((m, n) => Math.max(m, n.length), 0);
  const longestRight = right.reduce((m, n) => Math.max(m, n.length), 0);
  const needSideW = (left.length && right.length)
    ? (longestLeft + longestRight) * 7.2 + centerPad
    : Math.max(longestLeft, longestRight) * 7.2 + centerPad;
  const needTopW = top.length ? (top.length - 1) * topStep + GRID * 4 : 0;
  const needBotW = bottom.length ? (bottom.length - 1) * botStep + GRID * 4 : 0;

  const longestTop = verticalTopBotLabels ? top.reduce((m, n) => Math.max(m, n.length), 0) : 0;
  const longestBot = verticalTopBotLabels ? bottom.reduce((m, n) => Math.max(m, n.length), 0) : 0;
  const topPad = top.length ? (verticalTopBotLabels ? Math.max(24, Math.ceil((longestTop * 7 + 14) / GRID) * GRID) : 28) : 0;
  const botPad = bottom.length ? (verticalTopBotLabels ? Math.max(24, Math.ceil((longestBot * 7 + 14) / GRID) * GRID) : 28) : 0;

  // Keep side rows evenly spaced around y=0, leaving clean clearance for top/bottom pin labels.
  const hasCenterGlyph = !!glyph && glyph !== 'servo' && glyph !== 'fbservo';
  const effMinHalfH = hasCenterGlyph ? Math.max(minHalfH, 60) : minHalfH;
  const effMinHalfW = hasCenterGlyph ? Math.max(minHalfW, 80) : minHalfW;
  const needSideW2 = Math.max(needSideW, needTopW, needBotW);
  const finalHalfW = Math.max(effMinHalfW, Math.ceil(needSideW2 / 2 / GRID) * GRID);
  const coreH = sideRows > 0 ? Math.max(0, sideRows - 1) * GRID : 0;
  const rawHalfH = Math.ceil((coreH / 2 + Math.max(topPad, botPad, GRID) + 8) / GRID) * GRID;
  const halfH = Math.max(effMinHalfH, rawHalfH);

  // Align left/right banks cleanly inside [-halfH + topPad, halfH - botPad]
  const usableTop = -halfH + Math.max(topPad, GRID);
  const usableBot = halfH - Math.max(botPad, GRID);
  const yStartLeft = left.length ? snap((usableTop + usableBot) / 2 - ((left.length - 1) * GRID) / 2, GRID) : 0;
  const yStartRight = right.length ? snap((usableTop + usableBot) / 2 - ((right.length - 1) * GRID) / 2, GRID) : 0;

  const topSpan = top.length ? (top.length - 1) * topStep : 0;
  const xStartTop = snap(-topSpan / 2, GRID);
  const botSpan = bottom.length ? (bottom.length - 1) * botStep : 0;
  const xStartBot = snap(-botSpan / 2, GRID);

  const pins = [];
  left.forEach((name, i) => {
    pins.push({ name, lx: -finalHalfW - GRID, ly: yStartLeft + i * GRID, dir: [-1, 0], side: 'left', role: pinRole(name), arrow: pinArrows ? pinDirArrow(kind, name) : '' });
  });
  right.forEach((name, i) => {
    pins.push({ name, lx: finalHalfW + GRID, ly: yStartRight + i * GRID, dir: [1, 0], side: 'right', role: pinRole(name), arrow: pinArrows ? pinDirArrow(kind, name) : '' });
  });
  top.forEach((name, i) => {
    pins.push({ name, lx: xStartTop + i * topStep, ly: -halfH - GRID, dir: [0, -1], side: 'top', role: pinRole(name), vertLabel: verticalTopBotLabels, arrow: pinArrows ? pinDirArrow(kind, name) : '' });
  });
  bottom.forEach((name, i) => {
    pins.push({ name, lx: xStartBot + i * botStep, ly: halfH + GRID, dir: [0, 1], side: 'bottom', role: pinRole(name), vertLabel: verticalTopBotLabels, arrow: pinArrows ? pinDirArrow(kind, name) : '' });
  });

  // Verify no top/bottom pin sits outside box width; expand if snapping shifted start.
  let bx1 = -finalHalfW, bx2 = finalHalfW;
  for (const p of pins) {
    if (p.side === 'top' || p.side === 'bottom') {
      if (p.lx <= bx1) bx1 = p.lx - GRID;
      if (p.lx >= bx2) bx2 = p.lx + GRID;
    }
  }
  return {
    type,
    dip,
    glyph,
    verticalTopBotLabels,
    box: { x: bx1, y: -halfH, w: bx2 - bx1, h: halfH * 2 },
    pins,
  };
}

// Functional KiCad-style pin banks for all programmable boards (power UP, ground DOWN).
const ESP32_TOP = ['VIN', '3V3'];
const ESP32_BOT = ['GND', 'GND2'];
const ESP32_LEFT = ['EN', '36', '39', '34', '35', '32', '33', '14', '12', '13', '4', '2', '15'];
const ESP32_RIGHT = ['25', '26', '27', '23', '22', '21', '19', '18', '5', '17', '16', '1', '3'];

const ESP32S3_TOP = ['3V3', '3V3_2', '5V'];
const ESP32S3_BOT = ['GND', 'GND2', 'GND3', 'GND4'];
const ESP32S3_LEFT = ['RST', '4', '5', '6', '7', '15', '16', '17', '18', '8', '3', '46', '9', '10', '11', '12', '13', '14'];
const ESP32S3_RIGHT = ['43', '44', '1', '2', '42', '41', '40', '39', '38', '37', '36', '35', '0', '45', '48', '47', '21', '20', '19'];

const ESP32C3_TOP = ['5V', '3V3'];
const ESP32C3_BOT = ['GND'];
const ESP32C3_LEFT = ['5', '6', '7', '8', '9', '10', '20', '21'];
const ESP32C3_RIGHT = ['4', '3', '2', '1', '0'];

const UNO_TOP = ['IOREF', '3V3', '5V', 'VIN'];
const UNO_BOT = ['GND', 'GND2', 'GND3'];
const UNO_LEFT = ['RESET', 'AREF', 'NC', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'SDA', 'SCL'];
const UNO_RIGHT = ['D13', 'D12', 'D11', 'D10', 'D9', 'D8', 'D7', 'D6', 'D5', 'D4', 'D3', 'D2', 'D1', 'D0'];

const NANO_TOP = ['3V3', '5V', 'VIN'];
const NANO_BOT = ['GND', 'GND2'];
const NANO_LEFT = ['RESET', 'RESET2', 'AREF', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'];
const NANO_RIGHT = ['D13', 'D12', 'D11', 'D10', 'D9', 'D8', 'D7', 'D6', 'D5', 'D4', 'D3', 'D2', 'D1', 'D0'];

const PROMINI_TOP = ['RAW', '5V'];
const PROMINI_BOT = ['GND', 'GND2'];
const PROMINI_LEFT = ['RESET', 'RESET2', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'];
const PROMINI_RIGHT = ['D13', 'D12', 'D11', 'D10', 'D9', 'D8', 'D7', 'D6', 'D5', 'D4', 'D3', 'D2', 'D1', 'D0'];

const MEGA_TOP = ['IOREF', '3V3', '5V', '5V2', '5V3', 'VIN', ...Array.from({ length: 16 }, (_, i) => `D${22 + i}`)];
const MEGA_BOT = ['GND', 'GND2', 'GND3', 'GND4', 'GND5', ...Array.from({ length: 16 }, (_, i) => `D${38 + i}`)];
const MEGA_LEFT = ['RESET', 'AREF', 'NC', 'SDA', 'SCL', ...Array.from({ length: 16 }, (_, i) => `A${i}`)];
const MEGA_RIGHT = Array.from({ length: 22 }, (_, i) => `D${i}`);

const NODEMCU_TOP = ['VIN', '3V3', '3V3_2', '3V3_3'];
const NODEMCU_BOT = ['GND', 'GND2', 'GND3', 'GND4'];
const NODEMCU_LEFT = ['EN', 'RST', 'A0', 'RSV1', 'RSV2', 'SD3', 'SD2', 'SD1', 'CMD', 'SD0', 'CLK'];
const NODEMCU_RIGHT = ['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'RX', 'TX'];

const D1MINI_TOP = ['5V', '3V3'];
const D1MINI_BOT = ['GND'];
const D1MINI_LEFT = ['RST', 'A0', 'RX', 'TX'];
const D1MINI_RIGHT = ['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8'];

// Classic logic & driver IC banks
const SHIFT_TOP = ['V+'];
const SHIFT_BOT = ['GND'];
const SHIFT_LEFT = ['DS', 'SH', 'ST', 'OE', 'MR'];
const SHIFT_RIGHT = ['Q0', 'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q7S'];

const L298N_TOP = ['12V', '5V'];
const L298N_BOT = ['GND'];
const L298N_LEFT = ['ENA', 'IN1', 'IN2', 'IN3', 'IN4', 'ENB'];
const L298N_RIGHT = ['OUT1', 'OUT2', 'OUT3', 'OUT4'];

const PCA_TOP = ['VCC', 'V+', 'VT', ...Array.from({ length: 16 }, (_, i) => `P${i}`)];
const PCA_BOT = ['GND', 'GT', ...Array.from({ length: 16 }, (_, i) => `G${i}`)];
const PCA_LEFT = ['OE', 'SCL', 'SDA'];
const PCA_RIGHT = Array.from({ length: 16 }, (_, i) => `PWM${i}`);

function splitBanks4(pinNames) {
  const top = [], bot = [], sigs = [];
  for (const n of pinNames) {
    const r = pinRole(n);
    if (r === 'pwr') top.push(n);
    else if (r === 'gnd') bot.push(n);
    else sigs.push(n);
  }
  const mid = Math.ceil(sigs.length / 2);
  return { top, bot, left: sigs.slice(0, mid), right: sigs.slice(mid) };
}

export function getLocalSymbol(kind, catalogEntry, activeBoardHoles = []) {
  switch (kind) {
    case 'resistor':
      return {
        type: 'resistor',
        box: { x: -24, y: -12, w: 48, h: 24 },
        pins: [
          { name: '1', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '2', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'cap':
      return {
        type: 'cap',
        box: { x: -20, y: -18, w: 40, h: 36 },
        pins: [
          { name: '+', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '-', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'diode':
      return {
        type: 'diode',
        box: { x: -18, y: -16, w: 36, h: 32 },
        pins: [
          { name: 'A', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'K', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'led':
      return {
        type: 'led',
        box: { x: -20, y: -22, w: 40, h: 38 },
        pins: [
          { name: 'A', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'K', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'rgb':
      return {
        type: 'rgb',
        box: { x: -24, y: -32, w: 48, h: 64 },
        pins: [
          { name: 'R', lx: -40, ly: -20, dir: [-1, 0], role: 'sig' },
          { name: 'G', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'B', lx: -40, ly: 20, dir: [-1, 0], role: 'sig' },
          { name: 'K', lx: 40, ly: 0, dir: [1, 0], role: 'gnd' },
        ],
      };
    case 'ldr':
      return {
        type: 'ldr',
        box: { x: -24, y: -24, w: 48, h: 48 },
        pins: [
          { name: '1', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '2', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'pot':
      // rot=0: 2 left, 1 right, wiper W up. rot=90: 2 UP (V+), 1 DOWN (GND), W RIGHT (to MCU input).
      return {
        type: 'pot',
        box: { x: -24, y: -20, w: 48, h: 34 },
        pins: [
          { name: '2', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '1', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
          { name: 'W', lx: 0, ly: -40, dir: [0, -1], role: 'sig' },
        ],
      };
    case 'button':
      return {
        type: 'button',
        box: { x: -24, y: -28, w: 48, h: 56 },
        pins: [
          { name: '1', lx: -40, ly: -20, dir: [-1, 0], role: 'sig' },
          { name: '1b', lx: -40, ly: 20, dir: [-1, 0], role: 'sig' },
          { name: '2', lx: 40, ly: -20, dir: [1, 0], role: 'sig' },
          { name: '2b', lx: 40, ly: 20, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'slide':
      return {
        type: 'slide',
        box: { x: -24, y: -28, w: 48, h: 56 },
        pins: [
          { name: 'C', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'A', lx: 40, ly: -20, dir: [1, 0], role: 'sig' },
          { name: 'B', lx: 40, ly: 20, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'npn':
      return {
        type: 'npn',
        box: { x: -22, y: -24, w: 48, h: 48 },
        pins: [
          { name: 'B', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'C', lx: 20, ly: -40, dir: [0, -1], role: 'sig' },
          { name: 'E', lx: 20, ly: 40, dir: [0, 1], role: 'sig' },
        ],
      };
    case 'mosfet':
      return {
        type: 'mosfet',
        box: { x: -22, y: -24, w: 48, h: 48 },
        pins: [
          { name: 'G', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: 'D', lx: 20, ly: -40, dir: [0, -1], role: 'sig' },
          { name: 'S', lx: 20, ly: 40, dir: [0, 1], role: 'sig' },
        ],
      };
    case 'supply':
    case 'battery9':
    case 'aa4':
      return {
        type: kind === 'supply' ? 'supply' : 'battery',
        box: { x: -22, y: -22, w: 44, h: 44 },
        pins: [
          { name: '+', lx: 0, ly: -40, dir: [0, -1], role: 'pwr' },
          { name: '-', lx: 0, ly: 40, dir: [0, 1], role: 'gnd' },
        ],
      };
    case 'motor':
      return {
        type: 'motor',
        box: { x: -22, y: -22, w: 44, h: 44 },
        pins: [
          { name: '+', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '-', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'buzzer':
      return {
        type: 'buzzer',
        box: { x: -22, y: -22, w: 44, h: 44 },
        pins: [
          { name: '+', lx: -40, ly: 0, dir: [-1, 0], role: 'sig' },
          { name: '-', lx: 40, ly: 0, dir: [1, 0], role: 'sig' },
        ],
      };
    case 'relay':
      return icPinsFromBanks4(['IN'], ['NC', 'COM', 'NO'], ['V+'], ['GND'], {
        type: 'relay', minHalfW: 60, minHalfH: 40, centerPad: 40, pinArrows: true, kind,
      });
    case 'servo':
      return icPinsFromBanks4(['SIG'], [], ['V+'], ['GND'], {
        minHalfW: 60, minHalfH: 40, glyph: 'servo', pinArrows: true, kind,
      });
    case 'fbservo':
      return icPinsFromBanks4(['SIG'], ['FB'], ['V+'], ['GND'], {
        minHalfW: 60, minHalfH: 40, glyph: 'fbservo', pinArrows: true, kind,
      });
    case 'esp32':
      return icPinsFromBanks4(ESP32_LEFT, ESP32_RIGHT, ESP32_TOP, ESP32_BOT, { minHalfW: 80, centerPad: 76, kind });
    case 'esp32s3':
      return icPinsFromBanks4(ESP32S3_LEFT, ESP32S3_RIGHT, ESP32S3_TOP, ESP32S3_BOT, { minHalfW: 100, centerPad: 76, kind });
    case 'esp32c3':
      return icPinsFromBanks4(ESP32C3_LEFT, ESP32C3_RIGHT, ESP32C3_TOP, ESP32C3_BOT, { minHalfW: 80, centerPad: 70, kind });
    case 'uno':
      return icPinsFromBanks4(UNO_LEFT, UNO_RIGHT, UNO_TOP, UNO_BOT, { minHalfW: 80, centerPad: 76, kind });
    case 'nano':
      return icPinsFromBanks4(NANO_LEFT, NANO_RIGHT, NANO_TOP, NANO_BOT, { minHalfW: 80, centerPad: 70, kind });
    case 'promini':
      return icPinsFromBanks4(PROMINI_LEFT, PROMINI_RIGHT, PROMINI_TOP, PROMINI_BOT, { minHalfW: 80, centerPad: 70, kind });
    case 'mega':
      return icPinsFromBanks4(MEGA_LEFT, MEGA_RIGHT, MEGA_TOP, MEGA_BOT, { minHalfW: 100, centerPad: 80, kind });
    case 'nodemcu':
      return icPinsFromBanks4(NODEMCU_LEFT, NODEMCU_RIGHT, NODEMCU_TOP, NODEMCU_BOT, { minHalfW: 80, centerPad: 76, kind });
    case 'd1mini':
      return icPinsFromBanks4(D1MINI_LEFT, D1MINI_RIGHT, D1MINI_TOP, D1MINI_BOT, { minHalfW: 60, centerPad: 72, kind });
    case 'shift':
      return icPinsFromBanks4(SHIFT_LEFT, SHIFT_RIGHT, SHIFT_TOP, SHIFT_BOT, { minHalfW: 60, dip: true, centerPad: 58, pinArrows: true, kind });
    case 'l298n':
      return icPinsFromBanks4(L298N_LEFT, L298N_RIGHT, L298N_TOP, L298N_BOT, { minHalfW: 60, centerPad: 62, pinArrows: true, kind });
    case 'stepper':
      return icPinsFromBanks4(['IN1', 'IN2', 'IN3', 'IN4'], [], ['+'], ['-'], { minHalfW: 60, minHalfH: 60, glyph: 'stepper', pinArrows: true, kind });
    // Sensors (wave 1 + wave 2 + existing)
    case 'soil':
      return icPinsFromBanks4([], ['AO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'soil', pinArrows: true, kind });
    case 'waterlevel':
      return icPinsFromBanks4([], ['AO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'waterlevel', pinArrows: true, kind });
    case 'flame':
      return icPinsFromBanks4([], ['DO', 'AO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'flame', pinArrows: true, kind });
    case 'sound':
      return icPinsFromBanks4([], ['DO', 'AO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'sound', pinArrows: true, kind });
    case 'hall':
      return icPinsFromBanks4([], ['SIG'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'hall', pinArrows: true, kind });
    case 'tilt':
      return icPinsFromBanks4([], ['DO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'tilt', pinArrows: true, kind });
    case 'touchpad':
      return icPinsFromBanks4([], ['SIG'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'touchpad', pinArrows: true, kind });
    case 'irrx':
      return icPinsFromBanks4([], ['OUT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'irrx', pinArrows: true, kind });
    case 'tmp36':
      return icPinsFromBanks4([], ['OUT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'temp', pinArrows: true, kind });
    case 'ds18b20':
      return icPinsFromBanks4([], ['DAT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'temp', pinArrows: true, kind });
    case 'dht':
      return icPinsFromBanks4(['NC'], ['DAT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'dht', pinArrows: true, kind });
    case 'sonar':
      return icPinsFromBanks4(['TRIG'], ['ECHO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'sonar', pinArrows: true, kind });
    case 'pir':
      return icPinsFromBanks4([], ['OUT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'pir', pinArrows: true, kind });
    case 'gas':
      return icPinsFromBanks4([], ['DO', 'AO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'gas', pinArrows: true, kind });
    case 'bme280':
      return icPinsFromBanks4(['SDA', 'SCL'], [], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'temp', pinArrows: true, kind });
    case 'mpu':
      return icPinsFromBanks4(['SCL', 'SDA', 'AD0'], ['XCL', 'XDA', 'INT'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, pinArrows: true, kind });
    case 'rtc':
      return icPinsFromBanks4(['SDA', 'SCL'], ['SQW', '32K'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'rtc', pinArrows: true, kind });
    case 'loadcell':
      return icPinsFromBanks4([], ['DT', 'SCK'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'loadcell', pinArrows: true, kind });
    case 'rfid':
      return icPinsFromBanks4(['SDA', 'SCK', 'MOSI', 'RST'], ['MISO', 'IRQ'], ['3V3'], ['GND'], { minHalfW: 60, minHalfH: 60, glyph: 'rfid', pinArrows: true, kind });
    case 'joystick':
      return icPinsFromBanks4([], ['VRX', 'VRY', 'SW'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'joystick', pinArrows: true, kind });
    case 'keypad':
      return icPinsFromBanks4(['R1', 'R2', 'R3', 'R4'], ['C1', 'C2', 'C3', 'C4'], [], [], { minHalfW: 60, minHalfH: 60, glyph: 'keypad', kind });
    case 'encoder':
      return icPinsFromBanks4([], ['CLK', 'DT', 'SW'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'encoder', pinArrows: true, kind });
    // Displays & output drivers
    case 'oled':
      return icPinsFromBanks4(['SDA', 'SCL'], [], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'oled', pinArrows: true, kind });
    case 'lcd':
      return icPinsFromBanks4(['SDA', 'SCL'], [], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'lcd', pinArrows: true, kind });
    case 'tft':
      return icPinsFromBanks4(['CS', 'RST', 'DC', 'MOSI', 'SCK', 'LED'], ['MISO'], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 60, glyph: 'oled', pinArrows: true, kind });
    case 'clock4':
      return icPinsFromBanks4(['CLK', 'DIO'], [], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'clock4', pinArrows: true, kind });
    case 'digit':
      return icPinsFromBanks4(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'], [], [], ['K1', 'K2'], { minHalfW: 60, minHalfH: 60, glyph: 'digit', kind });
    case 'ring':
      return icPinsFromBanks4(['DIN'], [], ['V+'], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'ring', pinArrows: true, kind });
    case 'matrix':
      return icPinsFromBanks4(['DIN', 'CS', 'CLK'], ['DOUT', 'CS2', 'CLK2'], ['V+', 'V+2'], ['GND', 'GND2'], { minHalfW: 80, minHalfH: 60, glyph: 'matrix', pinArrows: true, kind });
    case 'pca9685':
      return icPinsFromBanks4(PCA_LEFT, PCA_RIGHT, PCA_TOP, PCA_BOT, {
        minHalfW: 200, minHalfH: 180, topStep: GRID, botStep: GRID, verticalTopBotLabels: true, centerPad: 80, pinArrows: true, kind,
      });
    // Instruments
    case 'meter':
      return icPinsFromBanks4([], [], ['V', 'A'], ['COM'], { minHalfW: 60, minHalfH: 40, glyph: 'meter', kind });
    case 'funcgen':
      return icPinsFromBanks4([], ['OUT'], [], ['GND'], { minHalfW: 60, minHalfH: 40, glyph: 'funcgen', pinArrows: true, kind });
    // Pinless devices with bespoke schematic glyphs
    case 'router':
      return { type: 'router', box: { x: -60, y: -40, w: 120, h: 80 }, pins: [] };
    case 'laptop':
      return { type: 'laptop', box: { x: -60, y: -40, w: 120, h: 80 }, pins: [] };
    case 'remote':
      return { type: 'remote', box: { x: -40, y: -40, w: 80, h: 80 }, pins: [] };
    case 'breadboard': {
      const holeCol = h => Number((/(\d+)$/.exec(h) || [])[1] || 0);
      const holeSort = (a, b) => holeCol(a) - holeCol(b) || a.localeCompare(b, undefined, { numeric: true });
      const stripOf = h => {
        const m = /^([a-j])(\d+)$/i.exec(h);
        if (!m) return h;
        return ('abcde'.includes(m[1].toLowerCase()) ? 'L' : 'R') + m[2];
      };
      const unique = [...new Set(activeBoardHoles)].sort(holeSort);
      const top = unique.filter(h => /^[ul]\+\.\d+$/i.test(h));
      const bot = unique.filter(h => /^[ul]-\.\d+$/i.test(h));
      const rest = unique.filter(h => !/^[ul][+-]\.\d+$/i.test(h));
      // Keep holes on the same breadboard strip adjacent on the same side so nets route cleanly.
      const byStrip = new Map();
      for (const h of rest) {
        const key = stripOf(h);
        if (!byStrip.has(key)) byStrip.set(key, []);
        byStrip.get(key).push(h);
      }
      const strips = [...byStrip.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
      const left = [], right = [];
      for (const [, list] of strips) {
        if (left.length <= right.length) left.push(...list);
        else right.push(...list);
      }
      if (!unique.length) return { type: 'breadboard', box: { x: -60, y: -40, w: 120, h: 80 }, pins: [] };
      return icPinsFromBanks4(left, right, top, bot, {
        type: 'breadboard', minHalfW: 60, minHalfH: 40, centerPad: 44,
        topStep: top.length > 4 ? GRID : GRID * 3, botStep: bot.length > 4 ? GRID : GRID * 3,
        verticalTopBotLabels: top.length > 4 || bot.length > 4,
      });
    }
    default: {
      const pins = catalogEntry?.pins || [];
      if (!pins.length) return { type: 'ic', box: { x: -60, y: -40, w: 120, h: 80 }, pins: [] };
      const { top, bot, left, right } = splitBanks4(pins);
      return icPinsFromBanks4(left, right, top, bot, { minHalfW: 60, minHalfH: 40, pinArrows: true, kind });
    }
  }
}

export function placeSymbol(spec, catalogEntry, x, y, rot = 0, activeBoardHoles = []) {
  const local = getLocalSymbol(spec.kind, catalogEntry, activeBoardHoles);
  const r = normalizeRot(rot);
  const cx = snap(x);
  const cy = snap(y);
  const c1 = rotPoint(local.box.x, local.box.y, r);
  const c2 = rotPoint(local.box.x + local.box.w, local.box.y + local.box.h, r);
  const bx1 = cx + Math.min(c1[0], c2[0]);
  const by1 = cy + Math.min(c1[1], c2[1]);
  const bx2 = cx + Math.max(c1[0], c2[0]);
  const by2 = cy + Math.max(c1[1], c2[1]);
  const pins = local.pins.map(p => {
    const [rx, ry] = rotPoint(p.lx, p.ly, r);
    const [dx, dy] = rotPoint(p.dir[0], p.dir[1], r);
    return {
      name: p.name,
      ref: `${spec.id}.${p.name}`,
      x: cx + rx,
      y: cy + ry,
      lx: p.lx,
      ly: p.ly,
      dir: [dx, dy],
      side: p.side || '',
      role: p.role || 'sig',
      vertLabel: !!p.vertLabel,
      arrow: p.arrow || '',
    };
  });
  return {
    id: spec.id,
    kind: spec.kind,
    x: cx,
    y: cy,
    rot: r,
    local,
    box: { x: bx1, y: by1, w: bx2 - bx1, h: by2 - by1 },
    pins,
  };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (parent) parent.append(node);
  return node;
}

function drawMiniGlyph(g, glyph, b) {
  if (!glyph) return;
  const muted = 'sch-glyph-stroke';
  const thin = 'sch-glyph-thin';
  const fill = 'sch-glyph-fill';
  if (glyph === 'servo' || glyph === 'fbservo') {
    // Crisp corner horn dial emblem clear of centered ref/name/value and pin labels.
    const cx = 42;
    const cy = -24;
    const r = 8.5;
    s('circle', { cx, cy, r, class: muted }, g);
    s('line', { x1: cx, y1: cy, x2: cx + r * 0.72, y2: cy - r * 0.65, class: muted }, g);
    s('circle', { cx, cy, r: 1.8, class: fill }, g);
    return;
  }
  // Center all other mini-glyphs neatly in the lower band (y = +20, scaled cleanly) below ref/name/value.
  const mg = s('g', { transform: 'translate(0 20) scale(0.72)' }, g);
  if (glyph === 'soil') {
    s('path', { d: 'M-10 -14 L-5 14 L0 -14 M4 -14 L9 14 L14 -14', class: muted }, mg);
    s('line', { x1: -16, y1: 6, x2: 18, y2: 6, class: thin }, mg);
  } else if (glyph === 'waterlevel') {
    for (let x = -12; x <= 12; x += 8) s('line', { x1: x, y1: -12, x2: x, y2: 13, class: muted }, mg);
    s('path', { d: 'M-18 2 Q-9 -3 0 2 T18 2', class: thin }, mg);
  } else if (glyph === 'flame') {
    s('path', { d: 'M-2 12 C-10 4 -6 -8 0 -15 C0 -6 8 -6 6 2 C9 0 11 -6 9 -11 C14 -5 16 4 8 12 Z', class: muted }, mg);
  } else if (glyph === 'sound') {
    s('circle', { cx: -6, cy: 0, r: 9, class: muted }, mg);
    s('circle', { cx: -6, cy: 0, r: 3, class: fill }, mg);
    s('path', { d: 'M6 -6 Q11 0 6 6 M10 -10 Q18 0 10 10', class: thin }, mg);
  } else if (glyph === 'hall') {
    s('path', { d: 'M-10 -8 L2 -8 L2 8 L-10 8 Z M2 -4 L8 -4 M2 4 L8 4', class: muted }, mg);
    s('path', { d: 'M-4 -14 L-4 -8 M-4 8 L-4 14', class: thin }, mg);
  } else if (glyph === 'tilt') {
    s('rect', { x: -11, y: -6, width: 22, height: 12, rx: 6, transform: 'rotate(-24 0 0)', class: muted }, mg);
    s('circle', { cx: -3, cy: 2, r: 3.2, class: fill }, mg);
  } else if (glyph === 'touchpad') {
    s('circle', { cx: 0, cy: 0, r: 4, class: fill }, mg);
    s('circle', { cx: 0, cy: 0, r: 9, class: thin }, mg);
    s('circle', { cx: 0, cy: 0, r: 14, class: 'sch-pkg-dashed' }, mg);
  } else if (glyph === 'irrx') {
    s('path', { d: 'M-2 -11 A11 11 0 0 1 -2 11 Z', class: muted }, mg);
    s('path', { d: 'M-12 -6 L-5 -3 M-12 2 L-5 2', class: thin }, mg);
  } else if (glyph === 'temp') {
    s('line', { x1: 0, y1: -12, x2: 0, y2: 5, class: muted }, mg);
    s('circle', { cx: 0, cy: 9, r: 5, class: muted }, mg);
    s('circle', { cx: 0, cy: 9, r: 2.2, class: fill }, mg);
  } else if (glyph === 'dht') {
    s('rect', { x: -10, y: -12, width: 20, height: 24, rx: 3, class: thin }, mg);
    for (let y = -7; y <= 7; y += 5) s('line', { x1: -6, y1: y, x2: 6, y2: y, class: thin }, mg);
  } else if (glyph === 'sonar') {
    s('circle', { cx: -9, cy: 0, r: 7, class: muted }, mg);
    s('circle', { cx: 9, cy: 0, r: 7, class: muted }, mg);
    s('circle', { cx: -9, cy: 0, r: 2.2, class: fill }, mg);
    s('circle', { cx: 9, cy: 0, r: 2.2, class: fill }, mg);
  } else if (glyph === 'pir') {
    s('circle', { cx: 0, cy: 0, r: 12, class: muted }, mg);
    s('path', { d: 'M-8 -4 L8 -4 M-8 4 L8 4 M0 -12 L0 12', class: thin }, mg);
  } else if (glyph === 'gas') {
    s('circle', { cx: 0, cy: 0, r: 11, class: muted }, mg);
    s('path', { d: 'M-5 5 Q-3 -3 0 0 T5 -5', class: thin }, mg);
  } else if (glyph === 'rtc') {
    s('circle', { cx: 0, cy: 0, r: 11, class: muted }, mg);
    s('path', { d: 'M0 -7 L0 0 L5 3', class: muted }, mg);
  } else if (glyph === 'loadcell') {
    s('polygon', { points: '0,-10 12,0 0,10 -12,0', class: muted }, mg);
  } else if (glyph === 'rfid') {
    s('rect', { x: -18, y: -9, width: 26, height: 18, rx: 3, class: thin }, mg);
    s('path', { d: 'M12 -6 Q17 -1 12 4 M16 -9 Q23 -1 16 7', class: muted }, mg);
  } else if (glyph === 'oled' || glyph === 'lcd') {
    s('rect', { x: -18, y: -11, width: 36, height: 22, rx: 3, class: thin }, mg);
    s('line', { x1: -12, y1: -5, x2: 12, y2: -5, class: thin }, mg);
    s('line', { x1: -12, y1: 1, x2: 8, y2: 1, class: thin }, mg);
    s('line', { x1: -12, y1: 6, x2: 4, y2: 6, class: thin }, mg);
  } else if (glyph === 'clock4') {
    s('rect', { x: -18, y: -10, width: 36, height: 20, rx: 2, class: thin }, mg);
    for (let x = -13; x <= 8; x += 7) s('rect', { x, y: -5, width: 4, height: 10, rx: 1, class: thin }, mg);
  } else if (glyph === 'digit') {
    s('path', { d: 'M-7 -12 H7 M-7 0 H7 M-7 12 H7 M-7 -12 V12 M7 -12 V12', class: muted }, mg);
  } else if (glyph === 'ring') {
    s('circle', { cx: 0, cy: 0, r: 12, class: muted }, mg);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      s('circle', { cx: Math.cos(a) * 12, cy: Math.sin(a) * 12, r: 1.8, class: fill }, mg);
    }
  } else if (glyph === 'matrix') {
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        s('circle', { cx: -12 + c * 8, cy: -11 + r * 7.2, r: 1.8, class: (r + c) % 3 === 0 ? fill : thin }, mg);
      }
    }
  } else if (glyph === 'joystick') {
    s('circle', { cx: 0, cy: 0, r: 11, class: thin }, mg);
    s('path', { d: 'M0 -11 V11 M-11 0 H11', class: thin }, mg);
    s('circle', { cx: 0, cy: 0, r: 3, class: fill }, mg);
  } else if (glyph === 'keypad') {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        s('rect', { x: -12 + c * 9, y: -11 + r * 8, width: 6, height: 6, rx: 1, class: thin }, mg);
      }
    }
  } else if (glyph === 'encoder') {
    s('circle', { cx: 0, cy: 0, r: 11, class: muted }, mg);
    s('line', { x1: 0, y1: 0, x2: 7, y2: -7, class: muted }, mg);
  } else if (glyph === 'stepper') {
    s('circle', { cx: 0, cy: 0, r: 12, class: muted }, mg);
    s('path', { d: 'M-10 0 H10 M0 -10 V10', class: thin }, mg);
  } else if (glyph === 'meter') {
    s('rect', { x: -16, y: -13, width: 32, height: 11, rx: 2, class: thin }, mg);
    s('circle', { cx: 0, cy: 7, r: 8, class: muted }, mg);
    s('line', { x1: 0, y1: 7, x2: 5, y2: 2, class: muted }, mg);
  } else if (glyph === 'funcgen') {
    s('path', { d: 'M-16 -2 Q-9 -12 -2 -2 T12 -2', class: muted }, mg);
    s('path', { d: 'M-16 11 H-8 V5 H0 V11 H8 V5 H16', class: thin }, mg);
  }
  void b;
}

function drawSymbolGlyph(g, placed, props, live) {
  const { local } = placed;
  const t = local.type;
  const strokeCls = 'sch-sym-stroke';
  const fillCls = 'sch-sym-fill';

  if (t === 'resistor') {
    s('path', { d: 'M-40 0 L-24 0 L-20 -8 L-12 8 L-4 -8 L4 8 L12 -8 L20 8 L24 0 L40 0', class: strokeCls }, g);
  } else if (t === 'cap') {
    s('path', { d: 'M-40 0 L-5 0 M5 0 L40 0', class: strokeCls }, g);
    s('line', { x1: -5, y1: -14, x2: -5, y2: 14, class: strokeCls }, g);
    s('path', { d: 'M8 -14 Q2 0 8 14', class: strokeCls }, g);
    const plus = s('text', { x: -13, y: -9, class: 'sch-pol' }, g);
    plus.textContent = '+';
  } else if (t === 'diode') {
    s('path', { d: 'M-40 0 L-10 0 M10 0 L40 0', class: strokeCls }, g);
    s('polygon', { points: '-10,-11 10,0 -10,11', class: `${strokeCls} ${fillCls}` }, g);
    s('line', { x1: 10, y1: -11, x2: 10, y2: 11, class: strokeCls }, g);
  } else if (t === 'led') {
    const col = props.color || '#ff3b2f';
    const lit = live?.ma > 0.05;
    s('circle', { cx: 0, cy: 0, r: 17, fill: col, opacity: lit ? Math.min(0.45, 0.14 + live.ma / 40) : 0, class: 'sch-led-halo' }, g);
    s('path', { d: 'M-40 0 L-10 0 M10 0 L40 0', class: strokeCls }, g);
    s('polygon', { points: '-10,-11 10,0 -10,11', fill: col, 'fill-opacity': lit ? '0.85' : '0.3', class: `${strokeCls} sch-led-die` }, g);
    s('line', { x1: 10, y1: -11, x2: 10, y2: 11, class: strokeCls }, g);
    s('path', { d: 'M4 -12 L13 -21 M9 -21 L13 -21 L13 -17', class: 'sch-sym-thin' }, g);
    s('path', { d: 'M12 -8 L21 -17 M17 -17 L21 -17 L21 -13', class: 'sch-sym-thin' }, g);
  } else if (t === 'rgb') {
    s('rect', { x: local.box.x, y: local.box.y, width: local.box.w, height: local.box.h, rx: 6, class: 'sch-pkg-dashed' }, g);
    for (const [yy, col] of [[-20, '#ef4444'], [0, '#22c55e'], [20, '#3b82f6']]) {
      s('path', { d: `M-40 ${yy} L-10 ${yy} M6 ${yy} L14 ${yy} L14 0 L40 0`, class: strokeCls }, g);
      s('polygon', { points: `-10,${yy - 6} 5,${yy} -10,${yy + 6}`, fill: col, 'fill-opacity': '0.35', class: 'sch-sym-thin' }, g);
      s('line', { x1: 5, y1: yy - 6, x2: 5, y2: yy + 6, class: 'sch-sym-thin' }, g);
    }
  } else if (t === 'ldr') {
    s('circle', { cx: 0, cy: 0, r: 21, class: `${strokeCls} sch-sym-open` }, g);
    s('path', { d: 'M-40 0 L-16 0 L-13 -6 L-8 6 L-3 -6 L3 6 L8 -6 L13 6 L16 0 L40 0', class: 'sch-sym-thin' }, g);
    s('path', { d: 'M-22 -24 L-12 -14 M-16 -14 L-12 -14 L-12 -18', class: 'sch-sym-thin' }, g);
    s('path', { d: 'M-12 -28 L-2 -18 M-6 -18 L-2 -18 L-2 -22', class: 'sch-sym-thin' }, g);
  } else if (t === 'pot') {
    s('path', { d: 'M-40 0 L-24 0 L-20 -8 L-12 8 L-4 -8 L4 8 L12 -8 L20 8 L24 0 L40 0', class: strokeCls }, g);
    s('path', { d: 'M0 -40 L0 -12 M-5 -18 L0 -11 L5 -18', class: strokeCls }, g);
  } else if (t === 'button') {
    s('rect', { x: local.box.x + 2, y: local.box.y + 4, width: local.box.w - 4, height: local.box.h - 8, rx: 4, class: 'sch-pkg-dashed' }, g);
    s('path', { d: 'M-40 -20 L-16 -20 L-16 20 L-40 20 M40 -20 L16 -20 L16 20 L40 20', class: strokeCls }, g);
    s('path', { d: 'M-16 0 L-11 0 M11 0 L16 0', class: strokeCls }, g);
    s('circle', { cx: -11, cy: 0, r: 2.5, class: 'sch-sym-dot' }, g);
    s('circle', { cx: 11, cy: 0, r: 2.5, class: 'sch-sym-dot' }, g);
    s('path', { d: 'M-11 -9 L11 -9 M0 -9 L0 -18 M-6 -18 L6 -18', class: strokeCls }, g);
  } else if (t === 'slide') {
    s('rect', { x: local.box.x + 2, y: local.box.y + 2, width: local.box.w - 4, height: local.box.h - 4, rx: 4, class: 'sch-pkg-dashed' }, g);
    s('path', { d: 'M-40 0 L-12 0 M12 -20 L40 -20 M12 20 L40 20', class: strokeCls }, g);
    s('line', { x1: -10, y1: 0, x2: 11, y2: -15, class: strokeCls }, g);
    s('circle', { cx: -12, cy: 0, r: 2.6, class: 'sch-sym-dot' }, g);
    s('circle', { cx: 12, cy: -20, r: 2.6, class: 'sch-sym-dot' }, g);
    s('circle', { cx: 12, cy: 20, r: 2.6, class: 'sch-sym-dot' }, g);
  } else if (t === 'npn') {
    s('circle', { cx: 4, cy: 0, r: 22, class: `${strokeCls} sch-sym-open` }, g);
    s('path', { d: 'M-40 0 L-6 0 M-6 -12 L-6 12', class: strokeCls }, g);
    s('path', { d: 'M-6 -6 L20 -20 L20 -40', class: strokeCls }, g);
    s('path', { d: 'M-6 6 L20 20 L20 40', class: strokeCls }, g);
    s('polygon', { points: '14,17 4,16 9,8', class: 'sch-arrow-solid' }, g);
  } else if (t === 'mosfet') {
    s('circle', { cx: 4, cy: 0, r: 22, class: `${strokeCls} sch-sym-open` }, g);
    s('path', { d: 'M-40 0 L-8 0 M-8 -13 L-8 13', class: strokeCls }, g);
    s('path', { d: 'M-2 -14 L-2 -6 M-2 -4 L-2 4 M-2 6 L-2 14', class: strokeCls }, g);
    s('path', { d: 'M-2 -10 L20 -10 L20 -40 M-2 10 L20 10 L20 40 M-2 0 L20 0 L20 10', class: strokeCls }, g);
    s('polygon', { points: '0,0 8,-4 8,4', class: 'sch-arrow-solid' }, g);
  } else if (t === 'supply' || t === 'battery') {
    s('path', { d: 'M0 -40 L0 -19 M0 19 L0 40', class: strokeCls }, g);
    if (t === 'supply') {
      s('circle', { cx: 0, cy: 0, r: 19, class: `${strokeCls} sch-sym-open` }, g);
      s('path', { d: 'M-6 -7 L6 -7 M0 -13 L0 -1', class: 'sch-sym-thin' }, g);
      s('line', { x1: -6, y1: 9, x2: 6, y2: 9, class: 'sch-sym-thin' }, g);
    } else {
      s('path', { d: 'M0 -40 L0 -6 M0 14 L0 40', class: strokeCls }, g);
      s('line', { x1: -14, y1: -6, x2: 14, y2: -6, class: strokeCls }, g);
      s('line', { x1: -7, y1: 2, x2: 7, y2: 2, 'stroke-width': '3.4', class: strokeCls }, g);
      s('line', { x1: -14, y1: 8, x2: 14, y2: 8, class: 'sch-sym-thin' }, g);
      s('line', { x1: -7, y1: 14, x2: 7, y2: 14, 'stroke-width': '3.4', class: strokeCls }, g);
      const pTxt = s('text', { x: 14, y: -12, class: 'sch-pol' }, g);
      pTxt.textContent = '+';
    }
  } else if (t === 'motor') {
    s('path', { d: 'M-40 0 L-22 0 M22 0 L40 0', class: strokeCls }, g);
    s('circle', { cx: 0, cy: 0, r: 19, class: `${strokeCls} sch-sym-open` }, g);
    const m = s('text', { x: 0, y: 5, 'text-anchor': 'middle', class: 'sch-ic-center' }, g);
    m.textContent = 'M';
  } else if (t === 'buzzer') {
    s('path', { d: 'M-40 0 L-12 0 M12 0 L40 0', class: strokeCls }, g);
    s('path', { d: 'M-12 -10 L-4 -10 L8 -18 L8 18 L-4 10 L-12 10 Z', class: `${strokeCls} ${fillCls}` }, g);
    s('path', { d: 'M14 -6 Q19 0 14 6 M18 -11 Q26 0 18 11', class: 'sch-sym-thin' }, g);
  } else if (t === 'router') {
    const b = local.box;
    s('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 6, class: 'sch-ic-body sch-net-device' }, g);
    // Two antennas + Wi-Fi arcs
    s('line', { x1: -34, y1: -6, x2: -38, y2: -28, class: strokeCls }, g);
    s('line', { x1: 34, y1: -6, x2: 38, y2: -28, class: strokeCls }, g);
    s('path', { d: 'M-12 -14 Q0 -26 12 -14 M-18 -20 Q0 -36 18 -20', class: 'sch-sym-thin' }, g);
    s('circle', { cx: 0, cy: -8, r: 2.5, class: fillCls }, g);
    // Router chassis with status LEDs and 4 LAN ports
    s('rect', { x: -42, y: -4, width: 84, height: 24, rx: 4, class: 'sch-sym-thin sch-sym-open' }, g);
    for (let i = 0; i < 3; i++) s('circle', { cx: -31 + i * 8, cy: 8, r: 2.2, class: i === 0 ? 'sch-status-on' : 'sch-sym-fill' }, g);
    for (let i = 0; i < 4; i++) s('rect', { x: -2 + i * 10, y: 4, width: 7, height: 8, rx: 1, class: 'sch-sym-thin' }, g);
    const badge = s('text', { x: 0, y: 31, 'text-anchor': 'middle', class: 'sch-ic-micro' }, g);
    badge.textContent = 'Wi-Fi AP · no wires';
  } else if (t === 'laptop') {
    const b = local.box;
    s('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 6, class: 'sch-ic-body sch-net-device' }, g);
    // Screen bezel & UI bars
    s('rect', { x: -30, y: -26, width: 60, height: 34, rx: 3, class: 'sch-sym-thin sch-sym-open' }, g);
    s('line', { x1: -22, y1: -17, x2: 14, y2: -17, class: 'sch-sym-thin' }, g);
    s('line', { x1: -22, y1: -10, x2: 20, y2: -10, class: 'sch-sym-thin' }, g);
    s('line', { x1: -22, y1: -3, x2: 6, y2: -3, class: 'sch-sym-thin' }, g);
    // Wireless corner wave
    s('path', { d: 'M14 -19 Q19 -24 24 -19 M17 -16 Q19 -18 21 -16', class: 'sch-sym-thin' }, g);
    // Base deck + keyboard rows + trackpad
    s('path', { d: 'M-30 8 H30 L40 20 H-40 Z', class: 'sch-sym-thin sch-sym-open' }, g);
    s('line', { x1: -26, y1: 12, x2: 26, y2: 12, class: 'sch-pkg-dashed' }, g);
    s('line', { x1: -8, y1: 16.5, x2: 8, y2: 16.5, class: 'sch-sym-thin' }, g);
    const badge = s('text', { x: 0, y: 31, 'text-anchor': 'middle', class: 'sch-ic-micro' }, g);
    badge.textContent = 'Wi-Fi · no wires';
  } else if (t === 'remote') {
    const b = local.box;
    s('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 6, class: 'sch-ic-body sch-net-device' }, g);
    s('rect', { x: -16, y: -22, width: 32, height: 42, rx: 5, class: 'sch-sym-thin sch-sym-open' }, g);
    s('path', { d: 'M-6 -26 Q0 -32 6 -26 M-10 -30 Q0 -38 10 -30', class: 'sch-sym-thin' }, g);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 3; c++) {
        s('circle', { cx: -8 + c * 8, cy: -11 + r * 8, r: 2, class: r === 0 && c === 0 ? 'sch-status-on' : 'sch-sym-fill' }, g);
      }
    }
    const badge = s('text', { x: 0, y: 31, 'text-anchor': 'middle', class: 'sch-ic-micro' }, g);
    badge.textContent = 'IR · no wires';
  } else {
    // IC, board, module, relay, breadboard, sensors, displays, instruments
    const b = local.box;
    s('rect', {
      x: b.x, y: b.y, width: b.w, height: b.h, rx: 4,
      class: t === 'breadboard' ? 'sch-bb-body' : 'sch-ic-body',
    }, g);
    if (local.dip) s('path', { d: `M-8 ${b.y} A8 8 0 0 0 8 ${b.y}`, class: 'sch-sym-thin' }, g);
    if (t === 'relay') {
      s('rect', { x: -24, y: -12, width: 16, height: 24, rx: 2, class: 'sch-sym-thin' }, g);
      s('line', { x1: -8, y1: 0, x2: 10, y2: 0, class: 'sch-pkg-dashed' }, g);
      s('line', { x1: 12, y1: 0, x2: 26, y2: -14, class: 'sch-sym-thin' }, g);
    }
    if (local.glyph) drawMiniGlyph(g, local.glyph, b);
    for (const p of local.pins) {
      const x1 = p.lx - p.dir[0] * GRID;
      const y1 = p.ly - p.dir[1] * GRID;
      s('line', { x1, y1, x2: p.lx, y2: p.ly, class: 'sch-pin-stub' }, g);
      // Directional chevron on module/connector signal pins (never on rotated text or MCU banks)
      if (p.arrow && p.dir[1] === 0) {
        const ax = x1;
        const ay = y1;
        const inward = p.arrow === 'in' ? -p.dir[0] : p.dir[0];
        if (p.arrow === 'bidir') {
          s('polygon', { points: `${ax},${ay - 3} ${ax + 4},${ay} ${ax},${ay + 3}`, class: 'sch-pin-arrow' }, g);
          s('polygon', { points: `${ax},${ay - 3} ${ax - 4},${ay} ${ax},${ay + 3}`, class: 'sch-pin-arrow' }, g);
        } else {
          const tip = ax + inward * 5;
          const base = ax;
          s('polygon', { points: `${tip},${ay} ${base},${ay - 3.2} ${base},${ay + 3.2}`, class: 'sch-pin-arrow' }, g);
        }
      }
    }
    if (!local.pins.length && t === 'breadboard') {
      const txt = s('text', { x: 0, y: 4, 'text-anchor': 'middle', class: 'sch-ic-sub' }, g);
      txt.textContent = 'Breadboard';
    }
  }
}

export function renderSymbol(parent, placed, spec, displayName, catalogEntry, live, opts = {}) {
  const { selected = false, pendingPin = null, hoveredPin = null, refDes = '', userName = '', exportMode = false } = opts;
  const g = s('g', {
    class: `sch-part${selected ? ' is-selected' : ''} sch-kind-${spec.kind}`,
    'data-part-id': spec.id,
  }, parent);

  const isBox = ['ic', 'relay', 'breadboard', 'router', 'laptop', 'remote'].includes(placed.local.type);
  const isPinless = ['router', 'laptop', 'remote'].includes(placed.local.type);

  if (!exportMode) {
    const pad = isBox ? 2 : 10;
    s('rect', {
      x: placed.box.x - pad,
      y: placed.box.y - pad,
      width: placed.box.w + pad * 2,
      height: placed.box.h + pad * 2,
      rx: 6,
      class: 'sch-hit',
    }, g);
  }

  if (selected && !exportMode) {
    s('rect', {
      x: placed.box.x - 6,
      y: placed.box.y - 6,
      width: placed.box.w + 12,
      height: placed.box.h + 12,
      rx: 8,
      class: 'sch-select-ring',
    }, g);
  }

  const body = s('g', {
    transform: `translate(${placed.x} ${placed.y}) rotate(${placed.rot})`,
    class: 'sch-body',
  }, g);
  drawSymbolGlyph(body, placed, spec.props || {}, live);

  // Upright pin labels
  if (isBox && !isPinless) {
    for (const p of placed.pins) {
      const [dx, dy] = p.dir;
      const cls = `sch-pin-label${p.role === 'pwr' ? ' is-pwr' : p.role === 'gnd' ? ' is-gnd' : ''}`;
      if (dx < 0) {
        const text = s('text', { x: p.x + GRID + 6, y: p.y + 4, 'text-anchor': 'start', class: cls }, g);
        text.textContent = p.name;
      } else if (dx > 0) {
        const text = s('text', { x: p.x - GRID - 6, y: p.y + 4, 'text-anchor': 'end', class: cls }, g);
        text.textContent = p.name;
      } else if (dy < 0) {
        if (p.vertLabel) {
          const tx = p.x + 3.5;
          const ty = p.y + GRID + 6;
          const text = s('text', { x: tx, y: ty, 'text-anchor': 'end', transform: `rotate(-90 ${tx} ${ty})`, class: `${cls} is-compact` }, g);
          text.textContent = p.name;
        } else {
          const text = s('text', { x: p.x, y: p.y + GRID + 14, 'text-anchor': 'middle', class: cls }, g);
          text.textContent = p.name;
        }
      } else if (dy > 0) {
        if (p.vertLabel) {
          const tx = p.x + 3.5;
          const ty = p.y - GRID - 6;
          const text = s('text', { x: tx, y: ty, 'text-anchor': 'start', transform: `rotate(-90 ${tx} ${ty})`, class: `${cls} is-compact` }, g);
          text.textContent = p.name;
        } else {
          const text = s('text', { x: p.x, y: p.y - GRID - 6, 'text-anchor': 'middle', class: cls }, g);
          text.textContent = p.name;
        }
      }
    }
  } else if (!isPinless) {
    for (const p of placed.pins) {
      if (['resistor', 'cap', 'diode', 'led', 'ldr', 'supply', 'battery', 'motor', 'buzzer'].includes(placed.local.type)) continue;
      const [dx, dy] = p.dir;
      const isLeftIn = dx < 0;
      const tx = isLeftIn ? p.x + 12 : dx > 0 ? p.x - 12 : p.x + 8;
      const ty = dx !== 0 ? p.y - 6 : (dy < 0 ? p.y + 13 : p.y - 5);
      const anchor = isLeftIn ? 'start' : dx > 0 ? 'end' : 'start';
      const label = s('text', { x: tx, y: ty, 'text-anchor': anchor, class: 'sch-pin-micro' }, g);
      label.textContent = p.name;
    }
  }

  // Reference designator (R1, D1, U1, M1), optional human user name (when meaningful), and value.
  const ref = refDes || displayName;
  const val = partValueLabel(spec.kind, spec.props || {}, live);
  const rawName = String(userName || displayName || '').trim();
  const isDefaultId = rawName === spec.id && /^(resistor|cap|led|diode|rgb|npn|mosfet|button|slide|pot|ldr|buzzer|motor|relay|supply|battery9|aa4|shift|board|uno|nano|promini|mega|nodemcu|d1mini|l298n|breadboard|servo|fbservo|oled|lcd|tft|clock4|digit|ring|dht|tmp36|ds18b20|sonar|pir|mpu|bme280|gas|joystick|keypad|encoder|stepper|soil|waterlevel|flame|sound|hall|tilt|touchpad|irrx|remote|rtc|matrix|pca9685|loadcell|rfid|meter|funcgen)\d+$/.test(rawName);
  const showUser = rawName && rawName !== ref && rawName !== val && !isDefaultId;
  const heading = showUser ? `${ref} · ${rawName}` : ref;

  const verticalTwoPin = ['resistor', 'cap', 'diode', 'led', 'ldr', 'motor', 'buzzer'].includes(placed.local.type) && (placed.rot === 90 || placed.rot === 270);
  const sideText = ['supply', 'battery', 'npn', 'mosfet'].includes(placed.local.type) || verticalTwoPin;
    const isLargeBox = isBox && !isPinless && placed.box.h >= 80 && placed.box.w >= 100 && placed.local.type !== 'relay';

  if (isPinless) {
    const cx = placed.box.x + placed.box.w / 2;
    const des = s('text', { x: cx, y: placed.box.y - 8, 'text-anchor': 'middle', class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: cx, y: placed.box.y + placed.box.h + 15, 'text-anchor': 'middle', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else if (isLargeBox) {
    const cx = placed.box.x + placed.box.w / 2;
    const hasGlyph = !!placed.local.glyph && placed.local.glyph !== 'servo' && placed.local.glyph !== 'fbservo';
    const cy = placed.box.y + placed.box.h / 2 - (hasGlyph ? 16 : 0);
    const des = s('text', { x: cx, y: showUser || val ? cy - 6 : cy + 4, 'text-anchor': 'middle', class: 'sch-ref' }, g);
    des.textContent = ref;
    if (showUser) {
      const un = s('text', { x: cx, y: cy + 7, 'text-anchor': 'middle', class: 'sch-user' }, g);
      un.textContent = rawName;
    }
    if (val) {
      const vt = s('text', { x: cx, y: showUser ? cy + 19 : cy + 9, 'text-anchor': 'middle', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else if (sideText && (verticalTwoPin || placed.rot === 0 || placed.rot === 180)) {
    const tx = placed.box.x + placed.box.w + 9;
    const ty = placed.y - (val ? 4 : -4);
    const des = s('text', { x: tx, y: ty, 'text-anchor': 'start', class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: tx, y: ty + 14, 'text-anchor': 'start', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else if (placed.local.type === 'pot' && (placed.rot === 90 || placed.rot === 270)) {
    // Vertical potentiometer voltage divider: label on the side opposite wiper W.
    const wPin = placed.pins.find(p => p.name === 'W');
    const wRight = (wPin?.dir?.[0] ?? 1) > 0;
    const tx = wRight ? placed.box.x - 10 : placed.box.x + placed.box.w + 10;
    const anchor = wRight ? 'end' : 'start';
    const des = s('text', { x: tx, y: placed.y - 3, 'text-anchor': anchor, class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: tx, y: placed.y + 12, 'text-anchor': anchor, class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else if (placed.local.type === 'pot' && (placed.rot === 0 || placed.rot === 180)) {
    const cx = placed.x;
    const des = s('text', { x: cx, y: placed.box.y + placed.box.h + 12, 'text-anchor': 'middle', class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: cx, y: placed.box.y + placed.box.h + 25, 'text-anchor': 'middle', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else if (isBox && placed.local.type === 'relay') {
    const cx = placed.box.x + placed.box.w / 2;
    const des = s('text', { x: cx + 22, y: placed.box.y - 8, 'text-anchor': 'start', class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: cx + 22, y: placed.box.y + placed.box.h + 15, 'text-anchor': 'start', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  } else {
    const labelAnchor = isBox ? placed.box.x + placed.box.w / 2 : placed.x;
    const des = s('text', { x: labelAnchor, y: placed.box.y - 10, 'text-anchor': 'middle', class: 'sch-ref' }, g);
    des.textContent = heading;
    if (val) {
      const vt = s('text', { x: labelAnchor, y: placed.box.y + placed.box.h + 15, 'text-anchor': 'middle', class: 'sch-val' }, g);
      vt.textContent = val;
    }
  }

  // Interactive pin terminals (export omits hit areas and hover rings)
  for (const p of placed.pins) {
    if (exportMode) {
      if (isBox) {
        s('circle', { cx: p.x, cy: p.y, r: 2.1, class: `sch-pin-export is-${p.role}` }, g);
      }
      continue;
    }
    const active = pendingPin === p.ref;
    const hot = hoveredPin === p.ref;
    const pg = s('g', {
      class: `sch-pin${active ? ' is-pending' : ''}${hot ? ' is-hot' : ''} is-${p.role}`,
      'data-pin-ref': p.ref,
      'data-part-id': spec.id,
      tabindex: '0',
      role: 'button',
      'aria-pressed': active ? 'true' : 'false',
      'aria-label': `${ref} (${rawName}) pin ${p.name}`,
    }, g);
    const title = s('title', {}, pg);
    title.textContent = `${ref} · ${rawName} · ${p.name}`;
    s('circle', { cx: p.x, cy: p.y, r: 9, class: 'sch-pin-hit' }, pg);
    s('circle', { cx: p.x, cy: p.y, r: active ? 4.8 : hot ? 4.2 : 3.2, class: 'sch-pin-ring' }, pg);
  }
  return g;
}

export function flagBox(x, y, dir, kind, label, reach = 0) {
  const [dx, dy] = dir || (kind === 'pwr' ? [0, -1] : [0, 1]);
  const r = reach || (Math.abs(dx) > Math.abs(dy) ? 18 : 12);
  const tx = x + dx * r;
  const ty = y + dy * r;
  const txt = String(label || (kind === 'pwr' ? 'VCC' : 'GND'));
  const tw = Math.max(24, txt.length * 6.8 + 8);
  if (kind === 'pwr') {
    if (Math.abs(dx) > Math.abs(dy)) return { x1: tx - tw / 2, y1: ty - 24, x2: tx + tw / 2, y2: ty + 2 };
    return dy > 0
      ? { x1: tx - tw / 2, y1: y, x2: tx + tw / 2, y2: ty + 18 }
      : { x1: tx - tw / 2, y1: ty - 18, x2: tx + tw / 2, y2: y };
  }
  if (kind === 'gnd') {
    const showTxt = txt !== '';
    const extra = showTxt ? 16 : 0;
    if (Math.abs(dx) > Math.abs(dy)) return { x1: tx - Math.max(10, tw / 2), y1: ty, x2: tx + Math.max(10, tw / 2), y2: ty + 18 + extra };
    return dy < 0
      ? { x1: tx - Math.max(10, tw / 2), y1: ty - 10 - extra, x2: tx + Math.max(10, tw / 2), y2: y }
      : { x1: tx - Math.max(10, tw / 2), y1: y, x2: tx + Math.max(10, tw / 2), y2: ty + 10 + extra };
  }
  const w = Math.max(26, txt.length * 6.6 + 12);
  return dx < 0 ? { x1: x - w - 6, y1: y - 9, x2: x, y2: y + 9 } : { x1: x, y1: y - 9, x2: x + w + 6, y2: y + 9 };
}

export function renderGroundSymbol(parent, x, y, dir, color, label = 'GND', netId = '', reach = 0) {
  const g = s('g', {
    class: 'sch-flag sch-flag-gnd',
    'data-net-id': netId || undefined,
    transform: `translate(${x} ${y})`,
  }, parent);
  const [dx, dy] = dir || [0, 1];
  const r = reach || (Math.abs(dx) > Math.abs(dy) ? 18 : 12);
  const sx = dx * r;
  const sy = dy * r;
  s('line', { x1: 0, y1: 0, x2: sx, y2: sy, stroke: color, class: 'sch-flag-stem' }, g);
  const txt = String(label || 'GND');
  if (Math.abs(dx) > Math.abs(dy)) {
    s('line', { x1: sx, y1: sy, x2: sx, y2: sy + 8, stroke: color, class: 'sch-flag-stem' }, g);
    s('line', { x1: sx - 9, y1: sy + 8, x2: sx + 9, y2: sy + 8, stroke: color, class: 'sch-flag-bar' }, g);
    s('line', { x1: sx - 6, y1: sy + 12, x2: sx + 6, y2: sy + 12, stroke: color, class: 'sch-flag-bar' }, g);
    s('line', { x1: sx - 3, y1: sy + 16, x2: sx + 3, y2: sy + 16, stroke: color, class: 'sch-flag-bar' }, g);
    if (txt && txt !== 'GND') {
      const t = s('text', { x: sx, y: sy + 28, 'text-anchor': 'middle', class: 'sch-flag-text' }, g);
      t.textContent = txt;
    }
  } else {
    const sign = dy < 0 ? -1 : 1;
    s('line', { x1: sx - 9, y1: sy, x2: sx + 9, y2: sy, stroke: color, class: 'sch-flag-bar' }, g);
    s('line', { x1: sx - 6, y1: sy + sign * 4, x2: sx + 6, y2: sy + sign * 4, stroke: color, class: 'sch-flag-bar' }, g);
    s('line', { x1: sx - 3, y1: sy + sign * 8, x2: sx + 3, y2: sy + sign * 8, stroke: color, class: 'sch-flag-bar' }, g);
    if (txt && txt !== 'GND') {
      const t = s('text', { x: sx, y: sy + sign * 20, 'text-anchor': 'middle', class: 'sch-flag-text' }, g);
      t.textContent = txt;
    }
  }
  return g;
}

export function renderPowerSymbol(parent, x, y, dir, color, label = 'VCC', netId = '', reach = 0) {
  const g = s('g', {
    class: 'sch-flag sch-flag-pwr',
    'data-net-id': netId || undefined,
    transform: `translate(${x} ${y})`,
  }, parent);
  const [dx, dy] = dir || [0, -1];
  const r = reach || (Math.abs(dx) > Math.abs(dy) ? 18 : 12);
  const tx = dx * r;
  const ty = dy * r;
  s('line', { x1: 0, y1: 0, x2: tx, y2: ty, stroke: color, class: 'sch-flag-stem' }, g);
  if (Math.abs(dx) > Math.abs(dy)) {
    s('line', { x1: tx, y1: ty, x2: tx, y2: ty - 8, stroke: color, class: 'sch-flag-stem' }, g);
    s('polygon', { points: `${tx},${ty - 15} ${tx - 5},${ty - 7} ${tx + 5},${ty - 7}`, fill: 'none', stroke: color, class: 'sch-flag-bar' }, g);
    const t = s('text', { x: tx, y: ty - 19, 'text-anchor': 'middle', class: 'sch-flag-text is-pwr' }, g);
    t.textContent = label;
  } else {
    const sign = dy > 0 ? 1 : -1;
    s('line', { x1: tx - 8, y1: ty, x2: tx + 8, y2: ty, stroke: color, class: 'sch-flag-bar' }, g);
    const t = s('text', { x: tx, y: ty + (sign < 0 ? -6 : 15), 'text-anchor': 'middle', class: 'sch-flag-text is-pwr' }, g);
    t.textContent = label;
  }
  return g;
}

export function renderNetLabel(parent, x, y, dir, color, label, netId = '') {
  const g = s('g', {
    class: 'sch-net-label',
    'data-net-id': netId || undefined,
    transform: `translate(${x} ${y})`,
  }, parent);
  const txt = String(label || 'NET');
  const w = Math.max(26, txt.length * 6.8 + 12);
  const h = 16;
  const left = (dir?.[0] ?? 1) < 0;
  const pts = left
    ? `0,0 -6,${-h / 2} ${-w - 6},${-h / 2} ${-w - 6},${h / 2} -6,${h / 2}`
    : `0,0 6,${-h / 2} ${w + 6},${-h / 2} ${w + 6},${h / 2} 6,${h / 2}`;
  s('polygon', { points: pts, stroke: color, class: 'sch-label-box' }, g);
  const t = s('text', {
    x: left ? -w / 2 - 5 : w / 2 + 5,
    y: 4,
    'text-anchor': 'middle',
    class: 'sch-label-text',
  }, g);
  t.textContent = txt;
  return g;
}
