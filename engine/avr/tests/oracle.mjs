// Independent oracle runner using avr8js (MIT, from node_modules/avr8js).
// Usage: node oracle.mjs <hexPath> <checkpointsCsv>
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CPU,
  avrInstruction,
  AVRIOPort,
  portBConfig,
  portCConfig,
  portDConfig,
  AVRTimer,
  timer0Config,
  timer1Config,
  timer2Config,
  AVRUSART,
  usart0Config,
} = require('../../../node_modules/avr8js/dist/cjs/index.js');

function loadHex(hex, bytes) {
  const img = new Uint8Array(bytes).fill(0xff);
  for (const raw of hex.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(':')) continue;
    const row = line.slice(1).match(/../g).map(x => parseInt(x, 16));
    const [n, hi, lo, type] = row;
    if (type === 1) break;
    if (type === 0) img.set(row.slice(4, 4 + n), hi * 256 + lo);
  }
  return new Uint16Array(img.buffer);
}

function fnv1a(bytes) {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

const [hexPath, checkpointsArg] = process.argv.slice(2);
const checkpoints = checkpointsArg.split(',').map(Number).sort((a, b) => a - b);
const hex = fs.readFileSync(hexPath, 'utf8');
const cpu = new CPU(loadHex(hex, 32768), 2048);
const portB = new AVRIOPort(cpu, portBConfig);
const portC = new AVRIOPort(cpu, portCConfig);
const portD = new AVRIOPort(cpu, portDConfig);
new AVRTimer(cpu, timer0Config);
new AVRTimer(cpu, timer1Config);
new AVRTimer(cpu, timer2Config);
const serial = new AVRUSART(cpu, usart0Config, 16_000_000);

const edges = [];
const last = [new Uint8Array(8).fill(2), new Uint8Array(8).fill(2), new Uint8Array(8).fill(2)];
for (const [pIdx, port] of [[0, portB], [1, portC], [2, portD]]) {
  port.addListener(() => {
    for (let b = 0; b < 8; b++) {
      const s = port.pinState(b);
      if (s !== last[pIdx][b]) {
        last[pIdx][b] = s;
        edges.push([cpu.cycles, pIdx, b, s]);
      }
    }
  });
}
let tx = '';
serial.onByteTransmit = b => { tx += String.fromCharCode(b); };

const snaps = [];
for (const target of checkpoints) {
  while (cpu.cycles < target) {
    avrInstruction(cpu);
    cpu.tick();
  }
  const regs = Array.from(cpu.data.subarray(0, 32));
  snaps.push({
    cycles: cpu.cycles,
    pc_byte: cpu.pc * 2,
    sreg: cpu.data[0x5f],
    sp: cpu.data[0x5d] | (cpu.data[0x5e] << 8),
    regs,
    sram_fnv: fnv1a(cpu.data.subarray(0x100, 0x900)),
  });
}
console.log(JSON.stringify({ snaps, tx, edges_count: edges.length, edges: edges.slice(0, 5000) }));
