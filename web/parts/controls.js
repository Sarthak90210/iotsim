// Things you move or press: thumb joystick (KY-023), 4 x 4 membrane keypad, and rotary encoder (KY-040).
import * as THREE from 'three';
import { studio, M, mat, plastic, mesh, box, rbox, cyl, lathe, slab, tube, label, ink, print, pcb, joint, seat, gearShape, smd, roundRect, drill, live, grip } from './kit.js';
import { piece } from './models.js';

const R_ANGLE = Math.PI / 2;

/// An extruded outline whose top takes a picture: `draw` paints a `w` by `d` mm sheet, (0, 0) in its middle.
/// Optional `back` draws a separate underside plane so the top print never shows mirrored below.
function printed(shape, h, bevel, w, d, scale, draw, rough = 0.55, extra = {}, sideColor = '#181a1d') {
  const map = print(w, d, scale, c => { c.translate(w / 2, d / 2); draw(c); });
  const top = mat('#ffffff', rough, 0, { map, specularIntensity: 0.35, ...extra });
  const edge = mat(sideColor, Math.min(0.8, rough + 0.1));
  const o = slab(shape, h, [top, edge], 0, 0, 0, bevel, 16);
  const P = o.geometry.attributes.position, uv = o.geometry.attributes.uv;
  for (let i = 0; i < P.count; i++) uv.setXY(i, P.getX(i) / w + 0.5, 0.5 - P.getZ(i) / d);
  return o;
}

// Blur the finished grain once. Filtering thousands of individual dots can
// stall the main thread for seconds on integrated graphics.
function soften(c, radius) {
  if (!radius) return;
  c.save(); c.resetTransform(); c.filter = `blur(${radius}px)`;
  c.drawImage(c.canvas, 0, 0); c.restore();
}

/// A high-resolution repeating height picture for bump maps: fine grain of `size` mm on a `w` mm square.
function relief(w, size, count, blur, repeat = 1, scale = 40, seed = 7) {
  const t = print(w, w, scale, c => {
    c.fillStyle = '#808080'; c.fillRect(0, 0, w, w);
    let n = seed; const next = () => (n = (n * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < count; i++) {
      const v = next() > 0.5 ? 196 : 64;
      c.fillStyle = `rgb(${v},${v},${v})`;
      c.beginPath(); c.arc(next() * w, next() * w, size * (0.55 + next() * 0.9), 0, 7); c.fill();
    }
    soften(c, blur);
  }, false);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat, repeat);
  return t;
}

/// Fine uniform pebbled thumb-pad grain (matches KY-023 rubber cap stippling).
function pebbleMap() {
  const w = 16, scale = 48;
  const t = print(w, w, scale, c => {
    c.fillStyle = '#686868'; c.fillRect(0, 0, w, w);
    let n = 31; const next = () => (n = (n * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 9500; i++) {
      const x = next() * w, y = next() * w, r = 0.07 + next() * 0.095;
      const v = next() > 0.38 ? 185 + Math.floor(next() * 70) : 28 + Math.floor(next() * 50);
      c.fillStyle = `rgb(${v},${v},${v})`;
      c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
    }
    soften(c, 0.45);
  }, false);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/// Stamped nickel-plated steel gimbal housing: folded corners with interlocking tabs,
/// punched switch arch and pot shaft holes, pressed dimples, raised top collar and corner crimps.
function shell(g, cx, y, cz, steel, darkSlot) {
  const H = 7.95, R = 1.05, T = 0.48, tall = 11.4, flat = H - R;
  // Each vertical wall with its own punched opening
  [0, 1, 2, 3].forEach(side => {
    const wall = new THREE.Shape([[-flat, 0], [flat, 0], [flat, tall], [-flat, tall]].map(p => new THREE.Vector2(...p)));
    const hole = new THREE.Path();
    if (side === 1) {
      // Punched arched window for the push-switch plunger (right side, +x); CW winding & no duplicate vertex
      hole.moveTo(-2.15, 0.9);
      hole.lineTo(-2.15, 5.5);
      hole.absarc(0, 5.5, 2.15, Math.PI, 0, true);
      hole.lineTo(2.15, 0.9);
      hole.closePath();
      wall.holes.push(hole);
    } else if (side === 2 || side === 3) {
      // Punched circular windows for the potentiometer shafts (-z and -x)
      hole.absarc(0, 6.2, 2.05, 0, Math.PI * 2, true);
      wall.holes.push(hole);
    }
    const geometry = new THREE.ExtrudeGeometry(wall, {
      depth: T, bevelEnabled: false, curveSegments: 48,
    });
    geometry.translate(0, 0, H - T);
    geometry.rotateY(side * R_ANGLE);
    g.add(mesh(geometry, steel, cx, y, cz));

    const face = new THREE.Group(); face.position.set(cx, y, cz); face.rotation.y = side * R_ANGLE;
    // Two small pressed alignment dimples on each side wall + subtle ring stamp around them
    for (const x of [-4.6, 4.6]) {
      face.add(
        lathe([[0.72, 0], [0.58, 0.16], [0.28, 0.22], [0, 0.1]], steel, x, 8.65, H - 0.04, 20).rotateX(R_ANGLE),
      );
    }
    // Punched window recess shadow/bezel and stamped retaining lug bent out near the base
    face.add(rbox(2.5, 1.3, 0.42, 0.12, steel, side === 1 ? 4.4 : 0, 0.85, H + 0.08, 2));
    // Two stamped top-edge bend tabs that lock each wall into the top plate
    for (const x of [-3.6, 3.6]) {
      face.add(rbox(1.5, 0.52, 0.46, 0.1, steel, x, tall + 0.22, H - 0.1, 1));
    }
    // Folded-down mounting feet along the lower edge that solder into the PCB
    for (const x of [-5.8, 5.8]) {
      face.add(box(1.3, 1.2, 0.42, steel, x, 0.3, H - 0.18));
    }
    g.add(face);
  });

  // Smooth folded sheet-metal 90° corners matching exact wall depth/ends (zero bevel gap or z-fighting seam)
  const bend = new THREE.Shape();
  bend.absarc(0, 0, R, 0, R_ANGLE, false);
  bend.absarc(0, 0, R - T, R_ANGLE, 0, true);
  bend.closePath();
  const bendGeo = new THREE.ExtrudeGeometry(bend, { depth: tall, bevelEnabled: false, curveSegments: 16 });
  bendGeo.rotateX(-R_ANGLE);
  [[1, -1], [-1, -1], [-1, 1], [1, 1]].forEach(([sx, sz], i) => {
    const o = mesh(bendGeo.clone(), steel, cx + sx * flat, y, cz + sz * flat);
    o.rotation.y = i * R_ANGLE;
    g.add(o);
  });

  // Top plate with punched circular gimbal aperture and stepped raised lip
  const top = roundRect(2 * H, 2 * H, R);
  drill(top, 0, 0, 5.85);
  // Punched corner tab slots visible right on top around the circular rim
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * 6.25, z = sz * 6.25;
    g.add(
      box(2.2, 0.06, 0.85, darkSlot, cx + x, y + tall + 0.59, cz + z).rotateY(sx * sz * R_ANGLE / 2),
      rbox(1.55, 0.44, 0.52, 0.14, steel, cx + x, y + tall + 0.72, cz + z, 2).rotateY(sx * sz * R_ANGLE / 2),
    );
  }
  g.add(slab(top, 0.68, steel, cx, y + tall - 0.1, cz, 0.16, 48));
  g.add(lathe([[6.9, 0], [6.62, 0.24], [6.28, 0.34], [5.95, 0.22], [5.85, 0]], steel, cx, y + tall + 0.56, cz, 64));
  // Subtle rectangular corner notches/flanges matching the stamped photo corners
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.add(
      rbox(1.6, 0.48, 0.58, 0.14, steel, cx + sx * 7.72, y + tall + 0.24, cz + sz * 4.1, 1),
      rbox(0.58, 0.48, 1.6, 0.14, steel, cx + sx * 4.1, y + tall + 0.24, cz + sz * 7.72, 1),
    );
  }
}

/// One of the two black yokes under the opening: a band arched over the pivot, along z.
function yoke(half, wide, rise, drop, material) {
  const points = [], n = 48;
  for (let i = 0; i < n; i++) {
    const a = i / n * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    const x = Math.sign(c) * Math.abs(c) ** 0.6 * wide, z = Math.sign(s) * Math.abs(s) ** 0.7 * half;
    points.push(new THREE.Vector3(x, rise - drop * (z / half) ** 2, z));
  }
  return mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points, true), 96, 0.62, 10, true), material);
}

/// One side potentiometer, facing +x from its inner wall against the steel gimbal:
/// brown phenolic carbon-track wafer, visible shiny metallic wiper disc & rotor hub,
/// milky translucent arched snap-in plastic housing, metal retention tabs, and 3 soldered leads.
function potentiometer(g, x, y, z, a, drop, steel) {
  const o = new THREE.Group();
  o.position.set(x, y, z);
  o.rotation.y = a;

  const milky = mat('#bfc5cb', 0.22, 0, {
    transparent: true, opacity: 0.30, clearcoat: 0.85, clearcoatRoughness: 0.18,
    depthWrite: false, side: THREE.DoubleSide,
  });
  const milkySolid = plastic('#a4aab0', 0.34, { clearcoat: 0.4 });
  const rotorWhite = plastic('#eeede6', 0.36);

  // 1. Interior wafer (rich brown phenolic base + dark carbon resistive arc + value ink)
  const waferTex = print(8.4, 8.4, 42, c => {
    c.fillStyle = '#9e5420'; c.fillRect(0, 0, 8.4, 8.4);
    c.strokeStyle = '#291507'; c.lineWidth = 0.82;
    c.beginPath(); c.arc(4.2, 4.2, 2.75, 0.65, Math.PI * 2 - 0.65); c.stroke();
    c.strokeStyle = '#dfb85c'; c.lineWidth = 0.34;
    c.beginPath(); c.arc(4.2, 4.2, 1.55, 0, Math.PI * 2); c.stroke();
    ink(c, '103', 2.4, 2.0, 1.0, { turn: -0.7, color: '#f5ebda' });
    ink(c, 'B10K', 5.8, 2.0, 0.9, { turn: 0.7, color: '#f5ebda' });
  });
  const wafer = mesh(new THREE.CircleGeometry(4.1, 36), mat('#ffffff', 0.5, 0, { map: waferTex }), -0.75, 0, 0);
  wafer.rotation.y = R_ANGLE;
  o.add(wafer);

  // 2. Visible metallic wiper disc + spring contact arms + white slotted shaft rotor inside the housing
  o.add(
    cyl(2.9, 0.22, M.brass, -0.35, 0, 0, 2.9, 28).rotateZ(R_ANGLE),
    cyl(2.15, 0.32, M.steel, -0.15, 0, 0, 2.15, 28).rotateZ(R_ANGLE),
    cyl(1.65, 1.5, rotorWhite, 0.32, 0, 0, 1.65, 24).rotateZ(R_ANGLE),
    box(0.18, 2.2, 0.52, M.hole, 1.06, 0, 0),
    // Two visible curved brass wiper fingers resting on the carbon track
    box(0.18, 1.4, 0.48, M.brass, -0.5, 1.85, 0.4),
    box(0.18, 1.4, 0.48, M.brass, -0.5, -1.85, -0.4),
  );

  // 3. Arched milky translucent snap-in housing matching joystick.png silhouette (no clunky horizontal bar)
  const capShape = roundRect(9.2, 10.6, 1.45);
  drill(capShape, 0, 0, 3.25);
  const rim = new THREE.ExtrudeGeometry(capShape, {
    depth: 2.35, bevelEnabled: true, bevelSize: 0.38, bevelThickness: 0.38, bevelOffset: -0.38, bevelSegments: 3, curveSegments: 24,
  });
  rim.translate(0, 0, -0.95); rim.rotateY(R_ANGLE);
  const housing = mesh(rim, milky, 0.15, 0, 0);
  housing.renderOrder = 1; housing.castShadow = false;
  // Translucent curved dome cap over the wafer leaving the brass/steel wiper disc clearly visible inside
  const dome = mesh(new THREE.CylinderGeometry(3.45, 3.9, 0.42, 32, 1, false), milky, 1.32, 0, 0);
  dome.rotation.z = R_ANGLE; dome.renderOrder = 2; dome.castShadow = false;
  o.add(housing, dome);
  // Subtle moulded back plate flange against the steel gimbal wall
  const backFlange = mesh(new THREE.ExtrudeGeometry(roundRect(9.8, 10.8, 1.3), { depth: 0.45, bevelEnabled: true, bevelSize: 0.12, bevelThickness: 0.12, bevelOffset: -0.12, bevelSegments: 1 }), milkySolid, -1.15, 0, 0);
  backFlange.geometry.rotateY(R_ANGLE);
  o.add(backFlange);

  // 4. Stamped metal retaining tabs gripping the top/bottom edges of the milky housing to the gimbal
  for (const s of [-1, 1]) {
    o.add(
      // Upper retention clips wrapping over the rounded corners
      rbox(1.75, 0.36, 1.45, 0.08, steel, 0.05, 5.38, s * 3.1, 1),
      box(0.32, 1.15, 1.35, steel, 0.85, 4.92, s * 3.1),
      // Side locking tabs hugging the gimbal wall
      box(0.95, 1.8, 0.32, steel, -0.55, 0, s * 4.9),
      box(0.28, 1.5, 0.68, steel, -0.08, 0, s * 5.0),
    );
  }
  // Small white shaft boss poking subtly through the top slot (seen on right pot in joystick.png)
  o.add(rbox(0.85, 0.5, 1.8, 0.18, rotorWhite, 1.48, 0, 0, 1));

  // 5. Three tinned solder legs straight down into PCB pads
  for (const s of [-2.5, 0, 2.5]) {
    o.add(
      box(0.32, drop - 4.7, 0.78, M.tin, 0.2, -(drop + 4.7) / 2, s),
      lathe([[0.72, 0], [0.45, 0.32], [0.22, 0.68], [0, 0.8]], M.solder, 0.2, -drop, s, 12),
    );
  }
  g.add(o);
}

/// Separate underside PCB mask so the top silkscreen never mirrors onto the bottom of the board.
function pcbBottom(w, d, r, y, holes, pads, draw) {
  const s = roundRect(w, d, r);
  // rotateX(+PI/2) flips Y -> +Z while drill() places holes at -Z, so negate z here.
  for (const [x, z, hr] of [...holes, ...pads]) drill(s, x, -z, hr);
  const g = new THREE.ShapeGeometry(s, 10);
  const P = g.attributes.position, uv = g.attributes.uv;
  // ShapeGeometry sits in XY; rotateX(+PI/2) sends +Y to +Z, so invert V to keep canvas +Y aligned with +Z.
  for (let i = 0; i < P.count; i++) uv.setXY(i, P.getX(i) / w + 0.5, 0.5 - P.getY(i) / d);
  g.rotateX(Math.PI / 2);
  const map = print(w, d, 32, c => {
    c.fillStyle = '#07080a'; c.fillRect(0, 0, w, d);
    c.translate(w / 2, d / 2);
    draw(c);
    for (const [x, z, , ring] of pads) { c.fillStyle = '#d4cba4'; c.beginPath(); c.arc(x, z, ring || 0.92, 0, 7); c.fill(); }
  });
  const o = mesh(g, mat('#ffffff', 0.42, 0, {
    map, clearcoat: 0.45, clearcoatRoughness: 0.36,
    envMap: studio, envMapIntensity: 1.0,
    polygonOffset: true, polygonOffsetFactor: -1,
  }), 0, y - 0.03, 0);
  o.castShadow = false;
  return o;
}

// KY-023: the stick shaft and push-switch base geometry are pulled cleanly from the CAD model.
const STICK = [19.05, -19.05];
export function joystick(g) {
  const names = [['GND', 'ground'], ['V+', '3.3 V'], ['VRX', 'left and right'], ['VRY', 'up and down'], ['SW', 'button, low when pressed']];
  const y = 3, top = y + 1.6, holes = [[-10, -13.6], [10, -13.6], [-10, 13.6], [10, 13.6]], at = [-1.1, 0.9];

  // Four white nylon standoffs under the mounting holes
  for (const [x, z] of holes) {
    g.add(lathe([[1.55, 0], [2.3, 0], [2.3, y], [1.55, y], [1.55, 0]], M.nylon, x, 0, z, 28));
  }

  // Main black FR-4 PCB (no brand names)
  const padsTop = seat(5, 14);
  g.add(pcb({
    w: 26, d: 34, r: 1.2, y, color: '#07080a',
    holes: holes.map(([x, z]) => [x, z, 1.6]), pads: padsTop,
    draw: c => {
      c.strokeStyle = '#c8ccce'; c.lineWidth = 0.85;
      for (const [x, z] of holes) { c.beginPath(); c.arc(x, z, 2.08, 0, 7); c.stroke(); }
      ['GND', '+5V', 'VRX', 'VRY', 'SW'].forEach((n, i) => ink(c, n, (i - 2) * 2.54, 11.05, 1.26, { turn: -R_ANGLE, weight: 700 }));
      c.lineWidth = 0.22;
      c.strokeRect(-6.8, -16.4, 11.8, 3.2);
      // Empty R1 SMD resistor footprint on the front-right corner
      ink(c, 'R1', 7.5, -9.6, 1.5, { turn: -R_ANGLE });
      c.lineWidth = 0.2; c.strokeRect(8.6, -11.4, 2.1, 3.6);
      c.fillStyle = '#d6cda6'; c.fillRect(9, -11, 1.3, 1); c.fillRect(9, -9.2, 1.3, 1);
    },
  }));

  // Clean separate underside solder mask + copper tracks + real through-hole solder joints
  const potLeads = [
    ...[-2.5, 0, 2.5].map(s => [at[0] - 9.65, at[1] + s]),
    ...[-2.5, 0, 2.5].map(s => [at[0] + s, at[1] - 9.65]),
  ];
  const shellTabs = [
    [at[0] - 5.8, at[1] - 7.7], [at[0] + 5.8, at[1] - 7.7],
    [at[0] - 5.8, at[1] + 7.7], [at[0] + 5.8, at[1] + 7.7],
  ];
  const swLeads = [
    [at[0] + 8.1, at[1] - 2.1], [at[0] + 12.3, at[1] - 2.1],
    [at[0] + 8.1, at[1] + 2.1], [at[0] + 12.3, at[1] + 2.1],
  ];
  g.add(pcbBottom(26, 34, 1.2, y, holes.map(([x, z]) => [x, z, 1.6]), padsTop, c => {
    // Mounting hole tinned rings on underside too
    c.strokeStyle = '#c8ccce'; c.lineWidth = 0.85;
    for (const [x, z] of holes) { c.beginPath(); c.arc(x, z, 2.08, 0, 7); c.stroke(); }
    // Subtle dark copper tracks under black solder mask linking front header (+z) to pots & switch
    c.strokeStyle = '#2c343b'; c.lineWidth = 0.55; c.lineCap = c.lineJoin = 'round';
    const tr = pts => { c.beginPath(); pts.forEach((p, i) => i ? c.lineTo(...p) : c.moveTo(...p)); c.stroke(); };
    tr([[-5.08, 14], [-5.08, 9], [-10.75, 3.4]]);
    tr([[-2.54, 14], [-2.54, 8], [-10.75, 0.9]]);
    tr([[0, 14], [0, 10], [-10.75, -0.7], [-10.75, -1.6]]);
    tr([[2.54, 14], [2.54, 6], [-1.1, 2.3], [-1.1, -8.75]]);
    tr([[5.08, 14], [5.08, 8], [7.0, 6.0], [7.0, 3.0]]);
    // Tinned underside pad rings under every soldered lead
    c.fillStyle = '#d4cba4';
    for (const [px, pz] of potLeads) { c.beginPath(); c.arc(px, pz, 0.95, 0, 7); c.fill(); }
    for (const [px, pz] of shellTabs) { c.beginPath(); c.arc(px, pz, 1.25, 0, 7); c.fill(); }
    for (const [px, pz] of swLeads) { c.beginPath(); c.arc(px, pz, 0.88, 0, 7); c.fill(); }
    // White underside PCB label (mirror-free and upright when flipped!)
    c.save(); c.scale(1, -1);
    ink(c, 'KY-023', 0, -1.6, 2.5, { color: '#ecefe9', weight: 700 });
    ink(c, 'DUAL AXIS', 0, 1.7, 1.45, { color: '#ced3cf', weight: 600 });
    c.restore();
  }));
  // Underside solder fillets & clipped metal pin tails (clearance y = 0..3 above bench)
  for (const [px, pz] of potLeads) {
    g.add(
      lathe([[0.78, 0], [0.46, 0.45], [0.22, 0.95], [0, 1.05]], M.solder, px, y, pz, 12).rotateX(Math.PI),
      box(0.28, 1.1, 0.65, M.tin, px, y - 0.65, pz),
    );
  }
  for (const [px, pz] of shellTabs) {
    g.add(
      lathe([[1.05, 0], [0.7, 0.42], [0.32, 0.9], [0, 1.0]], M.solder, px, y, pz, 12).rotateX(Math.PI),
      box(0.38, 1.0, 1.1, M.steel, px, y - 0.55, pz),
    );
  }
  for (const [px, pz] of swLeads) {
    g.add(
      lathe([[0.72, 0], [0.42, 0.35], [0.2, 0.72], [0, 0.8]], M.solder, px, y, pz, 12).rotateX(Math.PI),
    );
  }
  for (let i = 0; i < 5; i++) {
    const px = (i - 2) * 2.54;
    g.add(joint(px, y, 14, 0.95, 0.95).rotateX(Math.PI), box(0.64, 1.4, 0.64, M.tin, px, y - 0.7, 14));
  }

  // Clean stamped/brushed nickel-plated steel (no millimeter-UV mipmap bump squares)
  const steel = mat('#d8dbd6', 0.24, 0.92);
  const darkSlot = mat('#1a1c1e', 0.85);

  // Tactile switch cradle, stamped steel cover, retaining collar and movable button plunger group
  const swX = at[0] + 10.25, swZ = at[1];
  const cradle = plastic('#94999e', 0.36, { clearcoat: 0.35, clearcoatRoughness: 0.38 });
  g.add(
    rbox(4.6, 2.55, 6.2, 0.35, cradle, swX, top + 1.28, swZ, 2),          // lower body base
    rbox(5.6, 0.9, 6.6, 0.25, cradle, swX + 0.15, top + 0.45, swZ, 2),     // lower flange
    // Two slim outer side clip arms hugging the tactile switch housing
    rbox(4.4, 3.1, 0.52, 0.18, cradle, swX + 0.05, top + 2.8, swZ - 2.95, 2),
    rbox(4.4, 3.1, 0.52, 0.18, cradle, swX + 0.05, top + 2.8, swZ + 2.95, 2),
    // Tactile switch dark base, stamped steel cover, raised retaining collar and 4 corner pins
    rbox(5.4, 2.4, 5.4, 0.12, plastic('#202225', 0.5), swX, top + 3.65, swZ, 1),
    rbox(5.65, 0.32, 5.65, 0.12, steel, swX, top + 4.88, swZ, 1),
    lathe([[2.48, 0], [2.42, 0.44], [2.1, 0.5], [2.05, 0]], steel, swX, top + 4.92, swZ, 36),
  );
  for (const x of [-2.05, 2.05]) for (const z of [-2.05, 2.05]) {
    g.add(cyl(0.42, 0.16, M.hole, swX + x, top + 5.04, swZ + z, 0.42, 12));
  }
  // Movable switch plunger button (own named THREE.Group depressed when s.down is set)
  const swBtn = live(new THREE.Group());
  swBtn.name = 'joystick_button_group';
  const swBtnRestY = top + 5.35;
  swBtn.position.set(swX, swBtnRestY, swZ);
  swBtn.add(lathe([[0, -0.5], [1.86, -0.5], [1.86, 1.0], [1.72, 1.15], [0, 1.15]], plastic('#1c1e21', 0.42), 0, 0, 0, 28));
  g.add(swBtn);
  const off = (x, z) => Math.hypot(x - STICK[0], z - STICK[1]);

  // Two side potentiometers (milky translucent housings, metal tabs, visible wiper discs)
  potentiometer(g, at[0] - 9.45, top + 6.2, at[1], Math.PI, 6.2, steel);
  potentiometer(g, at[0], top + 6.2, at[1] - 9.45, R_ANGLE, 6.2, steel);

  // Stamped steel gimbal shell
  shell(g, at[0], top, at[1], steel, darkSlot);
  g.add(cyl(7.2, 0.6, mat('#1f2124', 0.6), at[0], top + 1.6, at[1]));

  // Internal black yokes + tilting shaft + smooth soft-matte thumbstick cap inside named live(...) groups
  const PIVOT = 6.4, black = plastic('#121315', 0.36);
  const pivot = name => { const o = live(new THREE.Group()); o.name = name; o.position.set(at[0], top + PIVOT, at[1]); g.add(o); return o; };
  const across = pivot('joystick_yoke_x'), along = pivot('joystick_yoke_z'), stick = pivot('joystick_stick_group');
  across.add(yoke(6.6, 2.5, 3.6, 3.4, black));
  const lower = yoke(6.6, 0.9, 2.1, 2.0, black); lower.rotation.y = R_ANGLE; along.add(lower);
  const white = plastic('#ecebe4', 0.4);
  const shaft = mesh(piece('joystick', '90,90,90', (x, h, z) => off(x, z) < 5.2 && h > 4.7), white, -STICK[0], -1.6 - PIVOT, -STICK[1]);
  shaft.scale.y = 0.9;
  stick.add(shaft, rbox(4.5, 2.6, 4.5, 1.0, white, 0, 10.6, 0), cyl(0.62, 0.1, M.hole, 0, 11.92, 0));

  // Thumb cap: smooth continuous curve (soft matte skirt -> concave neck -> domed rounded shoulder -> fine pebbled pad)
  const skirtRubber = mat('#363a40', 0.76, 0, {
    envMap: studio, envMapIntensity: 0.45,
    sheen: 0.22, sheenRoughness: 0.82, sheenColor: '#60656d',
  });
  const pebbledPad = mat('#44484e', 0.68, 0, {
    envMap: studio, envMapIntensity: 0.35,
    bumpMap: pebbleMap(),
    bumpScale: 1.15,
    sheen: 0.18, sheenRoughness: 0.85, sheenColor: '#757980',
  });
  const rise = top + 11.3 - (top + PIVOT);
  // Single smooth continuous profile: inner cavity -> soft rolled skirt hem -> wide smooth dome -> tapered concave neck -> rounded upper thumb rim
  const capProfile = [
    [2.3, 4.5], [4.2, 5.45], [7.2, 5.1], [9.8, 3.3], [11.05, 0.45],
    [11.35, 0.02], [11.72, 0.02], [11.96, 0.42], [11.9, 1.25], [11.5, 2.65],
    [10.75, 4.2], [9.6, 5.65], [8.1, 6.85], [6.45, 7.75], [5.15, 8.35],
    [4.65, 9.0], [4.5, 10.1], [4.5, 11.35], [4.75, 12.25], [5.4, 12.8],
    [6.6, 13.15], [8.0, 13.45], [8.95, 13.9], [9.42, 14.55], [9.48, 15.2],
    [9.18, 15.78], [8.55, 16.18], [7.95, 16.4], [7.72, 16.36],
  ];
  stick.add(lathe(capProfile, skirtRubber, 0, rise, 0, 84));
  // Gently domed fine-pebbled thumb pad with planar top UV mapping (zero center pinching)
  const pad = lathe([[7.72, 16.36], [6.5, 16.66], [4.75, 16.88], [2.45, 16.99], [0, 17.02]], pebbledPad, 0, rise, 0, 72);
  {
    const P = pad.geometry.attributes.position, uv = pad.geometry.attributes.uv;
    for (let i = 0; i < P.count; i++) uv.setXY(i, P.getX(i) / 16 + 0.5, P.getZ(i) / 16 + 0.5);
  }
  stick.add(pad);
  const hold = grip(22, 12, 22, 0, rise + 11, 0);
  stick.add(hold);

  // Right-angle 5-pin male header along the front edge with chamfered tips
  const pinTin = mat('#dce0e4', 0.22, 0.9);
  const pins = names.map(([name, text], i) => {
    const x = (i - 2) * 2.54, py = top + 1.27;
    g.add(
      rbox(2.5, 2.54, 2.45, 0.2, M.housing, x, py, 15.8, 1),
      box(0.64, 0.64, 8.6, pinTin, x, py, 18.3),
      cyl(0.45, 0.55, pinTin, x, py, 22.87, 0.16, 4).rotateX(R_ANGLE).rotateZ(Math.PI / 4),
      box(0.64, 2.0, 0.64, pinTin, x, top + 0.6, 14),
      joint(x, top, 14),
    );
    return { name, label: text, at: [x, py, 17.05], dir: [0, 0, 1], fit: 'male', probe: 5 };
  });

  return {
    pins,
    hull: [[26, 4.6, 34, 0, 2.3, 0], [24, 16, 24, at[0], top + 8, at[1]], [19, 12, 19, at[0], top + 22, at[1]], [13, 3, 7, 0, 5.9, 19]],
    control: { mesh: hold, kind: 'stick' },
    update(s) {
      const [x, z] = s.xy || [0, 0], TILT = 0.31;
      stick.rotation.set(z * TILT, 0, -x * TILT);
      across.rotation.z = -x * TILT;
      along.rotation.x = z * TILT;
      stick.position.y = top + PIVOT - (s.down ? 0.8 : 0);
      swBtn.position.y = swBtnRestY - (s.down ? 0.45 : 0);
    },
  };
}

const KEYS = ['123A', '456B', '789C', '*0#D'];
const PITCH = [16, 16.6], KEY = 11.6, FILM = 0.85;

/// Pillow-crowned membrane key geometry with rounded perimeter and gently domed top surface.
function pillowKey(w, d, r, h, crown, seg = 16) {
  const s = roundRect(w, d, r);
  const g = new THREE.ExtrudeGeometry(s, {
    depth: h - 0.16, bevelEnabled: true, bevelSize: 0.16, bevelThickness: 0.16, bevelOffset: -0.16, bevelSegments: 3, curveSegments: seg,
  });
  g.rotateX(-R_ANGLE);
  g.translate(0, 0.16, 0);
  const P = g.attributes.position, uv = g.attributes.uv;
  for (let i = 0; i < P.count; i++) {
    const px = P.getX(i), py = P.getY(i), pz = P.getZ(i);
    if (py > h - 0.22) {
      const fx = Math.min(1, Math.abs(px) / (w / 2)), fz = Math.min(1, Math.abs(pz) / (d / 2));
      const dome = Math.max(0, 1 - (fx ** 2 + fz ** 2) * 0.68);
      P.setY(i, py + crown * dome);
    }
    uv.setXY(i, px / w + 0.5, 0.5 - pz / d);
  }
  g.computeVertexNormals();
  return g;
}

export function keypad(g) {
  const names = [...Array(4)].map((_, i) => [`R${i + 1}`, `row ${i + 1}`]).concat([...Array(4)].map((_, i) => [`C${i + 1}`, `column ${i + 1}`]));
  const spot = (i, r) => [(i - 1.5) * PITCH[0], (r - 1.5) * PITCH[1] - 1.4];

  // Top flexible PET face plate: matte-pebbled charcoal border, crisp thin white outer and per-key frames
  const petBump = relief(18, 0.09, 2600, 1.0, 4, 42, 41);
  g.add(printed(roundRect(69, 77, 3.0), FILM, 0.14, 69, 77, 18, c => {
    c.fillStyle = '#22252a'; c.fillRect(-35, -39, 70, 78);
    c.strokeStyle = '#eceee9'; c.lineWidth = 0.42;
    const line = (x, z, w, d, r) => { c.beginPath(); c.roundRect(x - w / 2, z - d / 2, w, d, r); c.stroke(); };
    line(0, 0, 65.2, 73.2, 2.3);
    KEYS.forEach((row, r) => [...row].forEach((_, i) => line(...spot(i, r), KEY + 1.9, KEY + 1.9, 2.65)));
  }, 0.48, { clearcoat: 0.36, clearcoatRoughness: 0.36, bumpMap: petBump, bumpScale: 0.05 }, '#1f2227'));

  // Underside cream-white peel-off adhesive backing liner with faint peel split crease
  const linerShape = roundRect(68.8, 76.8, 2.9);
  const linerGeom = new THREE.ShapeGeometry(linerShape, 16);
  {
    const P = linerGeom.attributes.position, uv = linerGeom.attributes.uv;
    for (let i = 0; i < P.count; i++) uv.setXY(i, P.getX(i) / 68.8 + 0.5, 0.5 - P.getY(i) / 76.8);
  }
  linerGeom.rotateX(R_ANGLE);
  const linerTex = print(69, 77, 10, c => {
    c.fillStyle = '#eceae1'; c.fillRect(0, 0, 69, 77);
    c.strokeStyle = '#d3d0c4'; c.lineWidth = 0.35;
    c.beginPath(); c.moveTo(0, 38.5); c.lineTo(69, 38.5); c.stroke();          // peel-off release slit
    c.fillStyle = '#e0ddd2';
    c.fillRect(24.3, 66.5, 20.4, 10.5);                                      // tail anchor reinforcement zone
  });
  const liner = mesh(linerGeom, mat('#ffffff', 0.86, 0, {
    map: linerTex,
    envMap: studio, envMapIntensity: 2.2,
    polygonOffset: true, polygonOffsetFactor: -1,
  }), 0, -0.015, 0);
  liner.castShadow = false;
  g.add(liner);

  // Raised softly domed embossed membrane keys (sky-cerulean digits, crimson-red A-D/*/# matched to photo)
  const keys = [], grips = [];
  const keyExtra = { clearcoat: 0.42, clearcoatRoughness: 0.34, bumpMap: petBump, bumpScale: 0.04 };
  const keyGeom = pillowKey(KEY, KEY, 2.0, 0.58, 0.44, 16);
  const keyEdge = mat('#1d2025', 0.55);
  KEYS.forEach((row, r) => [...row].forEach((k, i) => {
    const color = 'ABCD*#'.includes(k) ? '#d1323c' : '#2e88d6';
    const [x, z] = spot(i, r), o = live(new THREE.Group());
    o.name = `keypad_key_${r * 4 + i}`;
    o.position.set(x, FILM - 0.04, z);
    const faceMap = print(KEY, KEY, 28, c => {
      c.translate(KEY / 2, KEY / 2);
      c.fillStyle = color; c.fillRect(-KEY / 2 - 0.5, -KEY / 2 - 0.5, KEY + 1, KEY + 1);
      // Subtle crisp white inner hairline inset inside each raised key dome
      c.strokeStyle = 'rgba(255,255,255,0.22)'; c.lineWidth = 0.25;
      c.beginPath(); c.roundRect(-KEY / 2 + 0.65, -KEY / 2 + 0.65, KEY - 1.3, KEY - 1.3, 1.55); c.stroke();
      ink(c, k, 0, k === '*' ? 1.4 : 0.32, k === '*' ? 8.6 : 6.4, { color: '#f6f7f4', weight: 700 });
    });
    const m = mat('#ffffff', 0.44, 0, { map: faceMap, specularIntensity: 0.4, ...keyExtra });
    const dome = mesh(keyGeom, [m, keyEdge]);
    o.add(dome);
    const h = grip(13, 3, 13, 0, 1, 0);
    h.userData.key = r * 4 + i;
    o.add(h);
    g.add(o);
    keys.push(o);
    grips.push(h);
  }));

  // Flexible flat ribbon tail: closed thin curved PET strip (no open jagged side edges)
  // styled as frosted translucent clear-grey polyester with 8 gleaming silver conductive tracks.
  const from = 37.8, to = 83.2, wide = 20.4, len = to - from, thick = 0.22;
  const tailSide = mat('#a6afb5', 0.42, 0.1);
  const tailGeo = new THREE.BoxGeometry(wide, thick, len, 1, 1, 48);
  {
    const P = tailGeo.attributes.position;
    for (let i = 0; i < P.count; i++) {
      const px = P.getX(i), py = P.getY(i), pz = P.getZ(i);
      const f = pz / len + 0.5;
      const ease = f * f * (3 - 2 * f);
      const lift = 0.24 + 1.18 * ease + 1.35 * Math.sin(f * Math.PI) ** 2;
      P.setXYZ(i, px, py + lift, from + f * len);
    }
    tailGeo.computeVertexNormals();
  }
  // Color, roughness & metalness maps so the 8 silver tracks gleam like metallic ink inside frosted PET
  const traceMap = print(wide, len, 24, c => {
    c.fillStyle = '#aeb6bc'; c.fillRect(0, 0, wide, len);
    // Crisp frosted clear edge margins
    c.fillStyle = '#c8d0d5'; c.fillRect(0, 0, 0.8, len); c.fillRect(wide - 0.8, 0, 0.8, len);
    for (let i = 0; i < 8; i++) {
      const x = wide / 2 + (i - 3.5) * 2.54;
      c.fillStyle = '#dfe4e8'; c.fillRect(x - 0.48, 0, 0.96, len);
      c.fillStyle = '#f6f8fa'; c.fillRect(x - 0.18, 0, 0.36, len);
    }
    // Reinforcement stiffener band right where the tail meets the 8-pin Dupont connector
    c.fillStyle = '#25292e'; c.fillRect(0, len - 3.2, wide, 3.2);
  });
  const traceMetal = print(wide, len, 16, c => {
    c.fillStyle = '#000000'; c.fillRect(0, 0, wide, len);
    c.fillStyle = '#f0f0f0';
    for (let i = 0; i < 8; i++) {
      const x = wide / 2 + (i - 3.5) * 2.54;
      c.fillRect(x - 0.48, 0, 0.96, len - 3.0);
    }
  }, false);
  const tailMat = mat('#ffffff', 0.24, 1.0, {
    map: traceMap, metalnessMap: traceMetal,
    clearcoat: 0.72, clearcoatRoughness: 0.18, specularIntensity: 0.7,
    transparent: true, opacity: 0.82,
  });
  const botMap = print(wide, len, 16, c => {
    c.fillStyle = '#9ea6ac'; c.fillRect(0, 0, wide, len);
    c.fillStyle = '#cdd3d8';
    for (let i = 0; i < 8; i++) {
      const x = wide / 2 + (i - 3.5) * 2.54;
      c.fillRect(x - 0.44, 0, 0.88, len - 3.0);
    }
    c.fillStyle = '#25292e'; c.fillRect(0, len - 3.2, wide, 3.2);
  });
  const tailBotMat = mat('#ffffff', 0.48, 0, {
    map: botMap, transparent: true, opacity: 0.86,
    envMap: studio, envMapIntensity: 1.0,
  });
  // BoxGeometry material groups: +x, -x, +y (top), -y (bottom), +z, -z
  g.add(mesh(tailGeo, [tailSide, tailSide, tailMat, tailBotMat, tailSide, tailSide]));

  // Black 8-way 2.54 mm female Dupont connector housing with latch windows, metallic contacts & lane ribs
  const hsg = plastic('#1d1f23', 0.36, { clearcoat: 0.26, clearcoatRoughness: 0.42 });
  const pinMetal = mat('#dce0e4', 0.22, 1);
  g.add(
    rbox(20.6, 2.66, 14.0, 0.14, hsg, 0, 1.44, 89.0, 2),
    // Subtle moulded strain-relief lip clamping the flexible PET tail into the rear of the housing
    rbox(21.0, 0.56, 1.45, 0.14, hsg, 0, 1.44, 82.0, 1),
  );
  names.forEach((_, i) => {
    const x = (i - 3.5) * 2.54;
    g.add(
      // Top latch window exposing the shiny crimped metal spring tab (no z-fighting!)
      box(1.56, 0.08, 3.1, M.hole, x, 2.75, 91.4),
      box(1.14, 0.06, 2.38, pinMetal, x, 2.79, 91.55),
      box(0.84, 0.03, 0.42, M.hole, x, 2.83, 90.7),
      // Rear entry key slot and chamfered front socket mouth
      box(1.5, 0.08, 1.28, M.hole, x, 2.75, 84.7),
      box(1.24, 1.24, 0.35, M.hole, x, 1.45, 95.92),
      box(1.72, 0.12, 0.18, mat('#2c2f34', 0.48), x, 2.18, 96.0),
      // Underside moulded slot
      box(1.42, 0.08, 1.2, M.hole, x, 0.12, 84.0),
    );
    if (i) {
      g.add(
        box(0.14, 0.08, 13.6, M.hole, x - 1.27, 2.75, 89.0),
        box(0.14, 0.08, 13.6, M.hole, x - 1.27, 0.12, 89.0),
      );
    }
  });

  return {
    pins: names.map(([n, t], i) => ({ name: n, label: t, at: [(i - 3.5) * 2.54, 1.5, 96.1], dir: [0, 0, 1], fit: 'socket' })),
    hull: [[69, 1.5, 77, 0, 0.75, 0], [20.6, 3, 14, 0, 1.5, 89]],
    control: { kind: 'key', meshes: grips },
    update(s) { keys.forEach((k, i) => { k.position.y = s.key === i ? FILM - 0.42 : FILM - 0.04; }); },
  };
}

/// D-shaft profile for EC11 rotary encoder (r = 3.0 mm with flat machined side).
function dShaftShape(r = 3.0, flat = 1.5) {
  const s = new THREE.Shape(), a = Math.acos(flat / r);
  s.absarc(0, 0, r, a, Math.PI * 2 - a, false);
  s.closePath();
  return s;
}

/// KY-040 / HW-040 style rotary encoder module (19 x 26 mm PCB, EC11 metal body,
/// teal base, threaded bushing, D-shaft, knurled black knob with silver cap and white pointer).
export function encoder(g) {
  const names = [
    ['GND', 'ground'],
    ['V+', 'power'],
    ['SW', 'push button, low when pressed'],
    ['DT', 'data phase B'],
    ['CLK', 'clock phase A'],
  ];
  const W = 19.0, D = 26.0, y = 1.4, top = y + 1.6;
  const encX = 1.3, encZ = -4.0;
  const holes = [[-6.8, -9.6], [-6.8, 1.6]];
  const padsTop = seat(5, 10.2);

  // Main black FR-4 PCB (rotated 90° CW from 17_rotary_encoder.png so header faces +z, left-to-right GND + SW DT CLK)
  g.add(pcb({
    w: W, d: D, r: 0.9, y, color: '#090b0d',
    holes: holes.map(([x, z]) => [x, z, 1.55]),
    pads: padsTop,
    draw: c => {
      c.strokeStyle = '#c8ccce'; c.lineWidth = 0.72;
      for (const [x, z] of holes) { c.beginPath(); c.arc(x, z, 2.02, 0, 7); c.stroke(); }
      // Crisp white silkscreen: pin names, encoder outline and HW-040 marking (no brand names)
      ['GND', '+', 'SW', 'DT', 'CLK'].forEach((n, i) => ink(c, n, (i - 2) * 2.54, 6.55, 1.42, { turn: -R_ANGLE, weight: 700, color: '#eceee9' }));
      c.lineWidth = 0.22;
      c.strokeRect(encX - 6.3, encZ - 6.8, 12.6, 13.6);
      c.save();
      c.translate(-7.1, -4.0);
      c.rotate(-R_ANGLE);
      ink(c, 'HW-040', 0, 0, 1.7, { weight: 700, color: '#eceee9' });
      c.restore();
    },
  }));

  // Through-hole pad coordinates for encoder leads, switch leads and anchor tabs
  const encLeads = [[-2.5, encZ - 7.1], [0, encZ - 7.1], [2.5, encZ - 7.1]].map(([dx, z]) => [encX + dx, z]);
  const swLeads = [[-2.5, encZ + 7.1], [2.5, encZ + 7.1]].map(([dx, z]) => [encX + dx, z]);
  const tabAnchors = [[encX - 6.65, encZ], [encX + 6.65, encZ]];

  // Separate underside solder mask with copper traces, tinned pads, HW-040 silkscreen and real 10k SMD pull-ups
  g.add(pcbBottom(W, D, 0.9, y, holes.map(([x, z]) => [x, z, 1.55]), padsTop, c => {
    c.strokeStyle = '#c8ccce'; c.lineWidth = 0.72;
    for (const [x, z] of holes) { c.beginPath(); c.arc(x, z, 2.02, 0, 7); c.stroke(); }
    c.strokeStyle = '#1e2428'; c.lineWidth = 0.5; c.lineCap = c.lineJoin = 'round';
    const tr = pts => { c.beginPath(); pts.forEach((p, i) => i ? c.lineTo(...p) : c.moveTo(...p)); c.stroke(); };
    tr([[-5.08, 10.2], [-5.08, 6.5], [encX, 6.5], [encX, encZ - 7.1]]);
    tr([[0, 10.2], [0, 5.2], [encX - 2.5, 3.1]]);
    tr([[2.54, 10.2], [2.54, -2.5], [encX + 2.5, encZ - 7.1]]);
    tr([[5.08, 10.2], [5.08, -4.5], [encX - 2.5, encZ - 7.1]]);
    c.fillStyle = '#d4cba4';
    for (const [px, pz] of [...encLeads, ...swLeads]) { c.beginPath(); c.arc(px, pz, 0.85, 0, 7); c.fill(); }
    for (const [px, pz] of tabAnchors) { c.fillRect(px - 0.85, pz - 1.55, 1.7, 3.1); }
    // Silkscreen pads & labels for R1/R2/R3 pull-up resistors (placed clear of switch & header leads)
    for (let i = 0; i < 3; i++) {
      const rx = -3.0 + i * 3.2, rz = 6.5;
      c.fillStyle = '#d4cba4'; c.fillRect(rx - 1.15, rz - 0.45, 0.6, 0.9); c.fillRect(rx + 0.55, rz - 0.45, 0.6, 0.9);
    }
    c.save(); c.scale(1, -1);
    ink(c, 'KY-040', 1.2, 0.8, 1.9, { color: '#dce0dc', weight: 700 });
    c.restore();
  }));
  // Three real 10k SMD pull-up resistors mounted on the underside (flipped upside down under the PCB)
  for (let i = 0; i < 3; i++) {
    const r = smd.chip(-3.0 + i * 3.2, y - 0.03, 6.5, 0, 'r', [1.6, 0.8], '103');
    r.rotation.x = Math.PI;
    g.add(r);
  }
  // Underside solder fillets + mounting feet that rest cleanly on y = 0 (zero floating, zero poking through)
  for (const [px, pz] of [...encLeads, ...swLeads]) {
    g.add(
      lathe([[0.72, 0], [0.42, 0.38], [0.18, 0.82], [0, 0.92]], M.solder, px, y, pz, 12).rotateX(Math.PI),
      box(0.32, 0.9, 0.62, M.tin, px, y - 0.5, pz),
    );
  }
  for (const [px, pz] of tabAnchors) {
    g.add(
      rbox(1.15, 1.4, 2.35, 0.14, M.steel, px, y - 0.7, pz, 1),
      lathe([[0.95, 0], [0.6, 0.4], [0.28, 0.85], [0, 0.95]], M.solder, px, y, pz, 12).rotateX(Math.PI),
    );
  }

  // EC11 encoder body: iconic teal-green plastic base + brushed stamped nickel-steel frame & folded tabs
  const teal = plastic('#199b88', 0.4, { clearcoat: 0.25, clearcoatRoughness: 0.42 });
  const steel = mat('#cfd3d6', 0.25, 0.92);
  const darkSlot = mat('#1a1c1e', 0.85);
  const bw = 11.7, bd = 12.2, baseH = 4.6, capY = top + 4.4;

  // Teal lower housing with stepped molded corner blocks and side ribs
  g.add(rbox(bw, baseH, bd, 0.45, teal, encX, top + baseH / 2, encZ, 2));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.add(rbox(1.8, 3.6, 1.8, 0.3, teal, encX + sx * 4.95, top + 1.8, encZ + sz * 5.2, 2));
  }
  // Stamped steel top cover plate with small crisp bevel and four folded side clamping walls
  g.add(
    rbox(bw + 0.35, 1.25, bd + 0.35, 0.35, steel, encX, capY + 0.62, encZ, 2),
    rbox(bw + 0.15, 0.7, bd - 2.6, 0.22, steel, encX, capY - 0.15, encZ, 1),
  );
  // Folded-down steel clamping tabs gripping the teal base on all 4 sides + punched locking slots
  for (const sx of [-1, 1]) {
    g.add(
      rbox(0.45, 3.8, 4.4, 0.12, steel, encX + sx * (bw / 2 + 0.18), top + 2.8, encZ, 1),
      box(0.14, 1.2, 2.2, darkSlot, encX + sx * (bw / 2 + 0.36), top + 1.65, encZ),
      // Wide bent anchor tabs down into the PCB
      box(0.55, 1.35, 2.6, steel, encX + sx * 6.3, top + 0.5, encZ),
      rbox(1.15, 0.35, 2.6, 0.1, steel, encX + sx * 6.65, top + 0.15, encZ, 1),
    );
  }
  for (const sz of [-1, 1]) {
    g.add(
      rbox(5.6, 2.2, 0.42, 0.12, steel, encX, capY - 0.2, encZ + sz * (bd / 2 + 0.16), 1),
      box(1.8, 0.75, 0.12, darkSlot, encX, capY - 0.1, encZ + sz * (bd / 2 + 0.35)),
    );
  }
  // Bent gull-wing tinned leads soldered into PCB pads (3 encoder legs back, 2 switch legs front)
  for (const [lx, lz] of encLeads) {
    g.add(
      tube([[lx, top + 1.6, encZ - bd / 2], [lx, top + 1.4, lz + 0.5], [lx, top + 0.4, lz], [lx, top - 0.1, lz]], 0.28, M.tin, 10, 6),
      joint(lx, top, lz, 0.78, 0.72),
    );
  }
  for (const [lx, lz] of swLeads) {
    g.add(
      tube([[lx, top + 1.6, encZ + bd / 2], [lx, top + 1.4, lz - 0.5], [lx, top + 0.4, lz], [lx, top - 0.1, lz]], 0.28, M.tin, 10, 6),
      joint(lx, top, lz, 0.78, 0.72),
    );
  }

  // Stepped threaded M7-style aluminum bushing rising out of the stamped steel top plate
  const bushBase = capY + 1.24;
  const bushingPts = [
    [0, 0], [4.15, 0], [4.15, 0.45], [3.6, 0.65],
    [3.52, 1.0], [3.35, 1.2], [3.52, 1.4], [3.35, 1.6],
    [3.52, 1.8], [3.35, 2.0], [3.52, 2.2], [3.35, 2.4],
    [3.52, 2.6], [3.35, 2.8], [3.52, 3.0], [3.35, 3.2],
    [3.52, 3.4], [3.35, 3.6], [3.48, 3.85], [3.48, 4.9],
    [3.15, 5.15], [0, 5.15],
  ];
  g.add(lathe(bushingPts, mat('#c5c9cc', 0.28, 0.9), encX, bushBase, encZ, 40));

  // Movable rotating D-shaft + matte anodized black knurled knob (own named THREE.Group on encoder axis)
  const knobGroup = live(new THREE.Group());
  knobGroup.name = 'encoder_knob_group';
  const shaftRestY = bushBase + 4.9;
  knobGroup.position.set(encX, shaftRestY, encZ);

  const shaftMetal = mat('#d6dade', 0.26, 0.88);
  const knobBody = plastic('#282c32', 0.36, { clearcoat: 0.26, clearcoatRoughness: 0.42 });
  const capMetal = mat('#cdd2d6', 0.26, 0.82);
  // Real machined D-shaft peeking out just under the knob skirt (visible at low side angles)
  knobGroup.add(slab(dShaftShape(2.95, 1.45), 6.2, shaftMetal, 0, -0.3, 0, 0.25, 24));
  // Flared base skirt + 36-flute vertical knurled cylinder + chamfered upper shoulder + brushed silver top cap
  knobGroup.add(
    lathe([[0, 0], [7.6, 0], [7.8, 0.45], [7.55, 1.55], [7.1, 1.9], [0, 1.9]], knobBody, 0, 1.35, 0, 48),
    slab(gearShape(36, 7.25, 6.82), 11.4, knobBody, 0, 3.0, 0, 0.28, 2),
    lathe([[0, 0], [7.0, 0], [6.65, 1.15], [5.85, 1.55], [0, 1.55]], knobBody, 0, 14.1, 0, 48),
    // Brushed aluminum top insert disc with flush painted white radial pointer tick mark
    lathe([[0, 0], [5.78, 0], [5.78, 0.22], [5.55, 0.36], [0, 0.36]], capMetal, 0, 15.42, 0, 48),
    rbox(0.8, 0.06, 4.4, 0.02, M.white, 0, 15.79, 2.75, 1),
    rbox(0.76, 0.72, 0.2, 0.04, M.white, 0, 15.22, 6.32, 1).rotateX(-0.72),
  );
  const hold = grip(16, 17, 16, 0, 8.8, 0);
  knobGroup.add(hold);
  g.add(knobGroup);

  // Right-angle 5-pin male header along +z (left to right: GND, V+, SW, DT, CLK) with chamfered tips
  const pinTin = mat('#dce0e4', 0.22, 0.9);
  const pins = names.map(([name, text], i) => {
    const x = (i - 2) * 2.54, py = top + 1.27;
    g.add(
      rbox(2.5, 2.54, 2.45, 0.2, M.housing, x, py, 12.1, 1),
      box(0.64, 0.64, 8.0, pinTin, x, py, 14.4),
      cyl(0.45, 0.55, pinTin, x, py, 18.67, 0.16, 4).rotateX(R_ANGLE).rotateZ(Math.PI / 4),
      tube([[x, py, 10.6], [x, top + 0.9, 10.2], [x, top - 1.0, 10.2]], 0.34, pinTin, 8, 6),
      joint(x, top, 10.2),
      lathe([[0.85, 0], [0.5, 0.42], [0.22, 0.9], [0, 1.0]], M.solder, x, y, 10.2, 12).rotateX(Math.PI),
    );
    return { name, label: text, at: [x, py, 13.35], dir: [0, 0, 1], fit: 'male', probe: 5 };
  });

  return {
    pins,
    hull: [
      [W, 3.0, D, 0, 1.5, 0],
      [13.5, 7.0, 13.5, encX, top + 3.5, encZ],
      [15.8, 16.0, 15.8, encX, shaftRestY + 8.0, encZ],
      [13.2, 3.0, 8.0, 0, top + 1.3, 15.2],
    ],
    control: { mesh: hold, kind: 'spin', object: knobGroup },
    update(s) {
      if (s.angle !== undefined) knobGroup.rotation.y = -s.angle * Math.PI / 180;
      knobGroup.position.y = shaftRestY - (s.down ? 0.5 : 0);
    },
  };
}
