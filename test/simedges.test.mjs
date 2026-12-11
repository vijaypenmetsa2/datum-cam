// Sim stock edge extraction. Run: node test/simedges.test.mjs
import assert from 'node:assert/strict';
import { extractSimEdges } from '../public/js/display/simedges.js';
import { StockSim } from '../public/js/sim.js';

const ok = m => console.log('ok   ' + m);
const len = (a, i) => Math.hypot(a[i + 3] - a[i], a[i + 4] - a[i + 1], a[i + 5] - a[i + 2]);
// segments lying in the horizontal plane z (rim), not on the stock boundary
function interior(a, z, b) {
  const r = [];
  for (let i = 0; i < a.length; i += 6) {
    if (Math.abs(a[i + 2] - z) > 1e-4 || Math.abs(a[i + 5] - z) > 1e-4) continue;
    const xs = [a[i], a[i + 3]], ys = [a[i + 1], a[i + 4]];
    if (xs.some(x => x < b.xmin + 0.5 || x > b.xmax - 0.5) || ys.some(y => y < b.ymin + 0.5 || y > b.ymax - 0.5)) continue;
    r.push(i);
  }
  return r;
}

// ---- flat grid: only the stock outline (boundary top rectangle = 4 merged runs, bottom outline 4) and no wall edges
{
  const nx = 101, ny = 81, h = new Float32Array(nx * ny).fill(10);
  const e = extractSimEdges(h, nx, ny, 0, 0, 0.5, 0.5, { zmin: 0 });
  assert.equal(e.length / 6, 4 + 4 + 4, 'flat: 4 top + 4 bottom + 4 corner edges');
  assert.equal(interior(e, 10, { xmin: 0, xmax: 50, ymin: 0, ymax: 40 }).length, 0);
  const none = extractSimEdges(h, nx, ny, 0, 0, 0.5, 0.5, { zmin: 0, boundary: false, bottom: false });
  assert.equal(none.length, 0, 'flat grid has no wall edges');
  ok('flat grid: no wall edges, 12 outline edges');
}

// ---- square pocket
{
  const nx = 201, ny = 201, d = 0.25, h = new Float32Array(nx * ny).fill(10);
  // 20 x 20 mm pocket, 5 deep, nodes inside [15,35] x [15,35] are lowered
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const x = i * d, y = j * d; if (x >= 15 && x <= 35 && y >= 15 && y <= 35) h[j * nx + i] = 5; }
  const e = extractSimEdges(h, nx, ny, 0, 0, d, d, { zmin: 0 });
  const b = { xmin: 0, xmax: 50, ymin: 0, ymax: 50 };
  const rim = interior(e, 10, b), foot = interior(e, 5, b);
  assert.equal(foot.length, 0, 'no foot lines');
  const tot = ids => ids.reduce((s, i) => s + len(e, i), 0);
  // wall sits halfway between node rows: 20 + d = 20.25 long per side
  assert(Math.abs(tot(rim) - 4 * 20.25) < 0.01 * 81,  'rim length ' + tot(rim));
  // rim segments are axis aligned (straight sides) except the 4 one-cell corner chamfers
  assert(rim.filter(i => Math.abs(e[i] - e[i + 3]) > 1e-5 && Math.abs(e[i + 1] - e[i + 4]) > 1e-5).length === 4, 'only corner chamfers are diagonal');
  ok('square pocket: 4 straight rim sides, no feet, correct length');
}

// ---- noisy / short / low walls are not drawn
{
  const nx = 201, ny = 201, d = 0.25, b = { xmin: 0, xmax: 50, ymin: 0, ymax: 50 };
  const mk = (x1, x2, depth, noise) => {
    const h = new Float32Array(nx * ny).fill(10); let sd = 7;
    const rnd = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = i * d, y = j * d;
      if (x >= x1 && x <= x2 && y >= x1 && y <= x2) h[j * nx + i] = 10 - depth;
      else if (noise && x > x1 - 2 && x < x2 + 2 && y > x1 - 2 && y < x2 + 2) h[j * nx + i] = 10 - noise * rnd(); // ragged rim
    }
    return extractSimEdges(h, nx, ny, 0, 0, d, d, { zmin: 0 });
  };
  const wallSegs = e => { let c = 0; for (let i = 0; i < e.length; i += 6) { const xs = [e[i], e[i + 3]], ys = [e[i + 1], e[i + 4]]; if (xs.every(x => x > 1 && x < 49) && ys.every(y => y > 1 && y < 49)) c++; } return c; };
  assert(wallSegs(mk(15, 35, 5, 0)) > 20, 'clean wall drawn');
  assert.equal(wallSegs(mk(15, 35, 5, 1.5)), 0, 'ragged-rim wall gives no lines');
  assert.equal(wallSegs(mk(15, 35, 0.5, 0)), 0, 'low (0.5 mm) wall gives no lines');
  assert.equal(wallSegs(mk(20, 20.6, 5, 0)), 0, 'short chain (loop < 3 mm) dropped');
  ok('noisy, low and short walls produce no lines');
}

// ---- boundary only where material exists
{
  const nx = 41, ny = 41, h = new Float32Array(nx * ny).fill(10);
  for (let j = 0; j < ny; j++) for (let i = 0; i < 20; i++) h[j * nx + i] = 0; // left half cut through
  const e = extractSimEdges(h, nx, ny, 0, 0, 1, 1, { zmin: 0, zmax: 10 });
  for (let i = 0; i < e.length; i += 6) for (const o of [0, 3]) assert(e[i + o] >= 19 - 1e-6, 'no outline over the through-cut area');
  ok('outline only on remaining material');
}

// ---- round pocket cut with the real sim (sub-cell displaced wall vertices)
function roundPocket(R, res) {
  const stock = { xmin: 0, xmax: 80, ymin: 0, ymax: 80, zmin: 0, zmax: 10 };
  const ss = new StockSim(stock, Math.round(80 * 80 / (res * res)));
  ss.setTool({ type: 'flat', diameter: 2 * R });
  ss.segment([40.07, 39.93, 6], [40.07, 39.93, 6]);
  return ss;
}
{
  const R = 12, ss = roundPocket(R, 0.2);
  const e = extractSimEdges(ss.h, ss.nx, ss.ny, 0, 0, ss.rx, ss.ry, { zmin: 0, offX: ss.dx, offY: ss.dy });
  const rim = interior(e, 10, ss.stock);
  assert(rim.length > 100, 'rim segments');
  const total = rim.reduce((s, i) => s + len(e, i), 0);
  assert(Math.abs(total - 2 * Math.PI * R) / (2 * Math.PI * R) < 0.03, 'rim length ' + total + ' vs ' + 2 * Math.PI * R);
  // radius of every rim point
  let rmin = 1e9, rmax = 0;
  for (const i of rim) for (const o of [0, 3]) { const r = Math.hypot(e[i + o] - 40.07, e[i + o + 1] - 39.93); rmin = Math.min(rmin, r); rmax = Math.max(rmax, r); }
  assert(rmax - rmin < 0.6 * ss.rx && Math.abs((rmin + rmax) / 2 - R) < 0.5 * ss.rx, `rim radius ${rmin}..${rmax}`);
  // chain the segments into a loop and bound the turn angle between consecutive segments
  const key = (x, y) => Math.round(x * 1e4) + ',' + Math.round(y * 1e4);
  const adj = new Map();
  for (const i of rim) {
    const a = key(e[i], e[i + 1]), b = key(e[i + 3], e[i + 4]);
    for (const [p, q, px, py, qx, qy] of [[a, b, e[i], e[i + 1], e[i + 3], e[i + 4]], [b, a, e[i + 3], e[i + 4], e[i], e[i + 1]]]) { if (!adj.has(p)) adj.set(p, { x: px, y: py, n: [] }); adj.get(p).n.push({ k: q, x: qx, y: qy }); }
  }
  for (const v of adj.values()) assert.equal(v.n.length, 2, 'closed simple loop');
  const start = adj.keys().next().value; let prev = null, cur = start, pts = [];
  do { const v = adj.get(cur); pts.push([v.x, v.y]); const nxt = v.n[0].k === prev ? v.n[1] : v.n[0]; prev = cur; cur = nxt.k; } while (cur !== start && pts.length < 1e5);
  assert.equal(pts.length, rim.length, 'one loop');
  let maxTurn = 0;
  for (let q = 0; q < pts.length; q++) {
    const p0 = pts[q], p1 = pts[(q + 1) % pts.length], p2 = pts[(q + 2) % pts.length];
    const a1 = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]), a2 = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]);
    let d = Math.abs(a2 - a1); if (d > Math.PI) d = 2 * Math.PI - d; maxTurn = Math.max(maxTurn, d);
  }
  assert(maxTurn < 0.12, 'smooth loop, max turn ' + (maxTurn * 180 / Math.PI).toFixed(1) + ' deg');
  ok(`round pocket R=${R}: rim loop ${total.toFixed(2)} (2piR=${(2 * Math.PI * R).toFixed(2)}), radius ${rmin.toFixed(3)}..${rmax.toFixed(3)}, max turn ${(maxTurn * 180 / Math.PI).toFixed(1)} deg`);

  // timing on this ~400x400 grid
  const t0 = performance.now(); let n = 0;
  for (let q = 0; q < 10; q++) n = extractSimEdges(ss.h, ss.nx, ss.ny, 0, 0, ss.rx, ss.ry, { zmin: 0, offX: ss.dx, offY: ss.dy }).length;
  const ms = (performance.now() - t0) / 10;
  assert(ms < 30, `extraction ${ms.toFixed(1)} ms`);
  ok(`timing: ${ss.nx}x${ss.ny} grid, ${(n / 6) | 0} segments in ${ms.toFixed(1)} ms`);
}

// ---- through-cut cells count as a wall down to the bottom; StockSim builds an edge group and rebuilds it
{
  const nx = 41, ny = 41, h = new Float32Array(nx * ny).fill(10);
  for (let j = 10; j < 30; j++) for (let i = 10; i < 30; i++) h[j * nx + i] = 0;
  const e = extractSimEdges(h, nx, ny, 0, 0, 1, 1, { zmin: 0 });
  assert(interior(e, 10, { xmin: 0, xmax: 40, ymin: 0, ymax: 40 }).length > 0 && interior(e, 0, { xmin: 0, xmax: 40, ymin: 0, ymax: 40 }).length === 0, 'rim at top, no foot');
  const ss = roundPocket(5, 0.25);
  assert(ss.edges.children.length === 1 && ss.group.userData.edges === ss.edges, 'edge group on the sim group');
  const first = ss.edges.children[0];
  ss.segment([20, 20, 5], [20, 20, 5]); ss.sync(); ss.updateEdges();
  assert(ss.edges.children.length === 1 && ss.edges.children[0] !== first, 'edges replaced');
  ss.dispose();
  ok('through-cut rim, StockSim edge group rebuilt');
}
