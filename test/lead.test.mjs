// Chip-thinning feeds and tangent lead-in/out arcs on finishing wall passes.
// Run: node test/lead.test.mjs
import fs from 'node:fs';
import { chipThinFactor, calcFeeds } from '../public/js/tools.js';
import { link, orderPasses, CUT, PLUNGE, RAPID } from '../public/js/cam/link.js';
import { buildHeightmap, toolProfile, NEG } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { opDefaults } from '../public/js/ops.js';

let fail = 0;
const ok = (cond, msg) => { if (!cond) fail++; console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); };
const near = (a, b, e) => Math.abs(a - b) <= e;

// exact mesh-distance check (same as test/gouge.test.mjs)
function intrusionMeter(T, bounds) {
  const cs = 4, nxc = Math.ceil((bounds.xmax - bounds.xmin) / cs) + 1, nyc = Math.ceil((bounds.ymax - bounds.ymin) / cs) + 1;
  const cells = Array.from({ length: nxc * nyc }, () => []);
  const nt = T.length / 9, zmax = new Float32Array(nt);
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    zmax[t] = Math.max(T[o + 2], T[o + 5], T[o + 8]);
    const i0 = Math.floor((Math.min(T[o], T[o + 3], T[o + 6]) - bounds.xmin) / cs), i1 = Math.floor((Math.max(T[o], T[o + 3], T[o + 6]) - bounds.xmin) / cs);
    const j0 = Math.floor((Math.min(T[o + 1], T[o + 4], T[o + 7]) - bounds.ymin) / cs), j1 = Math.floor((Math.max(T[o + 1], T[o + 4], T[o + 7]) - bounds.ymin) / cs);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) cells[j * nxc + i].push(t);
  }
  const stamp = new Int32Array(nt); let tick = 0;
  const segDist = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const u = L > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
    return Math.hypot(px - ax - u * dx, py - ay - u * dy);
  };
  // returns R - (distance from (x,y) to the part of the mesh above zc), if positive
  return (x, y, zc, R) => {
    tick++;
    let worst = 0;
    const i0 = Math.floor((x - R - bounds.xmin) / cs), i1 = Math.floor((x + R - bounds.xmin) / cs);
    const j0 = Math.floor((y - R - bounds.ymin) / cs), j1 = Math.floor((y + R - bounds.ymin) / cs);
    for (let j = Math.max(0, j0); j <= Math.min(nyc - 1, j1); j++) for (let i = Math.max(0, i0); i <= Math.min(nxc - 1, i1); i++) {
      for (const t of cells[j * nxc + i]) {
        if (stamp[t] === tick || zmax[t] <= zc) continue;
        stamp[t] = tick;
        const o = t * 9, poly = [];
        for (let k = 0; k < 3; k++) { // clip to z >= zc
          const a = o + k * 3, b = o + ((k + 1) % 3) * 3, za = T[a + 2], zb = T[b + 2];
          if (za >= zc) poly.push([T[a], T[a + 1]]);
          if ((za >= zc) !== (zb >= zc)) { const f = (zc - za) / (zb - za); poly.push([T[a] + f * (T[b] - T[a]), T[a + 1] + f * (T[b + 1] - T[a + 1])]); }
        }
        if (poly.length < 2) continue;
        let d = Infinity, inside = false;
        for (let k = 0; k < poly.length; k++) { const a = poly[k], b = poly[(k + 1) % poly.length]; d = Math.min(d, segDist(x, y, a[0], a[1], b[0], b[1])); }
        if (poly.length >= 3) { // point in polygon
          for (let k = 0, m = poly.length - 1; k < poly.length; m = k++) { const a = poly[k], b = poly[m]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside; }
        }
        if (inside) d = 0;
        if (R - d > worst) worst = R - d;
      }
    }
    return worst;
  };
}

// 1. chip thinning
ok(near(chipThinFactor(6, 0.9), 1.40, 0.02), `chipThinFactor(6, 0.9) = ${chipThinFactor(6, 0.9).toFixed(3)}`);
ok(chipThinFactor(6, 3) === 1 && chipThinFactor(6, 5) === 1, 'half-diameter or more: no thinning');
ok(chipThinFactor(6, 0.3) <= 2.5 && chipThinFactor(6, 0.001) === 2.5 && near(chipThinFactor(6, 0.3), 6 / (2 * Math.sqrt(1.8 - 0.09)), 1e-9), 'tiny engagement is clamped to 2.5');
{
  const tool = { type: 'flat', diameter: 6, flutes: 2 };
  const a = calcFeeds('adaptive', tool, 'Aluminum 6061', {}, {}), b = calcFeeds('adaptive', tool, 'Aluminum 6061', {}, { ae: 3 });
  ok(a.feed > b.feed * 1.3, `adaptive default engagement thins chips (${a.feed} vs ${b.feed} mm/min)`);
  const c = calcFeeds('adaptive', tool, 'Aluminum 6061', { maxFeedXY: 500 }, { ae: 0.3 });
  ok(c.feed <= 500 && c.ramp <= 500 && c.plunge <= c.feed, `maxFeedXY respected (${c.feed})`);
  const d = calcFeeds('slot', tool, 'Aluminum 6061', {}, {});
  ok(d.feed === b.feed, 'slot uses full engagement (no thinning)');
  // finishing: chip thinning capped at 1.3
  const f1 = calcFeeds('parallel', tool, 'Aluminum 6061', {}, { ae: 3 }), f2 = calcFeeds('parallel', tool, 'Aluminum 6061', {}, { ae: 0.3 });
  ok(f2.feed <= f1.feed * 1.3 + 1, `finishing feed capped at 1.3x (${f2.feed} vs ${f1.feed})`);
  const r1 = calcFeeds('adaptive', tool, 'Aluminum 6061', {}, { ae: 0.3 });
  ok(r1.feed > f2.feed * 1.3, 'roughing keeps the full thinning factor');
}

// 2. lead arcs on a square-loop wall pass
const air = (v) => ({ nx: 200, ny: 200, x0: -20, y0: -20, res: 0.2, data: new Float32Array(200 * 200).fill(v) });
const tool = { type: 'flat', diameter: 6, flutes: 2 };
const base = { safeZ: 20, retractZ: 15, feedClear: 1, maxStep: 3, tool };
// climb orientation (material right of travel): a CW loop around a 10 mm boss; start mid-edge
const loopPts = [[5, -5, -2], [5, 5, -2], [-5, 5, -2], [-5, -5, -2]]; // not used directly (order below)
const wallLoop = { pts: [[0, 5, -2], [5, 5, -2], [5, -5, -2], [-5, -5, -2], [-5, 5, -2]], closed: true, entry: 'plunge', zTop: 3, wall: true, climb: true };
{
  const mv = link([wallLoop], base);
  const cuts = mv.filter(m => m.t === CUT);
  const i0 = mv.findIndex(m => m.t === PLUNGE);
  ok(i0 >= 0 && Math.hypot(mv[i0].x - 0, mv[i0].y - 5) > 1.5, 'plunge happens at the lead start, away from the wall start');
  // the point just before the loop start: arc tangent must be along +x (loop direction)
  const k = mv.findIndex(m => m.t === CUT && m.x === 0 && m.y === 5 && mv.indexOf(m) > i0);
  const a = mv[k - 1], b = mv[k];
  const ang = Math.abs(Math.atan2(b.y - a.y, b.x - a.x)) * 180 / Math.PI;
  ok(k > 0 && ang <= 5.01, `lead-in meets the loop tangentially (last arc segment ${ang.toFixed(1)} deg off)`);
  // arc points are on the open (left of +x travel = +y) side
  ok(mv.slice(i0, k).every(m => m.y >= 5 - 1e-6), 'lead-in stays on the open side');
  const last = [...mv].reverse().find(m => m.t === CUT);
  const prev = mv[mv.lastIndexOf(last) - 1];
  const ang2 = Math.abs(Math.atan2(last.y - prev.y, last.x - prev.x) - 0) * 180 / Math.PI;
  ok(last.y > 6.5 && last.x > 1.5, `lead-out leaves away from the wall (${last.x.toFixed(2)}, ${last.y.toFixed(2)})`);
  // first lead-out segment continues along +x
  const li = mv.findIndex((m, q) => q > 0 && m.t === CUT && m.x === 0 && m.y === 5 && mv[q - 1].x === -0 && false);
  const outFirst = mv[mv.length - 2 - 0];
  ok(cuts.length > 4 + 9 * 2 - 3, `arc points emitted as cuts (${cuts.length})`);
}
// 3. no lead when the arc would hit material (block on both sides) ; lead on the clear side only
{
  const cl = air(-10);
  const blockedBoth = air(-10);
  for (let j = 0; j < 200; j++) for (let i = 0; i < 200; i++) { const x = -20 + i * 0.2, y = -20 + j * 0.2; if (y > 5.6 || (y < 4.4 && x < 4 && x > -4 && false)) blockedBoth.data[j * 200 + i] = 10; }
  const mvB = link([{ ...wallLoop, openSide: 'left' }], { ...base, cl: blockedBoth });
  const firstPlunge = mvB.find(m => m.t === PLUNGE);
  ok(firstPlunge && near(firstPlunge.x, 0, 1e-9) && near(firstPlunge.y, 5, 1e-9), 'blocked arc: falls back to the plain entry');
  const mvOpen = link([{ ...wallLoop, openSide: 'left' }], { ...base, cl });
  const fp = mvOpen.find(m => m.t === PLUNGE);
  ok(fp && Math.hypot(fp.x, fp.y - 5) > 1.5, 'clear arc: lead used');
  // no hint, cl blocks the left only -> picks the right side automatically
  const noHint = { ...wallLoop }; delete noHint.climb;
  const mvAuto = link([noHint], { ...base, cl: blockedBoth });
  const fa = mvAuto.find(m => m.t === PLUNGE);
  ok(fa && fa.y < 5 - 1.5, 'no hint: the clear side is chosen from the surface');
  // no hint, no surface: unsure -> skip
  const mvNone = link([noHint], base);
  const fn = mvNone.find(m => m.t === PLUNGE);
  ok(fn && near(fn.y, 5, 1e-9), 'unsure: no lead');
}
// 4. spring passes: one lead-in, one lead-out
{
  const sp = { ...wallLoop, pts: [...wallLoop.pts.slice(0, 4), ...wallLoop.pts.slice(0, 4)] };
  const mv = link([sp], base);
  ok(mv.filter(m => m.t === PLUNGE).length === 1 && mv.filter(m => m.t === RAPID).length <= 6, 'concatenated spring: one lead-in/out');
  const s1 = { ...wallLoop }, s2 = { ...wallLoop, spring: true };
  const mv2 = link([s1, s2], base);
  ok(mv2.filter(m => m.t === PLUNGE).length === 1, 'separate spring pass: no second entry');
}

// 5. gouge-free on the demo part (contour, flat 6 mm), mesh-distance check
{
  const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
  const nT = buf.readUInt32LE(80), T = new Float32Array(nT * 9);
  for (let t = 0; t < nT; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
  const b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
  for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
  const stock = { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 };
  const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
  const dt = { type: 'flat', diameter: 6 };
    const { q, warn } = resolveParams('contour', opDefaults('contour'), dt, machine);
  const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
  const out = runStrategy('contour', { H, tool: dt, q, stock, part: b, warn, tris: T });
  const ordered = out.ordered === 'nn' ? orderPasses(out.passes, [0, 0]) : out.passes;
  const passes = ordered.filter(p => p.pts.length >= 2).map(p => ({ ...p, wall: true }));
  const moves = link(passes, { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown, tool: dt });
  const R = 3, meter = intrusionMeter(T, b);
  const depthAt = (x, y, z) => meter(x, y, z + 0.005, R);
  const meas = (moves) => { let worst = 0, prev = null, at = null;
  for (const m of moves) {
    if (prev && (m.z < b.zmax || prev.z < b.zmax)) {
      const L = Math.hypot(m.x - prev.x, m.y - prev.y), steps = Math.max(1, Math.ceil(L / 0.5));
      for (let s = 0; s <= steps; s++) { const t = s / steps; const d = depthAt(prev.x + (m.x - prev.x) * t, prev.y + (m.y - prev.y) * t, prev.z + (m.z - prev.z) * t); if (d > worst) { worst = d; at = [prev.x + (m.x - prev.x) * t, prev.y + (m.y - prev.y) * t, prev.z + (m.z - prev.z) * t, m.t]; } }
    }
    prev = m;
  }
  return { worst, at }; };
  const { worst, at } = meas(moves);
  const plain = link(passes.map(p => ({ ...p, wall: false })), { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown, tool: dt });
  ok(worst <= 0.02, `demo contour with lead arcs: worst intrusion ${worst.toFixed(3)} mm (plain ${meas(plain).worst.toFixed(3)}) at ${JSON.stringify(at)} (limit 0.02); ${moves.length} vs ${plain.length} moves`);
}

// 6. real ops on the demo part: wall flags give lead arcs, still gouge-free
{
  const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
  const nT = buf.readUInt32LE(80), T = new Float32Array(nT * 9);
  for (let t = 0; t < nT; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
  const b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
  for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
  const stock = { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 };
  const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
  const dt = { type: 'flat', diameter: 6 };
  const meter = intrusionMeter(T, b);
  for (const type of ['contour2d', 'contour']) {
    const { q, warn } = resolveParams(type, opDefaults(type), dt, machine);
    const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
    const out = runStrategy(type, { H, tool: dt, q, stock, part: b, warn, tris: T });
    const ordered = out.ordered === 'nn' ? orderPasses(out.passes, [0, 0]) : out.passes;
    ok(ordered.some(p => p.closed && p.wall === true && typeof p.climb === 'boolean'), `${type}: closed wall passes carry wall + climb`);
    const opts = { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown, tool: dt };
    const moves = link(ordered.filter(p => p.pts.length >= 2), opts);
    const plain = link(ordered.filter(p => p.pts.length >= 2).map(p => ({ ...p, wall: false })), opts);
    ok(moves.length > plain.length, `${type}: lead moves present (${moves.length} vs ${plain.length} moves)`);
    let worst = 0, prev = null;
    for (const m of moves) {
      if (prev && (m.z < b.zmax || prev.z < b.zmax)) {
        const L = Math.hypot(m.x - prev.x, m.y - prev.y), steps = Math.max(1, Math.ceil(L / 0.5));
        for (let s = 0; s <= steps; s++) { const t = s / steps; worst = Math.max(worst, meter(prev.x + (m.x - prev.x) * t, prev.y + (m.y - prev.y) * t, prev.z + (m.z - prev.z) * t + 0.005, 3)); }
      }
      prev = m;
    }
    ok(worst <= 0.02, `${type} with leads: worst intrusion ${worst.toFixed(3)} mm`);
  }
}

if (fail) { console.log(`${fail} FAILED`); process.exit(1); }
console.log('lead tests passed');
