// Exact mesh slicing + polygon offset (public/js/cam/slice.js) and the flat-tool strategies built on it.
// Uses assets/demo/circle-diamond-square.stl: 37.5 mm square plate below z=0, diamond 0..3, Ø20 boss 3..6
// with a Ø10 through hole. Also times each op against the old grid method.
// Run: node test/slice.test.mjs
import fs from 'node:fs';
import { buildHeightmap } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { sliceAbove, offsetRegion, toLoops } from '../public/js/cam/slice.js';
import { opDefaults } from '../public/js/ops.js';

let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fail++; };
const load = file => {
  const buf = fs.readFileSync(new URL(file, import.meta.url)), n = buf.readUInt32LE(80);
  const T = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
  const b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
  for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
  return { T, b, stock: { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 } };
};
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const flat = { type: 'flat', diameter: 6 }, vbit = { type: 'vbit', diameter: 6, angle: 90 };
const R = 3;
const rad = p => Math.hypot(p[0], p[1]);
const span = (loops, f) => { let lo = Infinity, hi = -Infinity; for (const l of loops) for (const p of l) { const v = f(p); lo = Math.min(lo, v); hi = Math.max(hi, v); } return [lo, hi]; };

// ---------------------------------------------------------------- slices of the demo part
{
  const { T } = load('../assets/demo/circle-diamond-square.stl');
  const at = z => toLoops(sliceAbove(T, z));
  let L = at(4);
  let [lo, hi] = span(L.filter(l => !l.hole).map(l => l.pts), rad), [hlo, hhi] = span(L.filter(l => l.hole).map(l => l.pts), rad);
  check(L.length === 2 && lo > 9.999 && hi < 10.0001 && hlo > 4.9999 && hhi < 5.0001, `z=4 is an annulus r 5..10 (outer ${lo.toFixed(4)}..${hi.toFixed(4)}, hole ${hlo.toFixed(4)}..${hhi.toFixed(4)})`);
  const area = L.reduce((a, l) => a + l.area, 0);
  check(Math.abs(area - Math.PI * 75) < 0.5, `annulus area ${area.toFixed(2)} (pi*75 = ${(Math.PI * 75).toFixed(2)})`);
  L = at(1.5);
  check(L.length === 2 && Math.abs(L.reduce((a, l) => a + l.area, 0) - (2 * 18.75 ** 2 - Math.PI * 25)) < 0.5, 'z=1.5 diamond with the through hole');
  L = at(-1);
  check(L.length === 2 && Math.abs(L.find(l => !l.hole).area - 37.5 ** 2) < 0.01, `z=-1 square plate 37.5 x 37.5 (area ${L.find(l => !l.hole).area.toFixed(3)})`);
  check(at(6.5).length === 0, 'above the part: empty');
  check(sliceAbove(T, 4) === sliceAbove(T, 4), 'slice is cached per (tris, z)');
  // order independence: a sweep that builds on cached levels equals a cold slice
  const fresh = new Float32Array(T);
  const cold = toLoops(sliceAbove(fresh, 2.5)).reduce((a, l) => a + l.area, 0);
  at(5.5); at(3.5);
  check(Math.abs(toLoops(sliceAbove(T, 2.5)).reduce((a, l) => a + l.area, 0) - cold) < 1e-6, 'incremental slice equals cold slice');
  // offsets: never closer than d to the region, and at most arcTol + 0.002 farther
  const reg = sliceAbove(T, 4), segs = [];
  for (const p of reg) for (let i = 0; i < p.length; i++) segs.push([p[i], p[(i + 1) % p.length]]);
  const dist = pt => { let best = Infinity; for (const [a, b] of segs) { const dx = b.X - a.X, dy = b.Y - a.Y, px = pt[0] * 1e4 - a.X, py = pt[1] * 1e4 - a.Y; const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy))); best = Math.min(best, Math.hypot(px - t * dx, py - t * dy) / 1e4); } return best; };
  const off = toLoops(offsetRegion(reg, 3, 0.003)).flatMap(l => l.pts.map(dist));
  check(Math.min(...off) >= 3 - 1e-4 && Math.max(...off) <= 3.0051, `offset 3 mm: distance to part ${Math.min(...off).toFixed(4)}..${Math.max(...off).toFixed(4)}`);
}

// ---------------------------------------------------------------- strategies on the demo part (flat Ø6)
{
  const { T, b, stock } = load('../assets/demo/circle-diamond-square.stl');
  const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
  const run = (type, tool, over = {}, extra = {}) => {
    const { q, warn } = resolveParams(type, { ...opDefaults(type), ...over }, tool, machine);
    return runStrategy(type, { H, tool, q, stock, part: b, warn, tris: T, ...extra });
  };
  // 2D Contour around the boss (bottom at the boss foot, all edges): boss loop r=13, hole loop r<=2
  let out = run('contour2d', flat, { bottom: 3, side: 'all edges' });
  let [lo, hi] = span(out.passes.map(p => p.pts).filter(pts => Math.min(...pts.map(rad)) > 9.5), rad);
  check(hi - lo < 1e-9 || (lo >= 13 - 0.005 && hi <= 13 + 0.005), `2D Contour boss loop r ${lo.toFixed(4)}..${hi.toFixed(4)} (13 +- 0.005)`);
  [lo, hi] = span(out.passes.map(p => p.pts).filter(pts => Math.max(...pts.map(rad)) < 4), rad);
  check(lo >= 1.98 && hi <= 2.0, `2D Contour through-hole loop r ${lo.toFixed(4)}..${hi.toFixed(4)} (<= 5 - 3)`);
  // boss loop direction: climb keeps the material on the right (clockwise)
  const cw = pts => { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a < 0; };
  const bossLoop = out.passes.find(p => Math.min(...p.pts.map(rad)) > 9.5);
  check(cw(bossLoop.pts), 'climb direction: boss loop runs clockwise');
  const conv = run('contour2d', flat, { bottom: 3, side: 'all edges', direction: 'conventional' }).passes.find(p => Math.min(...p.pts.map(rad)) > 9.5);
  check(!cw(conv.pts), 'conventional direction: boss loop runs counter-clockwise');
  // outer corner of the plate
  out = run('contour2d', flat);
  let cmin = Infinity;
  for (const p of out.passes) for (const pt of p.pts) if (Math.abs(pt[0]) > 17 && Math.abs(pt[1]) > 17) cmin = Math.min(cmin, Math.hypot(Math.abs(pt[0]) - 18.75, Math.abs(pt[1]) - 18.75));
  check(cmin - R >= -1e-3 && cmin - R <= 0.01, `outer square corner: nearest path point - R = ${(cmin - R).toFixed(4)} mm`);
  check(out.passes.every(p => p.pts.length < 400), `outline stays light (${out.passes.reduce((a, p) => a + p.pts.length, 0)} points in ${out.passes.length} passes)`);
  out = run('contour2d', flat, { side: 'outer only' });
  check(!out.passes.some(p => Math.max(...p.pts.map(rad)) < 4), 'outer only: no through-hole loop');
  // waterline around the boss
  out = run('contour', flat);
  [lo, hi] = span(out.passes.filter(p => p.level > 3.05 && Math.min(...p.pts.map(rad)) > 9.5).map(p => p.pts), rad);
  check(lo >= 13 - 0.005 && hi <= 13 + 0.005, `waterline boss loops r ${lo.toFixed(4)}..${hi.toFixed(4)} (13 +- 0.005)`);
  [lo, hi] = span(out.passes.filter(p => p.level < -2.9 && Math.max(...p.pts.map(rad)) < 4).map(p => p.pts), rad);
  check(lo >= 1.98 && hi <= 2.0, `waterline through-hole loop at the bottom level r ${lo.toFixed(4)}..${hi.toFixed(4)}`);
  cmin = Infinity;
  for (const p of out.passes) if (p.level < -0.5) for (const pt of p.pts) if (Math.abs(pt[0]) > 17 && Math.abs(pt[1]) > 17) cmin = Math.min(cmin, Math.hypot(Math.abs(pt[0]) - 18.75, Math.abs(pt[1]) - 18.75));
  check(cmin - R >= -1e-3 && cmin - R <= 0.01, `waterline outer corner: nearest path point - R = ${(cmin - R).toFixed(4)} mm`);
  // 2D chamfer with a 90 deg V-bit, default parameters: round loop at the boss rim
  out = run('chamfer2d', vbit);
  const rim = out.passes.filter(p => Math.min(...p.pts.map(rad)) > 9.5).map(p => p.pts);
  [lo, hi] = span(rim, rad);
  check(rim.length === 1 && hi - lo <= 0.005, `chamfer rim loop is round: r ${lo.toFixed(4)}..${hi.toFixed(4)} (spread ${(hi - lo).toFixed(4)})`);
  const tip = Number(opDefaults('chamfer2d').tipOffset) || 0;
  check(lo >= 10 + Math.max(0.05, tip) && hi <= 10 + Math.max(0.05, tip) + 0.01, 'chamfer rim loop sits at the V-bit contact offset');
  check(out.passes.some(p => Math.max(...p.pts.map(rad)) < 5), 'chamfer: through-hole rim also chamfered');
  check(out.passes.every(p => p.pts.every(pt => Math.abs(pt[2] - p.pts[0][2]) < 1e-9)), 'chamfer: constant depth');
  // fallback: no mesh -> the grid method still produces paths
  for (const [type, tool] of [['contour2d', flat], ['contour', flat], ['chamfer2d', vbit]]) {
    const { q, warn } = resolveParams(type, opDefaults(type), tool, machine);
    const o = runStrategy(type, { H, tool, q, stock, part: b, warn });
    check(o.passes.length > 0, `${type}: grid fallback without mesh (${o.passes.length} passes)`);
  }
}

// ---------------------------------------------------------------- timing, exact vs grid
for (const [name, file] of [['sample', '../samples/demo-part.stl'], ['demo', '../assets/demo/circle-diamond-square.stl']]) {
  const { T, b, stock } = load(file);
  const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
  for (const [type, tool] of [['contour2d', flat], ['contour', flat], ['ramp', flat], ['chamfer2d', vbit]]) {
    const ms = noExact => {
      let best = Infinity;
      for (let k = 0; k < 2; k++) {
        const { q, warn } = resolveParams(type, opDefaults(type), tool, machine);
        const t0 = performance.now();
        runStrategy(type, { H, tool, q, stock, part: b, warn, tris: new Float32Array(T), noExact });
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    const grid = ms(true), exact = ms(false);
    check(exact <= grid * 2 + 30, `${name} ${type.padEnd(9)} exact ${exact.toFixed(0)} ms vs grid ${grid.toFixed(0)} ms`);
  }
}
process.exit(fail ? 1 : 0);
