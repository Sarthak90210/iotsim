// Small through-hole parts: LED, RGB LED, resistor, buttons, knob, light and temperature sensors, buzzer.
// A part plugs in with its foot at y = 0; the legs go on below that into the breadboard.
import * as THREE from 'three';
import { M, mat, plastic, clear, studio, mesh, box, rbox, cyl, lathe, slab, tube, label, ink, print, roundRect, drill, live, grip, turn } from './kit.js';
import { to92, to92Pins } from './to92.js';

const IN = -5.5;                                          // how far a leg reaches into a hole
const square = (x, z, top, w = 0.5, down = IN) => box(w, top - down, w, M.tin, x, (top + down) / 2, z);
const plug = (name, text, x, z = 0) => ({ name, label: text, at: [x, 0.5, z], fit: 'leg', probe: 1.6 });
/// Parts lying on the bench keep their legs above it.
const stand = (g, spec, lift = 5.6) => {
  if (spec.pose.y > 0) return 0;
  for (const k of g.children) k.position.y += lift;
  return lift;
};
const lifted = (pins, y) => pins.map(p => ({ ...p, at: [p.at[0], p.at[1] + y, p.at[2]] }));

// Shared bright-metal and epoxy materials tuned for the pale neutral bench using kit.js studio env.
const smTin = mat('#dde1e5', 0.26, 0.92, { envMap: studio, envMapIntensity: 1.3 });
const smGold = mat('#ecc86e', 0.24, 0.94, { envMap: studio, envMapIntensity: 1.35 });
const smBrass = mat('#d1a850', 0.30, 0.9, { envMap: studio, envMapIntensity: 1.25 });
const smSolder = mat('#b2b8be', 0.22, 0.96, { envMap: studio, envMapIntensity: 0.95 });
// Soft Gaussian radial texture shared by additive LED inner glow points (automatically skipped by GTAOPass, raytrace.js and light.js).
const smGlowTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d'), g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0.0, 'rgba(255,255,255,1.0)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.82)');
  g.addColorStop(0.42, 'rgba(255,255,255,0.34)');
  g.addColorStop(0.70, 'rgba(255,255,255,0.08)');
  g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
})();
const smGlowPoint = (color, size, x, y, z) => {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
  const p = new THREE.Points(geo, new THREE.PointsMaterial({ map: smGlowTex, color, size, sizeAttenuation: true, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  p.position.set(x, y, z); p.renderOrder = 3; p.visible = false;
  return live(p);
};

/// Build a 5 mm LED epoxy lens (open-bottom dome lathe + flat-clipped bevelled flange).
function smLedLens(material, r = 2.5, cylH = 5.2, flangeR = 2.9, flatX = 2.5, flangeH = 1.0, seg = 36) {
  const clip = Math.abs(flatX), a = Math.acos(Math.min(1, clip / flangeR));
  const fs = new THREE.Shape();
  if (flatX >= 0) fs.absarc(0, 0, flangeR, a, Math.PI * 2 - a, false);
  else fs.absarc(0, 0, flangeR, Math.PI + a, Math.PI * 3 - a, false);
  fs.closePath();
  const flange = slab(fs, flangeH, material, 0, 0, 0, 0.08, seg);
  const pts = [[r, 0], [r, cylH]];
  for (let i = 1; i <= 14; i++) {
    const t = (i / 14) * (Math.PI / 2);
    pts.push([Math.max(0, r * Math.cos(t)), cylH + r * Math.sin(t)]);
  }
  const dome = lathe(pts, material, 0, flangeH, 0, seg);
  flange.castShadow = dome.castShadow = false;
  flange.receiveShadow = dome.receiveShadow = false;
  const grp = new THREE.Group();
  grp.add(flange, dome);
  return grp;
}

/// Stamped flat stopper shoulder just below an LED flange transitioning to the square pin.
function smLedLeg(x, topY, downY, z = 0) {
  const g = new THREE.Group();
  g.add(
    box(0.46, 0.42, 0.32, smTin, x, topY - 0.16, z),
    box(0.78, 0.44, 0.36, smTin, x, topY - 0.54, z),
    cyl(0.29, 0.24, smTin, x, topY - 0.84, z, 0.44, 4),
    box(0.46, topY - 0.92 - downY, 0.42, smTin, x, (topY - 0.92 + downY) / 2, z),
  );
  g.children[2].rotation.y = Math.PI / 4;
  return g;
}

/// The internal leadframe inside a 5 mm LED: anvil with reflector cup, stepped anode post, gold bond wire.
function leadFrame(g, y) {
  const cup = lathe([[0.0, 0.0], [0.28, 0.0], [0.56, 0.28], [0.76, 0.62], [0.84, 0.62], [0.68, 0.22], [0.46, -0.08], [0.0, -0.08]], smTin, 0.72, y + 3.45, 0, 24);
  g.add(
    slab([[-0.22, -0.3], [1.38, -0.3], [1.38, 0.3], [-0.22, 0.3]], 1.45, smTin, 0, y + 1.15, 0),
    slab([[-0.52, -0.26], [1.58, -0.26], [1.58, 0.26], [-0.52, 0.26]], 1.15, smTin, 0, y + 2.38, 0),
    cup,
    // stepped anode post sloping up on the left (-x)
    slab([[-1.52, -0.24], [-0.94, -0.24], [-0.94, 0.24], [-1.52, 0.24]], 2.15, smTin, 0, y + 1.15, 0),
    slab([[-1.52, -0.22], [-0.58, -0.22], [-0.58, 0.22], [-1.52, 0.22]], 0.95, smTin, 0, y + 3.05, 0),
    box(0.68, 0.42, 0.42, smTin, -1.16, y + 4.18, 0),
    // fine gold bond wire arcing from anode tip down into the die cup
    tube([[-0.98, y + 4.38, 0], [-0.45, y + 4.92, 0], [0.22, y + 4.65, 0], [0.72, y + 3.72, 0]], 0.036, smGold, 14, 6),
  );
}

export function led(g, spec) {
  const color = spec.props.color ?? '#ff3b2f', y = 2.2;
  const body = clear(color, 0.44, { emissive: color, emissiveIntensity: 0, roughness: 0.06, clearcoat: 1, clearcoatRoughness: 0.03, envMap: studio, envMapIntensity: 1.35, side: THREE.FrontSide });
  body.userData.ledLens = true;  // Lens opacity follows the LED current.
  const off = new THREE.Color('#2a2622'), lit = new THREE.Color(color), white = new THREE.Color('#ffffff');
  const lum = 0.2126 * lit.r + 0.7152 * lit.g + 0.0722 * lit.b;
  const die = new THREE.MeshBasicMaterial({ color: off });
  const core = smGlowPoint(lit.clone().lerp(white, 0.45), 3.2, 0.72, y + 3.96, 0);
  const scatter = smGlowPoint(lit, 6.2, 0.4, y + 4.3, 0);
  leadFrame(g, y);
  g.add(
    live(mesh(new THREE.BoxGeometry(0.38, 0.22, 0.38), die, 0.72, y + 3.66, 0)),
    scatter, core,
  );
  const shell = live(smLedLens(body, 2.5, 5.2, 2.9, 2.5, 1.0, 36));
  shell.position.y = y; shell.renderOrder = 2;
  const down = spec.pose.y > 0;
  g.add(shell, smLedLeg(-1.27, y, down ? IN : -5.6), smLedLeg(1.27, y, down ? IN : -4.1));
  const glow = new THREE.PointLight(color, 0, 120, 2); glow.position.set(0, y + 6.5, 0); glow.userData.candela = 0; g.add(live(glow));
  const h = stand(g, spec);
  return {
    pins: lifted([plug('A', 'anode, long leg', -1.27), plug('K', 'cathode, short leg', 1.27)], h), legs: true, hull: [[6, 11, 6, 0, 5.5 + h, 0]],
    update(s) {
      const b = Math.min(1, (s.ma || 0) / 16) ** 0.7;
      body.emissiveIntensity = b * (0.28 - 0.08 * lum); body.opacity = 0.44 + b * 0.08;
      core.visible = scatter.visible = b > 0.002;
      core.material.opacity = b * 0.95;
      scatter.material.opacity = b * (0.48 - 0.14 * lum);
      die.color.copy(off).lerp(lit, b).multiplyScalar(1 + b * 8.0);
      const cd = b * 0.14; glow.userData.candela = cd; glow.intensity = cd;
    },
  };
}

export function rgbLed(g, spec) {
  const y = 3.4, body = clear('#cdd5da', 0.30, { emissive: '#ffffff', emissiveIntensity: 0, roughness: 0.06, clearcoat: 1, clearcoatRoughness: 0.03, envMap: studio, envMapIntensity: 1.45, side: THREE.FrontSide });
  body.userData.ledLens = true;  // Lens opacity follows the LED current.
  // internal common-cathode leadframe: 4 rises inside the flange (-1.905, -0.635, 0.635, 1.905)
  const rises = [-1.905, -0.635, 0.635, 1.905];
  // wide common-cathode anvil carrying three reflector cups + three narrow anode posts
  g.add(
    slab([[-1.42, -0.28], [1.42, -0.28], [1.42, 0.28], [-1.42, 0.28]], 1.25, smTin, 0, y + 2.75, 0),
    box(0.55, 1.8, 0.38, smTin, -0.635, y + 1.85, 0),
    box(0.42, 2.75, 0.34, smTin, -1.905, y + 2.35, 0),
    box(0.42, 2.75, 0.34, smTin, 0.635, y + 2.35, 0),
    box(0.42, 2.75, 0.34, smTin, 1.905, y + 2.35, 0),
  );
  const dieX = [-0.88, 0, 0.88], dieHex = ['#ff2a22', '#26e044', '#2a7dff'];
  const dieMats = dieHex.map(hex => new THREE.MeshBasicMaterial({ color: '#242220' }));
  const dieLit = dieHex.map(hex => new THREE.Color(hex)), offCol = new THREE.Color('#242220'), white = new THREE.Color('#ffffff');
  dieX.forEach((dx, i) => {
    const cup = lathe([[0, 0], [0.24, 0], [0.42, 0.32], [0.46, 0.32], [0.34, 0.0], [0, -0.04]], smTin, dx, y + 3.98, 0, 18);
    const postX = [rises[0], rises[2], rises[3]][i];
    g.add(
      cup,
      live(mesh(new THREE.BoxGeometry(0.28, 0.16, 0.28), dieMats[i], dx, y + 4.08, 0)),
      tube([[postX, y + 3.72, 0], [(postX + dx) * 0.5, y + 4.82, 0.18], [dx, y + 4.18, 0]], 0.03, smGold, 12, 5),
    );
  });
  const core = smGlowPoint('#000000', 3.4, 0, y + 4.22, 0);
  const scatter = smGlowPoint('#000000', 6.4, 0, y + 4.5, 0);
  g.add(scatter, core);
  const shell = live(smLedLens(body, 2.5, 5.2, 2.9, -2.5, 1.0, 36));
  shell.position.y = y; shell.renderOrder = 2; g.add(shell);
  // 4 bent tinned legs with stamped shoulders; common cathode K (-1.27) longest when loose
  const pinsX = [-3.81, -1.27, 1.27, 3.81], down = spec.pose.y > 0;
  pinsX.forEach((x, i) => {
    const rx = rises[i], endY = down ? IN : (i === 1 ? -5.8 : -4.4);
    g.add(
      box(0.56, 0.46, 0.44, smTin, rx, y - 0.32, 0),
      tube([[rx, y + 1.05, 0], [rx, y - 0.42, 0], [(rx + x) * 0.5, y - 1.55, 0], [x, y - 2.65, 0], [x, endY, 0]], 0.23, smTin, 20, 8),
    );
  });
  const glow = new THREE.PointLight('#fff', 0, 120, 2); glow.position.set(0, y + 6.5, 0); glow.userData.candela = 0; g.add(live(glow));
  const h = stand(g, spec), c = new THREE.Color();
  return {
    pins: lifted([plug('R', 'red', -3.81), plug('K', 'common cathode, longest leg', -1.27), plug('G', 'green', 1.27), plug('B', 'blue', 3.81)], h), legs: true, hull: [[9, 12, 6, 0, 6 + h, 0]],
    update(s) {
      const v = (s.rgb || [0, 0, 0]).map(ma => Math.min(1, ma / 12) ** 0.8), top = Math.max(...v);
      c.setRGB(...v);
      const lum = top > 0 ? (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / top : 0;
      v.forEach((lv, i) => dieMats[i].color.copy(offCol).lerp(dieLit[i], lv).multiplyScalar(1 + lv * 7.5));
      core.visible = scatter.visible = top > 0.002;
      core.material.color.copy(c).lerp(white, 0.36); core.material.opacity = top * (0.85 - 0.22 * lum);
      scatter.material.color.copy(c); scatter.material.opacity = top * (0.42 - 0.14 * lum);
      // The channel values already include current. Keep the tinted resin
      // readable at low drive without adding a larger halo around the lens.
      body.emissive.copy(c); body.emissiveIntensity = 0.66 - 0.24 * lum; body.opacity = 0.30 + top * 0.12;
      glow.color.copy(c);
      const cd = top * 0.13; glow.userData.candela = cd; glow.intensity = cd;
    },
  };
}

const BANDS = ['#141414', '#6b3d19', '#b8271f', '#de7420', '#e8c42a', '#2f8a3b', '#1f57ad', '#71449f', '#7d8384', '#f0efe8'];
export function resistor(g, spec) {
  // two digits and a multiplier; gold and silver multiply by 0.1 and 0.01
  const [two, e] = (d => [+d[0].replace('.', ''), d[1] - 1])(Math.max(0.1, spec.props.ohms).toExponential(1).split('e'));
  const L = 6.3, prof = [
    [0.24, -L / 2], [0.58, -L / 2 + 0.04], [0.96, -L / 2 + 0.18], [1.22, -L / 2 + 0.42],
    [1.3, -L / 2 + 0.72], [1.26, -L / 2 + 1.15], [1.14, -L / 2 + 1.58], [1.05, -L / 2 + 1.98],
    [1.04, 0], [1.05, L / 2 - 1.98], [1.14, L / 2 - 1.58], [1.26, L / 2 - 1.15],
    [1.3, L / 2 - 0.72], [1.22, L / 2 - 0.42], [0.96, L / 2 - 0.18], [0.58, L / 2 - 0.04], [0.24, L / 2],
  ];
  const geo = new THREE.LatheGeometry(prof.map(p => new THREE.Vector2(p[0], p[1])), 32);
  // Compute arc-length UVs along the dog-bone profile so painted bands wrap seamlessly over curved shoulders
  const ringPts = prof.length, seg = 32, arc = [0];
  for (let i = 1; i < ringPts; i++) arc.push(arc[i - 1] + Math.hypot(prof[i][0] - prof[i - 1][0], prof[i][1] - prof[i - 1][1]));
  const totalArc = arc[ringPts - 1], uv = geo.attributes.uv;
  for (let s = 0; s <= seg; s++) for (let i = 0; i < ringPts; i++) uv.setXY(s * ringPts + i, arc[i] / totalArc, s / seg);
  geo.rotateZ(-Math.PI / 2);
  const paint = print(L, 1, 96, c => {
    const bg = c.createLinearGradient(0, 0, L, 0);
    bg.addColorStop(0, '#c8a872'); bg.addColorStop(0.2, '#dcc08d'); bg.addColorStop(0.5, '#d5b783'); bg.addColorStop(0.8, '#dcc08d'); bg.addColorStop(1, '#c8a872');
    c.fillStyle = bg; c.fillRect(0, 0, L, 1);
    const mult = e < 0 ? ['#c9a13c', '#c8cdd1'][-1 - e] : BANDS[e] || BANDS[0];
    [[0.85, 0.74, BANDS[Math.floor(two / 10)] || BANDS[0]], [1.98, 0.62, BANDS[two % 10]], [2.98, 0.62, mult], [4.74, 0.68, '#d4af4c']].forEach(([x, w, k]) => {
      c.fillStyle = k; c.fillRect(x, 0, w, 1);
    });
  });
  const skin = mat('#ffffff', 0.34, 0.04, { map: paint, clearcoat: 0.72, clearcoatRoughness: 0.16, envMap: studio, envMapIntensity: 0.65 });
  const y = 1.8;
  g.add(mesh(geo, skin, 0, y, 0));
  for (const s of [-1, 1]) {
    g.add(
      cyl(0.38, 0.18, smTin, s * (L / 2 + 0.04), y, 0, 0.29, 14).rotateZ(-s * Math.PI / 2),
      tube([[s * (L / 2 - 0.05), y, 0], [s * 4.1, y, 0], [s * 4.78, y - 0.12, 0], [s * 5.04, y - 0.55, 0], [s * 5.08, y - 1.25, 0], [s * 5.08, IN, 0]], 0.27, smTin, 28, 10),
    );
  }
  const h = stand(g, spec);
  return { pins: lifted([plug('1', 'leg 1', -5.08), plug('2', 'leg 2', 5.08)], h), legs: true, hull: [[11, 3, 3, 0, 1.8 + h, 0]], update() {} };
}

/// A rectifier in the DO-41 case: 5.2 mm long, 2.7 mm thick, satin black epoxy with crisp silver band at the cathode.
export function diode(g, spec) {
  const r = 1.35, y = 1.85;
  const wrap = print(8.48, 4.6, 100, c => {
    c.fillStyle = '#1d1e21'; c.fillRect(0, 0, 8.5, 4.6);
    // faint horizontal mould parting line along opposite sides
    c.fillStyle = 'rgba(0,0,0,0.45)'; c.fillRect(0, 0, 0.08, 4.6); c.fillRect(4.2, 0, 0.08, 4.6);
    // matte-silver painted cathode band at y = 0.28..1.16 (+x cathode end)
    const sg = c.createLinearGradient(0, 0.28, 0, 1.16);
    sg.addColorStop(0, '#a7aeb3'); sg.addColorStop(0.5, '#c7cdd1'); sg.addColorStop(1, '#a9b0b5');
    c.fillStyle = sg; c.fillRect(0, 0.28, 8.5, 0.88);
    // wrapped 1N4007 lettering on both sides (no brand logo)
    for (const x of [2.12, 6.36]) ink(c, '1N4007', x, 3.05, 0.98, { turn: -Math.PI / 2, color: '#bfc5c9', weight: 600 });
  });
  const skin = mat('#ffffff', 0.44, 0, { map: wrap, clearcoat: 0.22, clearcoatRoughness: 0.36, envMap: studio, envMapIntensity: 0.6 });
  const end = mat('#1d1e21', 0.44, 0, { clearcoat: 0.22, clearcoatRoughness: 0.36, envMap: studio, envMapIntensity: 0.6 });
  const body = new THREE.Group();
  body.add(cyl(r, 4.6, skin, 0, 0, 0, r, 48));
  const capTop = [[r, 0], [r - 0.07, 0.16], [r - 0.26, 0.28], [0.46, 0.3], [0.42, 0.22]];
  const capBot = capTop.map(([rx, hy]) => [rx, -hy]).reverse();
  body.add(lathe(capTop, end, 0, 2.3, 0, 48), lathe(capBot, end, 0, -2.3, 0, 48));
  body.rotation.z = -Math.PI / 2; body.position.y = y; g.add(body);
  for (const k of [1, -1]) g.add(tube([[k * 2.5, y, 0], [k * 3.9, y, 0], [k * 4.72, y - 0.1, 0], [k * 5.02, y - 0.5, 0], [k * 5.08, y - 1.2, 0], [k * 5.08, IN, 0]], 0.38, smTin, 32, 12));
  const h = stand(g, spec);
  return { pins: lifted([plug('A', 'anode', -5.08), plug('K', 'cathode, the end with the band', 5.08)], h), legs: true, hull: [[11, 3, 3, 0, 1.9 + h, 0]], update() {} };
}

export function button(g, spec) {
  // 6 x 6 mm tactile switch, straddling the breadboard's middle channel
  const legs = [['1', -2.54, 3.81], ['2', 2.54, 3.81], ['1b', -2.54, -3.81], ['2b', 2.54, -3.81]];
  const dark = plastic('#191b1f', 0.46, { clearcoat: 0.22, clearcoatRoughness: 0.46 });
  // Subtle satin stamped nickel-steel finish (matches Tactile_switches.jpg; avoids coarse striping)
  const brushTex = print(6, 6, 96, c => {
    c.fillStyle = '#d1d5da'; c.fillRect(0, 0, 6, 6);
    for (let i = 0; i < 420; i++) {
      const y = (i / 420) * 6, shade = 201 + ((i * 37) % 16);
      c.fillStyle = `rgba(${shade},${shade + 2},${shade + 4},0.45)`;
      c.fillRect((i * 1.7) % 6, y, 2.2 + (i % 3) * 1.1, 0.018);
    }
  });
  brushTex.wrapS = brushTex.wrapT = THREE.RepeatWrapping;
  brushTex.repeat.set(1 / 6, 1 / 6);
  brushTex.offset.set(0.5, 0.5);
  const plateTop = mat('#e4e8ec', 0.27, 0.94, { map: brushTex, envMap: studio, envMapIntensity: 1.2 });
  const plateMetal = mat('#d6dade', 0.25, 0.94, { envMap: studio, envMapIntensity: 1.2 });
  // Moulded base with corner stand-off feet, underside recess and side leg shoulders
  g.add(
    rbox(6.0, 3.22, 6.0, 0.2, dark, 0, 1.84, 0, 2),
    box(4.4, 0.08, 4.4, M.hole, 0, 0.23, 0),
  );
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.add(rbox(1.15, 0.28, 1.15, 0.06, dark, sx * 2.38, 0.14, sz * 2.38, 1));
  }
  for (const [, x, z] of legs) {
    const sz = Math.sign(z);
    g.add(rbox(0.96, 0.68, 0.42, 0.05, dark, x, 1.32, sz * 3.04, 1));
  }
  // Stamped steel top cover with punched centre bore and subtle bevel
  const topPlate = roundRect(6.14, 6.14, 0.26);
  drill(topPlate, 0, 0, 1.88);
  g.add(
    slab(topPlate, 0.28, plateTop, 0, 3.44, 0, 0.04, 24),
    cyl(1.86, 0.14, M.hole, 0, 3.44, 0, 1.86, 28),
  );
  // Four heat-stake black corner rivets protruding through the steel cover
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.add(
      cyl(0.56, 0.03, M.hole, sx * 2.02, 3.722, sz * 2.02, 0.56, 16),
      cyl(0.45, 0.24, dark, sx * 2.02, 3.72, sz * 2.02, 0.41, 16),
    );
  }
  // Four folded steel clamping lugs wrapping over the ±x side walls
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const cz = sz * 1.48;
    g.add(
      rbox(0.44, 0.24, 0.92, 0.05, plateMetal, sx * 2.94, 3.58, cz, 1),
      rbox(0.24, 2.48, 0.92, 0.05, plateMetal, sx * 3.08, 2.42, cz, 1),
      rbox(0.36, 0.22, 0.88, 0.04, plateMetal, sx * 2.94, 1.18, cz, 1),
    );
  }
  // Four flat stamped gull-wing/kinked legs reaching exact pin coordinates (±2.54, ±3.81)
  const legShape = new THREE.Shape([
    [2.9, 1.48], [3.38, 1.48], [3.56, 1.3], [3.62, 0.55], [4.08, -0.35],
    [3.88, -1.6], [3.95, IN + 0.55], [3.88, IN], [3.74, IN], [3.67, IN + 0.55],
    [3.6, -1.6], [3.8, -0.35], [3.34, 0.55], [3.28, 1.2], [2.9, 1.2],
  ].map(p => new THREE.Vector2(p[0], p[1])));
  const legGeo = new THREE.ExtrudeGeometry(legShape, { depth: 0.68, bevelEnabled: false });
  legGeo.translate(0, 0, -0.34);
  for (const [, x, z] of legs) {
    const o = mesh(legGeo, smTin, x, 0, 0);
    o.rotation.y = z > 0 ? -Math.PI / 2 : Math.PI / 2;
    g.add(o);
  }
  // Round plunger with softly rounded top edge inside its own named live group
  const cap = live(new THREE.Group());
  cap.name = 'button_cap_group';
  cap.position.set(0, 3.45, 0);
  const capMat = plastic(spec.props.color ?? '#202226', 0.36, { clearcoat: 0.25, clearcoatRoughness: 0.44 });
  cap.add(lathe([
    [0, -0.1], [1.79, -0.1], [1.79, 0.22], [1.74, 0.28], [1.74, 1.26],
    [1.69, 1.42], [1.56, 1.54], [1.38, 1.58], [0, 1.58],
  ], capMat, 0, 0, 0, 40));
  g.add(cap);
  const hold = grip(7, 4, 7, 0, 5, 0); g.add(hold);
  const h = stand(g, spec), rest = cap.position.y;
  return {
    pins: lifted(legs.map(([n, x, z]) => plug(n, n[0] === '1' ? 'side 1' : 'side 2', x, z)), h), legs: true, hull: [[6.4, 5, 6.4, 0, 2.6 + h, 0]],
    control: { mesh: hold, kind: 'press' }, update(s) { cap.position.y = rest - (s.value > 0.5 ? 0.4 : 0); },
  };
}

export function slideSwitch(g, spec) {
  // SS12D00: folded brushed nickel-steel shell crimped over a black base, ridged lever, 3 flat legs
  const dark = plastic('#181a1e', 0.46, { clearcoat: 0.22, clearcoatRoughness: 0.46 });
  // Subtle satin stamped nickel-steel finish (matches SS12D00 reference photos; avoids coarse striping)
  const shellTex = print(9, 5, 96, c => {
    c.fillStyle = '#d1d5da'; c.fillRect(0, 0, 9, 5);
    for (let i = 0; i < 420; i++) {
      const y = (i / 420) * 5, s = 200 + ((i * 29) % 16);
      c.fillStyle = `rgba(${s},${s + 2},${s + 4},0.42)`;
      c.fillRect((i * 2.1) % 9, y, 3.0 + (i % 3) * 1.4, 0.016);
    }
  });
  shellTex.wrapS = shellTex.wrapT = THREE.RepeatWrapping;
  shellTex.repeat.set(1 / 9, 1 / 5);
  shellTex.offset.set(0.5, 0.5);
  const steelTop = mat('#e4e8ec', 0.25, 0.94, { map: shellTex, envMap: studio, envMapIntensity: 1.25 });
  const steelSide = mat('#d6dade', 0.24, 0.94, { envMap: studio, envMapIntensity: 1.25 });
  const rim = roundRect(8.72, 4.38, 0.26);
  rim.holes.push(new THREE.Path(roundRect(4.5, 2.0, 0.16).getPoints(6).reverse()));
  // Moulded black base with underside solder pad collars
  g.add(
    rbox(8.16, 1.32, 3.9, 0.12, dark, 0, 0.72, 0, 2),
    box(6.4, 0.08, 2.4, M.hole, 0, 0.08, 0),
    slab(rim, 0.3, steelTop, 0, 3.7, 0, 0.08, 16),
    box(5.2, 0.24, 2.35, M.hole, 0, 3.44, 0),
  );
  // Folded outer steel walls and crimped bottom tabs locking under the black base
  for (const s of [-1, 1]) {
    g.add(
      rbox(8.58, 2.66, 0.28, 0.08, steelSide, 0, 2.55, s * 2.05, 2),
      rbox(0.28, 2.66, 4.1, 0.08, steelSide, s * 4.22, 2.55, 0, 2),
      // End crimp tabs tucked into base ends
      turn(rbox(0.26, 0.88, 1.5, 0.06, steelSide, s * 4.18, 0.82, 0, 1), 0, 0, -s * 0.22),
    );
    for (const x of [-2.85, 2.85]) {
      g.add(
        rbox(1.26, 0.92, 0.26, 0.05, steelSide, x, 0.96, s * 2.05, 1),
        turn(rbox(1.24, 0.65, 0.24, 0.05, steelSide, x, 0.38, s * 1.9, 1), s * 0.45),
      );
    }
  }
  // Three flat stamped tinned legs with base collars and tapered tips
  for (const x of [-2.54, 0, 2.54]) {
    const t = cyl(0.32, 0.45, smTin, x, IN + 0.22, 0, 0.14, 4);
    t.rotation.set(Math.PI, Math.PI / 4, 0);
    g.add(
      box(0.95, 0.18, 1.15, smTin, x, 0.11, 0),
      box(0.56, 0.6 - (IN + 0.45), 0.28, smTin, x, (0.6 + IN + 0.45) / 2, 0),
      t,
    );
  }
  // Smooth chamfered SS12D00 slider lever + internal shutter plate in its own named live group
  const knob = live(new THREE.Group());
  knob.name = 'slide_lever_group';
  knob.position.set(0, 3.55, 0);
  knob.add(
    box(4.6, 0.26, 1.88, dark, 0, -0.02, 0),
    rbox(1.9, 3.85, 1.72, 0.16, dark, 0, 1.92, 0, 2),
  );
  // subtle shallow grip grooves on the sides of the upper knob
  for (let i = 0; i < 3; i++) {
    knob.add(rbox(1.98, 0.14, 1.76, 0.05, dark, 0, 2.3 + i * 0.46, 0, 1));
  }
  g.add(knob);
  const hold = grip(10, 6, 6, 0, 5, 0); g.add(hold);
  const h = stand(g, spec);
  return {
    pins: lifted([plug('A', 'left contact', -2.54), plug('C', 'common', 0), plug('B', 'right contact', 2.54)], h), legs: true, hull: [[8.7, 5, 4.6, 0, 2.5 + h, 0]],
    control: { mesh: hold, kind: 'toggle' }, update(s) { knob.position.x = s.value > 0.5 ? 1.15 : -1.15; },
  };
}

export function pot(g, spec) {
  // 9.5 mm blue breadboard trimmer pot (matches 10K_trimpot.jpg)
  const blueHex = '#2e7fd0';
  const blue = plastic(blueHex, 0.42, { clearcoat: 0.24, clearcoatRoughness: 0.42 });
  const darkBlue = plastic('#1e5d9e', 0.48, { clearcoat: 0.18, clearcoatRoughness: 0.5 });
  const y = 1.1, ohms = spec.props.ohms ?? 10000, e = Math.max(0, Math.floor(Math.log10(ohms)) - 1);
  const code = `P ${Math.round(ohms / 10 ** e)}${e}`;
  // Square body with subtle chamfered edges, raised side flanges, four corner feet and underside recess
  g.add(
    rbox(9.5, 4.65, 9.5, 0.28, blue, 0, y + 2.325, 0, 3),
    box(8.1, 0.1, 8.1, darkBlue, 0, y + 0.02, 0),
    rbox(0.35, 0.55, 9.48, 0.06, blue, -4.575, y + 4.82, 0, 1),
    rbox(0.35, 0.55, 9.48, 0.06, blue, 4.575, y + 4.82, 0, 1),
    cyl(0.24, 0.04, darkBlue, 3.65, y + 4.66, 3.5, 0.22, 12),
  );
  for (const x of [-4.12, 4.12]) for (const z of [-4.12, 4.12]) {
    g.add(rbox(1.25, 0.85, 1.25, 0.14, blue, x, y - 0.36, z, 2));
  }
  // Moulded/embossed marking on the front wall ("P 103" / "711C" with bevel highlight & shadow)
  g.add(turn(label(8.2, 4.1, 0, y + 2.35, 4.762, 48, c => {
    c.fillStyle = blueHex; c.fillRect(0, 0, 8.2, 4.1);
    ink(c, code, 4.1 + 0.08, 1.35 + 0.08, 1.65, { color: '#6baae8', weight: 700 });
    ink(c, code, 4.1, 1.35, 1.65, { color: '#1b5086', weight: 700 });
    ink(c, '711C', 4.1 + 0.07, 2.95 + 0.07, 1.35, { color: '#6baae8', weight: 600 });
    ink(c, '711C', 4.1, 2.95, 1.35, { color: '#1b5086', weight: 600 });
  }), 0));
  // Three round tinned pins with brass/tin underside seating collars and tapered tips
  for (const x of [-2.54, 0, 2.54]) {
    const tip = cyl(0.29, 0.45, smTin, x, IN + 0.22, 0, 0.12, 12);
    tip.rotation.x = Math.PI;
    g.add(
      cyl(0.62, 0.24, smBrass, x, y - 0.08, 0, 0.56, 16),
      cyl(0.29, y - (IN + 0.44), smTin, x, (y + IN + 0.44) / 2, 0, 0.29, 14),
      tip,
    );
  }
  // Tapered vertically-fluted finger knob with recessed rim dish and slotted boss (own named live group)
  const knob = live(new THREE.Group());
  knob.name = 'pot_knob_group';
  knob.position.set(0, y + 4.65, 0);
  const ribs = 44, steps = ribs * 3, flutePts = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const r = 4.06 + 0.26 * Math.pow(0.5 + 0.5 * Math.cos(ribs * a), 0.78);
    flutePts.push(new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r));
  }
  const flutes = new THREE.ExtrudeGeometry(new THREE.Shape(flutePts), { depth: 4.35, bevelEnabled: false, steps: 4 });
  flutes.rotateX(-Math.PI / 2);
  const P = flutes.attributes.position;
  for (let i = 0; i < P.count; i++) {
    const k = 1 - 0.145 * (P.getY(i) / 4.35);
    P.setX(i, P.getX(i) * k);
    P.setZ(i, P.getZ(i) * k);
  }
  flutes.computeVertexNormals();
  // Two bevelled D-shaped half-cylinders forming the screwdriver slot inside the top dish
  const dHalf = side => {
    const s = new THREE.Shape(), r = 2.65, gap = 0.58;
    const a = Math.acos(gap / r);
    s.absarc(0, 0, r, side > 0 ? -a : Math.PI - a, side > 0 ? a : Math.PI + a, false);
    s.closePath();
    return slab(s, 0.92, blue, 0, 4.98, 0, 0.08, 20);
  };
  knob.add(
    cyl(4.36, 0.22, darkBlue, 0, 0.06, 0, 4.36, 48),
    mesh(flutes, blue, 0, 0.1, 0),
    lathe([
      [3.74, 4.32], [3.68, 4.45], [3.74, 4.6], [3.7, 5.75], [3.58, 5.98],
      [3.35, 6.06], [3.12, 5.98], [3.0, 5.78], [2.98, 4.96], [0, 4.96],
    ], blue, 0, 0, 0, 48),
    box(1.18, 0.06, 5.3, darkBlue, 0, 4.99, 0),
    dHalf(1), dHalf(-1),
    slab([[0.85, -1.0], [2.15, 0], [0.85, 1.0]], 0.1, M.white, 0, 5.9, 0),
  );
  g.add(knob);
  const hold = grip(10, 8, 10, 0, 8.6, 0); g.add(hold);
  const h = stand(g, spec);
  return {
    pins: lifted([plug('1', 'end 1', -2.54), plug('W', 'wiper', 0), plug('2', 'end 2', 2.54)], h), legs: true, hull: [[9.6, 5, 9.6, 0, 3.4 + h, 0], [8, 7, 8, 0, 9 + h, 0]],
    control: { mesh: hold, kind: 'turn' }, update(s) { knob.rotation.y = Math.PI / 2 + (0.5 - (s.value ?? 0.5)) * 4.7; },
  };
}

export function ldr(g, spec) {
  // GL55xx photoresistor: oval cream ceramic disc with silver electrodes, red-orange CdS serpentine track under clear epoxy
  const y = 3.6, W = 5.1, D = 4.2, T = 1.65;
  const discShape = roundRect(W, D, 2.05);
  const ceramic = mat('#e5d8ba', 0.38, 0, { clearcoat: 0.72, clearcoatRoughness: 0.18, envMap: studio, envMapIntensity: 0.6 });
  g.add(slab(discShape, T, ceramic, 0, y - T / 2, 0, 0.22, 24));
  const drawTrack = (c, onlyTrack) => {
    if (onlyTrack) { c.fillStyle = '#000000'; c.fillRect(0, 0, W, D); }
    else {
      c.fillStyle = '#e8dec2'; c.fillRect(0, 0, W, D);
      // outer silver comb electrodes on left and right margins + solder dots
      c.fillStyle = '#c4c9cd';
      c.beginPath(); c.arc(W / 2, D / 2, 1.95, 0.42 * Math.PI, 1.58 * Math.PI, false); c.lineTo(1.2, 0.6); c.lineTo(1.2, D - 0.6); c.closePath(); c.fill();
      c.beginPath(); c.arc(W / 2, D / 2, 1.95, -0.42 * Math.PI, 0.42 * Math.PI, false); c.lineTo(W - 1.2, D - 0.6); c.lineTo(W - 1.2, 0.6); c.closePath(); c.fill();
      // silver ceramic electrode face under the serpentine CdS window
      c.fillStyle = '#d3d7da'; c.beginPath(); c.roundRect(0.68, 0.56, W - 1.36, D - 1.12, 0.95); c.fill();
    }
    // rich brick/burgundy red-orange CdS meandering serpentine track (matches Photoresistor.jpg)
    c.strokeStyle = onlyTrack ? '#ffba52' : '#a32c14'; c.lineWidth = 0.29; c.lineCap = c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(1.05, 0.86); c.lineTo(3.88, 0.86); c.lineTo(3.88, 1.38); c.lineTo(1.22, 1.38);
    c.lineTo(1.22, 1.9); c.lineTo(3.88, 1.9); c.lineTo(3.88, 2.42); c.lineTo(1.22, 2.42);
    c.lineTo(1.22, 2.94); c.lineTo(3.88, 2.94); c.lineTo(3.88, 3.36); c.lineTo(1.05, 3.36);
    c.stroke();
    // outer CdS border frame separating the track from the electrode leads
    c.strokeStyle = onlyTrack ? '#ffa83d' : '#85200b'; c.lineWidth = 0.22;
    c.beginPath(); c.roundRect(0.84, 0.66, W - 1.68, D - 1.32, 0.82); c.stroke();
  };
  const faceGeo = new THREE.ShapeGeometry(roundRect(W - 0.44, D - 0.44, 1.83), 24);
  const pos = faceGeo.attributes.position, uv = faceGeo.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, (pos.getX(i) + W / 2) / W, (pos.getY(i) + D / 2) / D);
  const topTex = print(W, D, 140, c => drawTrack(c, false));
  const glowTex = print(W, D, 140, c => drawTrack(c, true));
  const track = mat('#ffffff', 0.28, 0, { map: topTex, emissiveMap: glowTex, emissive: '#ffcf7d', emissiveIntensity: 0, clearcoat: 0.9, clearcoatRoughness: 0.08, polygonOffset: true, polygonOffsetFactor: -2 });
  const face = live(mesh(faceGeo, track, 0, y + T / 2 + 0.015, 0)); face.rotation.x = -Math.PI / 2; face.castShadow = false;
  // metallic domed solder fillets where the leads pass through (curved normals avoid flat white clipping)
  for (const sx of [-1.7, 1.7]) {
    const dot = lathe([[0.43, 0], [0.42, 0.06], [0.35, 0.13], [0.22, 0.19], [0, 0.21]], smSolder, sx, y + T / 2 + 0.015, 0, 20);
    dot.castShadow = false; g.add(dot);
  }
  // thin glossy clear epoxy dome glaze catching sharp specular reflections without washing out the track
  const glaze = mesh(new THREE.SphereGeometry(1, 28, 12, 0, Math.PI * 2, 0, Math.PI / 2), clear('#fffef8', 0.08, { roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.03, envMap: studio, envMapIntensity: 1.25, side: THREE.FrontSide }), 0, y + T / 2 + 0.01, 0);
  glaze.scale.set(W / 2 - 0.18, 0.42, D / 2 - 0.18); glaze.castShadow = false; glaze.receiveShadow = false;
  g.add(face, glaze);
  // tiny brown epoxy bead collars and curved bright tinned wire legs
  for (const s of [-1, 1]) g.add(
    cyl(0.42, 0.3, smTin, s * 1.7, y - T / 2 - 0.08, 0, 0.34, 12),
    tube([[s * 1.7, y - T / 2 + 0.1, 0], [s * 1.7, y - 1.35, 0], [s * 1.27, y - 2.65, 0], [s * 1.27, IN, 0]], 0.26, smTin, 18, 8),
  );
  const hold = grip(7, 6, 7, 0, y + 1, 0); g.add(hold);
  const h = stand(g, spec);
  return {
    pins: lifted([plug('1', 'leg 1', -1.27), plug('2', 'leg 2', 1.27)], h), legs: true, hull: [[5.4, 6, 5.4, 0, 3 + h, 0]],
    control: { mesh: hold, kind: 'turn', text: v => `${Math.round(10 ** (v * 4))} lux` }, update(s) { track.emissiveIntensity = (s.value ?? 0.5) ** 2 * 0.85; },
  };
}

export function tmp36(g, spec) {
  const y = 1.4;
  to92(g);
  g.add(turn(label(3.8, 3.2, 0, y + 4.9, 1.35, 110, c => {
    ink(c, 'TMP', 1.9, 0.72, 0.74, { color: '#ced3d6', weight: 600 });
    ink(c, '36GZ', 1.9, 1.48, 0.7, { color: '#bcc2c6', weight: 600 });
    ink(c, '#2415', 1.9, 2.18, 0.56, { color: '#a5acb0', weight: 500 });
    ink(c, '481203', 1.9, 2.76, 0.5, { color: '#969da2', weight: 500 });
  }, { transparent: true, depthWrite: false })));
  const hold = grip(6, 6, 6, 0, y + 5, 0); g.add(hold);
  const h = stand(g, spec);
  return {
    pins: to92Pins([['V+', 'power'], ['OUT', '10 mV per degree, 0.5 V at 0 °C'], ['GND', 'ground']], h), legs: true, hull: [[5.5, 7, 5, 0, 5 + h, 0]],
    control: { mesh: hold, kind: 'turn', text: v => `${(v * 165 - 40).toFixed(1)} °C` }, update() {},
  };
}

export function buzzer(g, spec) {
  // 12 x 9.5 mm black moulded ABS can with horizontal seam groove, recessed sound aperture over bronze piezo disc, ring sticker and + mark
  const y0 = 0.5, H = 9.5, R = 6.0, holeR = 1.3;
  const shellMat = mat('#1d1f23', 0.44, 0, { clearcoat: 0.24, clearcoatRoughness: 0.34, envMap: studio, envMapIntensity: 0.65 });
  const canProf = [
    [0.0, 0.0], [5.55, 0.0], [5.85, 0.16], [R, 0.42],
    [R, 3.82], [5.82, 3.92], [5.82, 4.18], [R, 4.28],
    [R, H - 0.38], [5.88, H - 0.12], [5.62, H],
    [holeR + 0.18, H], [holeR + 0.02, H - 0.08], [holeR, H - 0.26], [holeR, H - 2.1], [0.0, H - 2.1],
  ];
  g.add(
    lathe(canProf, shellMat, 0, y0, 0, 48),
    cyl(holeR + 0.02, 0.18, smBrass, 0, y0 + H - 1.98, 0, holeR + 0.02, 24),
  );
  // matte white ring label sticker with real open center hole and + sign on the positive (-x) side
  const sticker = label(10.0, 10.0, 0, y0 + H + 0.02, 0, 64, c => {
    c.clearRect(0, 0, 10, 10);
    c.fillStyle = '#f2f1ec'; c.beginPath(); c.arc(5, 5, 4.9, 0, Math.PI * 2); c.fill();
    c.strokeStyle = '#c9c8c0'; c.lineWidth = 0.12; c.beginPath(); c.arc(5, 5, 4.45, 0, Math.PI * 2); c.stroke();
    // bold + mark on the positive (-x) pin side
    c.fillStyle = '#1f2226';
    c.fillRect(1.85, 4.82, 1.35, 0.36); c.fillRect(2.345, 4.32, 0.36, 1.35);
    c.strokeStyle = '#2c3036'; c.lineWidth = 0.14; c.beginPath(); c.arc(2.525, 5.0, 1.02, 0, Math.PI * 2); c.stroke();
    // punch out center sound aperture so the bronze piezo disc inside stays visible
    c.globalCompositeOperation = 'destination-out';
    c.beginPath(); c.arc(5, 5, 1.52, 0, Math.PI * 2); c.fill();
  }, { alphaTest: 0.5, roughness: 0.65 });
  g.add(sticker);
  // two round chamfered bright tinned pins at ±3.81 mm
  for (const x of [-3.81, 3.81]) g.add(cyl(0.36, y0 + 0.35 - IN, smTin, x, (y0 + 0.35 + IN) / 2, 0, 0.36, 14), cyl(0.24, 0.32, smTin, x, IN - 0.15, 0, 0.36, 14));
  const rings = [0, 1].map(() => { const r = live(mesh(new THREE.TorusGeometry(1, 0.08, 6, 48), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0 }), 0, 11, 0)); r.rotation.x = Math.PI / 2; r.castShadow = false; r.receiveShadow = false; r.visible = false; g.add(r); return r; });
  const h = stand(g, spec);
  return {
    pins: lifted([plug('+', 'positive', -3.81), plug('-', 'negative', 3.81)], h), legs: true, hull: [[12, 10, 12, 0, 5 + h, 0]], sound: true,
    update(s) { const t = performance.now() / 700, on = !!s.hz; rings.forEach((r, i) => { r.visible = on; if (!on) return; const f = (t + i / 2) % 1; r.scale.setScalar(2 + f * 12); r.material.opacity = (1 - f) * 0.5; }); },
  };
}
