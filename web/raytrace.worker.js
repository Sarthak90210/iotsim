// Merges the bench's meshes into one triangle soup and builds its BVH, away from the page.
import * as THREE from './vendor/three/three.module.js';
import { MeshBVH, SAH } from './vendor/three-mesh-bvh/index.module.js';

const shapes = new Map();
const m = new THREE.Matrix4(), normal = new THREE.Matrix3(), v = new THREE.Vector3(), n = new THREE.Vector3();

function build(items) {
  let verts = 0, corners = 0;
  for (const it of items) { const s = shapes.get(it.key); verts += s.position.length / 3; corners += s.index.length; }
  const position = new Float32Array(verts * 3), normals = new Float32Array(verts * 3), uv = new Float32Array(verts * 2), material = new Uint16Array(verts), index = new Uint32Array(corners);
  let V = 0, I = 0;
  for (const { key, matrix, lift, groups } of items) {
    const s = shapes.get(key), count = s.position.length / 3;
    m.fromArray(matrix); normal.getNormalMatrix(m); const mirrored = m.determinant() < 0;
    for (let i = 0; i < count; i++) {
      n.fromArray(s.normal, i * 3).applyMatrix3(normal).normalize();
      v.fromArray(s.position, i * 3).applyMatrix4(m).addScaledVector(n, lift);
      v.toArray(position, (V + i) * 3); n.toArray(normals, (V + i) * 3);
    }
    uv.set(s.uv, V * 2);
    for (const [start, length, id] of groups) for (let k = start; k < start + length && k < s.index.length; k++) material[V + s.index[k]] = id;
    for (let k = 0; k < s.index.length; k += 3) { index[I + k] = V + s.index[k]; index[I + k + 1] = V + s.index[k + (mirrored ? 2 : 1)]; index[I + k + 2] = V + s.index[k + (mirrored ? 1 : 2)]; }
    V += count; I += s.index.length;
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(position, 3)); g.setIndex(new THREE.BufferAttribute(index, 1));
  const bvh = new MeshBVH(g, { strategy: SAH, maxLeafSize: 1, indirect: true });
  return { position, normals, uv, material, index, bvh: MeshBVH.serialize(bvh, { cloneBuffers: false }) };
}

onmessage = ({ data }) => {
  if (data.shape) { shapes.set(data.key, data.shape); return; }
  if (data.drop) { for (const k of data.drop) shapes.delete(k); return; }
  try {
    const r = build(data.items), transfer = [r.position.buffer, r.normals.buffer, r.uv.buffer, r.material.buffer, r.index.buffer, ...r.bvh.roots];
    if (r.bvh.indirectBuffer) transfer.push(r.bvh.indirectBuffer.buffer);
    postMessage({ id: data.id, ...r }, [...new Set(transfer)]);
  } catch (e) { postMessage({ id: data.id, error: e.message }); }
};
