// Every part's name, starting properties and model. Names and properties come from catalog.json,
// which the simulator reads too; the table below only says where each model is.
import { mount } from './standing.js';
import { bake } from './kit.js';

export { nearestHole, holeAt, BOARD_TOP } from './breadboard.js';

const FILES = {
  devkits: ['esp32c3', 'esp32s3'],
  mega: ['mega'],
  detectors: ['irrx', 'remote', 'flame', 'sound', 'hall', 'tilt', 'touchpad'],
  instruments: ['meter', 'funcgen'],
  modules: ['rtc', 'matrix', 'loadcell', 'pca9685', 'rfid'],
  promini: ['promini'], course: ['soil', 'waterlevel'],
  boards: ['uno:board', 'nano:board', 'nodemcu:board', 'd1mini:board'], esp32: ['esp32'], breadboard: ['breadboard'],
  small: ['led', 'rgb:rgbLed', 'resistor', 'button', 'slide:slideSwitch', 'pot', 'ldr', 'tmp36', 'buzzer', 'diode'],
  power: ['supply', 'motor', 'relay'], sources: ['battery9', 'aa4', 'cap', 'router'], drivers: ['npn', 'mosfet', 'l298n', 'stepper', 'shift'],
  sensors: ['sonar', 'dht', 'mpu', 'pir'], sensors2: ['ds18b20', 'bme280', 'gas'],
  displays: ['oled', 'lcd', 'ring'], segments: ['digit', 'clock4', 'tft'], controls: ['joystick', 'keypad', 'encoder'], servo: ['servo'], laptop: ['laptop'],
};

export const CATALOG = await (await fetch(new URL('../catalog.json', import.meta.url))).json();
export const KINDS = {};
const models = {};
await Promise.all(Object.entries(FILES).map(async ([file, names]) => {
  const module = await import(`./${file}.js`).catch(e => { console.warn(`parts/${file}.js: ${e.message}`); return {}; });
  for (const n of names) { const [kind, fn = kind] = n.split(':'); models[kind] = module[fn]; }
}));
if (models.servo) { const servo = models.servo; models.servo = (g, s) => servo(g, s, false); models.fbservo = (g, s) => servo(g, s, true); }
for (const [kind, k] of Object.entries(CATALOG)) if (models[kind]) KINDS[kind] = k;

/// A part's properties: what the project says, and the catalogue's values for the rest.
export const propsOf = spec => ({ ...Object.fromEntries(Object.entries(CATALOG[spec.kind].params).map(([k, p]) => [k, p.default])), ...spec.props });

/// Builds a part's model into `group` and merges what never moves.
export function make(kind, group, spec) {
  const v = mount(models[kind], group, { ...spec, props: propsOf(spec), params: CATALOG[kind].params, catalog: CATALOG[kind] });
  group.traverse(o => { if (o.isInstancedMesh) o.userData.live = true; });
  const movers = []; group.traverse(o => { if (o.userData.live && o.isGroup) movers.push(o); });
  bake(group); for (const m of movers) { m.userData.live = false; bake(m); m.userData.live = true; }
  return v;
}
