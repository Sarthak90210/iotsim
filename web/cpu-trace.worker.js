// Bounded CPU ray tracer worker using world-space SAH MeshBVH from three-mesh-bvh.
// Renders progressive direct lighting (window area light, desk lamp disk, LEDs/ring discs),
// soft BVH shadows (with tinted transmission), 1-bounce diffuse GI/AO, GGX reflections,
// thin/solid dielectric refraction, and sRGB/linear textures without freezing the page.
import * as THREE from './vendor/three/three.module.js';
import { MeshBVH, SAH } from './vendor/three-mesh-bvh/index.module.js';

const PI = Math.PI;
const INV_PI = 1 / PI;
const UINT32_PER_NODE = 8;
const IS_LEAF_FLAG = 0xFFFF;
const MAX_BOUNCES = 3;
const MAX_TRANS_PASS = 4;
const MAX_SHADOW_TRANS = 4;
const MAX_TRIS = 500_000;
const CHUNK_BUDGET_MS = 18;
const LUM_CLAMP = 14.0;
const INDIRECT_CLAMP = 3.0;

// sRGB -> linear lookup table for 8-bit textures
const SRGB_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_LUT[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const LIN_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) LIN_LUT[i] = i / 255;

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Scene state kept in worker memory
const shapes = new Map();
const textures = new Map();
let bvhData = null; // { bvh, roots: [{ f32, u16, u32 }], indirect, position, normals, uv, index, triMat, triPart, triCount }
let materials = [];
let lightState = {
  daylight: 1,
  lamp: 1,
  fullWindow: 500,
  fullLamp: 280,
  luxPerUnit: 300,
  dayColor: [1, 1, 1],
  lampColor: [1, 1, 1],
  windowDir: [-0.76, 0.62, 0.2],
  winU: [0, 0, 1],
  winV: [0, 1, 0],
  winHalf: [Math.tan(25 * PI / 180), Math.tan(19 * PI / 180)],
  lampPos: [300, 340, 35],
  lampAxis: [0, -1, 0],
  lampAngle: 0.92,
  lampPenumbra: 0.85,
  lampRadius: 40,
  lampCandela: 100,
  leds: [],
  background: [0.5, 0.5, 0.5],
  winNorm: 0.6,
};
let envFull = null;  // { data: Float32Array, w, h }
let envNoWin = null; // { data: Float32Array, w, h }

let activeBuildId = 0;
let activeJob = null;
let jobTimer = null;

// Preallocated traversal stacks (dynamically grown if a tree ever exceeds initial size)
let nodeStack = new Int32Array(256);
let distStack = new Float32Array(256);
function ensureStack(need) {
  if (need < nodeStack.length) return;
  const cap = nodeStack.length * 2;
  const ns = new Int32Array(cap); ns.set(nodeStack); nodeStack = ns;
  const ds = new Float32Array(cap); ds.set(distStack); distStack = ds;
}

// Per-bounce hit records (avoid allocations during tracing)
const hitPool = Array.from({ length: MAX_BOUNCES + MAX_TRANS_PASS + 2 }, () => ({
  t: Infinity,
  tri: 0,
  matId: 0,
  partId: 0,
  u: 0,
  v: 0,
  px: 0, py: 0, pz: 0,
  gx: 0, gy: 0, gz: 0,
  nx: 0, ny: 0, nz: 0,
  tu: 0, tv: 0,
  backface: false,
}));

const _m4 = new THREE.Matrix4();
const _nm = new THREE.Matrix3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();

function windowMask(u, v) {
  const pane = smooth(1.04, 0.96, Math.abs(u)) * smooth(1.04, 0.96, Math.abs(v));
  return pane * (1 - 0.92 * smooth(0.075, 0.04, Math.abs(u))) * (1 - 0.92 * smooth(0.075, 0.04, Math.abs(v - 0.25)));
}

function updateWindowNorm() {
  const [wx, wy, wz] = lightState.windowDir;
  const [ux, uy, uz] = lightState.winU;
  const [vx, vy, vz] = lightState.winV;
  const [hu, hv] = lightState.winHalf;
  let sum = 0;
  const N = 16;
  for (let j = 0; j < N; j++) {
    const v = ((j + 0.5) / N) * 2 - 1;
    for (let i = 0; i < N; i++) {
      const u = ((i + 0.5) / N) * 2 - 1;
      const dx = wx + u * hu * ux + v * hv * vx;
      const dy = wy + u * hu * uy + v * hv * vy;
      const dz = wz + u * hu * uz + v * hv * vz;
      const len = Math.hypot(dx, dy, dz) || 1;
      if (dy > 0) sum += (dy / len) * windowMask(u, v) * (1 + 0.18 * v);
    }
  }
  lightState.winNorm = Math.max(1e-4, sum / (N * N));
}

function buildBVH(buildId, items) {
  let verts = 0, corners = 0;
  for (const it of items) {
    const s = shapes.get(it.key);
    if (!s) throw new Error(`Missing shape ${it.key} for CPU ray trace build`);
    verts += s.position.length / 3;
    corners += s.index.length;
  }
  const triCount = corners / 3;
  if (triCount > MAX_TRIS) {
    throw new Error(`Scene exceeds CPU ray tracing triangle limit (${triCount} > ${MAX_TRIS}).`);
  }
  if (triCount === 0) {
    return {
      bvh: null, roots: [], indirect: null,
      position: new Float32Array(0), normals: new Float32Array(0), uv: new Float32Array(0),
      index: new Uint32Array(0), triMat: new Uint16Array(0), triPart: new Uint16Array(0),
      triCount: 0,
    };
  }
  const position = new Float32Array(verts * 3);
  const normals = new Float32Array(verts * 3);
  const uv = new Float32Array(verts * 2);
  const index = new Uint32Array(corners);
  const triMat = new Uint16Array(triCount);
  const triPart = new Uint16Array(triCount);

  let V = 0, I = 0;
  for (const { key, matrix, lift, groups, partId } of items) {
    const s = shapes.get(key);
    const count = s.position.length / 3;
    _m4.fromArray(matrix);
    _nm.getNormalMatrix(_m4);
    const mirrored = _m4.determinant() < 0;
    const pid = partId & 0xFFFF;
    for (let i = 0; i < count; i++) {
      _n.fromArray(s.normal, i * 3).applyMatrix3(_nm);
      const nl = _n.length();
      if (nl > 1e-8 && Number.isFinite(nl)) _n.divideScalar(nl);
      else _n.set(0, 1, 0);
      _v.fromArray(s.position, i * 3).applyMatrix4(_m4);
      if (lift) _v.addScaledVector(_n, lift);
      const o3 = (V + i) * 3;
      position[o3] = _v.x; position[o3 + 1] = _v.y; position[o3 + 2] = _v.z;
      normals[o3] = _n.x; normals[o3 + 1] = _n.y; normals[o3 + 2] = _n.z;
    }
    uv.set(s.uv, V * 2);
    const baseTri = I / 3;
    const idxLen = s.index.length;
    for (let k = 0; k < idxLen; k += 3) {
      const i0 = s.index[k];
      const i1 = s.index[k + (mirrored ? 2 : 1)];
      const i2 = s.index[k + (mirrored ? 1 : 2)];
      index[I + k] = V + i0;
      index[I + k + 1] = V + i1;
      index[I + k + 2] = V + i2;
      triPart[baseTri + k / 3] = pid;
    }
    for (const [start, length, id] of groups) {
      const sTri = Math.max(0, Math.floor(start / 3));
      const eTri = Math.min(idxLen / 3, Math.ceil((start + length) / 3));
      for (let t = sTri; t < eTri; t++) triMat[baseTri + t] = id;
    }
    V += count;
    I += idxLen;
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  const bvh = new MeshBVH(g, { strategy: SAH, maxLeafSize: 4, maxDepth: 48, indirect: true });
  const roots = bvh._roots.map(buf => ({
    f32: new Float32Array(buf),
    u16: new Uint16Array(buf),
    u32: new Uint32Array(buf),
  }));
  return {
    bvh,
    roots,
    indirect: bvh._indirectBuffer || null,
    position,
    normals,
    uv,
    index,
    triMat,
    triPart,
    triCount,
  };
}

// Fast deterministic RNG (PCG-style hash -> Mulberry32)
function hashSeed(a, b, c) {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) | 0;
  h = Math.imul(h ^ Math.imul(b + 1, 0xc2b2ae35), 0x27d4eb2d) | 0;
  h = Math.imul(h ^ Math.imul(c + 1, 0x165667b1), 0x85ebca6b) | 0;
  return (h ^ (h >>> 15)) >>> 0;
}

let rngState = 1;
function rand() {
  let t = (rngState += 0x6D2B79F5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// Wrap UV coordinate according to Three.js wrapping modes
function wrapCoord(u, mode) {
  if (mode === 1000) { // RepeatWrapping
    const f = u - Math.floor(u);
    return f < 0 ? f + 1 : f;
  }
  if (mode === 1002) { // MirroredRepeatWrapping
    const k = Math.floor(u);
    const f = u - k;
    return (k & 1) ? 1 - f : f;
  }
  return u < 0 ? 0 : u > 1 ? 1 : u; // ClampToEdgeWrapping
}

// Bilinear texture fetch; writes RGB(A) into `out`
const _texOut = [1, 1, 1, 1];
function sampleTexture(texRef, rawU, rawV, out) {
  const tex = textures.get(texRef.id);
  if (!tex) { out[0] = out[1] = out[2] = out[3] = 1; return out; }
  const m = texRef.m;
  let u = m ? m[0] * rawU + m[3] * rawV + m[6] : rawU;
  let v = m ? m[1] * rawU + m[4] * rawV + m[7] : rawV;
  u = wrapCoord(u, texRef.wrapS);
  v = wrapCoord(v, texRef.wrapT);
  if (texRef.flipY) v = 1 - v;
  const w = tex.w, h = tex.h, data = tex.data, lut = texRef.srgb ? SRGB_LUT : LIN_LUT;
  const fx = u * (w - 1);
  const fy = v * (h - 1);
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const tx = fx - x0;
  const ty = fy - y0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  out[0] = lut[data[i00]] * w00 + lut[data[i10]] * w10 + lut[data[i01]] * w01 + lut[data[i11]] * w11;
  out[1] = lut[data[i00 + 1]] * w00 + lut[data[i10 + 1]] * w10 + lut[data[i01 + 1]] * w01 + lut[data[i11 + 1]] * w11;
  out[2] = lut[data[i00 + 2]] * w00 + lut[data[i10 + 2]] * w10 + lut[data[i01 + 2]] * w01 + lut[data[i11 + 2]] * w11;
  out[3] = (data[i00 + 3] * w00 + data[i10 + 3] * w10 + data[i01 + 3] * w01 + data[i11 + 3] * w11) / 255;
  return out;
}

function sampleEnv(env, dx, dy, dz, out) {
  if (!env) {
    out[0] = lightState.background[0];
    out[1] = lightState.background[1];
    out[2] = lightState.background[2];
    return out;
  }
  const w = env.w, h = env.h, d = env.data;
  let u = Math.atan2(dz, dx) * (0.5 / PI) + 0.5;
  u -= Math.floor(u);
  const cy = dy < -1 ? -1 : dy > 1 ? 1 : dy;
  const v = Math.asin(cy) / PI + 0.5;
  const fx = u * w - 0.5;
  const fy = Math.max(0, Math.min(h - 1, v * h - 0.5));
  const ix0 = Math.floor(fx);
  const iy0 = Math.floor(fy);
  const tx = fx - ix0;
  const ty = fy - iy0;
  const x0 = ((ix0 % w) + w) % w;
  const x1 = (x0 + 1) % w;
  const y0 = iy0;
  const y1 = iy0 + 1 < h ? iy0 + 1 : iy0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  out[0] = d[i00] * w00 + d[i10] * w10 + d[i01] * w01 + d[i11] * w11;
  out[1] = d[i00 + 1] * w00 + d[i10 + 1] * w10 + d[i01 + 1] * w01 + d[i11 + 1] * w11;
  out[2] = d[i00 + 2] * w00 + d[i10 + 2] * w10 + d[i01 + 2] * w01 + d[i11 + 2] * w11;
  return out;
}

// Compute triangle intersection against the BVH; writes nearest hit into `outHit`.
function intersectClosest(ox, oy, oz, dx, dy, dz, near, far, outHit, skipPartId = -1) {
  if (!bvhData || !bvhData.roots.length) return false;
  const { roots, indirect, position, normals, uv, index, triMat, triPart } = bvhData;
  const idx = 1 / (Math.abs(dx) > 1e-20 ? dx : (dx < 0 ? -1e-20 : 1e-20));
  const idy = 1 / (Math.abs(dy) > 1e-20 ? dy : (dy < 0 ? -1e-20 : 1e-20));
  const idz = 1 / (Math.abs(dz) > 1e-20 ? dz : (dz < 0 ? -1e-20 : 1e-20));
  let bestT = far;
  let found = false;

  for (let r = 0; r < roots.length; r++) {
    const { f32, u16, u32 } = roots[r];
    let sp = 0;
    nodeStack[0] = 0;
    distStack[0] = 0;
    while (sp >= 0) {
      const n32 = nodeStack[sp];
      const ndist = distStack[sp];
      sp--;
      if (ndist >= bestT) continue;
      const n16 = n32 << 1;
      if (u16[n16 + 15] === IS_LEAF_FLAG) {
        const offset = u32[n32 + 6];
        const count = u16[n16 + 14];
        for (let k = offset, end = offset + count; k < end; k++) {
          const tri = indirect ? indirect[k] : k;
          if (skipPartId >= 0 && triPart[tri] === skipPartId) continue;
          const matId = triMat[tri];
          const mat = materials[matId];
          if (!mat) continue;
          const t3 = tri * 3;
          const ia = index[t3], ib = index[t3 + 1], ic = index[t3 + 2];
          const a3 = ia * 3, b3 = ib * 3, c3 = ic * 3;
          const ax = position[a3], ay = position[a3 + 1], az = position[a3 + 2];
          const e1x = position[b3] - ax, e1y = position[b3 + 1] - ay, e1z = position[b3 + 2] - az;
          const e2x = position[c3] - ax, e2y = position[c3 + 1] - ay, e2z = position[c3 + 2] - az;
          const px = dy * e2z - dz * e2y;
          const py = dz * e2x - dx * e2z;
          const pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          const side = mat.side; // 0 FrontSide, 1 BackSide, 2 DoubleSide
          if (side === 0) { if (det <= 1e-8) continue; }
          else if (side === 1) { if (det >= -1e-8) continue; }
          else { if (det > -1e-8 && det < 1e-8) continue; }
          const invDet = 1 / det;
          const tx = ox - ax, ty = oy - ay, tz = oz - az;
          const u = (tx * px + ty * py + tz * pz) * invDet;
          if (u < 0 || u > 1) continue;
          const qx = ty * e1z - tz * e1y;
          const qy = tz * e1x - tx * e1z;
          const qz = tx * e1y - ty * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * invDet;
          if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
          if (t < near || t >= bestT) continue;
          if (mat.alphaTest > 0 && mat.map) {
            const w0 = 1 - u - v;
            const a2 = ia * 2, b2 = ib * 2, c2 = ic * 2;
            const tu = uv[a2] * w0 + uv[b2] * u + uv[c2] * v;
            const tv = uv[a2 + 1] * w0 + uv[b2 + 1] * u + uv[c2 + 1] * v;
            sampleTexture(mat.map, tu, tv, _texOut);
            if (_texOut[3] < mat.alphaTest) continue;
          }
          bestT = t;
          found = true;
          outHit.t = t;
          outHit.tri = tri;
          outHit.matId = matId;
          outHit.partId = triPart[tri];
          outHit.u = u;
          outHit.v = v;
          outHit.backface = det < 0;
        }
      } else {
        const c1 = n32 + UINT32_PER_NODE;
        const c2 = n32 + u32[n32 + 6] * UINT32_PER_NODE;

        let t1x1 = (f32[c1] - ox) * idx, t1x2 = (f32[c1 + 3] - ox) * idx;
        let t1min = t1x1 < t1x2 ? t1x1 : t1x2, t1max = t1x1 > t1x2 ? t1x1 : t1x2;
        let t1y1 = (f32[c1 + 1] - oy) * idy, t1y2 = (f32[c1 + 4] - oy) * idy;
        let mn = t1y1 < t1y2 ? t1y1 : t1y2, mx = t1y1 > t1y2 ? t1y1 : t1y2;
        if (mn > t1min) t1min = mn;
        if (mx < t1max) t1max = mx;
        let t1z1 = (f32[c1 + 2] - oz) * idz, t1z2 = (f32[c1 + 5] - oz) * idz;
        mn = t1z1 < t1z2 ? t1z1 : t1z2; mx = t1z1 > t1z2 ? t1z1 : t1z2;
        if (mn > t1min) t1min = mn;
        if (mx < t1max) t1max = mx;
        const hit1 = t1max >= near && t1min <= t1max && t1min < bestT;

        let t2x1 = (f32[c2] - ox) * idx, t2x2 = (f32[c2 + 3] - ox) * idx;
        let t2min = t2x1 < t2x2 ? t2x1 : t2x2, t2max = t2x1 > t2x2 ? t2x1 : t2x2;
        let t2y1 = (f32[c2 + 1] - oy) * idy, t2y2 = (f32[c2 + 4] - oy) * idy;
        mn = t2y1 < t2y2 ? t2y1 : t2y2; mx = t2y1 > t2y2 ? t2y1 : t2y2;
        if (mn > t2min) t2min = mn;
        if (mx < t2max) t2max = mx;
        let t2z1 = (f32[c2 + 2] - oz) * idz, t2z2 = (f32[c2 + 5] - oz) * idz;
        mn = t2z1 < t2z2 ? t2z1 : t2z2; mx = t2z1 > t2z2 ? t2z1 : t2z2;
        if (mn > t2min) t2min = mn;
        if (mx < t2max) t2max = mx;
        const hit2 = t2max >= near && t2min <= t2max && t2min < bestT;

        if (hit1 && hit2) {
          ensureStack(sp + 2);
          if (t1min <= t2min) {
            nodeStack[++sp] = c2; distStack[sp] = t2min;
            nodeStack[++sp] = c1; distStack[sp] = t1min;
          } else {
            nodeStack[++sp] = c1; distStack[sp] = t1min;
            nodeStack[++sp] = c2; distStack[sp] = t2min;
          }
        } else if (hit1) {
          ensureStack(sp + 1);
          nodeStack[++sp] = c1; distStack[sp] = t1min;
        } else if (hit2) {
          ensureStack(sp + 1);
          nodeStack[++sp] = c2; distStack[sp] = t2min;
        }
      }
    }
  }

  if (!found) return false;

  const t = outHit.t;
  outHit.px = ox + dx * t;
  outHit.py = oy + dy * t;
  outHit.pz = oz + dz * t;

  const t3 = outHit.tri * 3;
  const ia = index[t3], ib = index[t3 + 1], ic = index[t3 + 2];
  const a3 = ia * 3, b3 = ib * 3, c3 = ic * 3;
  const e1x = position[b3] - position[a3], e1y = position[b3 + 1] - position[a3 + 1], e1z = position[b3 + 2] - position[a3 + 2];
  const e2x = position[c3] - position[a3], e2y = position[c3 + 1] - position[a3 + 1], e2z = position[c3 + 2] - position[a3 + 2];
  let gx = e1y * e2z - e1z * e2y;
  let gy = e1z * e2x - e1x * e2z;
  let gz = e1x * e2y - e1y * e2x;
  const gl = Math.hypot(gx, gy, gz) || 1;
  gx /= gl; gy /= gl; gz /= gl;

  const w0 = 1 - outHit.u - outHit.v;
  let nx = normals[a3] * w0 + normals[b3] * outHit.u + normals[c3] * outHit.v;
  let ny = normals[a3 + 1] * w0 + normals[b3 + 1] * outHit.u + normals[c3 + 1] * outHit.v;
  let nz = normals[a3 + 2] * w0 + normals[b3 + 2] * outHit.u + normals[c3 + 2] * outHit.v;
  const nl = Math.hypot(nx, ny, nz);
  if (nl > 1e-8) { nx /= nl; ny /= nl; nz /= nl; }
  else { nx = gx; ny = gy; nz = gz; }

  if (outHit.backface) {
    gx = -gx; gy = -gy; gz = -gz;
    nx = -nx; ny = -ny; nz = -nz;
  }
  outHit.gx = gx; outHit.gy = gy; outHit.gz = gz;
  outHit.nx = nx; outHit.ny = ny; outHit.nz = nz;

  const a2 = ia * 2, b2 = ib * 2, c2 = ic * 2;
  outHit.tu = uv[a2] * w0 + uv[b2] * outHit.u + uv[c2] * outHit.v;
  outHit.tv = uv[a2 + 1] * w0 + uv[b2 + 1] * outHit.u + uv[c2 + 1] * outHit.v;
  return true;
}

// Shadow ray transmittance with early-out on opaque occlusion and tinted transmission through clear materials.
function traceShadow(ox, oy, oz, dx, dy, dz, maxDist, skipPartId, outRgb) {
  outRgb[0] = 1; outRgb[1] = 1; outRgb[2] = 1;
  if (!bvhData || !bvhData.roots.length) return true;
  const { roots, indirect, position, uv, index, triMat, triPart } = bvhData;
  const idx = 1 / (Math.abs(dx) > 1e-20 ? dx : (dx < 0 ? -1e-20 : 1e-20));
  const idy = 1 / (Math.abs(dy) > 1e-20 ? dy : (dy < 0 ? -1e-20 : 1e-20));
  const idz = 1 / (Math.abs(dz) > 1e-20 ? dz : (dz < 0 ? -1e-20 : 1e-20));
  let curNear = 0.008;
  let transHits = 0;

  // Iterative pass allows passing through up to MAX_SHADOW_TRANS clear surfaces while exiting instantly on opaque hit
  while (transHits < MAX_SHADOW_TRANS && curNear < maxDist) {
    let blocked = false;
    let nearestClearT = Infinity;
    let nearestClearMat = null;
    let nearestClearTu = 0, nearestClearTv = 0;

    for (let r = 0; r < roots.length && !blocked; r++) {
      const { f32, u16, u32 } = roots[r];
      let sp = 0;
      nodeStack[0] = 0;
      distStack[0] = 0;
      while (sp >= 0 && !blocked) {
        const n32 = nodeStack[sp];
        const ndist = distStack[sp];
        sp--;
        if (ndist >= maxDist) continue;
        const n16 = n32 << 1;
        if (u16[n16 + 15] === IS_LEAF_FLAG) {
          const offset = u32[n32 + 6];
          const count = u16[n16 + 14];
          for (let k = offset, end = offset + count; k < end; k++) {
            const tri = indirect ? indirect[k] : k;
            if (skipPartId >= 0 && triPart[tri] === skipPartId) continue;
            const mat = materials[triMat[tri]];
            if (!mat || mat.noShadow) continue;
            const t3 = tri * 3;
            const ia = index[t3], ib = index[t3 + 1], ic = index[t3 + 2];
            const a3 = ia * 3, b3 = ib * 3, c3 = ic * 3;
            const ax = position[a3], ay = position[a3 + 1], az = position[a3 + 2];
            const e1x = position[b3] - ax, e1y = position[b3 + 1] - ay, e1z = position[b3 + 2] - az;
            const e2x = position[c3] - ax, e2y = position[c3 + 1] - ay, e2z = position[c3 + 2] - az;
            const px = dy * e2z - dz * e2y;
            const py = dz * e2x - dx * e2z;
            const pz = dx * e2y - dy * e2x;
            const det = e1x * px + e1y * py + e1z * pz;
            if (mat.side === 0) { if (det <= 1e-8) continue; }
            else if (mat.side === 1) { if (det >= -1e-8) continue; }
            else { if (det > -1e-8 && det < 1e-8) continue; }
            const invDet = 1 / det;
            const tx = ox - ax, ty = oy - ay, tz = oz - az;
            const u = (tx * px + ty * py + tz * pz) * invDet;
            if (u < 0 || u > 1) continue;
            const qx = ty * e1z - tz * e1y;
            const qy = tz * e1x - tx * e1z;
            const qz = tx * e1y - ty * e1x;
            const v = (dx * qx + dy * qy + dz * qz) * invDet;
            if (v < 0 || u + v > 1) continue;
            const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
            if (t < curNear || t >= maxDist) continue;
            if (mat.transmission > 0.05) {
              if (t < nearestClearT) { nearestClearT = t; nearestClearMat = mat; }
              continue;
            }
            if (mat.transparent && mat.map) {
              const w0 = 1 - u - v;
              const a2 = ia * 2, b2 = ib * 2, c2 = ic * 2;
              const tu = uv[a2] * w0 + uv[b2] * u + uv[c2] * v;
              const tv = uv[a2 + 1] * w0 + uv[b2 + 1] * u + uv[c2 + 1] * v;
              sampleTexture(mat.map, tu, tv, _texOut);
              if (_texOut[3] * mat.opacity < 0.15) continue;
              if (_texOut[3] * mat.opacity < 0.92) {
                if (t < nearestClearT) { nearestClearT = t; nearestClearMat = mat; nearestClearTu = tu; nearestClearTv = tv; }
                continue;
              }
            } else if (mat.alphaTest > 0 && mat.map) {
              const w0 = 1 - u - v;
              const a2 = ia * 2, b2 = ib * 2, c2 = ic * 2;
              const tu = uv[a2] * w0 + uv[b2] * u + uv[c2] * v;
              const tv = uv[a2 + 1] * w0 + uv[b2 + 1] * u + uv[c2 + 1] * v;
              sampleTexture(mat.map, tu, tv, _texOut);
              if (_texOut[3] < mat.alphaTest) continue;
            }
            blocked = true;
            break;
          }
        } else {
          const c1 = n32 + UINT32_PER_NODE;
          const c2 = n32 + u32[n32 + 6] * UINT32_PER_NODE;
          let t1x1 = (f32[c1] - ox) * idx, t1x2 = (f32[c1 + 3] - ox) * idx;
          let t1min = t1x1 < t1x2 ? t1x1 : t1x2, t1max = t1x1 > t1x2 ? t1x1 : t1x2;
          let t1y1 = (f32[c1 + 1] - oy) * idy, t1y2 = (f32[c1 + 4] - oy) * idy;
          let mn = t1y1 < t1y2 ? t1y1 : t1y2, mx = t1y1 > t1y2 ? t1y1 : t1y2;
          if (mn > t1min) t1min = mn;
          if (mx < t1max) t1max = mx;
          let t1z1 = (f32[c1 + 2] - oz) * idz, t1z2 = (f32[c1 + 5] - oz) * idz;
          mn = t1z1 < t1z2 ? t1z1 : t1z2; mx = t1z1 > t1z2 ? t1z1 : t1z2;
          if (mn > t1min) t1min = mn;
          if (mx < t1max) t1max = mx;
          const hit1 = t1max >= curNear && t1min <= t1max && t1min < maxDist;

          let t2x1 = (f32[c2] - ox) * idx, t2x2 = (f32[c2 + 3] - ox) * idx;
          let t2min = t2x1 < t2x2 ? t2x1 : t2x2, t2max = t2x1 > t2x2 ? t2x1 : t2x2;
          let t2y1 = (f32[c2 + 1] - oy) * idy, t2y2 = (f32[c2 + 4] - oy) * idy;
          mn = t2y1 < t2y2 ? t2y1 : t2y2; mx = t2y1 > t2y2 ? t2y1 : t2y2;
          if (mn > t2min) t2min = mn;
          if (mx < t2max) t2max = mx;
          let t2z1 = (f32[c2 + 2] - oz) * idz, t2z2 = (f32[c2 + 5] - oz) * idz;
          mn = t2z1 < t2z2 ? t2z1 : t2z2; mx = t2z1 > t2z2 ? t2z1 : t2z2;
          if (mn > t2min) t2min = mn;
          if (mx < t2max) t2max = mx;
          const hit2 = t2max >= curNear && t2min <= t2max && t2min < maxDist;

          if (hit1 && hit2) {
            ensureStack(sp + 2);
            if (t1min <= t2min) {
              nodeStack[++sp] = c2; distStack[sp] = t2min;
              nodeStack[++sp] = c1; distStack[sp] = t1min;
            } else {
              nodeStack[++sp] = c1; distStack[sp] = t1min;
              nodeStack[++sp] = c2; distStack[sp] = t2min;
            }
          } else if (hit1) {
            ensureStack(sp + 1);
            nodeStack[++sp] = c1; distStack[sp] = t1min;
          } else if (hit2) {
            ensureStack(sp + 1);
            nodeStack[++sp] = c2; distStack[sp] = t2min;
          }
        }
      }
    }

    if (blocked) {
      outRgb[0] = outRgb[1] = outRgb[2] = 0;
      return false;
    }
    if (!nearestClearMat) return true;
    transHits++;
    if (nearestClearMat.transmission > 0.05) {
      const tr = nearestClearMat.transmission;
      const tintR = 1 - tr + tr * nearestClearMat.color[0];
      const tintG = 1 - tr + tr * nearestClearMat.color[1];
      const tintB = 1 - tr + tr * nearestClearMat.color[2];
      // slight Fresnel reflection loss keeps glass shadows legible
      const keep = 0.88;
      outRgb[0] *= tintR * keep;
      outRgb[1] *= tintG * keep;
      outRgb[2] *= tintB * keep;
    } else if (nearestClearMat.map) {
      sampleTexture(nearestClearMat.map, nearestClearTu, nearestClearTv, _texOut);
      const pass = 1 - _texOut[3] * nearestClearMat.opacity;
      outRgb[0] *= pass; outRgb[1] *= pass; outRgb[2] *= pass;
    }
    if (outRgb[0] + outRgb[1] + outRgb[2] < 0.02) {
      outRgb[0] = outRgb[1] = outRgb[2] = 0;
      return false;
    }
    curNear = nearestClearT + 0.015;
  }
  return true;
}

// Orthonormal basis from unit normal (Duff et al. branchless)
function buildBasis(nx, ny, nz, out) {
  const s = nz >= 0 ? 1 : -1;
  const a = -1 / (s + nz);
  const b = nx * ny * a;
  out[0] = 1 + s * nx * nx * a; out[1] = s * b; out[2] = -s * nx;
  out[3] = b; out[4] = s + ny * ny * a; out[5] = -ny;
}

function schlick(cosT, f0) {
  const m = 1 - Math.max(0, Math.min(1, cosT));
  const m2 = m * m;
  return f0 + (1 - f0) * m2 * m2 * m;
}

// Evaluate GGX microfacet specular term (D * G * F / (4 ndv ndl)) * ndl
function evalGGX(ndv, ndl, ndh, vdh, rough, f0r, f0g, f0b, out) {
  const r = Math.max(0.04, rough);
  const a = r * r;
  const a2 = a * a;
  const d = ndh * ndh * (a2 - 1) + 1;
  const D = a2 / (PI * d * d + 1e-8);
  const k = ((r + 1) * (r + 1)) * 0.125;
  const G1 = ndv / (ndv * (1 - k) + k + 1e-8);
  const G2 = ndl / (ndl * (1 - k) + k + 1e-8);
  const m = 1 - Math.max(0, Math.min(1, vdh));
  const m5 = m * m * m * m * m;
  const s = (D * G1 * G2) / (4 * ndv + 1e-6); // ndl cancels with numerator
  out[0] = (f0r + (1 - f0r) * m5) * s;
  out[1] = (f0g + (1 - f0g) * m5) * s;
  out[2] = (f0b + (1 - f0b) * m5) * s;
}

const _spec = [0, 0, 0];
const _sh = [1, 1, 1];
const _basis = [1, 0, 0, 0, 1, 0];
const _envTmp = [0, 0, 0];

function evaluateDirectLights(px, py, pz, nx, ny, nz, vx, vy, vz, ar, ag, ab, rough, metal, specInt, cc, ccRough, partId, out) {
  const ndv = Math.max(1e-4, nx * vx + ny * vy + nz * vz);
  const f0Base = 0.04 * specInt;
  const f0r = f0Base * (1 - metal) + ar * metal;
  const f0g = f0Base * (1 - metal) + ag * metal;
  const f0b = f0Base * (1 - metal) + ab * metal;
  const diffScale = (1 - metal) * INV_PI;
  const ox = px + nx * 0.012;
  const oy = py + ny * 0.012;
  const oz = pz + nz * 0.012;

  let rr = 0, rg = 0, rb = 0;

  // Helper to accumulate one directional/point light contribution
  const addLight = (lx, ly, lz, er, eg, eb, maxDist, skipPid) => {
    const ndl = nx * lx + ny * ly + nz * lz;
    if (ndl <= 0) return;
    if (er + eg + eb < 1e-5) return;
    if (!traceShadow(ox, oy, oz, lx, ly, lz, maxDist, skipPid, _sh)) return;
    const ir = er * _sh[0];
    const ig = eg * _sh[1];
    const ib = eb * _sh[2];
    // Lambertian diffuse
    const dFac = ndl * diffScale;
    rr += ir * ar * dFac;
    rg += ig * ag * dFac;
    rb += ib * ab * dFac;
    // GGX specular
    let hx = lx + vx, hy = ly + vy, hz = lz + vz;
    const hl = Math.hypot(hx, hy, hz);
    if (hl > 1e-6) {
      hx /= hl; hy /= hl; hz /= hl;
      const ndh = Math.max(0, nx * hx + ny * hy + nz * hz);
      const vdh = Math.max(0, vx * hx + vy * hy + vz * hz);
      evalGGX(ndv, ndl, ndh, vdh, rough, f0r, f0g, f0b, _spec);
      // Cap single-light specular peak to match firefly clamping
      const sCap = 12;
      rr += ir * Math.min(sCap, _spec[0]);
      rg += ig * Math.min(sCap, _spec[1]);
      rb += ib * Math.min(sCap, _spec[2]);
      if (cc > 0.02) {
        evalGGX(ndv, ndl, ndh, vdh, ccRough, 0.04, 0.04, 0.04, _spec);
        rr += ir * Math.min(8, _spec[0]) * cc;
        rg += ig * Math.min(8, _spec[1]) * cc;
        rb += ib * Math.min(8, _spec[2]) * cc;
      }
    }
  };

  // 1. Window soft area light
  if (lightState.daylight > 0) {
    const u = rand() * 2 - 1;
    const v = rand() * 2 - 1;
    const [wx, wy, wz] = lightState.windowDir;
    const [ux, uy, uz] = lightState.winU;
    const [vxW, vyW, vzW] = lightState.winV;
    const [hu, hv] = lightState.winHalf;
    let dx = wx + u * hu * ux + v * hv * vxW;
    let dy = wy + u * hu * uy + v * hv * vyW;
    let dz = wz + u * hu * uz + v * hv * vzW;
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len; dy /= len; dz /= len;
    const mask = windowMask(u, v) * (1 + 0.18 * v);
    if (mask > 0.01 && dy > 0) {
      const e = (lightState.fullWindow * lightState.daylight / lightState.luxPerUnit) * (mask / lightState.winNorm);
      addLight(dx, dy, dz, e * lightState.dayColor[0], e * lightState.dayColor[1], e * lightState.dayColor[2], 4000, -1);
    }
  }

  // 2. Desk lamp soft disk spot light
  if (lightState.lamp > 0) {
    const [lpx, lpy, lpz] = lightState.lampPos;
    const [lax, lay, laz] = lightState.lampAxis;
    let tox = lpx - px, toy = lpy - py, toz = lpz - pz;
    const dist = Math.hypot(tox, toy, toz) || 1;
    const dnx = tox / dist, dny = toy / dist, dnz = toz / dist;
    const cone = smooth(Math.cos(lightState.lampAngle), Math.cos(lightState.lampAngle * (1 - lightState.lampPenumbra)), -(dnx * lax + dny * lay + dnz * laz));
    if (cone > 0.001 && (nx * dnx + ny * dny + nz * dnz) > -0.15) {
      buildBasis(dnx, dny, dnz, _basis);
      const rad = Math.sqrt(rand()) * lightState.lampRadius;
      const th = rand() * 2 * PI;
      const rx = Math.cos(th) * rad, ry = Math.sin(th) * rad;
      const sx = lpx + _basis[0] * rx + _basis[3] * ry - px;
      const sy = lpy + _basis[1] * rx + _basis[4] * ry - py;
      const sz = lpz + _basis[2] * rx + _basis[5] * ry - pz;
      const sd = Math.hypot(sx, sy, sz) || 1;
      const lx = sx / sd, ly = sy / sd, lz = sz / sd;
      const e = lightState.lampCandela * lightState.lamp * cone * (1e6 / lightState.luxPerUnit) / Math.max(400, sd * sd);
      addLight(lx, ly, lz, e * lightState.lampColor[0], e * lightState.lampColor[1], e * lightState.lampColor[2], sd - 0.1, -1);
    }
  }

  // 3. Lit discrete LEDs, RGB LEDs, and individual NeoPixel ring discs
  const leds = lightState.leds;
  for (let i = 0; i < leds.length; i++) {
    const l = leds[i];
    let sx = l.pos[0] - px, sy = l.pos[1] - py, sz = l.pos[2] - pz;
    if (l.radius > 0) {
      const a = rand() * 2 * PI, z = rand() * 2 - 1, sr = Math.sqrt(Math.max(0, 1 - z * z)) * l.radius;
      sx += Math.cos(a) * sr; sy += z * l.radius; sz += Math.sin(a) * sr;
    }
    const d2 = sx * sx + sy * sy + sz * sz;
    const dist = Math.sqrt(Math.max(4, d2));
    const lx = sx / dist, ly = sy / dist, lz = sz / dist;
    let atten = l.intensity / Math.max(9, d2);
    if (l.spot) {
      const cosA = -(lx * l.dir[0] + ly * l.dir[1] + lz * l.dir[2]);
      const cone = smooth(l.cosOuter, l.cosInner, cosA);
      if (cone <= 0.001) continue;
      atten *= cone;
    }
    if (atten * (l.color[0] + l.color[1] + l.color[2]) < 1e-4) continue;
    addLight(lx, ly, lz, l.color[0] * atten, l.color[1] * atten, l.color[2] * atten, dist - 0.15, l.skipPartId);
  }

  out[0] = rr; out[1] = rg; out[2] = rb;
}

// Fast direct-only shader for secondary bounce hits (keeps CPU ray tracing tightly bounded)
const _secDir = [0, 0, 0];
function shadeSecondary(hit, rdx, rdy, rdz, out, isDiffuseGI = false) {
  const mat = materials[hit.matId];
  if (!mat) { out[0] = out[1] = out[2] = 0; return; }
  let ar = mat.color[0], ag = mat.color[1], ab = mat.color[2];
  if (mat.map) {
    sampleTexture(mat.map, hit.tu, hit.tv, _texOut);
    ar *= _texOut[0]; ag *= _texOut[1]; ab *= _texOut[2];
  }
  let er = mat.emissive[0] * mat.emissiveIntensity;
  let eg = mat.emissive[1] * mat.emissiveIntensity;
  let eb = mat.emissive[2] * mat.emissiveIntensity;
  if (mat.emissiveMap && (er + eg + eb > 1e-5)) {
    sampleTexture(mat.emissiveMap, hit.tu, hit.tv, _texOut);
    er *= _texOut[0]; eg *= _texOut[1]; eb *= _texOut[2];
  }
  // Screen textures are readable directly and in glossy reflections. A
  // single diffuse hit on a bright digit must not paint a colored dot.
  if (isDiffuseGI && mat.emissiveMap) er = eg = eb = 0;
  if (mat.isBasic) {
    // Ring LED discs are already sampled explicitly as direct lights; skip them on diffuse GI rays
    // so they do not double-count or speckle nearby matte surfaces at low sample counts.
    if (isDiffuseGI && mat.isDisc) { out[0] = out[1] = out[2] = 0; return; }
    // Limit the contribution of other small, unlit meshes to diffuse light.
    const cap = isDiffuseGI ? 0.08 : INDIRECT_CLAMP;
    out[0] = Math.min(cap, er);
    out[1] = Math.min(cap, eg);
    out[2] = Math.min(cap, eb);
    return;
  }
  evaluateDirectLights(
    hit.px, hit.py, hit.pz, hit.nx, hit.ny, hit.nz, -rdx, -rdy, -rdz,
    ar, ag, ab, Math.max(0.25, mat.roughness), mat.metalness, mat.specularIntensity, 0, 1, hit.partId, _secDir
  );
  // Subtle ambient term on secondary bounce so occluded crevices aren't harsh black
  sampleEnv(envNoWin, hit.nx, hit.ny, hit.nz, _envTmp);
  const amb = (1 - mat.metalness) * 0.65;
  out[0] = Math.min(INDIRECT_CLAMP, er + _secDir[0] + ar * _envTmp[0] * amb);
  out[1] = Math.min(INDIRECT_CLAMP, eg + _secDir[1] + ag * _envTmp[1] * amb);
  out[2] = Math.min(INDIRECT_CLAMP, eb + _secDir[2] + ab * _envTmp[2] * amb);
}

// Sample GGX microfacet half-vector around normal (nx, ny, nz) for glossy reflections
function sampleGGXDir(nx, ny, nz, vx, vy, vz, rough, out) {
  const r = Math.max(0.02, rough);
  const a = r * r;
  const r1 = rand(), r2 = rand();
  const phi = 2 * PI * r1;
  const cosT = Math.sqrt((1 - r2) / (1 + (a * a - 1) * r2));
  const sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
  buildBasis(nx, ny, nz, _basis);
  const tx = Math.cos(phi) * sinT, ty = Math.sin(phi) * sinT;
  const hx = _basis[0] * tx + _basis[3] * ty + nx * cosT;
  const hy = _basis[1] * tx + _basis[4] * ty + ny * cosT;
  const hz = _basis[2] * tx + _basis[5] * ty + nz * cosT;
  const vdh = vx * hx + vy * hy + vz * hz;
  out[0] = 2 * vdh * hx - vx;
  out[1] = 2 * vdh * hy - vy;
  out[2] = 2 * vdh * hz - vz;
  const l = Math.hypot(out[0], out[1], out[2]) || 1;
  out[0] /= l; out[1] /= l; out[2] /= l;
}

function traceRay(ox, oy, oz, dx, dy, dz, depth, transCount, out) {
  const hit = hitPool[depth + transCount];
  if (!intersectClosest(ox, oy, oz, dx, dy, dz, 0.008, 4500, hit, -1)) {
    sampleEnv(envFull, dx, dy, dz, out);
    return;
  }
  const mat = materials[hit.matId];
  if (!mat) { out[0] = out[1] = out[2] = 0; return; }

  // Texture lookups
  let ar = mat.color[0], ag = mat.color[1], ab = mat.color[2];
  let texA = 1;
  if (mat.map) {
    sampleTexture(mat.map, hit.tu, hit.tv, _texOut);
    ar *= _texOut[0]; ag *= _texOut[1]; ab *= _texOut[2]; texA = _texOut[3];
  }
  let er = mat.emissive[0] * mat.emissiveIntensity;
  let eg = mat.emissive[1] * mat.emissiveIntensity;
  let eb = mat.emissive[2] * mat.emissiveIntensity;
  let emA = 1;
  if (mat.emissiveMap) {
    sampleTexture(mat.emissiveMap, hit.tu, hit.tv, _texOut);
    er *= _texOut[0]; eg *= _texOut[1]; eb *= _texOut[2]; emA = _texOut[3];
  }

  // Unlit emissive faces (NeoPixel discs, OLED screens, LED dies)
  if (mat.isBasic) {
    if (mat.transparent && emA * mat.opacity < 0.98 && transCount < MAX_TRANS_PASS) {
      const behind = [0, 0, 0];
      const bias = Math.max(0.01, hit.t * 1e-4);
      traceRay(hit.px + dx * bias, hit.py + dy * bias, hit.pz + dz * bias, dx, dy, dz, depth, transCount + 1, behind);
      const a = Math.max(0, Math.min(1, emA * mat.opacity));
      out[0] = er * a + behind[0] * (1 - a);
      out[1] = eg * a + behind[1] * (1 - a);
      out[2] = eb * a + behind[2] * (1 - a);
    } else {
      out[0] = er; out[1] = eg; out[2] = eb;
    }
    return;
  }

  // Alpha-blended non-transmissive decals / translucent labels
  if (mat.transparent && mat.transmission <= 0.05 && mat.map && texA * mat.opacity < 0.96 && transCount < MAX_TRANS_PASS) {
    const a = Math.max(0, Math.min(1, texA * mat.opacity));
    const behind = [0, 0, 0];
    const bias = Math.max(0.01, hit.t * 1e-4);
    traceRay(hit.px + dx * bias, hit.py + dy * bias, hit.pz + dz * bias, dx, dy, dz, depth, transCount + 1, behind);
    if (a < 0.015) { out[0] = behind[0]; out[1] = behind[1]; out[2] = behind[2]; return; }
    const direct = [0, 0, 0];
    evaluateDirectLights(hit.px, hit.py, hit.pz, hit.nx, hit.ny, hit.nz, -dx, -dy, -dz, ar, ag, ab, mat.roughness, mat.metalness, mat.specularIntensity, mat.clearcoat, mat.clearcoatRoughness, hit.partId, direct);
    sampleEnv(envNoWin, hit.nx, hit.ny, hit.nz, _envTmp);
    const fr = er + direct[0] + ar * _envTmp[0] * (1 - mat.metalness);
    const fg = eg + direct[1] + ag * _envTmp[1] * (1 - mat.metalness);
    const fb = eb + direct[2] + ab * _envTmp[2] * (1 - mat.metalness);
    out[0] = fr * a + behind[0] * (1 - a);
    out[1] = fg * a + behind[1] * (1 - a);
    out[2] = fb * a + behind[2] * (1 - a);
    return;
  }

  let nx = hit.nx, ny = hit.ny, nz = hit.nz;
  // Subtle micro-bump perturbation for the cutting mat grain
  if (depth === 0 && mat.bumpMap && mat.bumpScale > 0) {
    const eps = 1 / 256;
    const h0 = sampleTexture(mat.bumpMap, hit.tu, hit.tv, _texOut)[0];
    const hx = sampleTexture(mat.bumpMap, hit.tu + eps, hit.tv, _texOut)[0] - h0;
    const hy = sampleTexture(mat.bumpMap, hit.tu, hit.tv + eps, _texOut)[0] - h0;
    const s = Math.min(0.6, mat.bumpScale * 0.45);
    buildBasis(nx, ny, nz, _basis);
    nx -= (_basis[0] * hx + _basis[3] * hy) * s;
    ny -= (_basis[1] * hx + _basis[4] * hy) * s;
    nz -= (_basis[2] * hx + _basis[5] * hy) * s;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
  }

  let rough = mat.roughness;
  if (mat.roughnessMap) rough *= sampleTexture(mat.roughnessMap, hit.tu, hit.tv, _texOut)[1];
  rough = Math.max(0.03, Math.min(1, rough));
  let metal = mat.metalness;
  if (mat.metalnessMap) metal *= sampleTexture(mat.metalnessMap, hit.tu, hit.tv, _texOut)[2];
  metal = Math.max(0, Math.min(1, metal));

  const vx = -dx, vy = -dy, vz = -dz;
  const ndv = Math.max(1e-4, nx * vx + ny * vy + nz * vz);

  // Clear dielectrics (LED epoxy domes, SG90 polystyrene shell, acrylic)
  if (mat.transmission > 0.05 && transCount < MAX_TRANS_PASS) {
    const ior = Math.max(1.01, mat.ior || 1.5);
    const f0 = ((ior - 1) / (ior + 1)) ** 2;
    const fres = schlick(ndv, f0);
    const tr = mat.transmission;
    const bias = Math.max(0.01, hit.t * 1e-4);

    // Reflected ray (window/lamp/neighbor specular highlights on glass & servo shell)
    const refl = [0, 0, 0];
    if (depth < MAX_BOUNCES) {
      const rdir = [0, 0, 0];
      sampleGGXDir(nx, ny, nz, vx, vy, vz, rough, rdir);
      if (rdir[0] * nx + rdir[1] * ny + rdir[2] * nz <= 0) {
        rdir[0] = 2 * ndv * nx - vx;
        rdir[1] = 2 * ndv * ny - vy;
        rdir[2] = 2 * ndv * nz - vz;
      }
      traceRay(hit.px + hit.gx * bias, hit.py + hit.gy * bias, hit.pz + hit.gz * bias, rdir[0], rdir[1], rdir[2], depth + 1, transCount, refl);
    } else {
      const rx = 2 * ndv * nx - vx, ry = 2 * ndv * ny - vy, rz = 2 * ndv * nz - vz;
      sampleEnv(envFull, rx, ry, rz, refl);
    }

    // Transmitted ray (thin shell straight through, solid lens refracted by Snell's law)
    const thru = [0, 0, 0];
    let tdx = dx, tdy = dy, tdz = dz;
    if (mat.thickness > 0) {
      const eta = hit.backface ? ior : 1 / ior;
      const cosi = Math.max(-1, Math.min(1, -(dx * nx + dy * ny + dz * nz)));
      const sin2t = eta * eta * (1 - cosi * cosi);
      if (sin2t < 1) {
        const cost = Math.sqrt(1 - sin2t);
        tdx = eta * dx + (eta * cosi - cost) * nx;
        tdy = eta * dy + (eta * cosi - cost) * ny;
        tdz = eta * dz + (eta * cosi - cost) * nz;
        const tl = Math.hypot(tdx, tdy, tdz) || 1;
        tdx /= tl; tdy /= tl; tdz /= tl;
      } else {
        // Total internal reflection
        out[0] = er + refl[0];
        out[1] = eg + refl[1];
        out[2] = eb + refl[2];
        return;
      }
    }
    traceRay(hit.px - hit.gx * bias, hit.py - hit.gy * bias, hit.pz - hit.gz * bias, tdx, tdy, tdz, depth, transCount + 1, thru);

    // Beer-Lambert tint (on exit for solid lenses, or per shell for thin walls)
    let tinR = ar, tinG = ag, tinB = ab;
    if (mat.thickness > 0 && Number.isFinite(mat.attenuationDistance) && mat.attenuationDistance > 0 && hit.backface) {
      const k = Math.min(3, hit.t / mat.attenuationDistance);
      tinR = Math.max(0.02, mat.attenuationColor[0]) ** k;
      tinG = Math.max(0.02, mat.attenuationColor[1]) ** k;
      tinB = Math.max(0.02, mat.attenuationColor[2]) ** k;
    }
    const direct = [0, 0, 0];
    if (depth === 0) {
      evaluateDirectLights(hit.px, hit.py, hit.pz, nx, ny, nz, vx, vy, vz, ar, ag, ab, rough, 0, mat.specularIntensity, mat.clearcoat, mat.clearcoatRoughness, hit.partId, direct);
    }
    const baseR = thru[0] * tinR;
    const baseG = thru[1] * tinG;
    const baseB = thru[2] * tinB;
    out[0] = er + (baseR * (1 - fres) + refl[0] * fres) * tr + direct[0] * (1 - tr * 0.65);
    out[1] = eg + (baseG * (1 - fres) + refl[1] * fres) * tr + direct[1] * (1 - tr * 0.65);
    out[2] = eb + (baseB * (1 - fres) + refl[2] * fres) * tr + direct[2] * (1 - tr * 0.65);
    return;
  }

  // Direct lights (window, lamp, LEDs/ring discs) with real shadows
  const direct = [0, 0, 0];
  evaluateDirectLights(hit.px, hit.py, hit.pz, nx, ny, nz, vx, vy, vz, ar, ag, ab, rough, metal, mat.specularIntensity, mat.clearcoat, mat.clearcoatRoughness, hit.partId, direct);
  let rr = er + direct[0];
  let rg = eg + direct[1];
  let rb = eb + direct[2];

  const bias = Math.max(0.01, hit.t * 1e-4);
  const rox = hit.px + hit.gx * bias;
  const roy = hit.py + hit.gy * bias;
  const roz = hit.pz + hit.gz * bias;

  // 1-bounce diffuse GI / AO ray (cosine-weighted hemisphere)
  if (metal < 0.99 && depth === 0) {
    buildBasis(nx, ny, nz, _basis);
    const r1 = rand(), r2 = rand();
    const rad = Math.sqrt(r1);
    const phi = 2 * PI * r2;
    const tx = Math.cos(phi) * rad, ty = Math.sin(phi) * rad, tz = Math.sqrt(Math.max(0, 1 - r1));
    const gdx = _basis[0] * tx + _basis[3] * ty + nx * tz;
    const gdy = _basis[1] * tx + _basis[4] * ty + ny * tz;
    const gdz = _basis[2] * tx + _basis[5] * ty + nz * tz;
    const ind = [0, 0, 0];
    const secHit = hitPool[depth + transCount + 1];
    if (intersectClosest(rox, roy, roz, gdx, gdy, gdz, 0.01, 4000, secHit, -1)) {
      shadeSecondary(secHit, gdx, gdy, gdz, ind, true);
    } else {
      sampleEnv(envNoWin, gdx, gdy, gdz, ind);
    }
    const dw = 1 - metal;
    rr += ar * ind[0] * dw;
    rg += ag * ind[1] * dw;
    rb += ab * ind[2] * dw;
  } else if (metal < 0.99 && depth > 0) {
    sampleEnv(envNoWin, nx, ny, nz, _envTmp);
    const dw = 1 - metal;
    rr += ar * _envTmp[0] * dw;
    rg += ag * _envTmp[1] * dw;
    rb += ab * _envTmp[2] * dw;
  }

  // Real specular / clearcoat reflection ray
  const f0Base = 0.04 * mat.specularIntensity;
  const f0r = f0Base * (1 - metal) + ar * metal;
  const f0g = f0Base * (1 - metal) + ag * metal;
  const f0b = f0Base * (1 - metal) + ab * metal;
  const frR = schlick(ndv, f0r);
  const frG = schlick(ndv, f0g);
  const frB = schlick(ndv, f0b);
  const ccF = mat.clearcoat > 0.02 ? schlick(ndv, 0.04) * mat.clearcoat : 0;
  const peakF = Math.max(frR, frG, frB, ccF);

  if (peakF > 0.025 && depth < MAX_BOUNCES) {
    const avgBase = (frR + frG + frB) / 3;
    const useCC = ccF > 0.02 && (metal < 0.5 && (ccF >= avgBase || rough >= 0.65));
    const rrRough = useCC ? Math.max(0.03, mat.clearcoatRoughness) : rough;
    if (rrRough < 0.65 || metal > 0.5) {
      const rdir = [0, 0, 0];
      sampleGGXDir(nx, ny, nz, vx, vy, vz, rrRough, rdir);
      if (rdir[0] * hit.gx + rdir[1] * hit.gy + rdir[2] * hit.gz > 0.001) {
        const refl = [0, 0, 0];
        if (depth + 1 < MAX_BOUNCES && (metal > 0.5 || rrRough < 0.28)) {
          traceRay(rox, roy, roz, rdir[0], rdir[1], rdir[2], depth + 1, transCount, refl);
        } else {
          const secHit = hitPool[depth + transCount + 1];
          if (intersectClosest(rox, roy, roz, rdir[0], rdir[1], rdir[2], 0.01, 4000, secHit, -1)) {
            shadeSecondary(secHit, rdir[0], rdir[1], rdir[2], refl);
          } else {
            sampleEnv(envFull, rdir[0], rdir[1], rdir[2], refl);
          }
        }
        const glossyFade = metal > 0.5 ? 1 : Math.max(0, Math.min(1, (0.7 - rrRough) / 0.35));
        const wr = (useCC ? ccF : frR * glossyFade);
        const wg = (useCC ? ccF : frG * glossyFade);
        const wb = (useCC ? ccF : frB * glossyFade);
        rr += Math.min(LUM_CLAMP, refl[0]) * wr;
        rg += Math.min(LUM_CLAMP, refl[1]) * wg;
        rb += Math.min(LUM_CLAMP, refl[2]) * wb;
      }
    } else {
      const rx = 2 * ndv * nx - vx, ry = 2 * ndv * ny - vy, rz = 2 * ndv * nz - vz;
      sampleEnv(envFull, rx, ry, rz, _envTmp);
      rr += _envTmp[0] * frR * (1 - rough * 0.5);
      rg += _envTmp[1] * frG * (1 - rough * 0.5);
      rb += _envTmp[2] * frB * (1 - rough * 0.5);
    }
  }

  out[0] = rr; out[1] = rg; out[2] = rb;
}

// Compute pixel order for 4-phase interleaved first pass (shows full scene 4x sooner).
function pixelAt(slot, w, h, sampleIndex) {
  if (sampleIndex > 0) return slot;
  const hw = (w + 1) >> 1;
  const lw = w >> 1;
  const hh = (h + 1) >> 1;
  const lh = h >> 1;
  const q0 = hw * hh;
  const q1 = lw * lh;
  const q2 = lw * hh;
  if (slot < q0) {
    const x = (slot % hw) << 1;
    const y = Math.floor(slot / hw) << 1;
    return y * w + x;
  }
  slot -= q0;
  if (slot < q1) {
    const x = ((slot % lw) << 1) + 1;
    const y = (Math.floor(slot / lw) << 1) + 1;
    return y * w + x;
  }
  slot -= q1;
  if (slot < q2) {
    const x = ((slot % lw) << 1) + 1;
    const y = Math.floor(slot / lw) << 1;
    return y * w + x;
  }
  slot -= q2;
  const x = (slot % hw) << 1;
  const y = (Math.floor(slot / hw) << 1) + 1;
  return y * w + x;
}

function stopJob() {
  activeJob = null;
  if (jobTimer !== null) {
    clearTimeout(jobTimer);
    jobTimer = null;
  }
}

const _pxOut = [0, 0, 0];
const _camOrigin = new THREE.Vector3();
const _camDir = new THREE.Vector3();
const _camWorld = new THREE.Matrix4();
const _camProjInv = new THREE.Matrix4();

function runChunk() {
  jobTimer = null;
  const job = activeJob;
  if (!job) return;
  const { jobId, buildId, stateKey, gen, width, height, maxSamples } = job;
  const totalPx = width * height;
  if (buildId !== activeBuildId || !bvhData) { stopJob(); return; }

  const t0 = performance.now();
  const batchCap = job.batch;
  const indices = new Uint32Array(batchCap);
  const rgb = new Float32Array(batchCap * 3);
  let written = 0;

  while (written < batchCap) {
    if (job.sample >= maxSamples) break;
    const pIdx = pixelAt(job.cursor, width, height, job.sample);
    const px = pIdx % width;
    const py = (pIdx - px) / width;

    rngState = hashSeed(pIdx, job.sample, job.seed);
    const jx = job.sample === 0 ? 0.5 : rand();
    const jy = job.sample === 0 ? 0.5 : rand();
    const ndcX = ((px + jx) / width) * 2 - 1;
    const ndcY = ((py + jy) / height) * 2 - 1;

    _camDir.set(ndcX, ndcY, -1).applyMatrix4(_camProjInv).transformDirection(_camWorld);
    _camDir.normalize();

    traceRay(
      _camOrigin.x, _camOrigin.y, _camOrigin.z,
      _camDir.x, _camDir.y, _camDir.z,
      0, 0, _pxOut
    );

    let r = _pxOut[0], g = _pxOut[1], b = _pxOut[2];
    if (!Number.isFinite(r) || r < 0) r = 0;
    if (!Number.isFinite(g) || g < 0) g = 0;
    if (!Number.isFinite(b) || b < 0) b = 0;
    const lm = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lm > LUM_CLAMP) { const s = LUM_CLAMP / lm; r *= s; g *= s; b *= s; }

    indices[written] = pIdx;
    rgb[written * 3] = r;
    rgb[written * 3 + 1] = g;
    rgb[written * 3 + 2] = b;
    written++;

    job.cursor++;
    if (job.cursor >= totalPx) {
      job.cursor = 0;
      job.sample++;
    }
    if ((written & 15) === 0 && performance.now() - t0 >= CHUNK_BUDGET_MS) break;
  }

  const elapsed = performance.now() - t0;
  // Adaptive batch sizing keeps each message slice close to CHUNK_BUDGET_MS for snappy cancellation
  if (written > 0 && elapsed > 0) {
    const target = Math.round(written * (CHUNK_BUDGET_MS / Math.max(2, elapsed)));
    job.batch = Math.max(32, Math.min(1024, target));
  }

  if (written > 0) {
    const outIdx = written === batchCap ? indices : indices.slice(0, written);
    const outRgb = written === batchCap ? rgb : rgb.slice(0, written * 3);
    postMessage({
      type: 'chunk',
      jobId,
      buildId,
      stateKey,
      gen,
      nextSample: job.sample,
      nextCursor: job.cursor,
      indices: outIdx,
      rgb: outRgb,
    }, [outIdx.buffer, outRgb.buffer]);
  }

  if (job.sample < maxSamples && activeJob === job) {
    jobTimer = setTimeout(runChunk, 0);
  } else {
    if (activeJob === job) {
      postMessage({ type: 'done', jobId, buildId, stateKey, gen });
      activeJob = null;
    }
  }
}

onmessage = ({ data }) => {
  try {
    if (data.type === 'shape') {
      shapes.set(data.key, data.shape);
      return;
    }
    if (data.type === 'dropShapes') {
      for (const k of data.keys) shapes.delete(k);
      return;
    }
    if (data.type === 'texture') {
      textures.set(data.id, { w: data.w, h: data.h, data: data.data });
      return;
    }
    if (data.type === 'dropTextures') {
      for (const k of data.keys) textures.delete(k);
      return;
    }
    if (data.type === 'env') {
      envFull = data.full ? { w: data.w, h: data.h, data: data.full } : null;
      envNoWin = data.noWin ? { w: data.w, h: data.h, data: data.noWin } : null;
      return;
    }
    if (data.type === 'materials') {
      materials = data.materials || [];
      return;
    }
    if (data.type === 'lights') {
      Object.assign(lightState, data.lights);
      updateWindowNorm();
      return;
    }
    if (data.type === 'build') {
      stopJob();
      const t0 = performance.now();
      activeBuildId = data.buildId;
      materials = data.materials || [];
      const built = buildBVH(data.buildId, data.items);
      bvhData = built;
      postMessage({
        type: 'built',
        buildId: data.buildId,
        geom: data.geom,
        triCount: built.triCount,
        buildMs: performance.now() - t0,
      });
      return;
    }
    if (data.type === 'cancel') {
      if (data.jobId === undefined || activeJob?.jobId === data.jobId) stopJob();
      return;
    }
    if (data.type === 'trace') {
      stopJob();
      if (data.buildId !== activeBuildId || !bvhData) return;
      _camWorld.fromArray(data.camWorld);
      _camProjInv.fromArray(data.camProjInv);
      _camOrigin.setFromMatrixPosition(_camWorld);
      activeJob = {
        jobId: data.jobId,
        buildId: data.buildId,
        stateKey: data.stateKey,
        gen: data.gen,
        width: data.width,
        height: data.height,
        sample: data.startSample || 0,
        cursor: data.startCursor || 0,
        maxSamples: data.maxSamples || 32,
        seed: data.seed || 1,
        batch: 128,
      };
      jobTimer = setTimeout(runChunk, 0);
      return;
    }
    if (data.type === 'probe') {
      // Used by regression tests to verify exact world-space BVH ray intersection parity
      const h = hitPool[0];
      const ok = intersectClosest(data.ox, data.oy, data.oz, data.dx, data.dy, data.dz, data.near ?? 0.008, data.far ?? 4500, h, data.skipPartId ?? -1);
      postMessage({
        type: 'probe',
        id: data.id,
        hit: ok ? { t: h.t, px: h.px, py: h.py, pz: h.pz, nx: h.nx, ny: h.ny, nz: h.nz, matId: h.matId, partId: h.partId, tri: h.tri, backface: h.backface } : null,
      });
    }
  } catch (e) {
    postMessage({ type: 'error', error: e?.message || String(e), buildId: data?.buildId ?? null, jobId: data?.jobId ?? null });
  }
};
