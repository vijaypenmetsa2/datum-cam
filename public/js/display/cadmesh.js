// Turns a triangle soup into a CAD-style display mesh: faces (B-rep faceId or region-grown),
// per-face smooth normals, feature edges and silhouette candidates.
// Pure typed-array code, no DOM and no three.js runtime dependency beyond BufferGeometry.
import * as THREE from 'three';

const hash3 = (a, b, c) => (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) >>> 0;
const pow2 = n => { let s = 16; while (s < n) s <<= 1; return s; };

export function buildDisplayMesh(geometry, opts = {}) {
  const creaseDeg = opts.creaseAngle ?? 30;
  const cosCrease = Math.cos(creaseDeg * Math.PI / 180);
  const COS_COPLANAR = Math.cos(1 * Math.PI / 180);   // region-grow: skip splits flatter than this
  const COS_SILH = Math.cos(0.5 * Math.PI / 180);     // silhouette candidates need more than this

  let src = geometry;
  if (src.index) src = src.toNonIndexed();
  const P = src.attributes.position.array;
  const nCorner = src.attributes.position.count, nTri = (nCorner / 3) | 0;
  const fidAttr = src.attributes.faceId ? src.attributes.faceId.array : null;

  // ---- bbox → weld tolerance
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < nTri * 9; i += 3) {
    const x = P[i], y = P[i + 1], z = P[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const diag = nTri ? Math.hypot(x1 - x0, y1 - y0, z1 - z0) : 1;
  const tol = Math.max(1e-6, 1e-5 * diag), inv = 1 / tol;

  // ---- weld
  const vid = new Int32Array(nTri * 3);
  const tsize = pow2(nTri * 6);
  const tmask = tsize - 1;
  const table = new Int32Array(tsize).fill(-1);
  const qx = new Int32Array(nTri * 3), qy = new Int32Array(nTri * 3), qz = new Int32Array(nTri * 3);
  const upos = new Float32Array(nTri * 9);
  let nV = 0;
  for (let c = 0; c < nTri * 3; c++) {
    const ax = Math.round(P[c * 3] * inv), ay = Math.round(P[c * 3 + 1] * inv), az = Math.round(P[c * 3 + 2] * inv);
    let h = hash3(ax, ay, az) & tmask, id;
    for (;;) {
      id = table[h];
      if (id < 0) { id = nV++; table[h] = id; qx[id] = ax; qy[id] = ay; qz[id] = az; upos[id * 3] = P[c * 3]; upos[id * 3 + 1] = P[c * 3 + 1]; upos[id * 3 + 2] = P[c * 3 + 2]; break; }
      if (qx[id] === ax && qy[id] === ay && qz[id] === az) break;
      h = (h + 1) & tmask;
    }
    vid[c] = id;
  }

  // ---- triangle normals; degenerate = zero area or collapsed by the weld
  const tn = new Float32Array(nTri * 3);
  const valid = new Uint8Array(nTri);       // 1 = usable normal
  const collapsed = new Uint8Array(nTri);   // 1 = two welded verts equal (ignored for adjacency)
  const areaEps = (tol * diag) * 1e-3;
  for (let t = 0; t < nTri; t++) {
    const a = vid[t * 3], b = vid[t * 3 + 1], c = vid[t * 3 + 2];
    if (a === b || b === c || a === c) { collapsed[t] = 1; continue; }
    const ux = upos[b * 3] - upos[a * 3], uy = upos[b * 3 + 1] - upos[a * 3 + 1], uz = upos[b * 3 + 2] - upos[a * 3 + 2];
    const vx = upos[c * 3] - upos[a * 3], vy = upos[c * 3 + 1] - upos[a * 3 + 1], vz = upos[c * 3 + 2] - upos[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (!(l > areaEps)) continue;
    tn[t * 3] = nx / l; tn[t * 3 + 1] = ny / l; tn[t * 3 + 2] = nz / l;
    valid[t] = 1;
  }

  // ---- edge table (key = sorted vertex id pair)
  const esize = pow2(nTri * 6), emask = esize - 1;
  const etab = new Int32Array(esize).fill(-1);
  const maxE = nTri * 3;
  const eA = new Int32Array(maxE), eB = new Int32Array(maxE), eT1 = new Int32Array(maxE), eT2 = new Int32Array(maxE), eCnt = new Uint16Array(maxE);
  const triEdge = new Int32Array(nTri * 3).fill(-1);
  let nE = 0;
  for (let t = 0; t < nTri; t++) {
    if (collapsed[t]) continue;
    for (let k = 0; k < 3; k++) {
      let a = vid[t * 3 + k], b = vid[t * 3 + (k + 1) % 3];
      if (a > b) { const s = a; a = b; b = s; }
      let h = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663)) >>> 0 & emask, e;
      for (;;) {
        e = etab[h];
        if (e < 0) { e = nE++; etab[h] = e; eA[e] = a; eB[e] = b; eT1[e] = t; eT2[e] = -1; eCnt[e] = 0; break; }
        if (eA[e] === a && eB[e] === b) break;
        h = (h + 1) & emask;
      }
      if (eCnt[e] === 1) eT2[e] = t;
      if (eCnt[e] < 65535) eCnt[e]++;
      triEdge[t * 3 + k] = e;
    }
  }

  // ---- faces
  const face = new Int32Array(nTri).fill(-1);
  let faceCount = 0;
  if (fidAttr) {
    const map = new Map();
    for (let t = 0; t < nTri; t++) {
      if (collapsed[t]) continue;
      const f = fidAttr[t * 3];
      let id = map.get(f);
      if (id === undefined) { id = faceCount++; map.set(f, id); }
      face[t] = id;
    }
  } else {
    const stack = new Int32Array(nTri);
    for (let s = 0; s < nTri; s++) {
      if (!valid[s] || face[s] >= 0) continue;
      const id = faceCount++;
      let sp = 0; stack[sp++] = s; face[s] = id;
      while (sp) {
        const t = stack[--sp];
        const nx = tn[t * 3], ny = tn[t * 3 + 1], nz = tn[t * 3 + 2];
        for (let k = 0; k < 3; k++) {
          const e = triEdge[t * 3 + k];
          if (eCnt[e] !== 2) continue;
          const u = eT1[e] === t ? eT2[e] : eT1[e];
          if (face[u] >= 0 || !valid[u]) continue;
          if (nx * tn[u * 3] + ny * tn[u * 3 + 1] + nz * tn[u * 3 + 2] >= cosCrease) { face[u] = id; stack[sp++] = u; }
        }
      }
    }
  }

  // ---- smooth normals: accumulate per (welded vertex, face)
  let kept = 0;
  for (let t = 0; t < nTri; t++) if (valid[t] && face[t] >= 0) kept++;
  const outP = new Float32Array(kept * 9), outN = new Float32Array(kept * 9);
  const sSize = pow2(kept * 6), smask = sSize - 1;
  const stab = new Int32Array(sSize).fill(-1);
  const sV = new Int32Array(kept * 3), sF = new Int32Array(kept * 3);
  const sAcc = new Float64Array(kept * 9);
  let nS = 0;
  const cornerSlot = new Int32Array(kept * 3);
  let ki = 0;
  const tmap = new Int32Array(kept);
  for (let t = 0; t < nTri; t++) {
    if (!valid[t] || face[t] < 0) continue;
    tmap[ki] = t;
    const f = face[t], nx = tn[t * 3], ny = tn[t * 3 + 1], nz = tn[t * 3 + 2];
    for (let k = 0; k < 3; k++) {
      const v = vid[t * 3 + k], vn = vid[t * 3 + (k + 1) % 3], vp = vid[t * 3 + (k + 2) % 3];
      // corner angle
      const ax = upos[vn * 3] - upos[v * 3], ay = upos[vn * 3 + 1] - upos[v * 3 + 1], az = upos[vn * 3 + 2] - upos[v * 3 + 2];
      const bx = upos[vp * 3] - upos[v * 3], by = upos[vp * 3 + 1] - upos[v * 3 + 1], bz = upos[vp * 3 + 2] - upos[v * 3 + 2];
      const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
      let d = (ax * bx + ay * by + az * bz) / (la * lb);
      d = d > 1 ? 1 : d < -1 ? -1 : d;
      const w = Math.acos(d);
      let h = hash3(v, f, 0x9e3779b1) & smask, s;
      for (;;) {
        s = stab[h];
        if (s < 0) { s = nS++; stab[h] = s; sV[s] = v; sF[s] = f; break; }
        if (sV[s] === v && sF[s] === f) break;
        h = (h + 1) & smask;
      }
      sAcc[s * 3] += nx * w; sAcc[s * 3 + 1] += ny * w; sAcc[s * 3 + 2] += nz * w;
      cornerSlot[ki * 3 + k] = s;
    }
    ki++;
  }
  for (let i = 0; i < kept; i++) {
    const t = tmap[i];
    for (let k = 0; k < 3; k++) {
      const s = cornerSlot[i * 3 + k];
      const ax = sAcc[s * 3], ay = sAcc[s * 3 + 1], az = sAcc[s * 3 + 2];
      const l = Math.hypot(ax, ay, az);
      const o = i * 9 + k * 3, c = (t * 3 + k) * 3;
      outP[o] = P[c]; outP[o + 1] = P[c + 1]; outP[o + 2] = P[c + 2];
      if (l > 1e-12) { outN[o] = ax / l; outN[o + 1] = ay / l; outN[o + 2] = az / l; }
      else { outN[o] = tn[t * 3]; outN[o + 1] = tn[t * 3 + 1]; outN[o + 2] = tn[t * 3 + 2]; }
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(outP, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(outN, 3));

  // ---- classify edges
  const feat = new Uint8Array(nE);
  const silh = [];
  let nFeat = 0;
  for (let e = 0; e < nE; e++) {
    const c = eCnt[e];
    if (c !== 2) { feat[e] = 1; nFeat++; continue; }   // boundary / non-manifold
    const t1 = eT1[e], t2 = eT2[e];
    if (!valid[t1] || !valid[t2]) continue;            // sliver: no reliable info
    const f1 = face[t1], f2 = face[t2];
    const dot = tn[t1 * 3] * tn[t2 * 3] + tn[t1 * 3 + 1] * tn[t2 * 3 + 1] + tn[t1 * 3 + 2] * tn[t2 * 3 + 2];
    if (f1 !== f2) {
      if (!fidAttr && dot > COS_COPLANAR) continue;
      feat[e] = 1; nFeat++;
    } else if (dot < COS_SILH) silh.push(e);
  }

  // ---- feature edges, joining collinear runs through degree-2 vertices
  const deg = new Uint8Array(nV), inc0 = new Int32Array(nV), inc1 = new Int32Array(nV);
  for (let e = 0; e < nE; e++) {
    if (!feat[e]) continue;
    for (const v of [eA[e], eB[e]]) { if (deg[v] === 0) inc0[v] = e; else if (deg[v] === 1) inc1[v] = e; if (deg[v] < 255) deg[v]++; }
  }
  const done = new Uint8Array(nE);
  const segs = [];
  const dirOf = (a, b, o) => {
    const dx = upos[b * 3] - upos[a * 3], dy = upos[b * 3 + 1] - upos[a * 3 + 1], dz = upos[b * 3 + 2] - upos[a * 3 + 2];
    const l = Math.hypot(dx, dy, dz) || 1; o[0] = dx / l; o[1] = dy / l; o[2] = dz / l;
  };
  const D = [0, 0, 0], d2 = [0, 0, 0], THR = 0.999999;
  const extend = (from, cur, sign) => {
    for (;;) {
      if (deg[from] !== 2) return from;
      const e2 = inc0[from] === cur ? inc1[from] : inc0[from];
      if (e2 === cur || done[e2]) return from;
      const w = eA[e2] === from ? eB[e2] : eA[e2];
      dirOf(from, w, d2);
      if (sign * (D[0] * d2[0] + D[1] * d2[1] + D[2] * d2[2]) < THR) return from;
      done[e2] = 1; cur = e2; from = w;
    }
  };
  for (let e = 0; e < nE; e++) {
    if (!feat[e] || done[e]) continue;
    done[e] = 1;
    dirOf(eA[e], eB[e], D);
    const end = extend(eB[e], e, 1);
    const start = extend(eA[e], e, -1);
    segs.push(start, end);
  }
  const edges = new Float32Array(segs.length * 3);
  for (let i = 0; i < segs.length; i++) {
    edges[i * 3] = upos[segs[i] * 3]; edges[i * 3 + 1] = upos[segs[i] * 3 + 1]; edges[i * 3 + 2] = upos[segs[i] * 3 + 2];
  }

  const sp = new Float32Array(silh.length * 6), n1 = new Float32Array(silh.length * 3), n2 = new Float32Array(silh.length * 3);
  for (let i = 0; i < silh.length; i++) {
    const e = silh[i], a = eA[e], b = eB[e], t1 = eT1[e], t2 = eT2[e];
    sp[i * 6] = upos[a * 3]; sp[i * 6 + 1] = upos[a * 3 + 1]; sp[i * 6 + 2] = upos[a * 3 + 2];
    sp[i * 6 + 3] = upos[b * 3]; sp[i * 6 + 4] = upos[b * 3 + 1]; sp[i * 6 + 5] = upos[b * 3 + 2];
    for (let k = 0; k < 3; k++) { n1[i * 3 + k] = tn[t1 * 3 + k]; n2[i * 3 + k] = tn[t2 * 3 + k]; }
  }
  return { geometry: out, edges, silhouettes: { positions: sp, n1, n2 }, faceCount };
}
