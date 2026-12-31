// Wave 2 sensor modules: DS18B20 thermometer, BME280 barometric sensor, MQ-2 gas sensor.
import * as THREE from 'three';
import { M, mat, plastic, studio, mesh, box, rbox, cyl, lathe, slab, group, label, ink, print, pcb, tracks, live, grip, turn } from './kit.js';
import { to92, to92Pins } from './to92.js';

const R = Math.PI / 2;

/// Bare FR4 cut board edge: cool pale greenish tan.
const s2_fr4 = mat('#aeb8a7', 0.78);
const s2_silver = mat('#e3e7eb', 0.22, 0.9, { envMap: studio, envMapIntensity: 1.35 });
const s2_gold = mat('#ecc86e', 0.22, 0.94, { envMap: studio, envMapIntensity: 1.4 });
const s2_solderBump = print(64, 64, 1, c => {
  const g = c.createRadialGradient(32, 32, 2, 32, 32, 32);
  g.addColorStop(0, '#888'); g.addColorStop(0.28, '#a2a2a2'); g.addColorStop(0.5, '#727272'); g.addColorStop(0.75, '#9a9a9a'); g.addColorStop(1, '#848484');
  c.fillStyle = g; c.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 60; i++) { c.fillStyle = i % 2 ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)'; c.beginPath(); c.arc((i * 19.3) % 64, (i * 37.7) % 64, 2.5 + (i % 4), 0, 7); c.fill(); }
}, false);
const s2_solderRough = print(64, 64, 1, c => {
  c.fillStyle = '#242424'; c.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 36; i++) { c.fillStyle = i % 3 ? 'rgba(95,95,95,0.28)' : 'rgba(20,20,20,0.35)'; c.beginPath(); c.arc((i * 23.1) % 64, (i * 17.9) % 64, 3 + (i % 5), 0, 7); c.fill(); }
}, false);
const s2_solder = mat('#edf1f4', 0.14, 0.94, { envMap: studio, envMapIntensity: 1.55, bumpMap: s2_solderBump, bumpScale: 0.055, roughnessMap: s2_solderRough });
const s2_joint = (x, y, z, r = 0.95, h = 0.9) => lathe([[r, 0], [r * 0.72, h * 0.22], [r * 0.48, h * 0.6], [r * 0.4, h], [0, h]], s2_solder, x, y, z, 14);

const s2_board = o => { const board = pcb(o), [face] = board.material; face.clearcoat = 0.24; face.roughness = 0.44; board.material = [face, s2_fr4]; return board; };
function s2_back(w, d, r, y, color, holes, draw, scale = 36) {
  const map = print(w, d, scale, c => {
    c.fillStyle = color; c.beginPath(); c.roundRect(0, 0, w, d, r); c.fill(); c.translate(w / 2, d / 2);
    draw(c);
    c.globalCompositeOperation = 'destination-out';
    for (const [x, z, hr] of holes) { c.beginPath(); c.arc(x, -z, hr, 0, 7); c.fill(); }
  });
  return turn(mesh(new THREE.PlaneGeometry(w, d), mat('#ffffff', 0.44, 0, { map, alphaTest: 0.5, clearcoat: 0.22, clearcoatRoughness: 0.3 }), 0, y, 0), R);
}
const s2_headerCell = (m, x, y, z, w = 2.5) => slab([[-1.25, -0.75], [-0.75, -1.25], [0.75, -1.25], [1.25, -0.75], [1.25, 0.75], [0.75, 1.25], [-0.75, 1.25], [-1.25, 0.75]], w, m, x, y, z);
const s2_plate = (shape, z, d, b, m, curve = 14, bseg = 2) => {
  const g = new THREE.ExtrudeGeometry(shape, { depth: d - 2 * b, bevelEnabled: b > 0, bevelSize: b, bevelThickness: b, bevelOffset: -b, bevelSegments: bseg, curveSegments: curve });
  g.translate(0, 0, b);
  return mesh(g, m, 0, 0, z);
};
/// Chip resistor or MLCC capacitor with tinned end caps, shiny solder fillets and optional marking.
function s2_chip(x, y, z, a, body, text = '', l = 1.8, w = 0.95, h = 0.5) {
  const g = group(rbox(l - 0.58, h, w, 0.06, body, 0, h / 2 + 0.03, 0, 1));
  for (const s of [-1, 1]) g.add(
    rbox(0.38, h + 0.05, w + 0.05, 0.08, s2_silver, s * (l / 2 - 0.19), h / 2 + 0.03, 0, 1),
    rbox(0.5, 0.24, w + 0.15, 0.1, s2_solder, s * (l / 2 - 0.02), 0.11, 0, 1),
  );
  if (text) g.add(label(l - 0.74, w * 0.92, 0, h + 0.036, 0, 120, c => { c.fillStyle = '#141618'; c.fillRect(0, 0, l, w); ink(c, text, (l - 0.74) / 2, w * 0.46, w * 0.56, { color: '#eceff1' }); }));
  g.position.set(x, y, z); g.rotation.y = a;
  return g;
}
/// Gull-wing SOIC with pin-1 dimple, crisp legs, solder pads and laser-etched text.
function s2_soic(x, z, a, n, w, l, lines, { pitch = 1.27, inkColor = '#bcc2c6', size = 0.78, textTurn = 0 } = {}) {
  const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = a;
  g.add(rbox(w, 1.38, l, 0.1, mat('#23262a', 0.65), 0, 0.9, 0, 1), cyl(0.32, 0.02, mat('#444a4f', 0.55), -w / 2 + 0.7, 1.6, -l / 2 + 0.7, 0.32, 12));
  for (let i = 0; i < n; i++) for (const s of [-1, 1]) {
    const pz = (i - (n - 1) / 2) * pitch;
    g.add(box(0.45, 0.18, 0.42, s2_silver, s * (w / 2 + 0.18), 0.72, pz), box(0.18, 0.68, 0.42, s2_silver, s * (w / 2 + 0.4), 0.44, pz), box(0.68, 0.18, 0.44, s2_silver, s * (w / 2 + 0.72), 0.15, pz), box(0.75, 0.16, 0.54, s2_solder, s * (w / 2 + 0.74), 0.08, pz));
  }
  const lw = w * 0.78, ld = l * 0.8;
  g.add(label(lw, ld, 0, 1.6, 0, 96, c => {
    c.fillStyle = '#23262a'; c.fillRect(0, 0, lw, ld);
    c.translate(lw / 2, ld / 2); c.rotate(textTurn);
    lines.forEach((t, i) => ink(c, t, 0, (i - (lines.length - 1) / 2) * size * 1.28, size, { color: inkColor, weight: 500 }));
  }));
  return g;
}
/// SMD 0805 LED with white package, tin end pads and live glowing lens.
function s2_led(x, y, z, a, emissiveHex) {
  const m = new THREE.MeshPhysicalMaterial({ color: '#eef0e6', emissive: emissiveHex, emissiveIntensity: 0, roughness: 0.28, clearcoat: 0.6 });
  const g = group(rbox(1.3, 0.34, 1.9, 0.08, M.white, 0, 0.18, 0, 1), live(rbox(1.05, 0.46, 1.15, 0.16, m, 0, 0.48, 0, 1)));
  for (const s of [-1, 1]) g.add(rbox(1.35, 0.38, 0.48, 0.1, s2_silver, 0, 0.2, s * 1.05, 1), rbox(1.45, 0.22, 0.42, 0.08, s2_solder, 0, 0.11, s * 1.22, 1));
  g.position.set(x, y, z); g.rotation.y = a;
  return { g, m };
}

export function ds18b20(g, spec) {
  // TO-92 digital 1-wire thermometer, same package and control style as tmp36 (pins GND, DAT, V+).
  const y = 1.4;
  to92(g);
  g.add(turn(label(3.8, 3.2, 0, y + 4.9, 1.35, 110, c => {
    ink(c, 'DS18B20', 1.9, 0.85, 0.68, { color: '#ced3d6', weight: 600 });
    ink(c, '2418B', 1.9, 1.72, 0.6, { color: '#aab0b4', weight: 500 });
    ink(c, '+049', 1.9, 2.5, 0.56, { color: '#9aa0a4', weight: 500 });
  }, { transparent: true, depthWrite: false })));
  const hold = grip(6, 6, 6, 0, y + 5, 0); g.add(hold);
  const h = spec.pose.y > 0 ? 0 : 5.6;
  if (h) for (const k of g.children) k.position.y += h;
  return {
    pins: to92Pins([['GND', 'ground'], ['DAT', 'one-wire data, needs 4.7 kohm pull-up'], ['V+', '3.0 to 5.5 V']], h),
    legs: true, hull: [[5.5, 7, 5, 0, 5 + h, 0]],
    control: { mesh: hold, kind: 'turn', text: v => `${(v * 180 - 55).toFixed(1)} °C` },
    update() {},
  };
}

export function bme280(g) {
  // Purple 4-pin BME280 breakout board (matches 20_bmp280.png styling with 4 pins per WAVE2.md contract).
  const names = [['V+', '3.3 V'], ['GND', 'ground'], ['SCL', 'I2C clock'], ['SDA', 'I2C data']];
  const W = 11.6, D = 13.4, y = 2.6, t = 1.4, top = y + t;
  const px = i => (i - 1.5) * 2.54, pz = -5.0;
  const holes = [[-4.1, 4.5, 1.35], [4.1, 4.5, 1.35]];
  const basePurple = '#642070', pourPurple = '#41134a', gapPurple = '#823191';
  const vias = [[-4.8, 0.4], [-2.5, 0.75], [2.6, 0.7], [4.9, 0.2], [-2.0, 3.6], [2.1, 3.4], [1.4, 5.8], [-4.8, -3.2], [4.9, -3.2], [-3.6, 1.15]];
  const pours = [
    [[-3.8, -4.6], [-3.8, -1.0], [-2.2, 0.6], [-2.2, 2.2]],
    [[-1.3, -4.6], [-1.3, -1.2], [-0.5, 0.8]],
    [[1.3, -4.6], [1.3, -1.0], [0.5, 0.9]],
    [[3.8, -4.6], [3.8, -0.6], [4.5, 1.6]],
    [[-1.2, 4.4], [0.0, 5.6], [1.8, 5.6]],
    [[-4.8, -2.5], [-4.8, 1.8], [-3.0, 2.6]],
    [[4.8, -2.4], [4.8, 1.8], [3.0, 2.6]],
  ];
  g.add(s2_board({ w: W, d: D, t, r: 0.7, y, scale: 60, color: basePurple, holes: [...holes, ...names.map((_, i) => [px(i), pz, 0.45])], draw: c => {
    tracks(c, gapPurple, 1.05, pours);
    tracks(c, pourPurple, 0.72, pours);
    for (const [vx, vz] of vias) { c.fillStyle = '#bc8bc6'; c.beginPath(); c.arc(vx, vz, 0.24, 0, 7); c.fill(); c.fillStyle = '#25092b'; c.beginPath(); c.arc(vx, vz, 0.11, 0, 7); c.fill(); }
    for (const [hx, hz] of holes) { c.strokeStyle = '#d8dce0'; c.lineWidth = 0.28; c.beginPath(); c.arc(hx, hz, 1.5, 0, 7); c.stroke(); }
    names.forEach((_, i) => { c.fillStyle = '#d2d7db'; if (i) { c.beginPath(); c.arc(px(i), pz, 0.98, 0, 7); c.fill(); } else c.fillRect(px(i) - 0.98, pz - 0.98, 1.96, 1.96); });
    ['VCC', 'GND', 'SCL', 'SDA'].forEach((n, i) => ink(c, n, px(i), pz + 1.72, 0.72, { weight: 700, color: '#f3f5f6' }));
    ink(c, 'R1', -4.75, -0.85, 0.75, { color: '#f3f5f6' }); ink(c, 'R2', -2.62, -0.85, 0.72, { color: '#f3f5f6' });
    ink(c, 'R3', -0.42, -0.85, 0.72, { color: '#f3f5f6' }); ink(c, 'R4', 1.78, -0.85, 0.72, { color: '#f3f5f6' });
    ink(c, 'C1', 4.55, 0.6, 0.76, { color: '#f3f5f6' }); ink(c, 'U1', -2.15, 2.75, 0.85, { color: '#f3f5f6' });
    ink(c, 'C2', -2.15, 5.4, 0.82, { color: '#f3f5f6' });
  } }));
  g.add(s2_back(W, D, 0.7, y - 0.01, basePurple, holes, c => {
    tracks(c, gapPurple, 1.0, [[[-3.8, 5.0], [-3.8, 1.2], [-1.0, -0.5]], [[1.3, 5.0], [1.3, 0.8], [3.5, -1.5]], [[-1.3, 5.0], [-1.3, 1.5], [0, -3.5]]]);
    tracks(c, pourPurple, 0.68, [[[-3.8, 5.0], [-3.8, 1.2], [-1.0, -0.5]], [[1.3, 5.0], [1.3, 0.8], [3.5, -1.5]], [[-1.3, 5.0], [-1.3, 1.5], [0, -3.5]]]);
    for (const [hx, hz] of holes) { c.strokeStyle = '#d8dce0'; c.lineWidth = 0.28; c.beginPath(); c.arc(hx, -hz, 1.5, 0, 7); c.stroke(); }
    for (const [vx, vz] of vias) { c.fillStyle = '#bc8bc6'; c.beginPath(); c.arc(vx, -vz, 0.22, 0, 7); c.fill(); c.fillStyle = '#25092b'; c.beginPath(); c.arc(vx, -vz, 0.1, 0, 7); c.fill(); }
    ink(c, 'BME280', 0, 0.2, 1.45, { color: '#f3f5f6', weight: 700 });
    ink(c, '3.3V I2C', 0, 1.9, 0.9, { color: '#eee8f0' });
    ['VCC', 'GND', 'SCL', 'SDA'].forEach((n, i) => ink(c, n, px(i), 2.85, 0.78, { color: '#f3f5f6' }));
    // address solder jumper pads (0x76 / 0x77)
    c.fillStyle = '#d6dadd'; for (const jx of [-1.2, 0, 1.2]) c.fillRect(jx - 0.35, -3.4, 0.7, 0.9);
    ink(c, '0x76', 0, -4.2, 0.78, { color: '#f3f5f6' });
  }, 48));

  // row of 4 pull-up resistors (103) and C1 MLCC cap between pins and sensor
  const black = mat('#151719', 0.5), tan = mat('#bc8646', 0.45);
  for (const x of [-3.6, -1.5, 0.65, 2.75]) g.add(s2_chip(x, top, -0.85, R, black, '103', 1.7, 0.88, 0.46));
  g.add(s2_chip(4.55, top, -0.85, R, tan, '', 1.65, 0.88, 0.58));
  g.add(s2_chip(0, top, 5.3, 0, tan, '', 1.8, 0.95, 0.62));

  // central BME280 LGA-8 metal-lid sensor: brushed stainless cap, dark circular pressure vent, 8 solder pads
  const lid = mat('#e5e9ed', 0.25, 0.84, { envMap: studio, envMapIntensity: 1.45 });
  g.add(box(2.58, 0.26, 2.58, mat('#2c2f33', 0.6), 0, top + 0.13, 2.45), rbox(2.54, 0.74, 2.54, 0.14, lid, 0, top + 0.62, 2.45, 2));
  for (let i = 0; i < 4; i++) for (const s of [-1, 1]) {
    const ox = (i - 1.5) * 0.62;
    g.add(rbox(0.32, 0.2, 0.52, 0.08, s2_solder, ox, top + 0.1, 2.45 + s * 1.44, 1));
  }
  g.add(label(2.2, 2.2, 0, top + 0.995, 2.45, 110, c => {
    const bg = c.createLinearGradient(0, 0, 2.2, 2.2);
    bg.addColorStop(0, '#cfd5da'); bg.addColorStop(0.5, '#dee3e7'); bg.addColorStop(1, '#c3c9ce');
    c.fillStyle = bg; c.fillRect(0, 0, 2.4, 2.4);
    for (let i = 0; i < 42; i++) {
      const sh = 186 + ((i * 31) % 34);
      c.fillStyle = `rgba(${sh},${sh + 2},${sh + 5},0.3)`;
      c.fillRect(0, (i / 42) * 2.2, 2.2, 0.03);
    }
    c.fillStyle = '#141618'; c.beginPath(); c.arc(0.6, 0.75, 0.27, 0, 7); c.fill();
    c.strokeStyle = '#60666b'; c.lineWidth = 0.07; c.beginPath(); c.arc(0.6, 0.75, 0.33, 0, 7); c.stroke();
    ink(c, '034', 1.15, 1.55, 0.58, { color: '#3e4348', weight: 600 });
    ink(c, 'KL', 1.42, 0.82, 0.54, { color: '#3e4348', weight: 600 });
  }, { metalness: 0.88, roughness: 0.24, envMap: studio, envMapIntensity: 1.4 }));

  // 4-pin straight breakaway header underneath with bright gold pins and liquid-silver solder domes on top (tips sit flush)
  for (let i = 0; i < 4; i++) g.add(
    s2_headerCell(M.housing, px(i), y - 2.5, pz, 2.5),
    box(0.64, 2.44 + t + 5.6, 0.64, s2_gold, px(i), y - 2.44 + (2.44 + t + 5.6) / 2, pz),
    lathe([[0.98, 0], [0.94, 0.25], [0.8, 0.58], [0.58, 0.9], [0.44, 1.2], [0.35, 1.42], [0, 1.46]], s2_solder, px(i), top, pz, 24),
    turn(cyl(0.45, 0.5, s2_gold, px(i), top + 5.85, pz, 0.2, 4), 0, Math.PI / 4),
  );
  const hold = grip(12, 4, 14, 0, y + 2, 0); g.add(hold);
  return {
    pins: names.map(([name, text], i) => ({ name, label: text, at: [px(i), top + 1.4, pz], fit: 'male', probe: 4.5 })),
    hull: [[W, 4.0, D, 0, 2.0, 0], [10.4, 7, 3, 0, 7.5, pz]],
    control: { mesh: hold, kind: 'turn', text: v => `${(v * 125 - 40).toFixed(1)} °C` },
    update() {},
  };
}

/// Seamless plain-weave stainless-steel wire mesh texture set (over-under alternating cylinders + open alpha squares).
function s2_weaveTextures() {
  const S = 256, N = 8, cell = S / N, wireW = cell * 0.5;
  const make = draw => {
    const c = document.createElement('canvas'); c.width = c.height = S;
    const g = c.getContext('2d'); draw(g);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 16;
    return t;
  };
  // Draw one wire segment centered at (cx, cy) spanning len along axis; `lift` gives over-under shadow shading.
  const drawStrand = (g, horiz, cx, cy, len, lift, mode) => {
    for (let k = 0; k < 16; k++) {
      const f = k / 15 - 0.5, d = f * wireW, arch = Math.sqrt(Math.max(0, 1 - (2 * f) ** 2));
      if (mode === 'map') {
        const v = Math.round((138 + 112 * arch) * lift);
        g.fillStyle = `rgb(${v},${v + 2},${v + 4})`;
      } else if (mode === 'bump') {
        const v = Math.round((50 + 195 * arch) * lift);
        g.fillStyle = `rgb(${v},${v},${v})`;
      } else if (mode === 'rough') {
        const v = Math.round(135 - 92 * arch * lift);
        g.fillStyle = `rgb(${v},${v},${v})`;
      } else {
        g.fillStyle = '#fff';
      }
      if (horiz) g.fillRect(cx - len / 2, cy + d - cell * 0.024, len, cell * 0.048 + 0.7);
      else g.fillRect(cx + d - cell * 0.024, cy - len / 2, cell * 0.048 + 0.7, len);
    }
  };
  const build = mode => make(g => {
    if (mode === 'map') { g.fillStyle = '#181b1e'; g.fillRect(0, 0, S, S); }
    else if (mode === 'bump') { g.fillStyle = '#000'; g.fillRect(0, 0, S, S); }
    else if (mode === 'rough') { g.fillStyle = '#d0d0d0'; g.fillRect(0, 0, S, S); }
    else { g.clearRect(0, 0, S, S); }
    // Under-pass first, then over-pass per checkerboard crossing so threads truly interlock
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
        const cx = (i + 0.5) * cell, cy = (j + 0.5) * cell, horizOver = (i + j) % 2 === 0;
        const lift = pass === 0 ? 0.72 : 1.0;
        const drawHoriz = pass === 0 ? !horizOver : horizOver;
        drawStrand(g, drawHoriz, cx, cy, cell + 1.5, lift, mode);
      }
    }
  });
  const map = build('map'); map.colorSpace = THREE.SRGBColorSpace;
  return { map, bumpMap: build('bump'), roughnessMap: build('rough'), alphaMap: build('alpha') };
}

/// Real die-stamped mesh dome geometry with subtle base crimp pleats and pinch-free planar arc-length UVs.
function s2_meshDome(baseR, topR, straightH, totalH, pitch, pleats = 0, radSeg = 64, ringSeg = 22) {
  // Build meridian profile from apex (i=0) down to base skirt (i=ringSeg)
  const prof = [], crownH = totalH - straightH, crownR = topR;
  for (let i = 0; i <= ringSeg; i++) {
    const t = i / ringSeg;
    let r, y;
    if (t < 0.42) {
      const a = (t / 0.42) * (Math.PI / 2);
      // gentle flat-domed crown rounding smoothly into the tapered cylinder wall
      r = Math.sin(a) ** 0.88 * crownR;
      y = straightH + Math.cos(a) ** 0.72 * crownH;
    } else {
      const s = (t - 0.42) / 0.58;
      r = topR + (baseR - topR) * s;
      y = straightH * (1 - s);
    }
    const prev = prof[prof.length - 1];
    const arc = prev ? prev.arc + Math.hypot(r - prev.r, y - prev.y) : 0;
    prof.push({ r, y, arc });
  }
  // Duplicate the shoulder ring. Project the crown flat and unwrap the skirt
  // cylindrically to avoid compressing a whole sheet of mesh into the side walls.
  const split = Math.ceil(ringSeg * .42), repeats = Math.round(Math.PI * 2 * topR / pitch);
  const pos = [], uv = [], idx = [];
  prof.splice(split, 0, prof[split]);
  for (let i = 0; i < prof.length; i++) {
    const { r, y, arc } = prof[i];
    const pleatEnv = Math.exp(-Math.pow((prof.at(-1).arc - arc) / 3.0, 2));
    for (let j = 0; j <= radSeg; j++) {
      const th = (j / radSeg) * Math.PI * 2;
      const crimp = pleats ? Math.sin(th * pleats + 0.4) * 0.24 * pleatEnv + Math.sin(th * 9 - 0.7) * 0.08 * pleatEnv : 0;
      const rr = Math.max(0.001, r + crimp);
      pos.push(Math.cos(th) * rr, y, Math.sin(th) * rr);
      if (i > split) uv.push(j / radSeg * repeats, arc / pitch);
      else uv.push(Math.cos(th) * arc / pitch, Math.sin(th) * arc / pitch);
    }
  }
  const stride = radSeg + 1;
  for (let i = 0; i + 1 < prof.length; i++) for (let j = 0; j < radSeg; j++) {
    if (i === split) continue;
    const a = i * stride + j, b = a + 1, c = a + stride, d = c + 1;
    idx.push(a, b, d, a, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/// Blue trimmer potentiometer with a real recessed cross-slot screw (for MQ-2 threshold adjustment).
function s2_trimpot(x, z) {
  const blue = plastic('#236cb8', 0.42), screwM = mat('#ebd072', 0.28, 0.88, { envMap: studio, envMapIntensity: 1.4 }), slotM = mat('#6e5516', 0.72);
  const ring = new THREE.Shape(); ring.absarc(0, 0, 1.85, 0, Math.PI * 2, false);
  const cross = new THREE.Path(), w = 0.34, l = 1.15;
  cross.moveTo(-w, l); cross.lineTo(-w, w); cross.lineTo(-l, w); cross.lineTo(-l, -w); cross.lineTo(-w, -w); cross.lineTo(-w, -l);
  cross.lineTo(w, -l); cross.lineTo(w, -w); cross.lineTo(l, -w); cross.lineTo(l, w); cross.lineTo(w, w); cross.lineTo(w, l); cross.closePath();
  ring.holes.push(cross);
  const screw = s2_plate(ring, 0, 0.65, 0.12, screwM, 20, 2);
  screw.rotation.x = R; screw.position.set(x, 4.65, z);
  return group(
    rbox(7.0, 4.4, 7.0, 0.35, blue, x, 2.2, z, 2),
    screw,
    cyl(1.3, 0.16, slotM, x, 4.3, z, 1.3, 20),
    box(0.55, 0.8, 0.25, s2_silver, x - 2.54, 0.3, z - 2.5), box(0.55, 0.8, 0.25, s2_silver, x, 0.3, z + 2.5), box(0.55, 0.8, 0.25, s2_silver, x + 2.54, 0.3, z - 2.5),
  );
}

const s2_weave = s2_weaveTextures();
export function gas(g) {
  // MQ-2 gas sensor module: 32 x 20 mm blue PCB (no brand names), double-layer woven steel mesh dome,
  // visible top PWR + DO LEDs, LM393 + recessed cross-slot blue trimpot on underside, 4-pin right-angle header at +z.
  const names = [['V+', '5 V'], ['GND', 'ground'], ['DO', 'digital alarm output'], ['AO', 'analog gas output']];
  const W = 20.0, D = 32.0, y = 5.4, t = 1.6, top = y + t;
  const px = i => (i - 1.5) * 2.54, pz = 14.0, cz = -3.0;
  const holes = [[-7.4, -13.2, 1.4], [7.4, -13.2, 1.4], [-7.4, 13.2, 1.4], [7.4, 13.2, 1.4]];
  const mqPins = [[-3.8, cz + 10.1], [0, cz + 10.5], [3.8, cz + 10.1], [-7.8, cz + 7.2], [7.8, cz + 7.2], [0, cz - 10.2]];
  const blue = '#165898', pour = '#0e3f72', track = '#2d82ce';

  g.add(s2_board({ w: W, d: D, t, r: 0.9, y, scale: 42, color: blue, holes: [...holes, ...names.map((_, i) => [px(i), pz, 0.45]), ...mqPins.map(([x, z]) => [x, z, 0.4])], draw: c => {
    tracks(c, pour, 2.2, [[[-6, 10], [6, 10]], [[-7, -11], [7, -11]]]);
    tracks(c, track, 0.38, [[[-3.8, 14], [-3.8, 9.5], [-4.8, 4.7]], [[-1.3, 14], [-1.3, 10], [-2.5, 5.3]], [[1.3, 14], [1.3, 10.5], [2.5, 5.3]], [[3.8, 14], [3.8, 10], [4.8, 4.7]]]);
    for (const [hx, hz] of holes) { c.strokeStyle = '#d3d8dc'; c.lineWidth = 0.36; c.beginPath(); c.arc(hx, hz, 1.72, 0, 7); c.stroke(); }
    for (const [mx, mz] of mqPins) { c.fillStyle = '#d0d6da'; c.beginPath(); c.arc(mx, mz, 0.86, 0, 7); c.fill(); }
    names.forEach((_, i) => { c.fillStyle = '#d0d6da'; if (i) { c.beginPath(); c.arc(px(i), pz, 0.98, 0, 7); c.fill(); } else c.fillRect(px(i) - 0.98, pz - 0.98, 1.96, 1.96); });
    // clean sensor footprint ring + model number (no brand logo)
    c.strokeStyle = '#eff3f5'; c.lineWidth = 0.35; c.beginPath(); c.arc(0, cz, 9.85, 0, 7); c.stroke();
    ink(c, 'MQ-2', 0, -14.97, 1.39, { weight: 700, color: '#f3f6f8' });
    ['VCC', 'GND', 'DO', 'AO'].forEach((n, i) => ink(c, n, px(i), 11.4, 1.15, { weight: 700, color: '#f3f6f8' }));
    ink(c, 'PWR', -4.4, 9.7, 0.85, { weight: 600, color: '#f3f6f8' });
    ink(c, 'DO', 4.4, 9.7, 0.85, { weight: 600, color: '#f3f6f8' });
  } }));

  // underside silkscreen matching typical MQ-2 comparator breakout
  g.add(s2_back(W, D, 0.9, y - 0.01, blue, holes, c => {
    tracks(c, pour, 2.0, [[[-6.5, -10], [6.5, -10]], [[-7, 1], [7, 1]], [[-6.5, 11], [6.5, 11]]]);
    tracks(c, track, 0.38, [[[-3.8, -14], [-3.8, -6], [-2, -2]], [[-1.3, -14], [-1.3, -5], [0, -1]], [[1.3, -14], [1.3, -7], [4, -4]], [[3.8, -14], [3.8, -8], [5, -2]], [[-3, 3], [-3, 9], [2, 9]]]);
    for (const [hx, hz] of holes) { c.strokeStyle = '#d3d8dc'; c.lineWidth = 0.36; c.beginPath(); c.arc(hx, -hz, 1.72, 0, 7); c.stroke(); }
    for (const [mx, mz] of mqPins) { c.fillStyle = '#d0d6da'; c.beginPath(); c.arc(mx, -mz, 0.86, 0, 7); c.fill(); }
    c.strokeStyle = '#eff3f5'; c.lineWidth = 0.3; c.strokeRect(-9.2, -15.2, 18.4, 30.4);
    ink(c, 'MQ-2', -4.2, 12.6, 1.75, { color: '#f3f6f8', weight: 700 });
    ink(c, 'LM393', -2.6, -2.5, 0.98, { color: '#f3f6f8' });
    ink(c, 'VR1', 3.5, 1.3, 0.98, { color: '#f3f6f8' });
    ['VCC', 'GND', 'DO', 'AO'].forEach((n, i) => ink(c, n, px(i), -9.55, 0.88, { color: '#f3f6f8' }));
  }, 40));

  // top solder joints for the sensor pins and header pins
  for (const [mx, mz] of mqPins) g.add(s2_joint(mx, top, mz, 0.78, 0.9), cyl(0.28, 1.35, s2_silver, mx, top + 0.8, mz, 0.22, 10));
  for (const x of names.map((_, i) => px(i))) g.add(
    turn(s2_headerCell(M.housing, x, y - 1.3, 12.8, 2.4), R),
    s2_joint(x, top, pz, 0.92, 0.95),
    box(0.64, 3.4, 0.64, s2_silver, x, y + 0.22, pz),
    box(0.64, 0.64, 8.6, s2_silver, x, y - 1.3, pz + 4.3),
    turn(cyl(0.45, 0.5, s2_silver, x, y - 1.3, pz + 8.85, 0.2, 4), R, Math.PI / 4),
  );

  // two visible top SMD LEDs (green power LED, red DO alarm LED) + series resistors
  const pwr = s2_led(-6.8, top, 9.9, 0, '#2dff5b'), alarm = s2_led(6.8, top, 9.9, 0, '#ff3324');
  g.add(pwr.g, alarm.g, s2_chip(-6.8, top, 7.1, R, mat('#151719', 0.5), '102', 1.6, 0.85, 0.44), s2_chip(6.8, top, 7.1, R, mat('#151719', 0.5), '102', 1.6, 0.85, 0.44));

  // stepped spun-chrome steel retaining collar + dark phenolic base + double-layer woven stainless mesh dome
  const brushed = print(1, 128, 1, c => {
    for (let i = 0; i < 128; i++) { c.fillStyle = 'hsl(0 0% ' + (58 + (i * 47) % 42) + '%)'; c.fillRect(0,i,1,1); }
  }, false);
  const chrome = mat('#dce0e3', .44, .91, { envMap: studio, envMapIntensity: 1.15, roughnessMap: brushed });
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3;
    g.add(cyl(.58,1.02,M.tin,6*Math.sin(a),top+.51,cz+6*Math.cos(a),.6,14));
  }
  g.add(
    cyl(8.6, 1.47, mat('#1a1b1d', 0.72), 0, top + 1.6, cz, 8.5, 64),
    lathe([[8.55, 1.22], [9.17, 1.22], [9.47, 1.36], [9.55, 1.61], [9.49, 1.91], [9.28, 2.02], [9.48, 2.22], [9.5, 3.2], [9.35, 3.75], [8.85, 4.1], [8.25, 4.1], [8.15, 4.75], [7.85, 5.1], [7.42, 5.05], [7.42, 3.6]], chrome, 0, top, cz, 64),
  );
  // inner alumina sensing tube & heater leads faintly visible behind the woven open mesh
  g.add(
    cyl(2.6, 6.8, mat('#d8d0c0', 0.72), 0, top + 6.4, cz, 2.6, 24),
    cyl(2.68, 3.4, mat('#6e6256', 0.55, 0.2), 0, top + 6.6, cz, 2.68, 24),
    cyl(0.22, 7.0, M.brass, -1.8, top + 6.0, cz, 0.22, 8),
    cyl(0.22, 7.0, M.brass, 1.8, top + 6.0, cz, 0.22, 8),
  );
  // bright silvery inner second mesh layer + outer woven stainless-steel mesh dome with crimp folds
  const innerMeshMat = mat('#9098a0', 0.44, 0.5, {
    envMap: studio, envMapIntensity: 1.15,
    map: s2_weave.map, bumpMap: s2_weave.bumpMap, bumpScale: 0.28, alphaMap: s2_weave.alphaMap, alphaTest: 0.42, side: THREE.DoubleSide,
  });
  const outerMeshMat = mat('#eaedf0', 0.32, 0.78, {
    envMap: studio, envMapIntensity: 1.35,
    map: s2_weave.map, bumpMap: s2_weave.bumpMap, bumpScale: 0.45, roughnessMap: s2_weave.roughnessMap, alphaMap: s2_weave.alphaMap, alphaTest: 0.36, side: THREE.DoubleSide,
  });
  const innerDome = mesh(s2_meshDome(6.8, 6.1, 7.0, 9.5, 2.55, 0, 48, 16), innerMeshMat, 0, top + 3.6, cz);
  const outerDome = mesh(s2_meshDome(7.65, 6.75, 7.6, 10.6, 2.65, 14, 112, 26), outerMeshMat, 0, top + 3.7, cz);
  innerDome.castShadow = false;
  g.add(innerDome, outerDome);

  // underside circuitry: LM393 comparator SOIC-8, blue cross-slot trimmer pot, sensor pin joints, passives
  const under = new THREE.Group(); under.position.y = y; under.rotation.x = Math.PI; g.add(under);
  for (const [mx, mz] of mqPins) under.add(s2_joint(mx, 0, -mz, 0.72, 0.78));
  under.add(
    s2_soic(-2.6, 1.5, 0, 4, 3.9, 5.0, ['LM393'], { inkColor: '#bcc2c6', size: 0.72 }),
    s2_trimpot(3.5, 6.2),
  );
  const black = mat('#151719', 0.5), tan = mat('#bc8646', 0.45);
  for (const [x, z, a, body, code] of [
    [-6.0, -4.5, 0, black, '103'], [-6.0, -2.3, 0, tan], [-6.0, 5.2, R, black, '472'],
    [3.5, -1.6, 0, black, '103'], [3.5, -4.2, 0, tan], [0.4, -5.8, R, black, '102'],
  ]) under.add(s2_chip(x, 0, z, a, body, code, 1.8, 0.95, 0.52));

  const hold = grip(22, 16, 22, 0, top + 8, cz); g.add(hold);
  return {
    pins: names.map(([n, s], i) => ({ name: n, label: s, at: [px(i), y - 1.3, 15.2], dir: [0, 0, 1], fit: 'male', probe: 6.8 })),
    hull: [[W, 6.8, D, 0, 3.6, 0], [19.0, 14.5, 19.0, 0, top + 7.2, cz]],
    control: { mesh: hold, kind: 'turn', text: v => `${Math.round(10 ** (1 + v * 3))} ppm` },
    update(s) { pwr.m.emissiveIntensity = s.lit ? 2.8 : 0; alarm.m.emissiveIntensity = s.lit && s.on ? 6.0 : 0; },
  };
}
