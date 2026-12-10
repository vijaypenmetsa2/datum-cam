// CAD display mesh: faces, smooth normals, feature edges, silhouette candidates.
// Run: node test/cadmesh.test.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { buildDisplayMesh } from '../public/js/display/cadmesh.js';
import { prepareGeometry } from '../public/js/loaders.js';

const ok = m => console.log('ok   ' + m);
const segLen = a => { let s = 0; for (let i = 0; i < a.length; i += 6) s += Math.hypot(a[i + 3] - a[i], a[i + 4] - a[i + 1], a[i + 5] - a[i + 2]); return s; };

// ---- box
{
  const g = new THREE.BoxGeometry(10, 20, 30).toNonIndexed();
  const before = g.attributes.position.array.slice();
  const r = buildDisplayMesh(g);
  assert.equal(r.faceCount, 6);
  assert.equal(r.edges.length / 6, 12);
  assert.equal(segLen(r.edges), 4 * (10 + 20 + 30));
  assert.equal(r.silhouettes.positions.length, 0);
  const n = r.geometry.attributes.normal.array;
  for (let i = 0; i < n.length; i += 3) {
    const m = Math.max(Math.abs(n[i]), Math.abs(n[i + 1]), Math.abs(n[i + 2]));
    assert(Math.abs(m - 1) < 1e-6, 'normal axis aligned');
  }
  assert.deepEqual(g.attributes.position.array, before, 'input not mutated');
  assert.equal(r.geometry.attributes.position.count, 36);
  ok('box: 6 faces, 12 feature edges, 0 silhouettes, axis-aligned normals');

  // faceId path: one id per side (BoxGeometry non-indexed groups of 6 verts per side... 2 tris per side)
  const fid = new Float32Array(36);
  for (let i = 0; i < 36; i++) fid[i] = Math.floor(i / 6);
  g.setAttribute('faceId', new THREE.BufferAttribute(fid, 1));
  const r2 = buildDisplayMesh(g);
  assert.equal(r2.faceCount, 6);
  assert.equal(r2.edges.length / 6, 12);
  assert.equal(r2.silhouettes.positions.length, 0);
  ok('box with faceId: same result');
}

// ---- cylinder
{
  const R = 5, H = 12;
  const g = new THREE.CylinderGeometry(R, R, H, 48, 1).toNonIndexed();
  const r = buildDisplayMesh(g);
  assert.equal(r.faceCount, 3);
  const polyCircle = 48 * 2 * R * Math.sin(Math.PI / 48);
  const L = segLen(r.edges);
  assert(Math.abs(L - 2 * polyCircle) / (2 * polyCircle) < 0.01, 'edge length ' + L);
  for (let i = 0; i < r.edges.length; i += 6) {   // no vertical seam lines
    assert(Math.abs(r.edges[i + 1] - r.edges[i + 4]) < 1e-6, 'edge is horizontal');
  }
  assert.equal(r.silhouettes.positions.length / 6, 48);
  // side normals horizontal and smooth
  const P = r.geometry.attributes.position.array, N = r.geometry.attributes.normal.array;
  const byPos = new Map();
  for (let i = 0; i < P.length; i += 3) {
    const nx = N[i], ny = N[i + 1], nz = N[i + 2];
    if (Math.abs(ny) > 0.5) { assert(Math.abs(Math.abs(ny) - 1) < 1e-6, 'cap normal flat'); continue; }
    assert(Math.abs(ny) < 1e-6, 'side normal horizontal');
    const key = P[i].toFixed(4) + ',' + P[i + 1].toFixed(4) + ',' + P[i + 2].toFixed(4);
    const prev = byPos.get(key);
    if (prev) assert(Math.hypot(prev[0] - nx, prev[1] - ny, prev[2] - nz) < 1e-5, 'smooth side normal');
    else byPos.set(key, [nx, ny, nz]);
    // radial: normal points along (x, z)
    const l = Math.hypot(P[i], P[i + 2]);
    assert(Math.abs(P[i] / l * nx + P[i + 2] / l * nz - 1) < 1e-4, 'normal radial');
  }
  ok(`cylinder: 3 faces, edges = two circles (${L.toFixed(2)}), 48 silhouette candidates, smooth side normals`);
}

// ---- demo parts
const loadSTL = f => {
  const b = fs.readFileSync(new URL(f, import.meta.url));
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return prepareGeometry(new STLLoader().parse(ab));
};
for (const f of ['../assets/demo/circle-diamond-square.stl', '../samples/demo-part.stl']) {
  const g = loadSTL(f);
  const t0 = performance.now();
  const r = buildDisplayMesh(g);
  const ms = performance.now() - t0;
  console.log(`     ${f.split('/').pop()}: ${g.attributes.position.count / 3} tris, ${r.faceCount} faces, ${r.edges.length / 6} edge segments, ${r.silhouettes.positions.length / 6} silhouette candidates, ${ms.toFixed(0)} ms`);
  // samples/demo-part.stl is a voxel heightmap (0.4 mm columns): its ring walls are genuine 90-degree
  // staircases, so each stair run is legitimately its own face. Still must be far fewer faces than tris.
  assert(r.faceCount > 0 && r.faceCount < Math.max(30, g.attributes.position.count / 3 / 100), 'faces did not fragment: ' + r.faceCount);
  ok(`${f.split('/').pop()}: ${r.faceCount} faces`);
}

// ---- timing
{
  const g = new THREE.SphereGeometry(10, 512, 512).toNonIndexed();
  const t0 = performance.now();
  const r = buildDisplayMesh(g);
  const ms = performance.now() - t0;
  console.log(`     sphere ${g.attributes.position.count / 3} tris: ${ms.toFixed(0)} ms, ${r.faceCount} faces, ${r.edges.length / 6} edges, ${r.silhouettes.positions.length / 6} silhouettes`);
  assert(ms < 5000, 'too slow: ' + ms);
  ok('timing on ~500k triangles');
}
