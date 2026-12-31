import {arduinoOnly, is8266} from './firmware.js';

const ESP8266_GPIO = {0:'D3',1:'TX',2:'D4',3:'RX',4:'D2',5:'D1',12:'D6',13:'D7',14:'D5',15:'D8',16:'D0',17:'A0'};

// Finds the pin numbers in a program, so that the editor can show which wire each of them means.

/// Functions that take pins, and which of their arguments those are.
const CPP = {
  pinMode: [0], digitalWrite: [0], digitalRead: [0], analogRead: [0], analogReadMilliVolts: [0], analogWrite: [0], analogSetPinAttenuation: [0], ledcAttach: [0], ledcAttachChannel: [0], ledcAttachPin: [0], ledcDetach: [0], ledcWrite: [0], ledcWriteTone: [0], ledcFade: [0],
  touchRead: [0], dacWrite: [0], pulseIn: [0], pulseInLong: [0], tone: [0], noTone: [0], attachInterrupt: [0], detachInterrupt: [0], digitalPinToInterrupt: [0], shiftOut: [0, 1], shiftIn: [0, 1], rgbLedWrite: [0], neopixelWrite: [0], gpio_set_direction: [0], gpio_set_level: [0], gpio_get_level: [0], gpio_reset_pin: [0],
  attach: [0], 'Wire.begin': [0, 1], 'Wire1.begin': [0, 1], 'SPI.begin': [0, 1, 2, 3], 'Serial1.begin': [2, 3], 'Serial2.begin': [2, 3],
};
/// Library objects that are given pins when they are made: `DHT sensor(4, DHT22)`.
const OBJECTS = { DHT: [0], OneWire: [0], Adafruit_NeoPixel: [1], TM1637Display: [0, 1], Stepper: [1, 2, 3, 4], AccelStepper: [1, 2, 3, 4], LiquidCrystal: [0, 1, 2, 3, 4, 5], Adafruit_ILI9341: [0, 1, 2, 3, 4, 5], ESP32Encoder: [], NewPing: [0, 1] };
const PYTHON = { Pin: [0], ADC: [0], PWM: [0], TouchPad: [0], DAC: [0] };

/// Blanks out comments and strings without moving anything.
const code = (source, python) => source.replace(python ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g : /\/\/[^\n]*|\/\*[^]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, s => s.replace(/[^\n]/g, ' '));
/// The arguments of the call whose bracket opens at `open`, with where each starts.
function args(text, open) {
  const out = []; let depth = 0, from = open + 1;
  for (let i = open; i < text.length; i++) { const c = text[i]; if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) { if (!--depth) { out.push([from, text.slice(from, i)]); return out; } } else if (c === ',' && depth === 1) { out.push([from, text.slice(from, i)]); from = i + 1; } }
  return [];
}

/// Every pin number in `source` as { from, to, pin }, in the order they are written.
export function pinsIn(source, lang, board = 'esp32') {
  const python = lang === 'python', text = code(source, python), takes = Object.assign(Object.create(null), python ? PYTHON : CPP), found = new Map(), names = new Set();
  const esp = is8266(board), avr = arduinoOnly(board) && !esp;
  function mark(from, length, number) {
    let pin = String(number);
    if (esp && /^\d+$/.test(pin)) pin = ESP8266_GPIO[pin];
    if (avr && /^\d+$/.test(pin)) {
      if (board === 'mega') pin = +pin < 54 ? 'D' + pin : +pin < 70 ? 'A' + (+pin - 54) : '';
      else pin = +pin < 14 ? 'D' + pin : 'A' + (+pin - 14);
    }
    if (esp && !/^(D[0-8]|A0|RX|TX)$/.test(pin)) return;
    if (avr && board === 'mega' && !/^(D([0-9]|[1-4][0-9]|5[0-3])|A([0-9]|1[0-5])|SDA|SCL)$/.test(pin)) return;
    if (avr && board !== 'mega' && !/^(D[0-9]|D1[0-3]|A[0-5])$/.test(pin) && !((board === 'nano' || board === 'promini') && /^A[67]$/.test(pin))) return;
    if (pin) found.set(from, { from, to: from + length, pin });
  }
  const take = ([from, arg], fn) => {
    const [, lead, what] = arg.match(/^(\s*(?:\(\s*gpio_num_t\s*\))?\s*)(.*?)\s*$/s), at = from + lead.length; let m;
    if (fn === 'analogRead' && (esp && what === '0' || avr && (board === 'mega' ? /^(?:[0-9]|1[0-5])$/.test(what) : /^[0-7]$/.test(what)))) mark(at, what.length, 'A' + what);
    else if (board === 'nodemcu' && ['D9', 'D10', 'LED_BUILTIN_AUX'].includes(what)) mark(at, what.length, {D9:'RX', D10:'TX', LED_BUILTIN_AUX:'D0'}[what]);
    else if ((esp || avr) && /^[DA]\d+$/.test(what)) mark(at, what.length, what);
    else if (/^\d+$/.test(what)) mark(at, what.length, +what); else if ((m = what.match(/^GPIO_NUM_(\d+)$/))) mark(at, what.length, m[1]); else if (what === 'LED_BUILTIN') mark(at, what.length, avr ? 13 : board === 'esp32s3' ? 48 : board === 'esp32c3' ? 8 : 2);
    else if ((m = what.match(/^([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?$/))) names.add(m[1]);
  };
  // a function of the program's own that hands one of its arguments on to a pin function takes a pin too
  const own = python ? [...text.matchAll(/\bdef\s+(\w+)\s*(?=\()/g)] : [...text.matchAll(/\b\w[\w\s*&]*?\s[*&]?(\w+)\s*(?=\([^()]*\)\s*\{)/g)].filter(m => !/^(if|for|while|switch|return|else)$/.test(m[1]));
  for (let round = 0; round < 4; round++) {
    const before = names.size + found.size + Object.keys(takes).length;
    for (const m of text.matchAll(/((?:\w+\s*\.\s*)?)(\b[A-Za-z_]\w*)\s*\(/g)) { const which = takes[m[1].replace(/\s/g, '') + m[2]] ?? takes[m[2]]; if (!which) continue; const list = args(text, m.index + m[0].length - 1); for (const i of which) if (list[i]) take(list[i], m[2]); }
    if (!python) for (const m of text.matchAll(/\b([A-Za-z_]\w*)\s+\w+\s*\(/g)) { const which = Object.hasOwn(OBJECTS, m[1]) && OBJECTS[m[1]]; if (which) { const list = args(text, m.index + m[0].length - 1); for (const i of which) if (list[i]) take(list[i], m[2]); } }
    for (const m of own) { const open = m.index + m[0].length, list = args(text, text.indexOf('(', open - 1)), which = list.flatMap(([, a], i) => (names.has(a.trim().match(/(\w+)\s*(?:=.*)?$/)?.[1]) ? [i] : [])); if (which.length) takes[m[1]] = which; }
    for (const m of text.matchAll(python ? /\bfor\s+(\w+)\s+in\s+(\w+)/g : /\bfor\s*\([^;:()]*?\b(\w+)\s*:\s*(\w+)\s*\)/g)) if (names.has(m[1])) names.add(m[2]);
    if (names.size + found.size + Object.keys(takes).length === before) break;
  }
  const values = (start, list) => { for (const n of list.matchAll(/(?<![\w.])\d+(?![\w.])/g)) mark(start + n.index, n[0].length, +n[0]); };
  for (const name of names) for (const m of text.matchAll(new RegExp(python ? `^\\s*${name}\\s*=\\s*(\\d+\\s*$|\\[[^\\]]*\\]|\\([\\d\\s,]*\\))` : `(?:#define\\s+${name}\\s+|\\b${name}\\s*(?:\\[[^\\]]*\\])?\\s*=\\s*)(\\d+\\b|\\{[^}]*\\}|[DA]\\d+|LED_BUILTIN|GPIO_NUM_\\d+)`, 'gm'))) { const at = m.index + m[0].length - m[1].length; if (/^(LED|GPIO|[DA]\d)/.test(m[1])) take([at, m[1]]); else values(at, m[1]); }
  return [...found.values()].sort((a, b) => a.from - b.from);
}
