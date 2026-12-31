// Detailed procedural models for the four manual I/O breakout boards:
// Arduino Uno R3, Arduino Nano V3, NodeMCU v2 (Amica, ESP-12E) and LOLIN/Wemos D1 mini.
// Orientation (top view, +Y up): -Z is the top/far edge, +Z is the front/near edge, -X left, +X right.
// Uno and Nano use the AVR worker. NodeMCU and D1 mini use the LX106.
import * as THREE from 'three';
import {
  mat, mesh, box, rbox, cyl, lathe, slab, roundRect, drill,
  print, label, ink, tracks, route, live, turn, smd,
} from './kit.js';
import { gull, fan, passives } from './assembly.js';
import { real } from './models.js';

const PITCH = 2.54;
const PCB_T = 1.6;
const RNG = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// Official board envelopes (mm) and pin row spacing (mm).
// Uno R3: 68.58 x 53.34 mm, 48.26 mm (1.90") between Power/Analog (-X) and Digital (+X).
// Nano V3: 45 x 18 mm, 15.24 mm (0.60") between rows (fits breadboard c..g / d..h).
// NodeMCU v2 Amica: 49 x 25.6 mm, 22.86 mm (0.90") between rows (fits breadboard b..i).
// D1 mini: 34.2 x 25.6 mm, 22.86 mm (0.90") between rows (fits breadboard b..i).
const SPEC = {
  uno: { w: 53.34, d: 68.58, span: 48.26, color: '#007d8b', botColor: '#006d7a', trace: '#0c92a0', title: 'UNO R3' },
  nano: { w: 18.0, d: 45.0, span: 15.24, color: '#0f5c9c', botColor: '#0d4e86', trace: '#1c70b6', title: 'NANO' },
  nodemcu: { w: 25.6, d: 49.0, span: 22.86, color: '#14171a', botColor: '#191d21', trace: '#252c32', title: 'NodeMCU' },
  d1mini: { w: 25.6, d: 34.2, span: 22.86, color: '#0d63a8', botColor: '#0b5692', trace: '#1b78c2', title: 'D1 mini' },
};

let shared;
export function materials() {
  if (shared) return shared;
  // Bright neutral studio reflection map shared across all four boards.
  const tc = document.createElement('canvas'); tc.width = 512; tc.height = 256;
  const tg = tc.getContext('2d');
  const sky = tg.createLinearGradient(0, 0, 0, 256);
  for (const [at, col] of [
    [0.0, '#fbfdfe'], [0.22, '#d6dce2'], [0.38, '#959da6'],
    [0.46, '#f4f7fa'], [0.51, '#636a72'], [0.56, '#ccd2d6'],
    [0.78, '#b6bdc2'], [1.0, '#969da2'],
  ]) sky.addColorStop(at, col);
  tg.fillStyle = sky; tg.fillRect(0, 0, 512, 256);
  tg.filter = 'blur(3px)';
  for (const [x, y, w, h, col] of [
    [22, 14, 140, 74, '#ffffff'], [200, 12, 130, 78, '#ffffff'], [360, 20, 124, 70, '#fafcff'],
    [0, 108, 512, 14, '#ffffff'],
    [156, 88, 22, 68, '#2f353d'], [334, 84, 24, 72, '#373e47'], [476, 90, 22, 62, '#3e454e'],
    [40, 152, 146, 26, '#ecf0f3'], [282, 148, 152, 30, '#ecf0f3'],
  ]) { tg.fillStyle = col; tg.fillRect(x, y, w, h); }
  const env = new THREE.CanvasTexture(tc);
  env.colorSpace = THREE.SRGBColorSpace;
  env.mapping = THREE.EquirectangularReflectionMapping;
  env.wrapS = THREE.RepeatWrapping; env.wrapT = THREE.ClampToEdgeWrapping;

  const metal = (color, rough, intensity = 0.9) => new THREE.MeshPhysicalMaterial({
    color, roughness: rough, metalness: 0.96, envMap: env, envMapIntensity: intensity,
  });
  shared = {
    env,
    steel: metal('#cdcbc4', 0.36, 0.78),
    tin: metal('#d4d8dc', 0.32, 0.8),
    solder: metal('#d4d9dc', 0.32, 0.78),
    gold: metal('#dbb456', 0.24, 0.94),
    brass: metal('#cca04c', 0.32, 0.88),
    black: new THREE.MeshPhysicalMaterial({ color: '#171a1d', roughness: 0.45, clearcoat: 0.2, clearcoatRoughness: 0.38, envMap: env, envMapIntensity: 0.45 }),
    housing: new THREE.MeshPhysicalMaterial({ color: '#16181b', roughness: 0.5, clearcoat: 0.14, clearcoatRoughness: 0.42, envMap: env, envMapIntensity: 0.35 }),
    socketInner: mat('#08090a', 0.92),
    ceramic: new THREE.MeshPhysicalMaterial({ color: '#c48f48', roughness: 0.46, clearcoat: 0.22, clearcoatRoughness: 0.36 }),
    cream: new THREE.MeshPhysicalMaterial({ color: '#efede5', roughness: 0.34, clearcoat: 0.28, clearcoatRoughness: 0.3 }),
    whiteBtn: new THREE.MeshPhysicalMaterial({ color: '#e6e4dc', roughness: 0.38, clearcoat: 0.2 }),
    fuseGreen: mat('#2b6f47', 0.45),
    fr4: mat('#8e8a64', 0.78),
    pcbDark: new THREE.MeshPhysicalMaterial({ color: '#14171a', roughness: 0.46, clearcoat: 0.2, clearcoatRoughness: 0.38 }),
  };
  return shared;
}

const silkName = n => n.replace(/^GND\d$/, 'GND').replace(/^RESET2$/, 'RST').replace(/^RESET$/, 'RST').replace(/^AREF$/, 'REF').replace(/_\d$/, '').replace(/^RSV\d$/, 'RSV');

/// Official pin center coordinates [x, z] for each board (USB-top on AVR, antenna-top on ESP8266).
function pinLayout(kind, catalog) {
  const { d, span } = SPEC[kind], leftN = catalog.leftCount;
  const all = [];
  if (kind === 'uno') {
    // Official Uno R3 origin in inches: x_h from USB edge (board length 2.70"), center at 1.35".
    // Power header (8 pins): NC=1.20" .. VIN=1.90"; 200 mil gap; Analog header (6 pins): A0=2.10" .. A5=2.60".
    // Digital High (10 pins): SCL=0.84" .. D8=1.74"; 160 mil (4.064 mm) gap; Digital Low (8 pins): D7=1.90" .. D0=2.60".
    const zIn = inch => (inch - 1.35) * 25.4;
    const leftZ = [
      zIn(1.20), zIn(1.30), zIn(1.40), zIn(1.50), zIn(1.60), zIn(1.70), zIn(1.80), zIn(1.90),
      zIn(2.10), zIn(2.20), zIn(2.30), zIn(2.40), zIn(2.50), zIn(2.60),
    ];
    const rightZ = [
      zIn(0.84), zIn(0.94), zIn(1.04), zIn(1.14), zIn(1.24), zIn(1.34), zIn(1.44), zIn(1.54), zIn(1.64), zIn(1.74),
      zIn(1.90), zIn(2.00), zIn(2.10), zIn(2.20), zIn(2.30), zIn(2.40), zIn(2.50), zIn(2.60),
    ];
    catalog.pins.forEach((name, i) => {
      const left = i < leftN;
      const j = left ? i : i - leftN;
      const x = (left ? -1 : 1) * span / 2;
      const z = left ? leftZ[j] : rightZ[j];
      all.push({ name, x, z, left, j });
    });
  } else {
    // Breadboard-compatible boards: uniform 2.54 mm pitch along Z.
    const zOff = kind === 'd1mini' ? -0.5 : 0;
    catalog.pins.forEach((name, i) => {
      const left = i < leftN;
      const j = left ? i : i - leftN;
      const n = left ? leftN : catalog.pins.length - leftN;
      const x = (left ? -1 : 1) * span / 2;
      const z = (j - (n - 1) / 2) * PITCH + zOff;
      all.push({ name, x, z, left, j });
    });
  }
  void d;
  return all;
}

/// Classic Arduino Uno R3 silhouette (USB/barrel edge flat at -Z, notched nose at +Z).
function unoOutline(w, d) {
  const hw = w / 2, hd = d / 2;
  const s = new THREE.Shape();
  // Shape coordinates are (x, -z).
  s.moveTo(-hw + 0.8, hd);
  s.lineTo(hw - 0.8, hd);
  s.absarc(hw - 0.8, hd - 0.8, 0.8, Math.PI / 2, 0, true);
  // Digital (+X) edge supports full D0 socket footprint, with subtle chamfered corner nose at +Z.
  s.lineTo(hw, -hd + 1.5);
  s.lineTo(hw - 1.5, -hd);
  // Routed shoulders beside the two header banks.
  s.lineTo(hw-5.8,-hd); s.lineTo(hw-7.4,-hd+1.6);
  s.lineTo(14.8,-hd+1.6); s.lineTo(13.2,-hd);
  s.lineTo(-10.7,-hd); s.lineTo(-12.35,-hd+1.65);
  s.lineTo(-14.9,-hd+1.65); s.lineTo(-16.55,-hd);
  s.lineTo(-hw + 1.8, -hd);
  s.lineTo(-hw, -hd + 1.8);
  s.lineTo(-hw, hd - 0.8);
  s.absarc(-hw + 0.8, hd - 0.8, 0.8, Math.PI, Math.PI / 2, true);
  return s;
}

/// LOLIN/Wemos D1 mini silhouette: rounded top (-Z), subtle lower corner shoulders flanking Micro-USB (+Z).
function d1Outline(w, d) {
  const hw = w / 2, hd = d / 2, r = 0.8;
  const s = new THREE.Shape();
  // Shape coords are (x, -z): +hd is -Z (antenna), -hd is +Z (USB).
  s.moveTo(-hw + r, hd);
  s.lineTo(hw - r, hd);
  s.absarc(hw - r, hd - r, r, Math.PI / 2, 0, true);
  s.lineTo(hw, -hd + 5.2);
  s.lineTo(hw - 1.8, -hd + 3.4);
  s.lineTo(hw - 1.8, -hd + 0.8);
  s.absarc(hw - 2.6, -hd + 0.8, 0.8, 0, -Math.PI / 2, true);
  s.lineTo(-hw + 2.6, -hd);
  s.absarc(-hw + 2.6, -hd + 0.8, 0.8, -Math.PI / 2, -Math.PI, true);
  s.lineTo(-hw + 1.8, -hd + 3.4);
  s.lineTo(-hw, -hd + 5.2);
  s.lineTo(-hw, hd - r);
  s.absarc(-hw + r, hd - r, r, Math.PI, Math.PI / 2, true);
  return s;
}

const solderCone = (x, y, z, S, r = 0.88, h = 0.85, flip = false) => {
  const o = lathe([[r, 0], [r * 0.72, h * 0.24], [r * 0.48, h * 0.62], [r * 0.38, h], [0, h]], S.solder, x, y, z, 10);
  if (flip) o.rotation.x = Math.PI;
  return o;
};

/// Build a two-sided PCB with top & bottom canvas textures, FR4 edges, and plated mounting-hole barrels.
function buildPcb({ w, d, shape, holes, pads, topDraw, botDraw, scale, base, S, color, botColor }) {
  const g = new THREE.Group();
  const s = shape.clone();
  for (const [hx, hz, hr] of holes) drill(s, hx, hz, hr);
  for (const [px, pz, pr] of pads) drill(s, px, pz, pr);

  const geo = new THREE.ExtrudeGeometry(s, { depth: PCB_T, bevelEnabled: false, curveSegments: 14 });
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position, uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / w + 0.5, -pos.getZ(i) / d + 0.5);

  const topTex = print(w, d, scale, c => {
    c.fillStyle = color; c.fillRect(0, 0, w, d);
    c.translate(w / 2, d / 2);
    topDraw(c);
    for (const [px, pz, , ring] of pads) {
      c.fillStyle = '#d6cda2';
      c.beginPath(); c.arc(px, pz, ring || 0.86, 0, 7); c.fill();
    }
    for (const [hx, hz, hr] of holes) {
      c.fillStyle = '#cfd4d8';
      c.beginPath(); c.arc(hx, hz, hr + 0.58, 0, 7); c.fill();
    }
  });
  const topMat = new THREE.MeshPhysicalMaterial({
    color: '#ffffff', roughness: 0.4, clearcoat: 0.35, clearcoatRoughness: 0.32,
    map: topTex, envMap: S.env, envMapIntensity: 0.25,
  });
  g.add(mesh(geo, [topMat, S.fr4], 0, base, 0));

  // Underside silkscreen & solder mask face (mirror Y + reverse winding so outline matches top ExtrudeGeometry).
  const uPts = shape.getPoints(14).reverse().map(p => new THREE.Vector2(p.x, -p.y));
  const uShape = new THREE.Shape(uPts);
  for (const [hx, hz, hr] of holes) drill(uShape, hx, -hz, hr - 0.05);
  for (const [px, pz, pr] of pads) drill(uShape, px, -pz, pr);
  const uGeo = new THREE.ShapeGeometry(uShape, 14);
  const up = uGeo.attributes.position, uuv = uGeo.attributes.uv;
  for (let i = 0; i < up.count; i++) uuv.setXY(i, up.getX(i) / w + 0.5, 0.5 - up.getY(i) / d);
  const botTex = print(w, d, Math.round(scale * 0.75), c => {
    c.fillStyle = botColor; c.fillRect(0, 0, w, d);
    c.translate(w / 2, d / 2);
    // Flip horizontal text coordinates so underside text reads naturally when flipped over.
    c.save(); c.scale(-1, 1);
    botDraw(c);
    c.restore();
    for (const [px, pz, , ring] of pads) {
      c.fillStyle = '#d3d7da';
      c.beginPath(); c.arc(px, pz, ring || 0.88, 0, 7); c.fill();
    }
    for (const [hx, hz, hr] of holes) {
      c.fillStyle = '#cfd4d8';
      c.beginPath(); c.arc(hx, hz, hr + 0.58, 0, 7); c.fill();
    }
  });
  const botMat = new THREE.MeshPhysicalMaterial({
    color: '#ffffff', roughness: 0.42, clearcoat: 0.25, clearcoatRoughness: 0.35,
    map: botTex, envMap: S.env, envMapIntensity: 0.35,
  });
  g.add(turn(mesh(uGeo, botMat, 0, base - 0.012, 0), Math.PI / 2));

  // Tinned barrel linings for mounting holes.
  for (const [hx, hz, hr] of holes) {
    const rIn = Math.max(0.25, hr - 0.05);
    const barrel = lathe([[rIn, PCB_T + 0.01], [rIn, -0.008]], S.solder, hx, base - 0.004, hz, 24);
    barrel.castShadow = false;
    g.add(barrel);
    const rim = mesh(new THREE.RingGeometry(rIn, hr + 0.14, 24), S.solder, hx, base + PCB_T + 0.006, hz);
    rim.rotation.x = -Math.PI / 2; rim.castShadow = false;
    g.add(rim);
  }
  return g;
}

/// Beveled black pin header strip with gold square pins and 4-sided tapered tips.
function goldHeader(zList, x, yStrip, { up, down, strip = 2.5 }, S) {
  const g = new THREE.Group();
  for (const pz of zList) {
    g.add(slab([[-1.27, -0.75], [-0.75, -1.27], [0.75, -1.27], [1.27, -0.75], [1.27, 0.75], [0.75, 1.27], [-0.75, 1.27], [-1.27, 0.75]], strip, S.black, x, yStrip, pz));
    g.add(box(0.64, up + down - 0.4, 0.64, S.gold, x, yStrip + (up - down) / 2, pz));
    for (const [ty, flip] of [[yStrip + up, 1], [yStrip - down, -1]]) {
      const tip = cyl(0.45, 0.5, S.gold, x, ty, pz, 0.18, 4);
      tip.rotation.set(flip < 0 ? Math.PI : 0, Math.PI / 4, 0);
      g.add(tip);
    }
  }
  return g;
}

/// Compact female pin header bank with recessed dark sockets and brass inner rims.
function femaleBank(zList, x, y, S, h = 8.5) {
  const g = new THREE.Group();
  const zMin = Math.min(...zList) - 1.27, zMax = Math.max(...zList) + 1.27;
  g.add(rbox(2.5, h, zMax - zMin, 0.16, S.housing, x, y + h / 2, (zMin + zMax) / 2, 1));
  for (const pz of zList) {
    g.add(box(1.16, 0.12, 1.16, S.socketInner, x, y + h + 0.01, pz));
    g.add(cyl(0.72, 0.06, S.brass, x, y + h - 0.01, pz, 0.72, 10));
    g.add(box(0.95, 0.12, 0.95, S.socketInner, x, y + h + 0.015, pz));
  }
  return g;
}

/// 2x3 male ICSP header block.
export function icspHeader(x, y, z, S, alongX = true) {
  const g = new THREE.Group();
  const w = alongX ? 7.62 : 5.08, d = alongX ? 5.08 : 7.62;
  g.add(rbox(w, 2.5, d, 0.15, S.black, x, y + 1.25, z, 1));
  for (let a = -1; a <= 1; a++) for (let b = -0.5; b <= 0.5; b++) {
    const px = x + (alongX ? a : b) * PITCH;
    const pz = z + (alongX ? b : a) * PITCH;
    g.add(box(0.64, 6.2, 0.64, S.gold, px, y + 5.1, pz));
    g.add(solderCone(px,y-PCB_T,pz,S,.83,.49,true),box(.58,2.15,.58,S.tin,px,y-1.075,pz));
    const tip = cyl(0.45, 0.45, S.gold, px, y + 8.3, pz, 0.18, 4);
    tip.rotation.y = Math.PI / 4;
    g.add(tip);
  }
  return g;
}

/// Lightweight 0603 SMD resistor or ceramic capacitor with soldered end caps.
export function chip0603(x, y, z, a, kind, S, scale = 1) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a; g.scale.setScalar(scale);
  const h = kind === 'r' ? 0.45 : 0.75;
  g.add(box(0.96, h, 0.78, kind === 'r' ? S.black : S.ceramic, 0, h / 2, 0));
  for (const s of [-1, 1]) {
    g.add(box(0.32, h + 0.02, 0.8, S.steel, s * 0.64, h / 2, 0));
    g.add(box(0.4, 0.2, 0.86, S.solder, s * 0.88, 0.1, 0));
  }
  return g;
}

/// 0603 SMD LED with cream substrate and separate live emitter die (zero PointLights).
function smdLed(x, y, z, a, dieMat, S, scale = 1) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a; g.scale.setScalar(scale);
  g.add(box(1.0, 0.4, 0.8, S.cream, 0, 0.2, 0));
  for (const s of [-1, 1]) g.add(box(0.3, 0.42, 0.82, S.solder, s * 0.64, 0.21, 0));
  g.add(live(rbox(.88,.51,.74,.15,dieMat,0,.6,0,2)),box(.12,.03,.6,S.fuseGreen,-.5,.42,0));
  return g;
}

/// Only the plunger moves. A slightly larger hit area works at normal bench zoom.
export function tactSwitch(x, y, z, S, capMat, scale, controls, name) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.scale.setScalar(scale);
  g.add(box(4.2, 1.35, 3.2, S.black, 0, 0.68, 0));
  const plate = roundRect(4.3, 3.3, 0.18); drill(plate, 0, 0, 1.12);
  g.add(slab(plate, 0.32, S.steel, 0, 1.3, 0, 0.04, 10));
  for (const sx of [-1, 1]) for (const sz of [-1.05, 1.05]) {
    g.add(box(0.7, 0.26, 0.6, S.steel, sx * 2.25, 0.26, sz));
    g.add(box(0.62, 0.2, 0.74, S.solder, sx * 2.54, 0.1, sz));
  }
  const cap = lathe([[1.02, 1.25], [1.02, 2.2], [0.9, 2.42], [0.55, 2.48], [0, 2.48]], capMat, 0, 0, 0, 16);
  g.add(cap);
  if (controls) {
    live(cap);
    const hit = new THREE.Mesh(new THREE.BoxGeometry(5.4, 3.2, 4.6));
    hit.position.y = 1.9;
    hit.visible = false;
    cap.add(hit);
    const label = name === 'FLASH' ? 'FLASH pulls GPIO0 (D3) low' : name + ' stops the board until released';
    controls.push({kind:'push', name, mesh:hit, label, show(down) { cap.position.y = down ? -0.25 : 0; }});
  }
  return g;
}

/// Flat-lying etched/printed decal using kit.js `label`, kept thin to avoid z-fighting.
const decal = (w, d, x, y, z, text, size, color = '#3c4246', sub = '', rot = 0) => {
  const o = label(w, d, x, y, z, 28, c => {
    if (sub) {
      ink(c, text, w / 2, d * 0.36, size, { color, weight: 700 });
      ink(c, sub, w / 2, d * 0.68, size * 0.56, { color, weight: 500 });
    } else {
      ink(c, text, w / 2, d / 2, size, { color, weight: 600 });
    }
  }, { transparent: true, depthWrite: false });
  o.rotation.set(-Math.PI / 2, 0, rot);
  return o;
};

/// Procedural ESP-12E/F Wi-Fi module: black PCB, rounded RF shield, raised meander antenna, castellated pads.
function esp12Module(y, zCenter, S, modelName, blueLedMat) {
  const g = new THREE.Group(); g.position.set(0, y, zCenter);
  // Module carrier PCB: 16.0 x 24.0 x 0.8 mm.
  g.add(slab(roundRect(16,24,.36),.8,S.pcbDark,0,0,0,.06,5));
  // Seat the shield in a thin perimeter lip. Pressed catches crimp the sidewalls.
  const rim=roundRect(12.63,15.85,.64);
  rim.holes.push(new THREE.Path(roundRect(12.19,15.4,.45).getPoints(5).reverse()));
  g.add(slab(rim,.36,S.tin,0,1,3,.046,6));
  for (const s of [-1,1]) {
    for(const z of [-3,1.1,5.2,9.2]) g.add(rbox(.33,1.03,.83,.13,S.tin,s*6.13,1.8,z,1));
    for(const z of [-3.52,9.56]) g.add(cyl(.31,.045,S.tin,s*5.48,3.071,z,.21,16));
  }
  g.add(decal(9.1,1.42,0,3.1,6.94,'2.4 GHz   802.11 b/g/n',.78,'#51565b'));
  // Lower crimped seam lip & stamped RF shield can (12.6 x 15.6 mm, shifted toward +Z away from antenna).
  g.add(slab(roundRect(12.6, 15.8, 0.6), 0.24, S.steel, 0, 0.8, 3.0, 0.04, 6));
  g.add(slab(roundRect(12.3, 15.5, 0.55), 2.05, S.steel, 0, 1.02, 3.0, 0.14, 8));
  g.add(cyl(0.32, 0.05, S.black, -4.6, 3.08, 9.2, 0.3, 10));
  g.add(decal(11.0, 6.2, 0, 3.095, 2.2, modelName, 1.85, '#3b4146', 'ESP8266 · Wi-Fi'));

  // Raised 3D gold meander antenna in relief at -Z.
  const h = 0.07, tw = 0.42, antY = 0.8 + h / 2;
  const bar = (x0, z0, x1, z1) => g.add(box(Math.abs(x1 - x0) + tw, h, Math.abs(z1 - z0) + tw, S.gold, (x0 + x1) / 2, antY, (z0 + z1) / 2));
  bar(-6.4, -5.2, -6.4, -10.8);
  bar(-6.4, -10.8, 6.0, -10.8);
  bar(-3.8, -5.2, -3.8, -10.8);
  for (const x of [-1.4, 1.2, 3.6, 6.0]) bar(x, -10.8, x, -7.2);
  bar(-1.4, -7.2, 1.2, -7.2);
  bar(3.6, -7.2, 6.0, -7.2);

  // Onboard blue status LED near antenna corner (GPIO2 / D4, active-low).
  if (blueLedMat) g.add(smdLed(5.2, 0.8, -5.6, 0, blueLedMat, S, 0.95));

  // Castellated gold pads + shiny silver solder fillets (8 left, 8 right, 6 bottom).
  for (let i = 0; i < 8; i++) for (const s of [-1, 1]) {
    const pz = -3.8 + i * 2.0;
    g.add(box(0.55, 0.82, 0.86, S.gold, s * 7.82, 0.41, pz));
    g.add(rbox(.94,.39,1.02,.18,S.solder,s*8.1,.19,pz,1),cyl(.34,.6,S.solder,s*8.02,.39,pz,.22,12));
  }
  for (let i = 0; i < 6; i++) {
    const px = (i - 2.5) * 2.0;
    g.add(box(0.86, 0.82, 0.55, S.gold, px, 0.41, 11.82));
    g.add(rbox(1.04,.42,.82,.18,S.solder,px,.21,12.1,1),cyl(.35,.59,S.solder,px,.38,12,.24,12));
  }
  return g;
}

// Folded sheet receptacles. Cut the shell all the way through to the insulator,
// leaving real clearance above and below the contact tongue.
export function usbShell(x,y,z,S,mini) {
  const g=new THREE.Group();g.position.set(x,y,z);
  const w=mini?7.66:12, h=mini?4.1:11.2, d=mini?9.35:16.35, a=w/2;
  const outline = mini
    ? [[-3.38,.41],[3.38,.41],[3.38,1.38],[2.86,2],[2.86,3.62],[-2.86,3.62],[-2.86,2],[-3.38,1.38]]
    : [[-4.63,1.14],[4.63,1.14],[4.63,8.05],[2.54,10.08],[-2.54,10.08],[-4.63,8.05]];
  for(const lip of [false,true]){
    const s=roundRect(w+(lip?.46:0),h+(lip?.23:0),mini?.35:.62);
    s.holes.push(new THREE.Path(outline.map(([u,v])=>new THREE.Vector2(u,v-h/2)).reverse()));
    g.add(slab(s,lip?.4:d-.35,S.steel,0,h/2,lip?-d/2:-d/2+.35,.075,6).rotateX(Math.PI/2));
  }
  g.add(rbox(w-.45,h-.63,1,.26,S.socketInner,0,h/2,d/2-.52,2),
    rbox(mini?4.62:5.8,mini?.89:3.52,d-1.95,.2,mini?S.black:S.cream,0,h/2,.64,2));
  for(const side of mini?[-1]:[-1,1])for(let i=0;i<(mini?5:2);i++){
    const u=mini?(i-2)*.8:(i-.5)*2.56;
    g.add(rbox(mini?.36:.81,.22,d-2.52,.09,S.gold,u,h/2+side*(mini?.47:1.78),.86,1));
    if(mini)g.add(rbox(.44,.28,1.12,.1,S.solder,u,.16,d/2+.33,1));
  }
  for(const s of [-1,1]){
    g.add(rbox(w*.18,.09,d*.38,.04,S.socketInner,s*a*.49,h,-.64,1),
      rbox(w*.15,.12,d*.32,.05,S.tin,s*a*.49,h+.04,-.54,1),
      box(.14,h*.42,d*.4,S.black,s*a,h*.51,.5),box(.18,h*.35,d*.36,S.steel,s*a,h*.52,.66));
    for(const t of [-1,1])g.add(rbox(.66,1.67,1.5,.12,S.tin,s*a,1,t*d*.28,1),
      rbox(1.22,.34,1.86,.12,S.solder,s*(a+.18),.17,t*d*.28,1));
  }
  g.add(box(.093,.052,d-.8,S.housing,0,h,-.01));
  return g;
}

export function dcJack(x,y,z,S) {
  const g=new THREE.Group();g.position.set(x,y,z);
  const s=roundRect(9,11,.78);
  drill(s,0,-.1,3.2);
  g.add(slab(s,2.75,S.black,0,5.5,-7.2,.24).rotateX(Math.PI/2),
    lathe([[3.3,0],[4.3,0],[4.37,10.2],[4.18,10.44],[3.16,10.44],[3.16,0]],S.black,0,5.6,-4.89).rotateX(Math.PI/2),
    rbox(8.94,3.85,12,.3,S.housing,0,2,-.1,2),rbox(8.9,10.42,1.81,.33,S.black,0,5.25,6.25,2),
    lathe([[.99,0],[.99,10.6],[.89,11],[.6,11.26],[0,11.36]],S.brass,0,5.6,5.9).rotateX(-Math.PI/2),
    box(2.52,.32,8.47,S.tin,0,2.69,-.42));
  for(const side of [-1,1])g.add(rbox(.52,2.35,3.56,.21,S.steel,side*4.34,2.46,2.7,2));
  return g;
}

/// Cylindrical SMD electrolytic capacitor with black polarity crescent.
export function elecCap(x, y, z, S) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  g.add(box(6.6, 0.8, 6.6, S.black, 0, 0.4, 0));
  g.add(lathe([[0,.72],[2.96,.72],[3.15,.91],[3.15,1.51],[2.99,1.69],[3.15,1.88],[3.15,5.48],[3.02,5.73],[2.71,5.83],[0,5.83]],S.tin,0,0,0,40));
  g.add(decal(3.55,2.4,.85,5.92,0,'47',1.03,'#333536','25V'));
  g.add(cyl(2.85, 0.08, S.tin, 0, 5.82, 0, 2.85, 22));
  g.add(box(1.38, 0.1, 3.93, S.black, -1.7, 5.83, 0));
  return g;
}

/// 28-pin DIP ATmega328P in a moulded socket (Uno R3), oriented along Z.
function dip28(x, y, z, S) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  // Socket base.
  g.add(rbox(9.6, 2.5, 35.55, 0.16, S.housing, 0, 1.25, 0, 1));
  // ATmega328P epoxy body perched in socket.
  g.add(rbox(6.5, 2.5, 34.8, 0.22, S.black, 0, 3.25, 0, 1));
  g.add(cyl(0.85, 0.12, S.socketInner, 0, 4.52, -15.8, 0.85, 12));
  g.add(decal(22.0, 5.2, 0, 4.54, 0, 'ATMEGA328P-PU', 1.45, '#b8bec2', 'DIP-28 · AVR', Math.PI / 2));
  // 28 tin gull-wing DIP legs entering socket.
  for (const s of [-1, 1]) for (let i = 0; i < 14; i++) {
    const lz = (i - 6.5) * PITCH;
    g.add(solderCone(s*3.81,-PCB_T,lz,S,.88,.51,true),box(.48,2.16,.42,S.tin,s*3.81,-1.08,lz),
      rbox(1.48,.24,1.31,.1,S.socketInner,s*3.81,2.51,lz,1));
    g.add(box(1.15, 1.6, 0.5, S.tin, s * 3.8, 2.25, lz));
    g.add(box(1.25, 0.5, 0.82, S.solder, s * 4.42, 0.25, lz));
  }
  return g;
}

/// Oval HC49S 16 MHz crystal resonator can.
export function crystalCan(x, y, z, S, scale = 1) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.scale.setScalar(scale);
  g.add(slab(roundRect(4.5, 10.6, 2.2), 3.3, S.steel, 0, 0, 0, 0.2, 12));
  g.add(decal(7.0, 3.0, 0, 3.32, 0, '16.000', 1.15, '#3b4146', '', Math.PI / 2));
  return g;
}

export function board(g, spec) {
  const S = materials();
  const kind = spec.kind, catalog = spec.catalog, cfg = SPEC[kind];
  const { w, d, color, botColor, trace, title } = cfg;
  const uno = kind === 'uno', nano = kind === 'nano', nodemcu = kind === 'nodemcu', d1 = kind === 'd1mini';
  const wifi = nodemcu || d1;
  const controls = spec.props?.firmware ? [] : undefined;
  // Standing on bench: base clears underside solder cones & SMD parts above y = 0.
  // Plugged into breadboard (pose.y > 0): base = 2.5 so black plastic header strip sits flush on BOARD_TOP.
  const down = !uno && (spec.pose.y || 0) > 0;
  const base = uno ? 0.6 : down ? 2.5 : 1.35;
  const y = base + PCB_T;
  const allPins = pinLayout(kind, catalog);
  const leftPins = allPins.filter(p => p.left);
  const rightPins = allPins.filter(p => !p.left);

  // Mounting holes and board outline shape.
  const shape = uno ? unoOutline(w, d) : d1 ? d1Outline(w, d) : roundRect(w, d, nodemcu ? 1.5 : 0.7);
  const mountHoles = uno
    ? [[-24.13, -20.32, 1.55], [24.13, -19.05, 1.55], [-19.05, 31.75, 1.55], [10.16, 31.75, 1.55]]
    : nano
      ? [[-7.62, -20.8, 0.75], [7.62, -20.8, 0.75], [-7.62, 20.8, 0.75], [7.62, 20.8, 0.75]]
      : nodemcu
        ? [[-10.4, -22.2, 1.2], [10.4, -22.2, 1.2], [-10.4, 22.2, 1.2], [10.4, 22.2, 1.2]]
        : [];
  const pads = allPins.map(p => [p.x, p.z, 0.5, uno ? 0.92 : 0.86]);

  const scale = uno ? 28 : nano ? 40 : 36;
  const pcbGroup = buildPcb({
    w, d, shape, holes: mountHoles, pads, scale, base, S, color, botColor,
    topDraw(c) {
      // Subtle copper traces beneath solder mask.
      const lines = [];
      if (uno) {
        for (const p of leftPins.slice(0, 8)) lines.push(route([p.x, p.z], [-11, p.z * 0.65 - 2], 0.45));
        for (const p of leftPins.slice(8)) lines.push(route([p.x, p.z], [-8.5, p.z - 8], 0.4));
        for (const p of rightPins) lines.push(route([p.x, p.z], [6.5, p.z - 3], 0.45));
        tracks(c, trace, 0.34, lines);
        const r = RNG(17);
        for (let i = 0; i < 36; i++) {
          const vx = -18 + r() * 36, vz = -22 + r() * 50;
          c.fillStyle = '#075863'; c.beginPath(); c.arc(vx, vz, 0.32, 0, 7); c.fill();
          c.fillStyle = '#062c32'; c.beginPath(); c.arc(vx, vz, 0.14, 0, 7); c.fill();
        }
        ink(c, 'RESET', 23.4, -24.15, 0.92, { color:'#f3f7f5', weight:700 });
        // Group brackets and pin labels cleanly inside female headers.
        c.strokeStyle = '#edf3f1'; c.lineWidth = 0.2;
        c.strokeRect(-22.4, -5.2, 0.01, 20.5);
        c.strokeRect(-22.4, 17.7, 0.01, 15.4);
        ink(c, 'POWER', -14.8, 5.1, 1.35, { color: '#dce8e6', turn: -Math.PI / 2 });
        ink(c, 'ANALOG IN', -14.8, 25.4, 1.35, { color: '#dce8e6', turn: -Math.PI / 2 });
        ink(c, 'DIGITAL (PWM~)', 14.3, 9.4, 1.35, { color: '#dce8e6', turn: Math.PI / 2 });
        for (const p of allPins) {
          const text = silkName(p.name);
          const lx = p.left ? -22.55 : 22.0;
          const size = p.name === 'A5' ? 1.16 : 1.48;
          ink(c, text, lx, p.z, size, { align: p.left ? 'left' : 'right', weight: 700, color: '#f3f7f5' });
        }
        // Title and chip label in open space right of DIP-28 socket.
        ink(c, title, 9.6, 8.8, 3.5, { weight: 700, color: '#f5f8f7', turn: Math.PI / 2 });
        c.save(); c.translate(4.8, 9.2); c.rotate(Math.PI / 2);
        c.fillStyle = '#f2f6f5'; c.fillRect(-10.2, -1.3, 20.4, 2.6);
        ink(c, 'ATmega328P', 0, 0, 1.24, { weight: 700, color: '#006875' });
        c.restore();
        // LED legend placed to the RIGHT of the LEDs (clear of DIP-28 socket).
        for (const [lx, lz, tx] of [[5.4, -6.2, 'ON'], [5.4, -9.8, 'L'], [5.4, -13.0, 'TX'], [7.5, -16.9, 'RX']]) {
          ink(c, tx, lx + 1.45, lz, 0.98, { align: 'left', color: '#eef3f2', weight: 600 });
        }
      } else if (nano) {
        for (const p of allPins) lines.push(route([p.x, p.z], [Math.sign(p.x) * 3.0, p.z * 0.4], 0.35));
        tracks(c, trace, 0.24, lines);
        // Pin labels tucked inside ±6.35 mm inner strip corridor.
        for (const p of allPins) {
          const text = p.name === 'D0' ? 'RX0' : p.name === 'D1' ? 'TX1' : silkName(p.name);
          ink(c, text, p.left ? -6.05 : 6.05, p.z, 0.92, { align: p.left ? 'left' : 'right', weight: 700, color: '#f2f6f8' });
        }
        ink(c, 'NANO', 0, -13.7, 1.55, { weight: 700, color: '#f4f7f9' });
        c.fillStyle = '#f2f6f8';
        c.fillRect(-3.4, 11.9, 6.8, 2.7);
        ink(c, 'ATmega328P', 0, 12.75, 0.82, { weight: 700, color: '#0c4e86' });
        ink(c, '16 MHz', 0, 13.95, 0.78, { weight: 700, color: '#0c4e86' });
        for (const [i, t] of ['TX', 'RX', 'P', 'L'].entries()) {
          ink(c, t, -2.55 + i * 1.7, -10.2, 0.72, { color: '#e4eef7', weight: 600 });
        }
      } else if (nodemcu) {
        for (const p of allPins) if (p.z > (d1 ? -9 : -16)) lines.push(route([p.x, p.z], [Math.sign(p.x) * 8.2, p.z * 0.8], 0.3));
        tracks(c, trace, 0.26, lines);
        const r = RNG(41);
        for (let i = 0; i < 24; i++) {
          const vx = -8.5 + r() * 17, vz = 3 + r() * 16;
          c.fillStyle = '#2d353b'; c.beginPath(); c.arc(vx, vz, 0.22, 0, 7); c.fill();
          c.fillStyle = '#090b0c'; c.beginPath(); c.arc(vx, vz, 0.1, 0, 7); c.fill();
        }
        // Sideways silkscreen inside ±9.15 mm corridor between headers and ESP-12E.
        for (const p of allPins) {
          ink(c, silkName(p.name), p.left ? -9.15 : 9.15, p.z, 1.04, { weight: 700, color: '#f3f5f2', turn: -Math.PI / 2 });
        }
        ink(c, 'RST', -6.8, 23.6, 0.82, { color: '#f2f4f0', weight: 700 });
        ink(c, 'FLASH', 6.8, 23.6, 0.82, { color: '#f2f4f0', weight: 700 });
        ink(c, 'NodeMCU v2', 0, 2.7, 1.25, { color: '#e6eaec', weight: 700 });
        ink(c, 'ESP8266 · 80 MHz', 0, 4.3, 0.78, { color: '#b7c4cc', weight: 600 });
      } else {
        // D1 mini top silkscreen.
        for (const p of allPins) if (p.z > (d1 ? -9 : -16)) lines.push(route([p.x, p.z], [Math.sign(p.x) * 8.2, p.z * 0.7], 0.3));
        tracks(c, trace, 0.26, lines);
        for (const p of allPins) {
          const text = p.name === 'GND' ? 'G' : silkName(p.name);
          ink(c, text, p.left ? -9.15 : 9.15, p.z, 1.06, { weight: 700, color: '#f3f6f9', turn: -Math.PI / 2 });
        }
        ink(c, 'D1 mini', 0, 8.7, 1.55, { color: '#f4f8fb', weight: 700 });
        ink(c, 'ESP8266 · 80 MHz', 0, 10.15, 0.76, { color: '#d7e7f5', weight: 600 });
        ink(c, 'RST', -8.0, 12.6, 0.72, { color: '#f0f5fa', weight: 600 });
      }
    },
    botDraw(c) {
      const pads = allPins.filter(p => !wifi || p.z > (d1 ? -9 : -16)).map(p => [-p.x,p.z]);
      fan(c,pads,uno?3.6:0,uno?9:3,trace,.47);
      if (uno) {
        const routes=[];
        for (let i=0;i<14;i++) for(const side of [-1,1]){
          const z=9.5+(i-6.5)*PITCH;
          routes.push(route([3.6+side*3.81,z],[side*24.13,z+side*4.92],.25+i*.031));
        }
        tracks(c,trace,.21,routes);
        tracks(c,trace,.78,[route([17,-28],[16,-12]),route([16,-12],[24.13,4]),route([-14,-26],[0,-13])]);
      }
      const r = RNG(uno ? 7 : nano ? 13 : nodemcu ? 29 : 53);
      for (let i = 0; i < 20; i++) {
        const vx = -w * 0.32 + r() * w * 0.64, vz = -d * 0.34 + r() * d * 0.68;
        if (wifi && vz < (d1 ? -9 : -16)) continue;
        c.fillStyle = trace; c.beginPath(); c.arc(vx, vz, 0.26, 0, 7); c.fill();
        c.fillStyle = '#090b0c'; c.beginPath(); c.arc(vx, vz, 0.11, 0, 7); c.fill();
      }
      if (uno) {
        ink(c, 'UNO R3', -11.25, 7.0, 2.94, { color: '#edf1f2', weight: 700 });
        ink(c, 'AVR · 16 MHz', -11.25, 10.45, 1.45, { color: '#d6e2e6', weight: 600 });
      } else if (nano) {
        ink(c, 'NANO · ATmega328P', 0, 0.9, 0.96, { color: '#edf1f2', weight: 700 });
        ink(c, 'AVR · 16 MHz', 0, 2.4, 0.78, { color: '#d6e2e6', weight: 600 });
      } else if (nodemcu) {
        ink(c, 'NodeMCU v2', 0, -3.2, 1.5, { color: '#edf1f2', weight: 700 });
        ink(c, 'ESP8266', 0, -0.8, 1.15, { color: '#d6e2e6', weight: 700 });
        ink(c, 'LX106 · 80 MHz', 0, 1.2, 0.9, { color: '#b7c4cc', weight: 600 });
      } else {
        ink(c, 'D1 mini · ESP8266', 0, -11.4, 1.18, { color: '#edf1f2', weight: 700 });
        ink(c, 'LX106 · 80 MHz', 0, -9.4, 0.85, { color: '#d6e2e6', weight: 600 });
      }
      if (!uno) {
        const labels = nano ? 0.9 : 1.0;
        for (const p of allPins) {
          ink(c, p.name === 'GND' && d1 ? 'G' : silkName(p.name), -p.x * 0.72, p.z, labels, { align: p.left ? 'right' : 'left', color: '#e4ecef', weight: 600 });
        }
      }
    },
  });
  g.add(pcbGroup);
  if(uno || nano){
    const tail=uno?.55:1.15;
    for(const {x,z} of allPins)g.add(box(.54,tail,.52,S.tin,x,base-tail/2,z));
  }

  // Headers, solder cones and interactive pin descriptors.
  const pins = [];
  if (uno) {
    // 4 official female header banks (Power 8, Analog 6, Digital High 10, Digital Low 8).
    g.add(femaleBank(leftPins.slice(0, 8).map(p => p.z), leftPins[0].x, y, S));
    g.add(femaleBank(leftPins.slice(8).map(p => p.z), leftPins[8].x, y, S));
    g.add(femaleBank(rightPins.slice(0, 10).map(p => p.z), rightPins[0].x, y, S));
    g.add(femaleBank(rightPins.slice(10).map(p => p.z), rightPins[10].x, y, S));
    for (const p of allPins) {
      g.add(solderCone(p.x, base - 0.01, p.z, S, 0.84, 0.54, true));
      pins.push({ name: p.name, label: p.name, at: [p.x, y + 8.5, p.z], fit: 'socket', probe: 3.5 });
    }
  } else {
    const leftZ = leftPins.map(p => p.z), rightZ = rightPins.map(p => p.z);
    if (down) {
      g.add(goldHeader(leftZ, leftPins[0].x, 0, { up: 4.5, down: 5.5 }, S));
      g.add(goldHeader(rightZ, rightPins[0].x, 0, { up: 4.5, down: 5.5 }, S));
    } else {
      g.add(goldHeader(leftZ, leftPins[0].x, y, { up: 8.6, down: 2.6 }, S));
      g.add(goldHeader(rightZ, rightPins[0].x, y, { up: 8.6, down: 2.6 }, S));
    }
    for (const p of allPins) {
      g.add(down ? solderCone(p.x, y, p.z, S, 0.88, 0.85) : solderCone(p.x, base - 0.01, p.z, S, 0.88, 0.85, true));
      pins.push({
        name: p.name,
        label: p.name,
        at: down ? [p.x, y + 0.85, p.z] : [p.x, y + 2.55, p.z],
        fit: down ? 'joint' : 'male',
        probe: down ? 1.2 : 5,
      });
    }
  }

  // Board-specific live status LEDs (driven from simulated pin voltages only; zero PointLights).
  const pwrLedMat = new THREE.MeshPhysicalMaterial({ color: '#e4f0e4', roughness: 0.28, emissive: '#22e056', emissiveIntensity: 0 });
  const usrLedMat = new THREE.MeshPhysicalMaterial({ color: uno || nano ? '#f4ebd4' : '#dce8fa', roughness: 0.28, emissive: uno || nano ? '#ffaa1a' : '#2f7bff', emissiveIntensity: 0 });
  const txRxMat = new THREE.MeshPhysicalMaterial({ color: '#ece3cd', roughness: 0.3, emissive: '#ffaa1a', emissiveIntensity: 0 });

  // Board-specific 3D hardware assemblies.
  if (uno) {
    // Classic Uno R3 upright: DC barrel jack top-LEFT, USB Type-B top-RIGHT.
    g.add(dcJack(-17.0, y, -28.6, S));
    g.add(usbShell(14.2, y, -29.8, S, false));
    g.add(dip28(-3.6, y, 9.5, S));
    g.add(icspHeader(0.0, y, 30.8, S, true));
    g.add(icspHeader(3.4, y, -19.2, S, false));
    g.add(tactSwitch(23.4, y, -27.2, S, S.whiteBtn, 1.15, controls, 'RESET'));
    g.add(real('qfn28', { '165,163,146': S.solder, '5,5,5': S.black, else: S.black }, 13.8, y, -14.2, Math.PI / 4));
    g.add(crystalCan(13.8, y, -7.28, S, 0.56));
    gull(g,-1.45,y,-12.64,4,3.9,4.9,1.27,['LMV','358']);
    g.add(smd.sot23(-7.2,y,-25,0,'T4'),smd.sot23(-6.55,y,-21.3,0,'662K'));
    for(const [x,z,r] of [[-17,-25,.98],[-17,-30,1.08],[-21,-26,1.14],[9.4,-31,1.15],[19,-31,1.15],
      [12.9,-24.5,.78],[15.5,-24.5,.78],[12.9,-27,.78],[15.5,-27,.78]]) g.add(solderCone(x,base,z,S,r,.57,true));
    for(const [x,z,type,angle=0] of [[-5.6,-15.87],[-9.8,-24,'102',Math.PI/2],
      [-1.8,-21.5,'102'],[-1.8,-19.24,'102'],[2.7,-28.14,'103'],[6,-28.14],[.25,-7.62],[3.22,-6.5,'102',Math.PI/2],
      [18.73,-15,'102',Math.PI/2],[18.73,-11.7,'102',Math.PI/2],[10,-7.75],[10,-5.65,'103'],[17.5,-6.28],
      [-10.2,-3.3,'103',Math.PI/2],[-10.2,.33,null,Math.PI/2],[-10.2,11.7],[-10.2,14.41,'103'],[-10.2,21],[2.36,21.5]]) g.add(chip0603(x,y,z,angle,type?'r':'c',S));
    g.add(slab(roundRect(3.7,1.52,.34),.87,S.ceramic,-10.4,y,6.4,.14,5),decal(3.4,1.3,-10.4,y+.89,6.4,'16.00',.65));
    g.add(smd.sot223(-13.5,y,-10.66,0,['1117','5.0']));
    g.add(elecCap(-18.2, y, -16.8, S));
    g.add(elecCap(-10.5, y, -16.8, S));
    g.add(real('sma', { '165,163,146': S.solder, '5,5,5': S.black, else: S.steel }, -19.85, y, -9.45, Math.PI/2));
    g.add(real('sot23', { '165,163,146': S.solder, else: S.black }, -6.2, y, -11.8, 0));
    g.add(box(5.0, 0.9, 3.2, S.fuseGreen, 5.2, y + 0.45, -24.5));
    g.add(box(0.8, 0.95, 3.3, S.gold, 2.7, y + 0.48, -24.5), box(0.8, 0.95, 3.3, S.gold, 7.7, y + 0.48, -24.5));
    // Status LEDs: ON (green), L/D13 (amber), TX, RX.
    g.add(smdLed(5.4, y, -6.2, 0, pwrLedMat, S, 1.25));
    g.add(smdLed(5.4, y, -9.8, 0, usrLedMat, S, 1.25));
    g.add(smdLed(5.4, y, -13.0, 0, txRxMat, S, 1.25));
    g.add(smdLed(7.5, y, -16.9, 0, txRxMat, S, 1.25));
    // Small decoupling passives.
    for (const [kx, kz, k] of [[-2.6, -17.2, 'c'], [1.1, -3.4, 'r'], [12.0, -3.5, 'c'], [15.4, -3.5, 'r'], [14.2, 22.8, 'c'], [14.2, 25.4, 'r']]) {
      g.add(chip0603(kx, y, kz, 0, k, S, 1.1));
    }
  } else if (nano) {
    g.add(usbShell(0, y, -19.8, S, true));
    gull(g,0,y,-1.5,8,7,7,.8,['MEGA328P','AU'],true,Math.PI/4);
    g.add(slab(roundRect(3.46,1.46,.33),.87,S.ceramic,0,y,5.58,.12,6),decal(3.13,1.2,0,y+.89,5.58,'16.00',.7));
    g.add(tactSwitch(0, y, 8.6, S, S.whiteBtn, 0.88, controls, 'RESET'));
    g.add(icspHeader(0, y, 18.8, S, true));
    // 4 tiny SMD LEDs: TX, RX, PWR (green), L/D13 (amber).
    g.add(smdLed(-2.55, y, -11.6, Math.PI / 2, txRxMat, S, 0.78));
    g.add(smdLed(-0.85, y, -11.6, Math.PI / 2, txRxMat, S, 0.78));
    g.add(smdLed(0.85, y, -11.6, Math.PI / 2, pwrLedMat, S, 0.78));
    g.add(smdLed(2.55, y, -11.6, Math.PI / 2, usrLedMat, S, 0.78));
    for (const [kx, kz, k] of [[-3.5, 4.85, 'c'], [3.5, 4.85, 'c'], [-3.5, -7.9, 'r'], [3.5, -7.9, 'r']]) {
      g.add(chip0603(kx, y, kz, 0, k, S, 0.85));
    }
    // Underside FT232RL-style SSOP, AMS1117-5.0, Schottky diode (low-profile so parts stay above y = 0).
    const bridge=gull(g,0,base,-6.5,14,5.3,9.8,.65,['FT232RL','SSOP']);
    bridge.rotation.x=Math.PI;bridge.scale.y=.83;
    const botReg = real('sot223', { '165,163,146': S.solder, else: S.black }, 0, base, 7.6, Math.PI / 2);
    botReg.rotation.x = Math.PI; botReg.scale.y = 0.6; g.add(botReg);
    const botD = real('sma', { '165,163,146': S.solder, '5,5,5': S.black, else: S.steel }, 0, base, -14.2, 0);
    botD.rotation.x = Math.PI; botD.scale.y = 0.5; g.add(botD);
  } else if (nodemcu) {
    passives(g,y,[[-7.1,3.7,'103',Math.PI/2],[6.7,3.91,'102',Math.PI/2],[-2.2,4.5],[3.7,4.6],[8.44,13,null,Math.PI/2],[8.44,10.24,'102',Math.PI/2]]);
    for(const side of [-1,1])for(let i=0;i<7;i++)g.add(box(.49,.13,.29,S.solder,4.6+side*2.56,y+.07,13+(i-3)*.5));
    g.add(esp12Module(y, -11.2, S, 'ESP-12E', usrLedMat));
    g.add(real('usb_micro_b', { '164,163,146': S.steel, '5,5,5': S.black, else: S.gold }, 0, y, 21.8));
    for (const [tx, tz] of [[-3.7, 20.8], [3.7, 20.8], [-3.7, 23.4], [3.7, 23.4]]) g.add(solderCone(tx, y, tz, S, 0.62, 0.5));
    g.add(tactSwitch(-6.8, y, 21.2, S, S.black, 0.92, controls, 'RST'));
    g.add(tactSwitch(6.8, y, 21.2, S, S.black, 0.92, controls, 'FLASH'));
    g.add(real('qfn28', { '165,163,146': S.solder, '5,5,5': S.black, else: S.black }, 4.6, y, 13.0));
    g.add(decal(3.4, 2.0, 4.6, y + 0.93, 13.0, 'CP2102', 0.72, '#c8cfd4'));
    g.add(real('sot223', { '165,163,146': S.solder, else: S.black }, -4.6, y, 12.2, Math.PI));
    g.add(decal(4.4, 2.2, -4.6, y + 1.71, 12.2, 'AMS1117', 0.85, '#c8cfd4', '', Math.PI / 2));
    g.add(real('sma', { '165,163,146': S.solder, '5,5,5': S.black, else: S.steel }, -1.5, y, 17.6, 0));
    g.add(real('sot23', { '165,163,146': S.solder, else: S.black }, 0.6, y, 7.6, Math.PI / 2));
    g.add(real('sot23', { '165,163,146': S.solder, else: S.black }, 0.6, y, 11.4, Math.PI / 2));
    g.add(real('tantalum', { '165,163,146': S.solder, '168,107,1': S.ceramic, else: S.ceramic }, -5.4, y, 6.8, Math.PI / 2));
    g.add(smdLed(-6.2, y, 17.2, Math.PI / 2, pwrLedMat, S, 0.9));
    for (const [kx, kz, k] of [[-2.6, 6.8, 'r'], [3.8, 7.4, 'c'], [6.4, 7.4, 'r'], [5.0, 17.4, 'r'], [-3.4, 17.4, 'c']]) {
      g.add(chip0603(kx, y, kz, Math.PI / 2, k, S));
    }
  } else {
    // D1 mini: ESP-12F + Micro-USB + edge Reset switch + underside CH340G & ME6211.
    g.add(esp12Module(y, -4.6, S, 'ESP-12F', usrLedMat));
    g.add(real('usb_micro_b', { '164,163,146': S.steel, '5,5,5': S.black, else: S.gold }, 0, y, 14.3));
    for (const [tx, tz] of [[-3.7, 13.3], [3.7, 13.3], [-3.7, 15.9], [3.7, 15.9]]) g.add(solderCone(tx, y, tz, S, 0.62, 0.5));
    g.add(tactSwitch(-8.2, y, 12.6, S, S.whiteBtn, 0.85, controls, 'RST'));
    g.add(smdLed(6.4, y, 12.0, 0, pwrLedMat, S, 0.85));
    // Underside CH340G SOIC-16, Schottky diode, ME6211 regulator & passives (above y = 0).
    const ch=gull(g,3.6,base,2,8,4.2,9.8,1.27,['CH340G','USB']);
    ch.rotation.x=Math.PI;ch.scale.y=.83;
    const reverse=new THREE.Group();reverse.position.y=base;reverse.rotation.x=Math.PI;g.add(reverse);
    passives(reverse,0,[[-7.1,-1.8,'103',Math.PI/2],[-7,-5.5,null,Math.PI/2],[-1.04,-1.7,'102',Math.PI/2],
      [1,-8.64],[4,-8.64,'102'],[6.99,-8.64],[7.6,-.75,null,Math.PI/2]]);
    reverse.add(slab(roundRect(4.85,2.72,.66),.9,S.tin,1.7,0,6,.24,7),decal(4.6,1.93,1.7,.92,6,'12.000',.85));
    const botD = real('sma', { '165,163,146': S.solder, '5,5,5': S.black, else: S.steel }, -3.8, base, 6.4, 0);
    botD.rotation.x = Math.PI; botD.scale.y = 0.5; g.add(botD);
    const botReg = real('sot23', { '165,163,146': S.solder, else: S.black }, -4.0, base, 1.0, Math.PI / 2);
    botReg.rotation.x = Math.PI; botReg.scale.y = 0.7; g.add(botReg);
    for (const [kx, kz, k] of [[-3.8, -3.5, 'c'], [-1.8, -3.5, 'r'], [1.5, -3.5, 'c'], [3.5, -3.5, 'r']]) {
      const c = chip0603(kx, base, kz, 0, k, S); c.rotation.x = Math.PI; g.add(c);
    }
  }

  // Board visuals depend on two pins. Clock counts, serial and unrelated
  // pin changes should not force a new frame or invalidate ray samples.
  function visualState(s) {
    const pins = s?.pins || {};
    const powered = wifi ? pins['3V3'] > 2 : pins['5V'] > 2.5;
    const lit = wifi ? pins.D4 < 0.8 : pins.D13 > 2.5;
    return powered ? (lit ? 3 : 1) : 0;
  }
  const hull = uno
    // Keep the short reset switch accessible beside the taller USB socket.
    ? [[w, y, d, 0, y / 2, 0],
       [12.6, 11.4, 16.4, 14.2, y + 5.7, -29.8],
       [9, 11, 14.4, -17, y + 5.5, -28.6],
       [9.6, 4.5, 35.55, -3.6, y + 2.25, 9.5],
       [40, 5.9, 14, -0.5, y + 2.95, -13],
       ...[leftPins, rightPins].map(row => [2.6, 8.5, row.at(-1).z - row[0].z + PITCH,
         row[0].x, y + 4.25, (row.at(-1).z + row[0].z) / 2])]
    : down
      ? [[w, y, d, 0, y / 2, 0], [w - 2, wifi ? 3.2 : 2.6, d - 2, 0, y + (wifi ? 1.6 : 1.3), 0]]
      : [[w, y, d, 0, y / 2, 0], [w - 2, wifi ? 3.4 : 3.2, d - 2, 0, y + (wifi ? 1.7 : 1.6), 0], [2.6, 8.6, (leftPins.length - 1) * PITCH + 2.5, -cfg.span / 2, y + 4.3, d1 ? -0.5 : 0], [2.6, 8.6, (rightPins.length - 1) * PITCH + 2.5, cfg.span / 2, y + 4.3, d1 ? -0.5 : 0]];

  return {
    pins, controls,
    legs: !uno,
    hull,
    visualState,
    update(s) {
      const flags = visualState(s);
      pwrLedMat.emissiveIntensity = flags & 1 ? 3.8 : 0;
      usrLedMat.emissiveIntensity = flags & 2 ? 4.5 : 0;
    },
  };
}
