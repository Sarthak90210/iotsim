// Wave 2 power sources & infrastructure: 9 V battery, 4xAA holder, radial electrolytic capacitor, Wi-Fi router.
import * as THREE from 'three';
import { M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, tube, roundRect, drill, label, ink, print, live, turn } from './kit.js';
import { studio } from './kit.js';

const noise = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function canvasMap(w, h, draw, srgb = true) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}

const plugBody = plastic('#282c30', 0.42, { clearcoat: 0.3, clearcoatRoughness: 0.34, envMap: studio, envMapIntensity: 0.55 });
const nickel = mat('#d4d8dc', 0.24, 1, { envMap: studio, envMapIntensity: 0.95 });
const tin = mat('#d8dcdf', 0.3, 1, { envMap: studio, envMapIntensity: 0.9 });
const brassGold = mat('#d7af5a', 0.26, 0.95, { envMap: studio, envMapIntensity: 0.95 });
const holeDark = mat('#060708', 0.92);

/// One-pin Dupont-style wire end housing lying flat pointing along +z, with visible latch window & metal tongue.
function wireSocket(g, x, y, z) {
  g.add(
    rbox(2.52, 2.52, 13.2, 0.28, plugBody, x, y, z, 2),
    box(1.5, 0.08, 4.0, holeDark, x, y + 1.24, z + 1.6),
    box(0.24, 0.14, 4.1, plugBody, x - 0.82, y + 1.25, z + 1.6),
    box(0.24, 0.14, 4.1, plugBody, x + 0.82, y + 1.25, z + 1.6),
    box(1.02, 0.08, 2.5, nickel, x, y + 1.27, z + 2.2),
    box(1.02, 0.18, 0.46, nickel, x, y + 1.32, z + 0.8),
    box(1.2, 1.2, 0.08, holeDark, x, y, z + 6.62),
    turn(cyl(0.8, 0.16, nickel, x, y, z - 6.6, 0.8, 16), Math.PI / 2),
  );
}

/// 9 V alkaline block battery (PP3/6LR61, 26.5 x 48.5 x 17.5 mm) lying neatly on its back with snap clip and Dupont leads.
export function battery9(g) {
  const W = 26.5, H = 48.5, T = 17.5, yc = T / 2;
  const wrapBlack = mat('#1d2024', 0.28, 0.1, { clearcoat: 0.72, clearcoatRoughness: 0.2, envMap: studio, envMapIntensity: 0.55 });
  const wrapGold = mat('#d6a94e', 0.26, 0.88, { clearcoat: 0.45, clearcoatRoughness: 0.28, envMap: studio, envMapIntensity: 0.9 });
  const steelBase = mat('#c8cdd2', 0.28, 0.95, { envMap: studio, envMapIntensity: 0.9 });
  const vinyl = plastic('#23262a', 0.52, { clearcoat: 0.18, envMap: studio, envMapIntensity: 0.4 });
  const red = mat('#c4281f', 0.44, 0, { clearcoat: 0.18, sheen: 0.65, sheenRoughness: 0.48, envMap: studio, envMapIntensity: 0.4 });
  const blk = mat('#1f2326', 0.46, 0, { clearcoat: 0.18, sheen: 0.55, sheenRoughness: 0.5, envMap: studio, envMapIntensity: 0.4 });

  // body lying flat: length along z (bottom at +z = H/2, terminals at -z = -H/2), rounded corners like a drawn steel jacket
  const body = new THREE.Group(); body.position.set(0, yc, 0); g.add(body);
  body.add(rbox(W, T, H, 2.4, wrapBlack, 0, 0, 0, 4));
  // metallic gold upper band wrapped around the terminal third (no brand logo)
  body.add(rbox(W + 0.14, T + 0.14, 15.6, 2.42, wrapGold, 0, 0, -H / 2 + 8.6, 4));
  // brushed steel crimp collars on both ends
  for (const [z, h] of [[-H / 2 + 0.7, 1.4], [H / 2 - 0.7, 1.4]]) {
    body.add(rbox(W - 0.2, T - 0.2, h, 2.1, steelBase, 0, 0, z, 3));
  }
  // crisp generic alkaline label on the top face (facing +y) and subtle side print
  const topLabel = label(W - 2.6, H - 6, 0, T / 2 + 0.08, 0.5, 28, c => {
    c.fillStyle = '#1d2024'; c.fillRect(0, 0, W - 2.6, H - 6);
    c.fillStyle = '#d6a94e'; c.fillRect(0, 0, W - 2.6, 13.5);
    c.fillStyle = '#e2e6ea'; c.fillRect(0, 13.2, W - 2.6, 1.1);
    c.fillStyle = '#2569b8'; c.beginPath(); c.moveTo(0, 21); c.lineTo(W - 2.6, 16.5); c.lineTo(W - 2.6, 24.5); c.lineTo(0, 29); c.closePath(); c.fill();
    ink(c, '9V', (W - 2.6) / 2, 6.2, 6.8, { color: '#1b1d20', weight: 800 });
    ink(c, 'ALKALINE', (W - 2.6) / 2, 22.8, 3.8, { color: '#f2f5f8', weight: 700, turn: -0.17 });
    ink(c, '6LR61  \u2022  0% Hg', (W - 2.6) / 2, 33.8, 2.0, { color: '#c6cbd0', weight: 600 });
    ink(c, '+            \u2212', (W - 2.6) / 2, 11.4, 2.4, { color: '#1b1d20', weight: 700 });
  }, { clearcoat: 0.72, clearcoatRoughness: 0.2, roughness: 0.26, envMap: studio, envMapIntensity: 0.55 });
  body.add(topLabel);
  // underside crimp plate & safety print so flipping the battery over looks real
  const botPlate = label(W - 3.6, H - 8, 0, -T / 2 - 0.08, 0, 24, c => {
    c.fillStyle = '#1d2024'; c.fillRect(0, 0, W - 3.6, H - 8);
    c.fillStyle = '#d6a94e'; c.fillRect(0, 0, W - 3.6, 12.2);
    ink(c, 'DO NOT RECHARGE', (W - 3.6) / 2, 21, 1.85, { color: '#bfc4c8', weight: 600 });
    ink(c, 'OR DISPOSE OF IN FIRE', (W - 3.6) / 2, 24, 1.75, { color: '#bfc4c8', weight: 500 });
    ink(c, '9 V DC  \u2022  6LR61', (W - 3.6) / 2, 32, 2.1, { color: '#dfe3e6', weight: 700 });
  }, { clearcoat: 0.5, roughness: 0.35 });
  botPlate.rotation.x = Math.PI / 2;
  body.add(botPlate);
  // recessed terminal end plate (-z) with visible male snap stud (+) and hexagonal female socket (-)
  body.add(rbox(W - 3.4, T - 3.4, 0.4, 1.2, mat('#342a22', 0.7), 0, 0, -H / 2 - 0.05, 2));
  body.add(turn(lathe([[0, 0], [3.6, 0], [3.6, 1.4], [2.8, 1.8], [2.4, 3.0], [2.9, 3.8], [2.0, 4.2], [0, 4.2]], nickel, -6.35, 0, -H / 2, 24), -Math.PI / 2));
  body.add(turn(lathe([[4.3, 0], [4.3, 3.0], [3.8, 3.8], [2.4, 3.8], [2.0, 2.8], [2.0, 0.2], [0, 0.2]], nickel, 6.35, 0, -H / 2, 8), -Math.PI / 2));

  // black vinyl snap-on battery clip cap seated cleanly over both terminals (-z end)
  const cap = new THREE.Group(); cap.position.set(0, yc, -H / 2 - 3.2); g.add(cap);
  cap.add(
    rbox(24.4, 13.8, 5.2, 2.2, vinyl, 0, 0, -1.2, 3),
    turn(cyl(4.6, 2.4, nickel, -6.35, 0, -3.5, 4.6, 24), -Math.PI / 2),
    turn(cyl(4.8, 2.4, nickel, 6.35, 0, -3.5, 4.8, 24), -Math.PI / 2),
    turn(cyl(3.8, 0.4, mat('#30343a', 0.65), -6.35, 0, -4.6, 3.8, 20), -Math.PI / 2),
    turn(cyl(3.8, 0.4, mat('#30343a', 0.65), 6.35, 0, -4.6, 3.8, 20), -Math.PI / 2),
  );
  // strain-relief boot where the two leads exit the side/top of the snap cap
  cap.add(rbox(5.6, 4.0, 4.8, 1.0, vinyl, 0, 4.2, -2.0, 2));

  // red (+) and black (-) leads arcing cleanly clear of the battery jacket and crimp rim to two Dupont housings at +z
  const pxR = -4, pxB = 4, pz = 40.5;
  g.add(
    tube([[-1.2, yc + 4.2, -H / 2 - 6.8], [-5.2, yc + 7.2, -H / 2 - 12.5], [-17.8, yc + 3.8, -14], [-19.4, 4.2, 10], [-11.5, 1.9, 29], [pxR, 1.45, pz - 6.6]], 0.72, red, 48, 10),
    tube([[1.2, yc + 4.2, -H / 2 - 6.8], [5.2, yc + 7.2, -H / 2 - 12.5], [17.8, yc + 3.8, -14], [19.4, 4.2, 10], [11.5, 1.9, 29], [pxB, 1.45, pz - 6.6]], 0.72, blk, 48, 10),
  );
  wireSocket(g, pxR, 1.45, pz);
  wireSocket(g, pxB, 1.45, pz);

  return {
    pins: [
      { name: '+', label: 'positive (red)', at: [pxR, 1.45, pz + 6.7], dir: [0, 0, 1], fit: 'socket', socketLength: 13.2 },
      { name: '-', label: 'negative (black)', at: [pxB, 1.45, pz + 6.7], dir: [0, 0, 1], fit: 'socket', socketLength: 13.2 },
    ],
    hull: [[W + 2, T + 2, H + 10, 0, T / 2, -2], [11, 3, 14, 0, 1.45, pz]],
    update() {},
  };
}

/// Helical compression spring along +z (used on the negative ends inside the 4xAA holder).
function coilSpring(rBase, rTip, len, turns, wireR, m) {
  const pts = [], steps = turns * 14;
  for (let i = 0; i <= steps; i++) {
    const f = i / steps, a = f * turns * Math.PI * 2, r = rBase + (rTip - rBase) * f;
    pts.push(new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r, f * len));
  }
  return mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), steps, wireR, 6), m);
}

/// 4xAA series battery holder (62.5 x 57.5 x 15.8 mm) with 4 alkaline cells, coiled springs, contact tabs and Dupont leads.
export function aa4(g) {
  const W = 62.6, D = 57.6, H = 15.8, WALL = 2.0, CELL_R = 7.05, CELL_L = 50.2;
  const rnd = noise(53);
  const grain = canvasMap(128, 128, c => { for (let y = 0; y < 128; y += 2) for (let x = 0; x < 128; x += 2) { const v = 108 + rnd() * 40; c.fillStyle = `rgb(${v},${v},${v})`; c.fillRect(x, y, 2, 2); } }, false);
  grain.repeat.set(4, 4);
  const holderM = plastic('#282c31', 0.44, { bumpMap: grain, bumpScale: 0.08, clearcoat: 0.24, envMap: studio, envMapIntensity: 0.48 });
  const cellWrap = canvasMap(512, 256, c => {
    c.fillStyle = '#1b1d20'; c.fillRect(0, 0, 512, 256);
    c.fillStyle = '#cc8a3c'; c.fillRect(0, 0, 512, 82);
    c.fillStyle = '#d4d8dc'; c.fillRect(0, 82, 512, 5);
    // Print on both sides (u = 0/1 wrap and u = 0.5) so every alternating cell faces up toward the viewer.
    for (const cx of [0, 256, 512]) {
      c.save(); c.translate(cx, 152);
      ink(c, 'AA  1.5 V', 0, -10, 40, { color: '#f0f3f6', weight: 700 });
      ink(c, 'ALKALINE  \u2022  LR6', 0, 32, 19, { color: '#b7bec4', weight: 600 });
      c.restore();
      ink(c, '+', cx, 38, 42, { color: '#1b1d20', weight: 800 });
      ink(c, '\u2212', cx, 224, 42, { color: '#cfd4d8', weight: 800 });
    }
  }, true);
  cellWrap.wrapS = THREE.RepeatWrapping;
  const cellMat = mat('#ffffff', 0.24, 0.25, { map: cellWrap, clearcoat: 0.78, clearcoatRoughness: 0.16, envMap: studio, envMapIntensity: 0.65 });
  const cellEnd = mat('#d6d9dc', 0.24, 1, { envMap: studio, envMapIntensity: 0.95 });
  const insulator = mat('#d2d5d8', 0.55);
  const red = mat('#c4281f', 0.44, 0, { clearcoat: 0.18, sheen: 0.65, sheenRoughness: 0.48, envMap: studio, envMapIntensity: 0.4 });
  const blk = mat('#1f2326', 0.46, 0, { clearcoat: 0.18, sheen: 0.55, sheenRoughness: 0.5, envMap: studio, envMapIntensity: 0.4 });

  // open-top tray: floor, 4 outer walls and 3 divider ribs
  g.add(
    rbox(W, 1.8, D, 0.6, holderM, 0, 0.9, 0, 2),
    rbox(W, H - 1.4, WALL, 0.55, holderM, 0, 1.4 + (H - 1.4) / 2, -D / 2 + WALL / 2, 2),
    rbox(W, H - 1.4, WALL, 0.55, holderM, 0, 1.4 + (H - 1.4) / 2, D / 2 - WALL / 2, 2),
    rbox(WALL, H - 1.4, D, 0.55, holderM, -W / 2 + WALL / 2, 1.4 + (H - 1.4) / 2, 0, 2),
    rbox(WALL, H - 1.4, D, 0.55, holderM, W / 2 - WALL / 2, 1.4 + (H - 1.4) / 2, 0, 2),
  );
  const bayW = (W - 2 * WALL - 3 * 1.1) / 4;
  for (let i = 1; i <= 3; i++) {
    const rx = -W / 2 + WALL + i * bayW + (i - 0.5) * 1.1;
    g.add(rbox(1.1, H - 3.6, D - 2 * WALL, 0.28, holderM, rx, 1.8 + (H - 3.6) / 2, 0, 1));
  }
  // 4 AA cells in alternating series orientation (+ front / - back / + front / - back)
  for (let i = 0; i < 4; i++) {
    const cx = -W / 2 + WALL + (i + 0.5) * bayW + i * 1.1, cy = 2.0 + CELL_R, flip = i % 2 === 1;
    const cell = new THREE.Group(); cell.position.set(cx, cy, 0);
    cell.rotation.x = flip ? Math.PI / 2 : -Math.PI / 2;
    cell.add(
      mesh(new THREE.CylinderGeometry(CELL_R, CELL_R, CELL_L - 1.6, 36, 1, true), cellMat),
      cyl(CELL_R, 0.8, cellEnd, 0, CELL_L / 2 - 0.4, 0, CELL_R * 0.92, 32),
      cyl(CELL_R - 0.7, 0.2, insulator, 0, CELL_L / 2 + 0.05, 0, CELL_R - 0.7, 28),
      cyl(2.65, 1.5, cellEnd, 0, CELL_L / 2 + 0.75, 0, 2.5, 24),
      cyl(CELL_R, 0.8, cellEnd, 0, -CELL_L / 2 + 0.4, 0, CELL_R, 32),
    );
    g.add(cell);
    // shiny contact plate and helical spring on each bay end wall
    const zPosEnd = flip ? D / 2 - WALL - 0.35 : -D / 2 + WALL + 0.35;
    const zNegEnd = -zPosEnd;
    g.add(box(7.8, 9.2, 0.35, nickel, cx, cy, zPosEnd));
    const spr = coilSpring(4.4, 2.4, 2.5, 4, 0.36, nickel);
    spr.position.set(cx, cy, zNegEnd);
    if (zNegEnd > 0) spr.rotation.y = Math.PI;
    g.add(spr);
  }
  // series jumper straps along the ends
  g.add(
    box(bayW + 1.1, 3.2, 0.4, nickel, -W / 2 + WALL + bayW + 0.55, 7.6, -D / 2 + WALL + 0.15),
    box(bayW + 1.1, 3.2, 0.4, nickel, -W / 2 + WALL + 2 * bayW + 1.65, 7.6, D / 2 - WALL - 0.15),
    box(bayW + 1.1, 3.2, 0.4, nickel, -W / 2 + WALL + 3 * bayW + 2.75, 7.6, -D / 2 + WALL + 0.15),
  );
  // underside embossed diagram and mounting holes
  const botDiagram = label(W - 8, D - 8, 0, -0.02, 0, 14, c => {
    c.fillStyle = '#23272b'; c.fillRect(0, 0, W - 8, D - 8);
    c.strokeStyle = '#5a6066'; c.lineWidth = 0.5;
    for (let i = 0; i < 4; i++) {
      const bx = 4.5 + i * 12.2;
      c.strokeRect(bx, 6, 9.5, 37.6);
      const up = i % 2 === 0;
      ink(c, up ? '+' : '\u2212', bx + 4.75, 11, 5.2, { color: '#6b7278', weight: 700 });
      ink(c, up ? '\u2212' : '+', bx + 4.75, 38.5, 5.2, { color: '#6b7278', weight: 700 });
    }
    ink(c, '4 \u00d7 AA  (6 V)', (W - 8) / 2, 24.8, 3.6, { color: '#7a8187', weight: 700 });
  }, { roughness: 0.55 });
  botDiagram.rotation.x = Math.PI / 2;
  g.add(botDiagram);
  for (const x of [-18, 18]) for (const z of [-14, 14]) g.add(cyl(1.6, 0.12, holeDark, x, -0.03, z));

  // leads exiting through front strain-relief corner to two Dupont wire ends
  const pxR = -4, pxB = 4, pz = D / 2 + 24;
  g.add(
    rbox(5.4, 3.2, 2.2, 0.5, holderM, 0, 3.0, D / 2 + 0.6, 2),
    tube([[-1.2, 3.0, D / 2 + 1.4], [-2.2, 3.6, D / 2 + 6], [-2.0, 2.2, D / 2 + 12], [pxR, 1.45, pz - 6.6]], 0.72, red, 32, 10),
    tube([[1.2, 3.0, D / 2 + 1.4], [2.2, 3.6, D / 2 + 6], [2.0, 2.2, D / 2 + 12], [pxB, 1.45, pz - 6.6]], 0.72, blk, 32, 10),
  );
  wireSocket(g, pxR, 1.45, pz);
  wireSocket(g, pxB, 1.45, pz);

  return {
    pins: [
      { name: '+', label: 'positive (red)', at: [pxR, 1.45, pz + 6.7], dir: [0, 0, 1], fit: 'socket', socketLength: 13.2 },
      { name: '-', label: 'negative (black)', at: [pxB, 1.45, pz + 6.7], dir: [0, 0, 1], fit: 'socket', socketLength: 13.2 },
    ],
    hull: [[W, H, D, 0, H / 2, 0], [11, 3, 14, 0, 1.45, pz]],
    update() {},
  };
}

/// Radial electrolytic capacitor matching 10uf_cap.png: crimped glossy sleeve, grey polarity stripe, K-vent alu top, rubber bung.
export function cap(g, spec) {
  const uf = +(spec.props.uf ?? 100), mv = +(spec.props.max_volts ?? 16);
  const [diam, h] = uf <= 22 ? [5, 11] : uf <= 68 ? [6.3, 11] : uf <= 220 ? [8, 12] : [10, 17];
  const r = diam / 2, y0 = 1.6, IN = -5.5, down = (spec.pose.y || 0) > 0;
  const labelText = uf >= 1000 ? `${Math.round(uf)}µF` : `${uf}µF`;
  const voltText = `${mv}V`;

  // Wrapped PVC shrink sleeve texture matched to actual physical circumference : height ratio (zero text stretching).
  const cw = 1024, ch = Math.max(256, Math.round(1024 * h / (Math.PI * diam)));
  const sleeveTex = canvasMap(cw, ch, c => {
    c.fillStyle = '#14171c'; c.fillRect(0, 0, cw, ch);
    // Silver-grey negative polarity stripe aligned to +x (u = 0.25, minus lead side).
    const sx = Math.round(cw * 0.19), sw = Math.round(cw * 0.12);
    c.fillStyle = '#c2c7cc'; c.fillRect(sx, 0, sw, ch);
    // Crisp dark minus bars + subtle diagonal crimp ticks matching 10uf_cap.png (no solid black box or chevron).
    c.fillStyle = '#171b20';
    for (let i = 0; i < 3; i++) {
      const my = Math.round(ch * (0.2 + i * 0.3));
      c.fillRect(sx + sw * 0.24, my - ch * 0.018, sw * 0.52, ch * 0.036);
    }
    c.strokeStyle = '#171b20'; c.lineWidth = Math.max(4, ch * 0.012);
    c.beginPath(); c.moveTo(sx, ch * 0.12); c.lineTo(sx + sw, ch * 0.22);
    c.moveTo(sx, ch * 0.78); c.lineTo(sx + sw, ch * 0.88); c.stroke();
    // Two clean unstretched white label columns placed clear of the u=0/1 wrap seam (0.56 and 0.86).
    const fs = Math.round(ch * 0.145);
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillStyle = '#eff2f5';
    for (const fx of [0.56, 0.86]) {
      c.save(); c.translate(cw * fx, ch * 0.52); c.rotate(Math.PI / 2);
      c.font = `700 ${fs}px system-ui,Segoe UI,Arial,sans-serif`;
      c.fillText(labelText, 0, -fs * 0.62);
      c.font = `600 ${Math.round(fs * 0.9)}px system-ui,Segoe UI,Arial,sans-serif`;
      c.fillText(voltText, 0, fs * 0.52);
      c.restore();
    }
  }, true);
  sleeveTex.wrapS = THREE.RepeatWrapping;
  const sleeveMat = mat('#ffffff', 0.16, 0.06, { map: sleeveTex, clearcoat: 1.0, clearcoatRoughness: 0.08, envMap: studio, envMapIntensity: 0.82 });
  // Subtle radial brushed aluminum top disc.
  const aluTex = canvasMap(256, 256, c => {
    c.fillStyle = '#d3d7db'; c.fillRect(0, 0, 256, 256);
    const rr = noise(89);
    for (let i = 0; i < 180; i++) {
      const a = i / 180 * Math.PI * 2, v = Math.round(202 + rr() * 34);
      c.strokeStyle = `rgba(${v},${v},${v},0.45)`; c.lineWidth = 2;
      c.beginPath(); c.moveTo(128, 128); c.lineTo(128 + Math.cos(a) * 140, 128 + Math.sin(a) * 140); c.stroke();
    }
  }, true);
  const aluTop = mat('#dfe3e7', 0.24, 0.96, { map: aluTex, envMap: studio, envMapIntensity: 0.9 });
  const bung = mat('#1d2024', 0.78);

  // Crimped cylindrical can profile with physical-height-proportional UVs so sleeve text never stretches.
  const prof = [
    [r * 0.74, 0], [r * 0.94, 0.1], [r, 0.45],
    [r, h * 0.14], [r * 0.93, h * 0.2], [r * 0.93, h * 0.25], [r, h * 0.31],
    [r, h - 0.65], [r * 0.96, h - 0.28], [r * 0.86, h], [r * 0.74, h - 0.04],
  ];
  const body = new THREE.Group();
  const canMesh = lathe(prof, sleeveMat, 0, y0, 0, 48);
  const cPos = canMesh.geometry.attributes.position, cUv = canMesh.geometry.attributes.uv;
  for (let i = 0; i < cPos.count; i++) cUv.setY(i, Math.max(0, Math.min(1, cPos.getY(i) / h)));
  cUv.needsUpdate = true;
  body.add(canMesh);
  // Bare brushed aluminium top disc with fine stamped cross-vent score lines.
  body.add(cyl(r * 0.77, 0.12, aluTop, 0, y0 + h - 0.1, 0, r * 0.77, 40));
  const scoreM = mat('#7c8288', 0.5, 0.75);
  body.add(
    box(r * 1.18, 0.035, 0.09, scoreM, 0, y0 + h - 0.025, 0),
    turn(box(r * 1.18, 0.035, 0.09, scoreM, 0, y0 + h - 0.025, 0), 0, Math.PI / 2),
  );
  // rubber seal bung at bottom
  body.add(cyl(r * 0.8, 0.3, bung, 0, y0 + 0.08, 0, r * 0.8, 32));
  g.add(body);

  // radial tinned leads at 2.54 mm pitch (+ leg longer when off the breadboard)
  const legLen = (x, tip) => {
    const start = y0 + 0.1, len = start - tip;
    return cyl(0.26, len, tin, x, (start + tip) / 2, 0, 0.26, 12);
  };
  g.add(legLen(-1.27, down ? IN : -5.6), legLen(1.27, down ? IN : -4.2));
  const lift = down ? 0 : 5.6;
  if (lift) for (const k of g.children) k.position.y += lift;

  return {
    pins: [
      { name: '+', label: 'anode (+), long leg', at: [-1.27, 0.5 + lift, 0], fit: 'leg', probe: 1.6 },
      { name: '-', label: 'cathode (-), stripe side', at: [1.27, 0.5 + lift, 0], fit: 'leg', probe: 1.6 },
    ],
    legs: true,
    hull: [[diam + 0.6, h + 1.8, diam + 0.6, 0, y0 + h / 2 + lift, 0]],
    update() {},
  };
}

/// Small modern home Wi-Fi router (120 x 85 x 28 mm, no brand name) with two antennas, rear Ethernet ports and live LEDs.
export function router(g) {
  const W = 120, D = 85, H = 28, BASE_H = 3.2;
  const topMat = plastic('#e2e6e9', 0.36, { clearcoat: 0.38, clearcoatRoughness: 0.28, envMap: studio, envMapIntensity: 0.45 });
  const trimMat = plastic('#c7cdd2', 0.44, { envMap: studio, envMapIntensity: 0.4 });
  const darkMat = plastic('#23272c', 0.42, { clearcoat: 0.3, envMap: studio, envMapIntensity: 0.48 });
  const visorMat = mat('#111418', 0.1, 0.1, { clearcoat: 1.0, clearcoatRoughness: 0.04, envMap: studio, envMapIntensity: 0.72 });
  const wanBlue = plastic('#1f6fd0', 0.38), lanYellow = plastic('#d8a620', 0.38);

  // sleek slightly rounded pillow housing on 4 rubber feet (lid top at y = H + 0.7, base bottom at y = BASE_H - 0.5)
  g.add(
    rbox(W - 3, 2.2, D - 3, 0.9, trimMat, 0, BASE_H + 0.6, 0, 3),
    rbox(W, H - BASE_H, D, 4.5, topMat, 0, BASE_H + (H - BASE_H) / 2, 0, 5),
    rbox(W - 14, 2.6, D - 12, 1.2, topMat, 0, H - 0.6, 0, 3),
  );
  // crisp recessed cooling vents seated cleanly on the raised lid top (y = H + 0.64)
  for (let i = 0; i < 16; i++) {
    g.add(rbox(2.0, 0.18, 18, 0.08, holeDark, -42 + i * 5.6, H + 0.64, -22, 1));
  }
  // front glossy smoked acrylic LED strip bezel + crisp icon legends
  g.add(rbox(88, 8.2, 1.4, 0.7, visorMat, 0, BASE_H + 10.2, D / 2 - 0.35, 3));
  const ledStrip = turn(label(80, 6.4, 0, BASE_H + 10.2, D / 2 + 0.38, 24, c => {
    c.fillStyle = '#0e1115'; c.fillRect(0, 0, 80, 6.4);
    ink(c, 'PWR', 12, 4.8, 1.9, { color: '#cfd5dc', weight: 700 });
    ink(c, 'WI-FI', 30, 4.8, 1.9, { color: '#cfd5dc', weight: 700 });
    ink(c, 'WAN', 48, 4.8, 1.9, { color: '#cfd5dc', weight: 700 });
    ink(c, 'LAN', 66, 4.8, 1.9, { color: '#cfd5dc', weight: 700 });
  }, { transparent: true, roughness: 0.15 }), 0);
  g.add(ledStrip);

  // live status LEDs (power + blinking Wi-Fi when clients > 0 + WAN + LAN indicators)
  const pwrMat = new THREE.MeshPhysicalMaterial({ color: '#e6f5ea', emissive: '#22e860', emissiveIntensity: 0, roughness: 0.25 });
  const wifiMat = new THREE.MeshPhysicalMaterial({ color: '#e6f5ff', emissive: '#22c2ff', emissiveIntensity: 0, roughness: 0.25 });
  const wanMat = new THREE.MeshPhysicalMaterial({ color: '#e6f5ea', emissive: '#22e860', emissiveIntensity: 0, roughness: 0.25 });
  g.add(
    live(rbox(4.6, 1.2, 0.65, 0.28, pwrMat, -28, BASE_H + 11.4, D / 2 + 0.42)),
    live(rbox(4.6, 1.2, 0.65, 0.28, wifiMat, -10, BASE_H + 11.4, D / 2 + 0.42)),
    live(rbox(4.6, 1.2, 0.65, 0.28, wanMat, 8, BASE_H + 11.4, D / 2 + 0.42)),
    rbox(4.6, 1.2, 0.65, 0.28, mat('#20262b', 0.4), 26, BASE_H + 11.4, D / 2 + 0.42),
  );

  // two articulated dipole antennas hinged on the outer rear corners (x = ±50, clear of all RJ45 ports)
  for (const s of [-1, 1]) {
    const ax = s * 50, az = -D / 2 - 2.2, ay = BASE_H + 11;
    g.add(
      turn(cyl(4.0, 5.2, darkMat, ax, ay, az + 1.8, 4.0, 24), Math.PI / 2),
      turn(cyl(3.0, 2.2, brassGold, ax, ay, az - 0.8, 3.0, 24), Math.PI / 2),
    );
    const whip = new THREE.Group(); whip.position.set(ax, ay, az - 1.8); whip.rotation.set(-0.18, 0, -s * 0.12);
    whip.add(
      lathe([[3.6, 0], [3.6, 12], [3.1, 18], [2.75, 108], [2.4, 114], [1.2, 116.5], [0, 117]], darkMat, 0, 0, 0, 28),
    );
    g.add(whip);
  }

  // rear ports centered cleanly between antennas (-42.4 .. +40.9, zero collision with ±50 antennas)
  const portY = BASE_H + 9.2, portZ = -D / 2 - 0.2;
  g.add(
    turn(cyl(4.2, 2.4, darkMat, -38, portY, portZ, 4.2, 24), Math.PI / 2),
    turn(cyl(2.4, 2.6, holeDark, -38, portY, portZ - 0.2, 2.4, 20), Math.PI / 2),
    turn(cyl(0.85, 2.8, nickel, -38, portY, portZ - 0.2, 0.85, 16), Math.PI / 2),
    turn(cyl(1.0, 0.6, holeDark, -31, portY - 1.5, portZ, 1.0, 16), Math.PI / 2),
  );
  const rj45 = (x, m) => {
    g.add(
      rbox(12.2, 10.6, 1.6, 0.3, m, x, portY, portZ + 0.3, 2),
      box(9.4, 7.6, 1.8, holeDark, x, portY + 0.3, portZ - 0.15),
    );
    for (let k = 0; k < 4; k++) g.add(box(0.45, 1.6, 0.3, brassGold, x - 2.4 + k * 1.6, portY + 3.0, portZ - 0.6));
  };
  rj45(-20, wanBlue);
  for (let i = 0; i < 4; i++) rj45(-5.5 + i * 13.4, lanYellow);

  // underside: 4 rubber feet, crisp vents, keyhole wall mounts, screw bosses & rating label flush on y = BASE_H - 0.52
  for (const x of [-48, 48]) for (const z of [-30, 30]) {
    g.add(lathe([[4.4, 0], [5.0, 0.8], [5.4, 3.2], [0, 3.2]], M.black, x, 0, z, 28));
  }
  for (let i = 0; i < 10; i++) g.add(rbox(2.0, 0.18, 22, 0.08, holeDark, -36 + i * 8, BASE_H - 0.52, 16, 1));
  for (const x of [-32, 32]) {
    g.add(cyl(3.2, 0.18, holeDark, x, BASE_H - 0.52, -21, 3.2, 16), rbox(2.6, 0.18, 5.2, 0.2, holeDark, x, BASE_H - 0.52, -25, 1));
  }
  const underLabel = label(58, 28, 0, BASE_H - 0.54, -12, 16, c => {
    c.fillStyle = '#f2f4f6'; c.fillRect(0, 0, 58, 28);
    ink(c, 'WI-FI ROUTER   MODEL R120', 29, 5.2, 3.0, { color: '#1b1e22', weight: 700 });
    c.fillStyle = '#1b1e22'; c.fillRect(4, 8.2, 50, 0.5);
    ink(c, 'INPUT: 12 V DC   1.0 A', 29, 12.6, 2.3, { color: '#2b3036', weight: 600 });
    ink(c, '2.4 GHz  802.11 b/g/n', 29, 17.2, 2.2, { color: '#2b3036', weight: 600 });
    ink(c, 'DEFAULT SSID: lab', 29, 22.0, 2.2, { color: '#2b3036', weight: 600 });
  });
  underLabel.rotation.x = Math.PI / 2;
  g.add(underLabel);

  let on = true, clients = 0;
  return {
    pins: [],
    hull: [[W, H, D, 0, H / 2, 0], [100, 120, 18, 0, 66, -D / 2 - 12]],
    update(s) {
      on = !!s.on;
      clients = s.clients || 0;
      pwrMat.emissiveIntensity = on ? 4.5 : 0;
      wanMat.emissiveIntensity = on ? 3.2 : 0;
      wifiMat.emissiveIntensity = on ? (clients > 0 ? 4.8 : 1.0) : 0;
    },
    frame() {
      if (!on || clients <= 0) return;
      const blink = Math.floor(performance.now() / 220) % 2;
      wifiMat.emissiveIntensity = blink ? 5.5 : 0.6;
    },
  };
}
