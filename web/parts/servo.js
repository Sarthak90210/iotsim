// SG90 class micro servo: 22.8 x 12.2 x 22.7 mm glossy clear tinted polystyrene case
// in three mouldings with motor, gear train, potentiometer and PCB inside.
import * as THREE from 'three';
import { M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, tube, label, ink, print, gearShape, roundRect, drill, live, grip } from './kit.js';

const SHAFT = 5.9;                                        // the output shaft sits off centre
const WIRE = { GND: '#723d20', 'V+': '#df3026', SIG: '#f89c1c', FB: '#f2f4f7' };
const SAYS = { GND: 'ground, brown', 'V+': '5 V, red', SIG: 'signal, orange', FB: 'position feedback, white' };

/// A hollow rounded rectangular perimeter wall standing `h` tall from height `y`, avoiding
/// fake internal horizontal shelves inside stacked clear mouldings.
function shellWall(h, y, w = 22.8, d = 12.2, r = 0.32, wall = 0.85) {
  const s = roundRect(w, d, r);
  s.holes.push(roundRect(w - wall * 2, d - wall * 2, Math.max(0.12, r - 0.1)));
  return slab(s, h, null, 0, y, 0, 0.08, 6);
}

/// The mounting ears: a flanged frame round the case with a hole and open end slot.
/// Inner cutout matches the case perimeter (22.76 x 12.16 mm) so ears never double-overlap the walls.
function ears() {
  const s = new THREE.Shape(), X = 16.15, Z = 6.1, hole = 13.9, r = 1.05, gap = 0.65, a = Math.asin(gap / r);
  s.moveTo(-X, -Z); s.lineTo(X, -Z); s.lineTo(X, -gap); s.absarc(hole, 0, r, -a, a - Math.PI * 2, true); s.lineTo(X, gap);
  s.lineTo(X, Z); s.lineTo(-X, Z); s.lineTo(-X, gap); s.absarc(-hole, 0, r, Math.PI - a, -Math.PI + a, true); s.lineTo(-X, -gap); s.closePath();
  s.holes.push(roundRect(22.76, 12.16, 0.3));
  return s;
}

/// The triangular stiffening web under an ear, against the end wall.
const gusset = (side, m, z) => mesh(new THREE.ExtrudeGeometry(new THREE.Shape([[0, 0], [side * 2.1, 0], [0, -2.5]].map(p => new THREE.Vector2(...p))), { depth: 0.85, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.08, bevelOffset: -0.08, bevelSegments: 1 }), m, side * 11.3, 15.9, z - 0.425);

/// Soft PVC flat ribbon of genuinely round wires fused lightly side by side.
/// `pitch(f)` gives centre-to-centre spacing at fraction f, fanning out to the Dupont socket.
function ribbon(g, path, colours, pitch) {
  const curve = new THREE.CatmullRomCurve3(path.map(p => new THREE.Vector3(...p)), false, 'centripetal');
  const n = 64, rad = 0.61, m = 14, mid = (colours.length - 1) / 2;
  const pvc = c => mat(c, 0.34, 0, { clearcoat: 0.55, clearcoatRoughness: 0.26, specularIntensity: 0.65 });
  const len = curve.getLength();
  colours.forEach((colour, i) => {
    const pos = [], uvs = [], index = [];
    for (let k = 0; k <= n; k++) {
      const f = k / n, p = curve.getPointAt(f), t = curve.getTangentAt(f);
      p.y = Math.max(rad + 0.08, p.y);
      const side = new THREE.Vector3(t.z, 0, -t.x).normalize();
      const up = new THREE.Vector3().crossVectors(t, side).normalize();
      const o = (i - mid) * pitch(f);
      for (let j = 0; j <= m; j++) {
        const a = (j / m) * Math.PI * 2;
        const cu = Math.cos(a) * rad, cv = Math.sin(a) * rad;
        pos.push(
          p.x + side.x * (o + cu) + up.x * cv,
          p.y + side.y * (o + cu) + up.y * cv,
          p.z + side.z * (o + cu) + up.z * cv,
        );
        uvs.push(f * len / 4, j / m);
      }
    }
    const stride = m + 1;
    for (let k = 0; k < n; k++) {
      for (let j = 0; j < m; j++) {
        const a = k * stride + j, b = a + stride;
        index.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    g.add(mesh(geometry, pvc(colour)));
  });
}

/// Tinted glossy polystyrene in two order-independent layers:
/// 1. Beer-Lambert absorption (multiplicative, darker at grazing angles and wall overlaps).
/// 2. Pure physically-based GGX + clearcoat specular reflection (additive over black base,
///    so highlights are sharp bright white room/window reflections with zero murkiness).
const absorb = (tint, exp = 0.78, floor = 0.42, side = THREE.FrontSide) => new THREE.ShaderMaterial({
  uniforms: { tint: { value: new THREE.Color().setRGB(...tint) }, exp: { value: exp }, flr: { value: floor } },
  vertexShader: 'varying vec3 n; varying vec3 v; void main() { vec4 p = modelViewMatrix * vec4(position, 1.0); n = normalMatrix * normal; v = -p.xyz; gl_Position = projectionMatrix * p; }',
  fragmentShader: 'uniform vec3 tint; uniform float exp; uniform float flr; varying vec3 n; varying vec3 v; void main() { float c = abs(dot(normalize(n), normalize(v))); vec3 t = pow(tint, vec3(exp / max(c, flr))); gl_FragColor = vec4(t, 1.0);\n#include <colorspace_fragment>\n}',
  blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor,
  transparent: true, depthWrite: false, side,
});

/// A crisp stepped lip just proud of the case: the parting seam between two mouldings.
function seam(m, y) {
  const s = roundRect(22.92, 12.32, 0.34);
  s.holes.push(roundRect(22.28, 11.68, 0.2));
  return slab(s, 0.22, m, 0, y - 0.11, 0, 0, 5);
}

/// Grazing-angle internal edge glow so moulded walls and ribs catch light like clear polystyrene.
const rimEdge = (color, power = 4.6, gain = 0.36) => new THREE.ShaderMaterial({
  uniforms: { col: { value: new THREE.Color(color) }, pwr: { value: power }, gain: { value: gain } },
  vertexShader: 'varying vec3 n; varying vec3 v; void main() { vec4 p = modelViewMatrix * vec4(position, 1.0); n = normalMatrix * normal; v = -p.xyz; gl_Position = projectionMatrix * p; }',
  fragmentShader: 'uniform vec3 col; uniform float pwr; uniform float gain; varying vec3 n; varying vec3 v; void main() { float f = pow(1.0 - abs(dot(normalize(n), normalize(v))), pwr); gl_FragColor = vec4(col * f * gain, 1.0);\n#include <colorspace_fragment>\n}',
  blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, side: THREE.DoubleSide,
});

const glossLayer = () => mat('#000000', 0.04, 0, {
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  clearcoat: 1.0, clearcoatRoughness: 0.03, ior: 1.59,
  specularIntensity: 1.0, specularColor: '#f4f8ff', envMapIntensity: 2.25,
});

function glaze(tint, rimColor, rimPower = 4.6, rimGain = 0.36, exp = 0.78, floor = 0.42, side = THREE.FrontSide) {
  const dye = absorb(tint, exp, floor, side), gloss = glossLayer(), rim = rimEdge(rimColor, rimPower, rimGain);
  return (g, shape, withRim = true) => {
    shape.material = dye; shape.renderOrder = 1; shape.castShadow = false; shape.receiveShadow = false;
    const top = shape.clone(); top.material = gloss; top.renderOrder = 3; top.castShadow = false; top.receiveShadow = false;
    g.add(shape, top);
    if (withRim) {
      const edge = shape.clone(); edge.material = rim; edge.renderOrder = 2; edge.castShadow = false; edge.receiveShadow = false;
      g.add(edge);
    }
  };
}

function insides(g, metal) {
  // Rich warm machined brass for fbservo; clean milky nylon for SG90 so gears read faintly through royal-blue shell.
  const tooth = metal
    ? mat('#f0c248', 0.24, 0.88, { envMapIntensity: 1.75 })
    : mat('#dce0e8', 0.52, 0);
  const can = metal
    ? mat('#ccd1d6', 0.28, 0.86, { envMapIntensity: 1.35 })
    : mat('#9aa4b2', 0.42, 0.72, { envMapIntensity: 1.05 });
  const pinionBrass = metal
    ? mat('#f4cb54', 0.2, 0.9, { envMapIntensity: 1.8 })
    : mat('#b4a274', 0.45, 0.65, { envMapIntensity: 0.95 });
  // DC motor can, bronze bearing collar, pinion shaft, cream end-bell and solder tabs
  g.add(
    cyl(4.1, 11.4, can, -5.6, 8.3, 0, 4.1, 28),
    cyl(3.2, 0.9, pinionBrass, -5.6, 14.3, 0, 3.2, 20),
    cyl(0.55, 4.6, M.steel, -5.6, 16.5, 0, 0.55, 10),
    cyl(4.0, 1.3, mat(metal ? '#e2ddcc' : '#bebeb8', 0.62), -5.6, 2.75, 0, 4.0, 24),
    box(3.4, 0.55, 6.8, mat(metal ? '#e5c156' : '#b29e66', 0.35, 0.8), -5.6, 2.15, 0),
  );
  // Green control PCB, controller IC, SMD caps/resistors and motor wire leads
  g.add(
    box(20.6, 0.85, 10.2, mat(metal ? '#206b3f' : '#1b5834', 0.48, 0, { clearcoat: 0.4 }), 0, 1.65, 0),
    rbox(5.0, 1.15, 4.2, 0.1, M.epoxy, 3.4, 2.65, 0.4, 1),
    box(2.2, 0.8, 1.2, mat('#c89c52', 0.4, 0.8), 7.8, 2.4, -2.5),
  );
  for (let i = 0; i < 5; i++) g.add(box(0.85, 0.48, 1.35, M.tin, -1 + i * 2.35, 2.3, -3.4));
  // Thin internal wires connecting motor end-bell to PCB
  g.add(
    tube([[-5.6, 2.4, 3.2], [-3.2, 2.4, 4.1], [-0.4, 2.1, 3.6]], 0.24, mat('#c4241a', 0.45), 10, 6),
    tube([[-5.6, 2.4, -3.2], [-3.2, 2.4, -4.1], [-0.4, 2.1, -3.6]], 0.24, mat('#2a2d30', 0.5), 10, 6),
  );
  if (metal) g.add(tube([[5.9, 9.2, 3.5], [8.5, 6.2, 3.6], [10.4, 4.8, 2.2]], 0.24, mat('#e4e2da', 0.4), 10, 6));
  // Feedback potentiometer body under the output shaft (satin slate body + brushed collar + phenolic wafer)
  g.add(
    cyl(4.4, 5.8, mat(metal ? '#484c54' : '#3a404a', 0.46, 0.15), SHAFT, 10.7, 0, 4.4, 24),
    cyl(4.48, 0.55, mat(metal ? '#b8bdc4' : '#8e96a0', 0.34, 0.72), SHAFT, 13.45, 0, 4.48, 24),
    cyl(3.6, 0.48, mat('#b87c3e', 0.46), SHAFT, 13.95, 0, 3.6, 20),
    cyl(1.6, 9.4, tooth, SHAFT, 17.6, 0, 1.6, 16),
    cyl(0.40, 6.2, M.steel, -1.1, 20.4, 1.0, 0.40, 12),
    cyl(0.40, 6.2, M.steel, 1.9, 20.4, -2.4, 0.40, 12),
  );
  // Each compound wheel shares one pivot. Size the pitch circles from the
  // actual shaft spacing and align a tooth with the opposite gap at zero.
  const shafts = [[-5.6, 0], [-1.1, 1], [1.9, -2.4], [SHAFT, 0]].map(([x, z], i) => {
    const pivot = live(new THREE.Group());
    pivot.name = 'servo_gear_' + i;
    pivot.position.set(x, 0, z);
    g.add(pivot);
    return pivot;
  });
  const ratios = [0, 0, 0, 1];
  function pair(i, drive, driven, y) {
    const a = shafts[i], b = shafts[i + 1];
    const pitch = a.position.distanceTo(b.position) / (drive + driven);
    const angle = Math.atan2(a.position.z - b.position.z, b.position.x - a.position.x);
    function wheel(pivot, teeth, phase, material) {
      const shape = gearShape(teeth, pitch * (teeth + 1.6), pitch * (teeth - 2), 0.45);
      const part = slab(shape, 1.24, material, 0, y, 0, 0, 5);
      part.rotation.y = phase;
      pivot.add(part);
    }
    wheel(a, drive, angle - Math.PI / drive, i ? tooth : pinionBrass);
    wheel(b, driven, angle + Math.PI, tooth);
    ratios[i] = -ratios[i + 1] * driven / drive;
  }
  pair(2, 11, 32, 20.92);
  pair(1, 12, 30, 19.52);
  pair(0, 9, 34, 18.12);
  for (const [i, y] of [[1, 19.44], [2, 20.84]]) shafts[i].add(cyl(0.83, 0.22, tooth, 0, y, 0, 0.83, 16));
  // Underside of PCB visible through the clear bottom cap (medium green solder mask + silver vias/pads)
  g.add(box(20.4, 0.16, 10.0, mat(metal ? '#217042' : '#1b6038', 0.56), 0, 1.2, 0));
  for (let i = 0; i < 4; i++) g.add(cyl(0.58, 0.12, M.solder, -8 + i * 3.2, 1.1, (i % 2 ? 2.6 : -2.6), 0.3, 10));
  return angle => shafts.forEach((shaft, i) => { shaft.rotation.y = angle * ratios[i]; });
}

function hornShape(len) {
  const s = new THREE.Shape(), hub = 3.5, tip = 1.9;
  s.absarc(0, 0, hub, 0.62, Math.PI * 2 - 0.62, false);
  s.lineTo(len - tip, -tip);
  s.absarc(len - tip, 0, tip, -Math.PI / 2, Math.PI / 2, false);
  s.closePath();
  for (let i = 0; i < 6; i++) drill(s, 5.5 + i * 1.92, 0, 0.52);
  return s;
}

/// The vinyl front sticker in the photo's black + gold-panel layout, with subtle glossy sheen.
/// No brand names.
const SERIF = '"Times New Roman", Georgia, Tinos, serif';
function stickerTexture(feedback) {
  return print(20.8, 11.1, 48, c => {
    const paper = feedback ? '#ece9df' : '#090a0c';
    const goldInk = feedback ? '#151719' : '#d6b864';
    const text = (t, y, size, color, font = SERIF, weight = 700) => ink(c, t, 10.4, y, size, { color, weight, font });
    // rounded outer sticker silhouette corners against subtle border
    c.fillStyle = paper;
    c.fillRect(0, 0, 20.8, 11.1);
    // metallic-looking gradient panel for the middle band
    if (feedback) {
      c.fillStyle = '#151719';
      c.fillRect(0.95, 4.05, 18.9, 3.35);
    } else {
      const grad = c.createLinearGradient(0, 4.0, 20.8, 7.5);
      grad.addColorStop(0, '#dec86e');
      grad.addColorStop(0.34, '#f6e8a4');
      grad.addColorStop(0.62, '#e8d47e');
      grad.addColorStop(1, '#d2ba60');
      c.fillStyle = grad;
      c.fillRect(0.95, 4.05, 18.9, 3.35);
    }
    // crisp double perimeter frame
    c.strokeStyle = goldInk;
    c.lineWidth = 0.14;
    c.strokeRect(0.5, 0.45, 19.8, 10.2);
    c.strokeRect(0.95, 0.9, 18.9, 9.3);
    for (const y of [4.05, 7.4]) {
      c.beginPath(); c.moveTo(0.95, y); c.lineTo(19.85, y); c.stroke();
    }
    text('MICRO SERVO', 2.52, 2.38, goldInk);
    text(feedback ? 'FS90-FB' : '9 g', 5.75, 2.65, paper);
    text(feedback ? 'analog feedback' : 'SG90', 9.0, feedback ? 1.85 : 2.75, goldInk);
  });
}

/// Thin vinyl sticker geometry with off-white adhesive paper backing so rear view looks authentic.
function stickerMesh(feedback) {
  const m = mat('#ffffff', 0.28, 0, {
    map: stickerTexture(feedback),
    clearcoat: 0.65, clearcoatRoughness: 0.22, specularIntensity: 0.65,
  });
  const backing = mat(feedback ? '#d2d0c6' : '#c6c3b8', 0.58);
  const g = new THREE.Group();
  const face = mesh(new THREE.PlaneGeometry(20.8, 11.1), m, 0, 10.05, 6.195);
  face.castShadow = false;
  const edge = box(20.88, 11.18, 0.08, backing, 0, 10.05, 6.15);
  edge.castShadow = false;
  g.add(edge, face);
  return g;
}

/// A detailed 3-way or 4-way black female Dupont connector housing with latch windows and crimped contacts.
function connector(g, names, zMid = 37.2) {
  const mid = (names.length - 1) / 2, w = names.length * 2.54;
  const blackHsg = plastic('#1d1f23', 0.36, { clearcoat: 0.24, clearcoatRoughness: 0.44 });
  const pinMetal = mat('#dce0e4', 0.22, 1);
  // Crisp main housing body (slight bevel)
  g.add(rbox(w + 0.16, 2.58, 14.0, 0.16, blackHsg, 0, 1.44, zMid, 2));
  const pins = [];
  names.forEach((p, i) => {
    const cx = (i - mid) * 2.54;
    pins.push({ name: p, label: SAYS[p], at: [cx, 1.45, 44.3], dir: [0, 0, 1], fit: 'socket' });
    // Top latch window exposing the shiny crimped metal spring tab (no z-fighting!)
    g.add(
      box(1.56, 0.08, 3.1, M.hole, cx, 2.71, 39.8),
      box(1.12, 0.06, 2.38, pinMetal, cx, 2.75, 39.95),
      box(0.84, 0.03, 0.42, M.hole, cx, 2.785, 39.1),
      // Rear entry key slot and front chamfered socket mouth
      box(1.5, 0.08, 1.3, M.hole, cx, 2.71, 33.1),
      box(1.24, 1.24, 0.35, M.hole, cx, 1.44, 44.1),
      box(1.72, 0.12, 0.18, mat('#2c2f34', 0.48), cx, 2.15, 44.19),
    );
    if (i) {
      g.add(
        box(0.14, 0.08, 13.6, M.hole, cx - 1.27, 2.71, zMid),
        box(0.14, 0.08, 13.6, M.hole, cx - 1.27, 0.17, zMid),
      );
    }
    // Slight molded underside notch at the wire end
    g.add(box(1.4, 0.06, 1.2, M.hole, cx, 0.16, 32.0));
  });
  return { pins, w };
}

export function servo(g, spec, feedback) {
  // Glossy clear tinted polystyrene: deep translucent royal/sapphire blue (SG90, matched to
  // Tower Pro SG90 photo: side ~#191d65/#293978, top ~#122171, boss ~#243f99, ear ~#0f0e50)
  // or smoked grey (FS90-FB). Single FrontSide pass per wall avoids crushing across wall overlaps.
  const shell = feedback
    ? glaze([0.56, 0.58, 0.62], '#a0a6ae', 4.4, 0.30, 0.72, 0.42, THREE.FrontSide)
    : glaze([0.055, 0.095, 0.48], '#284cd0', 4.4, 0.28, 0.85, 0.38, THREE.FrontSide);
  const earGlaze = feedback
    ? glaze([0.46, 0.48, 0.52], '#949aa2', 4.4, 0.26, 0.78, 0.42, THREE.FrontSide)
    : glaze([0.032, 0.055, 0.36], '#2446c2', 4.4, 0.24, 0.94, 0.36, THREE.FrontSide);
  const cover = feedback
    ? glaze([0.70, 0.72, 0.76], '#b0b5bd', 4.4, 0.30, 0.68, 0.44, THREE.FrontSide)
    : glaze([0.072, 0.13, 0.56], '#3458de', 4.3, 0.30, 0.78, 0.40, THREE.FrontSide);
  const lip = feedback
    ? glaze([0.52, 0.54, 0.58], '#989ea6', 4.6, 0.26, 0.72, 0.44, THREE.FrontSide)
    : glaze([0.042, 0.075, 0.42], '#2448c4', 4.6, 0.24, 0.88, 0.38, THREE.FrontSide);
  const none = null;
  const outputBrass = mat('#f0c248', 0.24, 0.88, { envMapIntensity: 1.75 });
  const hornWhite = plastic('#f6f8fb', 0.26, { clearcoat: 0.42, clearcoatRoughness: 0.24, specularIntensity: 0.85 });

  const turnGears = insides(g, feedback);

  // Three crisp hollow moulded case sections (no fake internal shelves) with subtle parting seams
  shell(g, rbox(22.8, 0.78, 12.2, 0.24, none, 0, 0.46, 0, 2), false);
  shell(g, shellWall(3.33, 0.85));
  shell(g, shellWall(13.34, 4.18));
  cover(g, shellWall(4.38, 17.52));
  cover(g, rbox(22.8, 0.82, 12.2, 0.28, none, 0, 22.31, 0, 2));
  for (const y of [4.18, 17.52]) lip(g, seam(none, y), false);

  // Mounting ears at y = 15.9..18.4 with crisp bevel and triangular under-gussets
  earGlaze(g, slab(ears(), 2.5, none, 0, 15.9, 0, 0.16, 12), false);
  for (const s of [-1, 1]) for (const z of [-3.4, 3.4]) earGlaze(g, gusset(s, none, z), false);

  // Four long bright stainless case screws + clean non-z-fighting underside Phillips pan heads
  const screwShaft = mat('#e2e6eb', 0.22, 0.9, { envMapIntensity: 1.55 });
  const caseScrew = mat('#e6eaee', 0.20, 0.92, { envMapIntensity: 1.5 });
  for (const x of [-10.25, 10.25]) for (const z of [-4.85, 4.85]) {
    g.add(
      cyl(0.36, 21.4, screwShaft, x, 11.3, z, 0.36, 10),
      // Clean recessed dark washer shadow well inside the bottom plate footprint (no coplanar overlap with screw head)
      cyl(1.03, 0.04, M.hole, x, 0.17, z, 1.03, 16),
      // Exposed bright steel pan head sitting cleanly proud below the bottom plate (y = 0.01..0.15)
      cyl(0.96, 0.14, caseScrew, x, 0.08, z, 0.88, 18),
      // Flush Phillips cross slot clearly separated below the pan head bottom (y = -0.002..0.022)
      box(1.12, 0.024, 0.22, M.hole, x, 0.008, z),
      box(0.22, 0.024, 1.12, M.hole, x, 0.008, z),
    );
  }
  // Subtle underside moulded rim frame separated cleanly from the bottom plate (y = 0.02..0.12)
  const baseLip = roundRect(21.4, 10.8, 0.35);
  baseLip.holes.push(roundRect(19.6, 9.0, 0.25));
  shell(g, slab(baseLip, 0.10, none, 0, 0.02, 0, 0, 6), false);

  // Output shaft stepped cylindrical boss and adjacent intermediate gear lobe
  cover(g, lathe([[0, 0], [5.92, 0], [5.92, 2.55], [5.68, 2.85], [4.38, 2.85], [4.38, 3.72], [4.1, 4.02], [0, 4.02]], none, SHAFT, 22.62, 0, 48));
  cover(g, lathe([[0, 0], [2.62, 0], [2.62, 3.05], [2.36, 3.35], [0, 3.35]], none, -1.1, 22.62, 0, 32));
  g.add(cyl(2.15, 4.6, feedback ? outputBrass : hornWhite, SHAFT, 23.8, 0, 2.15, 24));

  // Front vinyl sticker seated flat on the case wall
  g.add(stickerMesh(feedback));

  // Movable spline + clean white nylon horn + chrome Phillips retaining screw (own named THREE.Group on shaft pivot)
  const spline = live(new THREE.Group());
  spline.name = 'servo_horn_group';
  spline.position.set(SHAFT, 26.55, 0);
  spline.add(slab(gearShape(21, 2.38, 2.04), 2.55, feedback ? outputBrass : hornWhite, 0, -0.35, 0));
  const horn = new THREE.Group();
  const hornScrew = mat('#e8ecf0', 0.2, 0.9, { envMapIntensity: 1.45 });
  horn.add(
    lathe([[0, 0], [2.95, 0], [3.12, 0.28], [3.12, 1.58], [0, 1.58]], hornWhite, 0, 0.05, 0, 56),
    slab(hornShape(17.6), 1.38, hornWhite, 0, 1.55, 0, 0.2, 48),
    // Closed hub floor + fully closed collar (inner wall drawn down to 0 so nothing back-face culls)
    cyl(2.05, 0.35, hornWhite, 0, 2.95, 0, 2.05, 36),
    lathe([[2.85, 0], [2.72, 0.85], [2.48, 1.05], [1.96, 1.05], [1.86, 0.88], [1.86, 0], [2.85, 0]], hornWhite, 0, 2.95, 0, 48),
    lathe([[0, 0], [1.88, 0], [1.88, 0.26], [1.52, 0.72], [0.85, 0.86], [0, 0.86]], hornScrew, 0, 3.04, 0, 36),
    box(1.64, 0.05, 0.34, M.hole, 0, 3.895, 0),
    box(0.34, 0.05, 1.64, M.hole, 0, 3.895, 0),
  );
  spline.add(horn);
  g.add(spline);
  const hold = grip(24, 6, 10, 8, 2, 0);
  spline.add(hold);

  // Paper protractor visible only while selected or dragging
  const dial = live(label(48, 48, SHAFT, 26.75, 0, 18, c => {
    c.translate(24, 24);
    for (let a = 0; a <= 180; a += 5) {
      const r = a * Math.PI / 180, big = a % 45 === 0, mid = a % 15 === 0;
      c.strokeStyle = '#fff'; c.lineWidth = big ? 0.42 : 0.22;
      c.beginPath();
      c.moveTo(20 * Math.cos(r), -20 * Math.sin(r));
      c.lineTo((big ? 17.6 : mid ? 18.4 : 19.2) * Math.cos(r), -(big ? 17.6 : mid ? 18.4 : 19.2) * Math.sin(r));
      c.stroke();
      if (big) ink(c, a + '°', 22 * Math.cos(r), -22 * Math.sin(r) + (a % 180 ? 0 : 1.6), 2.3, { color: '#fff' });
    }
  }, { transparent: true, depthWrite: false }));
  dial.visible = false;
  g.add(dial);

  // Cable exit slot with moulded strain-relief boot and soft PVC ribbon
  const names = feedback ? ['GND', 'V+', 'SIG', 'FB'] : ['GND', 'V+', 'SIG'];
  const slotW = names.length * 1.24 + 0.35;
  const bootMat = plastic('#1c1e22', 0.45, { clearcoat: 0.25, clearcoatRoughness: 0.45 });
  g.add(
    box(0.35, 1.5, slotW + 0.15, M.hole, 11.34, 4.95, 0),
    rbox(1.2, 2.15, slotW + 0.95, 0.28, bootMat, 11.65, 4.95, 0, 2),
    rbox(0.75, 1.85, slotW + 0.5, 0.22, bootMat, 12.25, 4.95, 0, 2),
  );
  shell(g, rbox(0.95, 2.45, slotW + 1.25, 0.24, none, 11.45, 4.95, 0, 2), false);
  const fan = f => { const t = Math.min(1, Math.max(0, (f - 0.72) / 0.24)); return 1.18 + 1.36 * t * t * (3 - 2 * t); };
  ribbon(g, [
    [11.3, 4.95, 0], [13.9, 4.55, 0.1], [16.5, 2.35, 2.1], [17.2, 0.82, 7.6],
    [13.8, 0.72, 17.0], [6.0, 0.74, 23.0], [1.0, 1.2, 27.0], [0, 1.45, 29.5], [0, 1.45, 31.4],
  ], names.map(p => WIRE[p]), fan);

  const { pins, w } = connector(g, names, 37.2);

  let last;
  return {
    pins,
    control: { mesh: hold, kind: 'horn', object: spline },
    dial,
    hull: [[23, 23, 12.4, 0, 11.4, 0], [32.4, 3, 12.4, 0, 17, 0], [18, 5, 12, SHAFT, 25.5, 0], [w + 1, 3, 15, 0, 1.4, 37.2]],
    update(s) {
      if (s.angle === undefined || s.angle === last) return;
      last = s.angle;
      spline.rotation.y = last * Math.PI / 180;
      turnGears(spline.rotation.y);
    },
  };
}
