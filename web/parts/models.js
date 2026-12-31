// Real component shapes (see web/models/CREDITS.md). They are loaded once, before any part is built.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const NAMES = ['wroom32', 'usb_micro_b', 'qfn28', 'sot223', 'sot23', 'r0603', 'c0603', 'led0603', 'sma', 'tantalum', 'tact_smd', 'tact6', 'resistor', 'led5', 'led5rgb',
  'buzzer', 'ldr', 'to92', 'ws2812', 'relay_srd', 'terminal3', 'lcd1602', 'soic16w', 'crystal', 'pot', 'joystick', 'motor130'];
const store = new Map(), loader = new GLTFLoader();
await Promise.all(NAMES.map(async name => {
  const meshes = [];
  (await loader.loadAsync(new URL(`../models/${name}.glb`, import.meta.url).href)).scene.traverse(o => {
    if (!o.isMesh) return;
    const geometry = o.geometry; geometry.rotateX(-Math.PI / 2);          // CAD files point z up
    if (!geometry.attributes.uv) geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count * 2), 2));
    meshes.push({ geometry, colour: o.material.name });
  });
  store.set(name, meshes);
}));

/// A copy of a real model. `skins` gives a material for each CAD colour ("r,g,b"), `else` covers the rest;
/// a null skin leaves those surfaces out. (x, y, z) is where the model's own origin goes, `a` turns it about y.
export function real(name, skins, x = 0, y = 0, z = 0, a = 0) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = a;
  for (const { geometry, colour } of store.get(name)) {
    const material = colour in skins ? skins[colour] : skins.else; if (!material) continue;
    const o = new THREE.Mesh(geometry, material); o.castShadow = o.receiveShadow = true; o.name = colour; g.add(o);
  }
  return g;
}
/// The triangles of one CAD colour whose middle passes `test(x, y, z)`, as a new geometry.
export function piece(name, colour, test) {
  const from = store.get(name).find(m => m.colour === colour).geometry.toNonIndexed(), P = from.attributes.position, keep = [];
  for (let i = 0; i < P.count; i += 3) if (test((P.getX(i) + P.getX(i + 1) + P.getX(i + 2)) / 3, (P.getY(i) + P.getY(i + 1) + P.getY(i + 2)) / 3, (P.getZ(i) + P.getZ(i + 1) + P.getZ(i + 2)) / 3)) keep.push(i, i + 1, i + 2);
  const g = new THREE.BufferGeometry();
  for (const [k, n] of [['position', 3], ['normal', 3], ['uv', 2]]) { const src = from.attributes[k].array, out = new Float32Array(keep.length * n); keep.forEach((v, i) => { for (let j = 0; j < n; j++) out[i * n + j] = src[v * n + j]; }); g.setAttribute(k, new THREE.BufferAttribute(out, n)); }
  return g;
}
