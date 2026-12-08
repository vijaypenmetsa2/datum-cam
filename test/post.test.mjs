// Post-processor checks: number formatting, feeds, tool changes, WCS shift.
// Run: node test/post.test.mjs
import assert from 'node:assert/strict';
import { postProcess, POSTS, fitArcs } from '../public/js/post.js';

const mv = (...m) => new Float32Array(m.flat());
const entries = [
  { op: { name: 'A', type: 'face', feeds: { rpm: 18000, feed: 1000, plunge: 250, ramp: 500 } }, tool: { number: 1, diameter: 6, type: 'flat' },
    moves: mv([0, 0, 0, 10], [0, 0, 0, 1], [2, 0, 0, -1], [1, 10, 0, -1], [3, 20, 0, -1.5], [0, 20, 0, 10]) },
  { op: { name: 'B', type: 'drill', feeds: { rpm: 8000, feed: 480, plunge: 480 } }, tool: { number: 6, diameter: 5, type: 'drill' },
    moves: mv([0, 5, 5, 10], [2, 5, 5, -5], [4, 0.5, 0, -5], [0, 5, 5, 10]) },
];
for (const post of Object.keys(POSTS)) {
  const g = postProcess(entries, { post, units: 'mm', programName: 'test', wcs: [0, 0, 0], safeZ: 15 });
  assert.match(g, /F1000\b/, `${post}: cut feed`);
  assert.match(g, /F250\b/, `${post}: plunge feed`);
  assert.match(g, /F500\b/, `${post}: ramp feed`);
  assert.match(g, /S18000 M3/, `${post}: spindle`);
  assert.match(g, /X10\b/, `${post}: integer coordinate`);
  assert.match(g, /Z-1\.5\b/, `${post}: decimal coordinate`);
  assert.match(g, /M30/, `${post}: program end`);
  if (POSTS[post].toolChange === 'M6') assert.match(g, /T6 M6/, `${post}: tool change`);
  else assert.match(g, /M0/, `${post}: manual tool change pause`);
}
const shifted = postProcess(entries, { post: 'grbl', units: 'mm', wcs: [10, 0, 5], safeZ: 15 });
assert.match(shifted, /X0 /, 'WCS shift X');
const inch = postProcess(entries, { post: 'linuxcnc', units: 'inch', wcs: [0, 0, 0], safeZ: 15 });
assert.match(inch, /G20/); assert.match(inch, /F39\.37\b/, 'inch feed');
console.log('post tests passed for', Object.keys(POSTS).join(', '));

// touch-plate probe at tool changes (GRBL-family uses G38.2, then G10 L20 sets Z from the plate)
const probe = postProcess(entries, { post: 'grblHAL', units: 'mm', wcs: [0, 0, 0], safeZ: 15, toolChange: 'probe', probe: { x: 5, y: 6, plate: 15, feed: 100, depth: 30 } });
assert.match(probe, /G0 X5 Y6/, 'probe: move to plate');
assert.match(probe, /G38\.2 Z-30 F100/, 'probe: probe move');
assert.match(probe, /G10 L20 P1 Z15/, 'probe: set Z from plate');
assert.ok((probe.match(/\bM0\b/g) || []).length >= 2, 'probe: pauses for tool + plate removal');
assert.doesNotMatch(probe, /T6 M6/, 'probe mode replaces M6');
const machProbe = postProcess(entries, { post: 'mach', units: 'mm', wcs: [0, 0, 0], safeZ: 15, toolChange: 'probe' });
assert.match(machProbe, /G31 Z-30/, 'Mach uses G31');

// ---- arcs (G2/G3)
const TOL = 0.005;
const feedMoves = pts => { const m = [[0, pts[0][0], pts[0][1], 5], [2, pts[0][0], pts[0][1], pts[0][2]]]; for (const p of pts.slice(1)) m.push([1, p[0], p[1], p[2]]); return mv(...m); };
const runPost = (pts, extra = {}) => postProcess([{ op: { name: 'A', type: 'pocket', feeds: { rpm: 10000, feed: 800, plunge: 200 } }, tool: { number: 1, diameter: 6, type: 'flat' }, moves: feedMoves(pts) }], { post: 'grbl', units: 'mm', wcs: [0, 0, 0], safeZ: 15, ...extra });
// Re-trace the G-code (G0/G1/G2/G3, absolute XY, incremental I/J) into dense points; returns { pts, arcs }.
const trace = code => {
  const pts = []; let x = 0, y = 0, z = 0, arcs = 0;
  for (const ln of code.replace(/\nM5\nG0 Z[^\n]*\nM30\n$/, '\n').split('\n')) {
    const m = /^(G[0-3])\b(.*)$/.exec(ln.replace(/\(.*?\)/g, '').trim()); if (!m) continue;
    const w = {}; for (const mm of m[2].matchAll(/([XYZIJ])(-?[\d.]+)/g)) w[mm[1]] = +mm[2];
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    if (m[1] === 'G2' || m[1] === 'G3') {
      arcs++;
      const cx = x + (w.I ?? 0), cy = y + (w.J ?? 0), r1 = Math.hypot(x - cx, y - cy), r2 = Math.hypot(nx - cx, ny - cy);
      assert.ok(Math.abs(r1 - r2) < 0.002, `radius mismatch ${r1} vs ${r2}`);
      let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ny - cy, nx - cx), d = a1 - a0;
      if (m[1] === 'G2') { while (d >= 0) d -= 2 * Math.PI; } else { while (d <= 0) d += 2 * Math.PI; }
      assert.ok(Math.abs(d) <= Math.PI + 1e-6, 'arc sweep over 180');
      for (let i = 1; i <= 40; i++) pts.push([cx + r1 * Math.cos(a0 + d * i / 40), cy + r1 * Math.sin(a0 + d * i / 40), z + (nz - z) * i / 40]);
    } else pts.push([nx, ny, nz]);
    x = nx; y = ny; z = nz;
  }
  return { pts, arcs };
};
const distToPath = (p, path) => { let best = Infinity; for (let i = 1; i < path.length; i++) { const [ax, ay] = path[i - 1], [bx, by] = path[i]; const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1; const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2)); best = Math.min(best, Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy)); } return best; };
const maxDev = (traced, orig) => Math.max(...traced.map(p => distToPath(p, orig)));

// full circle r=13, 360 points
const circ = []; for (let i = 0; i <= 360; i++) circ.push([13 * Math.cos(i * Math.PI / 180), 13 * Math.sin(i * Math.PI / 180), -2]);
const gc = runPost(circ);
const tc = trace(gc);
assert.ok(tc.arcs >= 2 && tc.arcs <= 6, 'circle becomes a few arcs: ' + tc.arcs);
assert.ok(!/G1 X[^\n]*\n(G1|X)/.test(gc.split('G3')[1] || gc.split('G2')[1] || ''), 'no polyline after arcs');
assert.ok(maxDev(tc.pts, circ) <= TOL + 0.002, 'circle deviation ' + maxDev(tc.pts, circ));
assert.ok(gc.split('\n').length < 40, 'smaller file');
assert.match(runPost(circ.map(([x, y, z]) => [-x, y, z])), /^G2 /m, 'mirrored circle is CW');
assert.match(gc, /^G3 /m, 'circle is CCW');

// straight line stays G1
const line = []; for (let i = 0; i <= 20; i++) line.push([i * 2, i, -1]);
assert.ok(!/^G[23] /m.test(runPost(line)), 'line has no arcs');

// rounded square: G1 + arcs, still within tolerance
const sq = [], R = 4, S = 30;
const corner = (cx, cy, a0) => { for (let i = 0; i <= 45; i++) { const a = (a0 + i * 2) * Math.PI / 180; sq.push([cx + R * Math.cos(a), cy + R * Math.sin(a), -1]); } };
corner(S - R, S - R, 0); corner(R, S - R, 90); corner(R, R, 180); corner(S - R, R, 270); sq.push(sq[0].slice());
const gs = runPost(sq), ts = trace(gs);
assert.ok(ts.arcs >= 4, 'square corners are arcs: ' + ts.arcs);
assert.match(gs, /G1 /, 'square sides are lines');
assert.ok(maxDev(ts.pts, sq) <= TOL + 0.002, 'square deviation');

// helix (bore): arcs with Z
const hel = []; for (let i = 0; i <= 720; i += 2) hel.push([10 * Math.cos(i * Math.PI / 180), 10 * Math.sin(i * Math.PI / 180), -i / 720 * 3]);
const gh = runPost(hel);
assert.match(gh, /G[23] X\S+ Y\S+ Z\S+ I\S+ J\S+/, 'helix arcs carry Z');
const th = trace(gh);
assert.ok(th.arcs >= 4);
assert.ok(Math.abs(th.pts[th.pts.length - 1][2] - hel[hel.length - 1][2]) < 0.002, 'helix end Z');
assert.ok(maxDev(th.pts.map(p => [p[0], p[1]]), hel) <= TOL + 0.002, 'helix XY deviation');

// arcs off: no arcs, plain G1 polyline; and unaffected cases are identical either way
const off = runPost(circ, { arcs: false });
assert.ok(!/^G[23] /m.test(off) && off.split('\n').filter(l => l.startsWith('G1') || /^X/.test(l)).length >= 360, 'arcs off gives polyline');
for (const post of Object.keys(POSTS)) {
  assert.equal(postProcess(entries, { post, units: 'mm', wcs: [0, 0, 0], safeZ: 15, arcs: false }), postProcess(entries, { post, units: 'mm', wcs: [0, 0, 0], safeZ: 15 }), post + ': short moves unchanged');
  assert.match(runPost(circ, { post }), /^(N\d+ )?G[23] /m, post + ' arcs');
}
// inch + WCS shift still consistent
const ti = trace(runPost(circ, { units: 'inch', wcs: [3, 4, 0] }));
assert.ok(ti.arcs > 0);
assert.ok(fitArcs(line, TOL).every(s => !s.arc), 'fitArcs: line');
console.log('arc tests passed');

// fitArcs: sparse-but-exact circle (chord sag > tol) still becomes arcs; sharp corners never do.
{
  const tol = 0.005, R = 10.305;
  const retrace = (pts, segs) => {
    // max distance from each original point to the re-traced path (arcs sampled finely, G1 as lines)
    const path = [];
    for (const sg of segs) {
      if (!sg.arc) { path.push(pts[sg.a], pts[sg.b]); continue; }
      const { cx, cy, r, cw } = sg.arc;
      let a0 = Math.atan2(pts[sg.a][1] - cy, pts[sg.a][0] - cx), a1 = Math.atan2(pts[sg.b][1] - cy, pts[sg.b][0] - cx);
      let d = a1 - a0; if (cw) { while (d > 0) d -= 2 * Math.PI; } else { while (d < 0) d += 2 * Math.PI; }
      for (let i = 0; i <= 200; i++) path.push([cx + r * Math.cos(a0 + d * i / 200), cy + r * Math.sin(a0 + d * i / 200)]);
    }
    let worst = 0;
    for (const p of pts) {
      let best = Infinity;
      for (let i = 0; i < path.length - 1; i++) {
        const a = path[i], b = path[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
        const u = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
        best = Math.min(best, Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dy));
      }
      worst = Math.max(worst, best);
    }
    return worst;
  };
  // (1) 154 unevenly spaced points on a circle, segments 0.025-0.82 mm
  const gaps = [];
  for (let i = 0; i < 153; i++) gaps.push(0.025 + 0.795 * (0.5 + 0.5 * Math.sin(i * 1.7)) ** 2);
  const scale = 2 * Math.PI * R / gaps.reduce((a, b) => a + b, 0);
  let ang = 0; const circ = [[R, 0, -1]];
  for (const g of gaps) { ang += g * scale / R; circ.push([R * Math.cos(ang), R * Math.sin(ang), -1]); }
  const cs = fitArcs(circ, tol);
  const arcPts = cs.filter(s => s.arc).reduce((a, s) => a + (s.b - s.a), 0);
  assert.ok(arcPts > 0.8 * (circ.length - 1), 'fitArcs: sparse circle mostly arcs');
  assert.ok(retrace(circ, cs) <= tol, 'fitArcs: sparse circle retrace within tol');
  // (2) square, densely sampled edges, sharp corners
  const sq = [], S = 20, step = 0.5;
  for (const [x0, y0, dx, dy] of [[0, 0, 1, 0], [S, 0, 0, 1], [S, S, -1, 0], [0, S, 0, -1]])
    for (let i = 0; i < S / step; i++) sq.push([x0 + dx * i * step, y0 + dy * i * step, -1]);
  sq.push([0, 0, -1]);
  const ss = fitArcs(sq, tol);
  assert.ok(ss.every(s => !s.arc), 'fitArcs: no arcs on a square');
  assert.ok(retrace(sq, ss) <= tol, 'fitArcs: square corners reproduced');
}
console.log('fitArcs sparse-circle and corner tests passed');
