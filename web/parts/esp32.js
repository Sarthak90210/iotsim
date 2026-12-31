// DOIT ESP32 DEVKIT V1 (30 pins, 51.5 x 28.4 mm) with ESP-WROOM-32 module.
// Measured against DOIT_ESP32-DevKit-V1.jpg, Top2/Top3/Top4/Top5.jpg and Bottom/Bottom3.jpg.
// Two forms: standing on the bench (pins up) and pushed into a breadboard (spec.pose.y > 0, pins down).
import * as THREE from 'three';
import { mat, mesh, box, rbox, cyl, lathe, slab, roundRect, drill, print, ink, tracks, route, live, turn } from './kit.js';
import { real } from './models.js';

const LEFT = ['EN', '36', '39', '34', '35', '32', '33', '25', '26', '27', '14', '12', '13', 'GND', 'VIN'];
const RIGHT = ['23', '22', '1', '3', '21', '19', '18', '5', '17', '16', '4', '2', '15', 'GND2', '3V3'];
const SILK = { 36: 'VP', 39: 'VN', 1: 'TX0', 3: 'RX0', 17: 'TX2', 16: 'RX2', GND2: 'GND' };
const W = 28.4, D = 51.5, T = 1.6, ROW = 12.7, FIRST = -17.0, PITCH = 2.54;
const silk = p => SILK[p] || (/^\d+$/.test(p) ? 'D' + p : p);
const CORNERS = [[-11.7, -23.3, 1.55], [11.7, -23.3, 1.55], [-11.7, 23.3, 1.55], [11.7, 23.3, 1.55]];
const USB_TABS = [[-3.7, 21.8], [3.7, 21.8], [-3.7, 24.4], [3.7, 24.4]];

// Deterministic PRNG for organic stitching vias (avoids modulo grid lines).
const rng = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// [kind, x, z, rotY, atlasKey]: SMD 0603 resistors & capacitors measured from Top3/Top4/Top5
const R = Math.PI / 2;
const SMDS = [
  // left ceramic cap pair near D14/D12
  ['c', -7.2, 4.4, R], ['c', -5.4, 4.4, R],
  // center silkscreen bank (6 parts oriented along z between WROOM and auto-reset/USB)
  ['r', -3.3, 4.4, R, 'r103'], ['r', -1.9, 4.4, R, 'r102'], ['r', -0.5, 4.4, R, 'r102'],
  ['r', 0.9, 4.4, R, 'r103'], ['r', 2.3, 4.4, R, 'r103'], ['c', 3.7, 4.4, R],
  // right flank beside D2/D4 (blue GPIO2 LED sits at x = 5.4, z = 4.4)
  ['c', 7.2, 4.4, R],
  // auto-reset SOT-23 base resistors
  ['r', 0.4, 7.3, 0, 'r103'], ['r', 0.4, 15.95, 0, 'r103'],
  // CP2102 decoupling / pull-up parts
  ['c', 7.1, 9.8, 0], ['r', 5.0, 18.8, R, 'r103'], ['r', 6.9, 18.8, R, 'r222'],
  // AMS1117 & EN power LED support parts
  ['c', -3.6, 19.2, R], ['r', -8.4, 19.2, R, 'r103'],
  // USB line resistors flanking behind Micro-USB
  ['r', -3.2, 18.0, 0, 'r472'], ['c', 2.4, 18.0, 0],
];

// Non-overlapping regions in one shared 1024 x 1024 transparent decal atlas.
const ATLAS_SIZE = 1024;
const UV_BOX = {
  wroom: [0, 0, 512, 568],
  cp2102: [512, 0, 256, 256],
  ams1117: [768, 0, 256, 256],
  y1: [512, 256, 128, 128],
  ss14: [640, 256, 192, 128],
  tant: [832, 256, 192, 128],
  r103: [512, 384, 128, 128],
  r102: [640, 384, 128, 128],
  r222: [768, 384, 128, 128],
  r472: [896, 384, 128, 128],
};

// Shared lazy caches so rebuilding or placing multiple ESP32 boards reuses the exact same shaders/textures.
let shared;
function resources() {
  if (shared) return shared;

  // Bright neutral studio reflection map so gold pins, solder cones and the shield can gleam on the pale bench.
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

  // Shared 1024 x 1024 decal atlas (single material for every marking on the board!).
  const ac = document.createElement('canvas'); ac.width = ac.height = ATLAS_SIZE;
  const g = ac.getContext('2d'); g.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
  const drawCell = (key, lw, ld, fn) => {
    const [ox, oy, pw, ph] = UV_BOX[key];
    g.save(); g.beginPath(); g.rect(ox, oy, pw, ph); g.clip();
    g.translate(ox, oy); g.scale(pw / lw, ph / ld);
    fn(g); g.restore();
  };

  drawCell('wroom', 14.4, 16.0, c => {
    const dark = { color: '#4c5257', align: 'left', weight: 600 };
    ink(c, 'ESP-WROOM-32', 1.0, 2.5, 1.48, dark);
    ink(c, 'Wi-Fi 802.11 b/g/n', 1.0, 4.7, 0.92, { ...dark, weight: 500 });
    ink(c, 'BLE 4.2   2.4 GHz', 1.0, 6.0, 0.92, { ...dark, weight: 500 });
    ink(c, 'CE', 1.0, 8.6, 2.1, { ...dark, weight: 600 });
    c.strokeStyle = '#4c5257'; c.lineWidth = 0.16;
    c.strokeRect(4.4, 7.65, 1.8, 1.8);
    ink(c, 'R', 5.3, 8.58, 1.25, { color: '#4c5257', weight: 600 });
    ink(c, '211-161007', 6.6, 8.58, 0.95, { ...dark, weight: 500 });
    ink(c, 'FCC ID:2AC7Z-ESPWROOM32', 1.0, 10.7, 0.86, { ...dark, weight: 500 });
    c.fillStyle = '#4c5257';
    for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) {
      if (i === 0 || j === 15 || (i === 15 && j % 2) || (j === 0 && i % 2 === 0) || (i * 7 + j * 13 + i * j * 3) % 5 < 2) {
        c.fillRect(8.9 + i * 0.28, 11.45 + j * 0.28, 0.28, 0.28);
      }
    }
  });
  drawCell('cp2102', 4.0, 4.0, c => {
    const l = { color: '#bec4c9', weight: 600 };
    c.fillStyle = '#bec4c9'; c.beginPath(); c.arc(0.65, 0.72, 0.2, 0, 7); c.fill();
    ink(c, 'SILABS', 2.05, 0.95, 0.66, l);
    ink(c, 'CP2102', 2.0, 1.75, 0.74, l);
    ink(c, 'DCL00X', 2.0, 2.52, 0.6, { ...l, weight: 500 });
    ink(c, '1635+', 2.0, 3.22, 0.56, { ...l, weight: 500 });
  });
  drawCell('ams1117', 5.6, 2.8, c => {
    const l = { color: '#c4cacf', weight: 600 };
    ink(c, 'AMS1117', 2.8, 0.92, 1.05, l);
    ink(c, '3.3  DN711', 2.8, 2.08, 0.84, { ...l, weight: 500 });
  });
  drawCell('y1', 2.0, 1.0, c => ink(c, 'Y1', 1.0, 0.52, 0.62, { color: '#c4cacf', weight: 600 }));
  drawCell('ss14', 2.4, 1.6, c => {
    c.fillStyle = '#d4d9dd'; c.fillRect(0.05, 0.08, 0.42, 1.44);
    ink(c, 'SS14', 1.42, 0.82, 0.68, { color: '#c0c6cb', weight: 600 });
  });
  drawCell('tant', 2.6, 2.2, c => {
    c.fillStyle = '#8b3e12'; c.fillRect(0.05, 0.06, 0.55, 2.08);
    ink(c, '107', 1.58, 0.76, 0.72, { color: '#6b380f', weight: 700 });
    ink(c, '6V3', 1.58, 1.52, 0.64, { color: '#6b380f', weight: 600 });
  });
  for (const [k, txt] of [['r103', '103'], ['r102', '102'], ['r222', '222'], ['r472', '472']]) {
    drawCell(k, 1.0, 0.8, c => ink(c, txt, 0.5, 0.42, 0.48, { color: '#dde1e5', weight: 600 }));
  }
  const atlasTex = new THREE.CanvasTexture(ac);
  atlasTex.colorSpace = THREE.SRGBColorSpace;
  atlasTex.anisotropy = 16;

  // Material palette (strictly 10 static + 2 live LED = 12 distinct materials total, zero transmission, zero lights!)
  const metal = (color, rough, intensity = 0.94) => new THREE.MeshPhysicalMaterial({ color, roughness: rough, metalness: 0.96, envMap: env, envMapIntensity: intensity });
  const brightSteel = metal('#cdcbc4', 0.43, 0.72);
  const brightSolder = metal('#d4d9dc', 0.34, 0.76);
  const brightGold = metal('#dab356', 0.25, 0.94);
  const darkEpoxy = new THREE.MeshPhysicalMaterial({ color: '#181b1e', roughness: 0.44, clearcoat: 0.22, clearcoatRoughness: 0.36, envMap: env, envMapIntensity: 0.45 });
  const ceramicMat = new THREE.MeshPhysicalMaterial({ color: '#c48f48', roughness: 0.46, clearcoat: 0.24, clearcoatRoughness: 0.34, envMap: env, envMapIntensity: 0.35 });
  const ledHousing = new THREE.MeshPhysicalMaterial({ color: '#f0eee5', roughness: 0.32, clearcoat: 0.32, clearcoatRoughness: 0.3 });
  const fr4EdgeMat = mat('#727662', 0.78);
  const atlasMat = mat('#ffffff', 0.48, 0.12, { map: atlasTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });

  const allPins = [...LEFT.map((p, i) => [p, -ROW, FIRST + i * PITCH]), ...RIGHT.map((p, i) => [p, ROW, FIRST + i * PITCH])];

  // Board TOP texture (1022 x 1854, <= 2048 px, 36 px/mm)
  const topTex = print(W, D, 36, c => {
    c.fillStyle = '#0f1215'; c.fillRect(0, 0, W, D); c.translate(W / 2, D / 2);
    // Subtle copper ground pours & relief traces beneath glossy black solder mask
    c.fillStyle = '#191f24';
    c.fillRect(-10.2, -0.5, 20.4, 21.8);
    c.fillStyle = '#0f1215';
    c.fillRect(-9.2, -25.4, 18.4, 25.0);
    const lines = [];
    LEFT.forEach((_, i) => lines.push(route([-9.1, -17.2 + i * 1.27], [-ROW, FIRST + i * PITCH], 0.22)));
    RIGHT.forEach((_, i) => lines.push(route([9.1, -17.2 + i * 1.27], [ROW, FIRST + i * PITCH], 0.22)));
    for (let i = 0; i < 9; i++) lines.push(route([-5.0 + i * 1.27, 0.0], [-4.5 + i * 1.15, 4.4], 0.5));
    for (let i = 0; i < 5; i++) lines.push(route([(i - 2) * 0.65, 19.6], [(i - 2) * 0.65, 22.8], 0.5));
    lines.push(
    [[-5.0, 13.7], [-9.2, 13.7], [-10.8, 17.0], [-12.7, 18.56]],
    [[-5.0, 11.7], [-5.0, 9.4], [-3.3, 4.4]],
      [[6.0, 14.6], [6.0, 18.6], [2.4, 18.0]],
      [[0.4, 7.3], [0.4, 15.6], [3.6, 15.6]],
      [[-7.8, 22.6], [-7.8, 19.2], [-5.4, 17.2]],
      [[7.8, 22.6], [7.8, 18.8], [6.0, 16.5]],
      [[-10.2, 6.2], [-10.2, 16.8], [-12.7, 16.02]],
      [[10.2, 6.2], [10.2, 16.8], [12.7, 16.02]],
    );
    tracks(c, '#20282e', 0.28, lines);
    const rv = rng(27);
    for (let i = 0; i < 42; i++) {
      const vx = -9.6 + rv() * 19.2, vz = 0.8 + rv() * 19.0;
      c.fillStyle = '#2d353b'; c.beginPath(); c.arc(vx, vz, 0.24, 0, 7); c.fill();
      c.fillStyle = '#090b0c'; c.beginPath(); c.arc(vx, vz, 0.11, 0, 7); c.fill();
    }
    // Tinned mounting hole rings, header pads & USB tab pads
    for (const [hx, hz, hr] of CORNERS) {
      c.fillStyle = '#d7dce0'; c.beginPath(); c.arc(hx, hz, hr + 0.62, 0, 7); c.fill();
    }
    for (const [, px, pz] of allPins) {
      c.fillStyle = '#d6dae0'; c.beginPath(); c.arc(px, pz, 0.92, 0, 7); c.fill();
    }
    for (const [tx, tz] of USB_TABS) {
      c.fillStyle = '#d6dae0'; c.beginPath(); c.ellipse(tx, tz, 0.72, 0.98, 0, 0, 7); c.fill();
    }
    // Pads & crisp white outlines around every 0603 resistor/capacitor
    for (const [k, sx, sz, a] of SMDS) {
      c.save(); c.translate(sx, sz); c.rotate(-a);
      c.fillStyle = '#cfd4d8'; c.fillRect(-1.1, -0.44, 0.6, 0.88); c.fillRect(0.5, -0.44, 0.6, 0.88);
      c.strokeStyle = '#f2f4f0'; c.lineWidth = 0.09; c.strokeRect(-1.32, -0.62, 2.64, 1.24);
      if (k === 'c') { c.fillStyle = '#191f24'; c.fillRect(-0.4, -0.4, 0.8, 0.8); }
      c.restore();
    }
    // White silkscreen outlines (matching Top3/Top4/Top5)
    c.strokeStyle = '#f3f5f1'; c.lineWidth = 0.13;
    c.strokeRect(-9.25, -25.65, 18.5, 25.85);
    c.strokeRect(-4.15, 2.95, 8.75, 2.95);
    c.strokeRect(-7.9, 6.9, 2.8, 3.6);
    c.strokeRect(3.4, 12.0, 5.2, 5.2);
    c.strokeRect(-7.9, 10.8, 5.8, 6.2);
    c.strokeRect(-1.0, 8.4, 2.8, 2.2);
    c.strokeRect(-1.0, 12.4, 2.8, 2.2);
    c.strokeRect(-2.7, 17.4, 2.2, 2.2);
    // Exact 30-pin silkscreen running cleanly sideways in the ±10.95 channel between pad ring & WROOM-32!
    const sk = { color: '#f5f7f3', weight: 700 };
    for (const [p, px, pz] of allPins) {
      ink(c, silk(p), px < 0 ? -10.85 : 10.85, pz, 1.15, { ...sk, turn: -Math.PI / 2 });
    }
    ink(c, 'EN', -7.8, 25.08, 0.88, sk);
    ink(c, 'BOOT', 7.8, 25.08, 0.88, sk);
    ink(c, 'C', -6.8, -18.7, 0.85, { color: '#e6eaec', weight: 600 });
    ink(c, 'Y1', 2.65, 9.5, 0.68, { color: '#eef0ec', weight: 600 });
    ink(c, 'Y1', 2.65, 13.5, 0.68, { color: '#eef0ec', weight: 600 });
    ink(c, 'D2', 5.4, 6.25, 0.78, { color: '#eef0ec', weight: 600 });
    ink(c, 'PWR', -7.25, 17.6, 0.68, { color: '#eef0ec', weight: 600 });
  });
  const pcbTopMat = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.46, clearcoat: 0.15, clearcoatRoughness: 0.42, map: topTex, envMap: env, envMapIntensity: 0.22 });

  // Board UNDERSIDE texture (1022 x 1854, <= 2048 px): authentic pale silver-white solder mask
  // from DOIT_ESP32-DevKit-V1.jpg & Bottom3.jpg with connected traces, stitching vias, USB anchor joints, and black silkscreen.
  const botTex = print(W, D, 36, c => {
    c.fillStyle = '#eef1f0'; c.fillRect(0, 0, W, D); c.translate(W / 2, D / 2);
    const bLines = [
      [[-12.7, 16.02], [-8.0, 16.02], [-5.2, 18.8], [-3.7, 21.8]],
      [[12.7, 18.56], [8.5, 18.56], [5.5, 20.0], [3.7, 21.8]],
      [[-12.7, 5.86], [-9.2, 5.86], [-9.2, 13.0], [-4.0, 18.2], [-3.7, 21.8]],
      [[12.7, 0.78], [9.0, 0.78], [9.0, 14.5], [3.7, 19.8], [3.7, 21.8]],
      [[-12.7, -4.3], [-4.2, -4.3], [-4.2, -0.5], [2.4, -0.5], [12.7, -0.5]],
      [[12.7, -9.38], [8.2, -9.38], [8.2, 0.78]],
      [[-12.7, -14.46], [-7.5, -14.46], [-5.0, -11.96], [-5.0, -4.3]],
      [[-9.0, -18.6], [9.0, -18.6]],
      [[-10.2, -16.8], [-10.2, 18.5], [-12.7, 18.56]],
      [[10.2, -16.8], [10.2, 18.5], [12.7, 18.56]],
    ];
    tracks(c, '#d0d5d4', 0.34, bLines);
    tracks(c, '#bcc2c1', 0.14, bLines);
    // Row of 21 tiny stitching vias along the WROOM-32 RF shield border (Bottom3.jpg signature detail)
    for (let i = 0; i < 21; i++) {
      const vx = -9.0 + i * 0.9;
      c.fillStyle = '#4f5558'; c.beginPath(); c.arc(vx, -18.6, 0.2, 0, 7); c.fill();
      c.fillStyle = '#181b1d'; c.beginPath(); c.arc(vx, -18.6, 0.1, 0, 7); c.fill();
    }
    // End vias for vertical side buses so no trace terminates in open space
    for (const [vx, vz] of [[-10.2, -16.8], [10.2, -16.8]]) {
      c.fillStyle = '#4f5558'; c.beginPath(); c.arc(vx, vz, 0.22, 0, 7); c.fill();
      c.fillStyle = '#181b1d'; c.beginPath(); c.arc(vx, vz, 0.1, 0, 7); c.fill();
    }
    // Organic ground-stitching vias avoiding the center silkscreen box
    const rb = rng(89);
    for (let i = 0; i < 36; i++) {
      const vx = -9.2 + rb() * 18.4, vz = -15.5 + rb() * 34.5;
      if (Math.abs(vx) < 9.5 && vz > 1.2 && vz < 7.0) continue;
      c.fillStyle = '#5c6366'; c.beginPath(); c.arc(vx, vz, 0.2, 0, 7); c.fill();
      c.fillStyle = '#1a1d20'; c.beginPath(); c.arc(vx, vz, 0.09, 0, 7); c.fill();
    }
    for (const [hx, hz, hr] of CORNERS) {
      c.fillStyle = '#9aa1a5'; c.beginPath(); c.arc(hx, hz, hr + 0.72, 0, 7); c.fill();
      c.fillStyle = '#cfd5d8'; c.beginPath(); c.arc(hx, hz, hr + 0.56, 0, 7); c.fill();
    }
    for (const [, px, pz] of allPins) {
      c.fillStyle = '#cfd4d6'; c.beginPath(); c.arc(px, pz, 0.95, 0, 7); c.fill();
    }
    for (const [tx, tz] of USB_TABS) {
      c.fillStyle = '#c8ced0'; c.beginPath(); c.ellipse(tx, tz, 0.85, 1.12, 0, 0, 7); c.fill();
      c.strokeStyle = '#6e7578'; c.lineWidth = 0.12; c.stroke();
    }
    // Un-mirrored underside text (matches DOIT_ESP32-DevKit-V1.jpg minus brand logo & URL)
    c.save(); c.scale(-1, 1);
    ink(c, 'ESP32 DEVKIT V1', 0, 4.2, 2.05, { color: '#1b1e21', weight: 700 });
    c.restore();
  });
  const pcbBotMat = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.34, clearcoat: 0.30, clearcoatRoughness: 0.28, map: botTex, envMap: env, envMapIntensity: 0.78 });

  return shared = { brightSteel, brightSolder, brightGold, darkEpoxy, ceramicMat, ledHousing, fr4EdgeMat, atlasMat, pcbTopMat, pcbBotMat, allPins };
}

/// Flat-lying plane sampling one sub-rectangle of the shared decal atlas.
/// `rz` rotates flat in the horizontal XZ plane (avoids Euler XYZ tilting!).
function atlasPlane(key, w, d, x, y, z, rz, S) {
  const [ox, oy, pw, ph] = UV_BOX[key];
  const u0 = ox / ATLAS_SIZE, u1 = (ox + pw) / ATLAS_SIZE;
  const v0 = 1 - (oy + ph) / ATLAS_SIZE, v1 = 1 - oy / ATLAS_SIZE;
  const geo = new THREE.PlaneGeometry(w, d);
  const uv = geo.attributes.uv;
  uv.setXY(0, u0, v1); uv.setXY(1, u1, v1); uv.setXY(2, u0, v0); uv.setXY(3, u1, v0);
  const o = mesh(geo, S.atlasMat, x, y, z);
  o.rotation.set(-Math.PI / 2, 0, rz);
  o.castShadow = false; o.receiveShadow = false;
  return o;
}

/// Shiny solder cone around a through-hole pin.
const solderCone = (x, y, z, S, r = 0.92, h = 0.88, flip = false) => {
  const o = lathe([[r, 0], [r * 0.72, h * 0.22], [r * 0.48, h * 0.6], [r * 0.4, h], [0, h]], S.brightSolder, x, y, z, 10);
  if (flip) o.rotation.x = Math.PI;
  return o;
};

/// Straight notched pin header strip with bright gold square pins & tapered tips (reuses shared materials).
function espHeader(count, x, y, z, { up, down }, S) {
  const g = new THREE.Group();
  for (let i = 0; i < count; i++) {
    const pz = z + i * PITCH;
    g.add(slab([[-1.27, -0.75], [-0.75, -1.27], [0.75, -1.27], [1.27, -0.75], [1.27, 0.75], [0.75, 1.27], [-0.75, 1.27], [-1.27, 0.75]], 2.5, S.darkEpoxy, x, y, pz));
    g.add(box(0.64, up + down - 0.4, 0.64, S.brightGold, x, y + (up - down) / 2, pz));
    for (const [ty, flip] of [[y + up, 1], [y - down, -1]]) {
      const tip = cyl(0.45, 0.5, S.brightGold, x, ty, pz, 0.18, 4);
      tip.rotation.set(flip < 0 ? Math.PI : 0, Math.PI / 4, 0);
      g.add(tip);
    }
  }
  return g;
}

/// Raised 3D gold meander antenna on the bare front end of the ESP-WROOM-32 PCB (feeds join right into shield edge).
function meanderAntenna(y, S) {
  const h = 0.065, tw = 0.46, g = new THREE.Group();
  const bar = (x0, z0, x1, z1) => {
    const w = Math.abs(x1 - x0) + tw, d = Math.abs(z1 - z0) + tw;
    g.add(box(w, h, d, S.brightGold, (x0 + x1) / 2, y + h / 2, (z0 + z1) / 2));
  };
  bar(-7.4, -18.8, -7.4, -24.7);
  bar(-7.4, -24.7, 7.2, -24.7);
  bar(-4.4, -18.8, -4.4, -24.7);
  for (const x of [-1.8, 1.2, 4.2, 7.2]) bar(x, -24.7, x, -20.9);
  bar(-1.8, -20.9, 1.2, -20.9);
  bar(4.2, -20.9, 7.2, -20.9);
  return g;
}

/// Lightweight, high-detail ESP-WROOM-32 module (~2.2k tris vs 18k in wroom32.glb!) with real shield seam lip,
/// rounded corners, 38 castellated half-hole pads in shiny solder fillets, 3D antenna & etched FCC/DataMatrix.
function wroom32(y, S) {
  const g = new THREE.Group(); g.position.set(0, y, -12.8);
  // Own black PCB (18.0 x 25.5 x 0.8 mm)
  g.add(box(18.0, 0.8, 25.5, S.darkEpoxy, 0, 0.4, 0));
  // Lower crimped seam lip / foot flange of shield can (16.0 x 17.8 x 0.25 mm)
  g.add(slab(roundRect(16.0, 17.8, 0.7), 0.25, S.brightSteel, 0, 0.8, 3.3, 0.04, 6));
  // Stamped RF shield can with rounded vertical corners & beveled top lip (15.8 x 17.6 x 2.05 mm)
  g.add(slab(roundRect(15.8, 17.6, 0.65), 2.08, S.brightSteel, 0, 1.02, 3.3, 0.14, 8));
  // Tiny signature stamped pinhole dot in bottom-left corner of the shield can
  g.add(cyl(0.36, 0.06, S.darkEpoxy, -6.0, 3.09, 10.1, 0.34, 12));
  // 38 gold castellated pads + shiny silver solder fillets (14 left, 14 right, 10 front)
  for (let i = 0; i < 14; i++) for (const s of [-1, 1]) {
    const pz = -4.45 + i * 1.27;
    g.add(box(0.55, 0.82, 0.72, S.brightGold, s * 8.85, 0.41, pz));
    g.add(box(0.68, 0.42, 0.76, S.brightSolder, s * 9.25, 0.21, pz));
  }
  for (let i = 0; i < 10; i++) {
    const px = (i - 4.5) * 1.27;
    g.add(box(0.72, 0.82, 0.55, S.brightGold, px, 0.41, 12.6));
    g.add(box(0.76, 0.42, 0.68, S.brightSolder, px, 0.21, 13.0));
  }
  // Raised gold meander antenna in relief on the bare front end
  const ant = meanderAntenna(0.8, S); ant.position.z = 12.8; g.add(ant);
  // Laser-etched marking sitting flat on the brushed shield can
  g.add(atlasPlane('wroom', 14.4, 16.0, 0, 3.112, 3.3, 0, S));
  return g;
}

/// Tactile SMD switch (EN / BOOT) with stamped steel folded frame, 4 soldered legs & separate live plunger group.
function tactSwitch(x, y, z, S) {
  const g = new THREE.Group(); g.position.set(x, y, z);
  g.add(box(4.2, 1.35, 3.2, S.darkEpoxy, 0, 0.68, 0));
  const plate = roundRect(4.3, 3.3, 0.18);
  drill(plate, 0, 0, 1.12);
  g.add(slab(plate, 0.34, S.brightSteel, 0, 1.32, 0, 0.04, 12));
  // Four folded corner crimp tabs clamping down the sides
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.add(box(0.62, 0.9, 0.34, S.brightSteel, sx * 1.98, 1.0, sz * 1.65));
    g.add(box(0.34, 0.9, 0.62, S.brightSteel, sx * 2.15, 1.0, sz * 1.42));
  }
  // Four gull-wing SMD legs & solder fillets
  for (const sx of [-1, 1]) for (const sz of [-1.05, 1.05]) {
    g.add(box(0.75, 0.28, 0.62, S.brightSteel, sx * 2.28, 0.28, sz));
    g.add(box(0.65, 0.22, 0.78, S.brightSolder, sx * 2.58, 0.1, sz));
  }
  // Separate live plunger group so pressing moves ONLY the plunger down 0.25 mm!
  const plunger = live(new THREE.Group());
  plunger.add(lathe([[1.02, 1.25], [1.02, 2.22], [0.92, 2.42], [0.6, 2.48], [0, 2.48]], S.darkEpoxy, 0, 0, 0, 18));
  const hit = new THREE.Mesh(new THREE.BoxGeometry(4.4, 3.0, 3.8));
  hit.position.set(0, 1.9, 0);
  hit.visible = false;
  plunger.add(hit);
  g.add(plunger);
  return { group: g, plunger, hit };
}

/// Crisp lightweight 0603 SMD resistor or ceramic capacitor (wrap-around metal ends + solder fillets, ~28 tris!).
function chip0603(x, y, z, a, kind, key, S) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a;
  const h = kind === 'r' ? 0.45 : 0.78;
  g.add(box(0.96, h, 0.78, kind === 'r' ? S.darkEpoxy : S.ceramicMat, 0, h / 2, 0));
  for (const s of [-1, 1]) {
    g.add(box(0.32, h + 0.02, 0.8, S.brightSteel, s * 0.64, h / 2, 0));
    g.add(box(0.42, 0.22, 0.86, S.brightSolder, s * 0.9, 0.11, 0));
  }
  if (kind === 'r' && key) g.add(atlasPlane(key, 0.9, 0.72, 0, h + 0.015, 0, 0, S));
  return g;
}

/// 0603 SMD LED with cream ceramic substrate, soldered end caps, and a visible glowing colored center die!
function smdLed0603(x, y, z, a, dieMat, S) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a;
  g.add(box(1.0, 0.42, 0.8, S.ledHousing, 0, 0.21, 0));
  for (const s of [-1, 1]) {
    g.add(box(0.32, 0.44, 0.82, S.brightSolder, s * 0.65, 0.22, 0));
  }
  // Distinct visible emitter die cube sitting atop the cream substrate inside live()
  g.add(live(box(0.62, 0.46, 0.56, dieMat, 0, 0.62, 0)));
  return g;
}

export function esp32(g, spec) {
  const S = resources();
  const down = (spec.pose.y || 0) > 0;
  const base = down ? 2.95 : 1.35, top = base + T;

  // Carrier PCB extruded with corner holes, 30 pin holes & 4 USB anchor holes
  const shape = roundRect(W, D, 1.2);
  for (const [x, z, hr] of CORNERS) drill(shape, x, z, hr);
  for (const [, px, pz] of S.allPins) drill(shape, px, pz, 0.5);
  for (const [tx, tz] of USB_TABS) drill(shape, tx, tz, 0.48);

  const bGeo = new THREE.ExtrudeGeometry(shape, { depth: T, bevelEnabled: false, curveSegments: 16 });
  bGeo.rotateX(-Math.PI / 2);
  const pos = bGeo.attributes.position, uv = bGeo.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / W + 0.5, -pos.getZ(i) / D + 0.5);
  g.add(mesh(bGeo, [S.pcbTopMat, S.fr4EdgeMat], 0, base, 0));

  // Underside pale silver-white solder mask face (corner holes match plated barrel inner radius so no FR4 seam peeks through)
  const uShape = roundRect(W, D, 1.2);
  for (const [x, z, hr] of CORNERS) drill(uShape, x, -z, hr - 0.055);
  for (const [, px, pz] of S.allPins) drill(uShape, px, -pz, 0.5);
  for (const [tx, tz] of USB_TABS) drill(uShape, tx, -tz, 0.48);
  const uGeo = new THREE.ShapeGeometry(uShape, 16);
  const up = uGeo.attributes.position, uuv = uGeo.attributes.uv;
  for (let i = 0; i < up.count; i++) uuv.setXY(i, up.getX(i) / W + 0.5, 0.5 - up.getY(i) / D);
  g.add(turn(mesh(uGeo, S.pcbBotMat, 0, base - 0.012, 0), Math.PI / 2));

  // Corner mounting hole tinned barrel linings (32 segs matches curveSegments=16 ExtrudeGeometry hole; hr - 0.055 clears chords cleanly)
  for (const [hx, hz, hr] of CORNERS) {
    const rIn = hr - 0.055;
    const barrel = lathe([[rIn, T + 0.012], [rIn, -0.008]], S.brightSolder, hx, base - 0.005, hz, 32);
    barrel.geometry.computeVertexNormals();
    barrel.castShadow = false;
    g.add(barrel);
    const rim = mesh(new THREE.RingGeometry(rIn, hr + 0.14, 32), S.brightSolder, hx, top + 0.007, hz);
    rim.rotation.x = -Math.PI / 2;
    rim.castShadow = false;
    g.add(rim);
  }

  // ESP-WROOM-32 module
  g.add(wroom32(top, S));

  // Micro-USB-B socket (real CAD folded shell + inner tongue + 5 gold contacts + 4 through-hole shell anchors)
  g.add(real('usb_micro_b', {
    '164,163,146': S.brightSteel,
    '5,5,5': S.darkEpoxy,
    else: S.brightGold,
  }, 0, top, 22.85));
  for (let i = 0; i < 5; i++) g.add(box(0.3, 0.26, 0.65, S.brightSolder, (i - 2) * 0.65, top + 0.13, 20.9));
  for (const [tx, tz] of USB_TABS) {
    g.add(solderCone(tx, top, tz, S, 0.68, 0.55));
    g.add(solderCone(tx, base - 0.01, tz, S, 0.78, 0.7, true));
  }

  // SMD 0603 resistors & capacitors
  for (const [k, sx, sz, a, key] of SMDS) g.add(chip0603(sx, top, sz, a, k, key, S));

  // CP2102 QFN-28 (real pad ring + atlas laser-etching)
  g.add(real('qfn28', { '165,163,146': S.brightSolder, '5,5,5': S.darkEpoxy, else: S.darkEpoxy }, 6.0, top, 14.6));
  g.add(atlasPlane('cp2102', 3.9, 3.9, 6.0, top + 0.928, 14.6, 0, S));

  // AMS1117-3.3 SOT-223 (tab facing outer -x edge, clear of tantalum cap & PWR LED!)
  g.add(real('sot223', { '165,163,146': S.brightSolder, else: S.darkEpoxy }, -5.0, top, 13.9, Math.PI));
  g.add(box(2.1, 0.22, 3.3, S.brightSolder, -5.0 - 3.3, top + 0.11, 13.9));
  g.add(atlasPlane('ams1117', 5.2, 2.6, -5.0, top + 1.71, 13.9, -Math.PI / 2, S));

  // Auto-reset SOT-23 pair (marked Y1, lying flat on top face)
  for (const sz of [9.5, 13.5]) {
    g.add(real('sot23', { '165,163,146': S.brightSolder, else: S.darkEpoxy }, 0.4, top, sz, Math.PI / 2));
    g.add(atlasPlane('y1', 1.8, 0.9, 0.4, top + 1.21, sz, -Math.PI / 2, S));
  }

  // Schottky diode SS14 (SMA) & amber tantalum capacitor (107 / 6V3, stripe flat toward +z!)
  g.add(real('sma', { '165,163,146': S.brightSolder, '5,5,5': S.darkEpoxy, else: S.brightSteel }, -1.6, top, 18.5, 0));
  g.add(atlasPlane('ss14', 2.4, 1.5, -1.6, top + 2.228, 18.5, 0, S));
  g.add(real('tantalum', { '165,163,146': S.brightSolder, '168,107,1': S.ceramicMat, else: S.ceramicMat }, -6.5, top, 8.7, Math.PI / 2));
  g.add(atlasPlane('tant', 2.4, 2.0, -6.5, top + 2.11, 8.7, -Math.PI / 2, S));

  // Tactile EN & BOOT buttons with live separate plunger groups
  const enBtn = tactSwitch(-7.8, top, 22.6, S);
  const bootBtn = tactSwitch(7.8, top, 22.6, S);
  g.add(enBtn.group, bootBtn.group);

  // Red power LED & blue GPIO2 LED with cream substrate + distinct glowing die (zero PointLights!)
  const pwrLedMat = new THREE.MeshPhysicalMaterial({ color: '#f3e4e2', roughness: 0.26, emissive: '#ff2413', emissiveIntensity: 0 });
  const usrLedMat = new THREE.MeshPhysicalMaterial({ color: '#e2ebfa', roughness: 0.26, emissive: '#2f7bff', emissiveIntensity: 0 });
  g.add(smdLed0603(-6.0, top, 19.2, R, pwrLedMat, S));
  g.add(smdLed0603(5.4, top, 4.4, R, usrLedMat, S));

  // Two 15-pin headers with notched plastic strips, bright gold square pins & shiny solder cones
  if (down) {
    g.add(espHeader(15, -ROW, 0.45, FIRST, { up: 4.6, down: 6.2 }, S));
    g.add(espHeader(15, ROW, 0.45, FIRST, { up: 4.6, down: 6.2 }, S));
  } else {
    g.add(espHeader(15, -ROW, top, FIRST, { up: 8.6, down: 2.6 }, S));
    g.add(espHeader(15, ROW, top, FIRST, { up: 8.6, down: 2.6 }, S));
  }
  const pins = [];
  for (const [p, x, z] of S.allPins) {
    g.add(down ? solderCone(x, top, z, S) : solderCone(x, base - 0.01, z, S, 0.92, 0.88, true));
    pins.push({
      name: p,
      label: /^\d+$/.test(p) ? `GPIO${p}` : silk(p),
      at: down ? [x, top + 0.9, z] : [x, top + 2.55, z],
      fit: down ? 'joint' : 'male',
      probe: down ? 1.2 : 5,
    });
  }

  let lit = -1;
  return {
    pins,
    legs: true,
    hull: down ? [[W, 5, D, 0, 3.5, 0]] : [[W, 5.4, D, 0, 2.7, 0], [2.6, 8, 38, -ROW, 8, 0.8], [2.6, 8, 38, ROW, 8, 0.8]],
    controls: [
      { kind: 'push', name: 'EN', mesh: enBtn.hit, label: 'EN: hold to stop the board, let go to restart it', show(isDown) { enBtn.plunger.position.y = isDown ? -0.25 : 0; } },
      { kind: 'push', name: 'BOOT', mesh: bootBtn.hit, label: 'BOOT: pulls GPIO0 low', show(isDown) { bootBtn.plunger.position.y = isDown ? -0.25 : 0; } },
    ],
    update(s) {
      const on = s.off ? 0 : 1, blue = Math.min(1, (s.led || 0) / 0.7) ** 0.6;
      if (lit === on + blue * 2) return;
      lit = on + blue * 2;
      pwrLedMat.emissiveIntensity = on * 4.6;
      usrLedMat.emissiveIntensity = blue * 5.2;
    },
  };
}

export const ESP32_ROWS = { LEFT, RIGHT };
