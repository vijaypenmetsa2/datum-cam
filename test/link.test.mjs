// Linking / ordering: same-spot stay-down, level steps at walls, level-aware entries, spring passes, ordering.
// Run: node test/link.test.mjs
import fs from 'node:fs';
import { link, orderPasses, orderLevels, orderGroups, RAPID, CUT, PLUNGE } from '../public/js/cam/link.js';
import { buildHeightmap, sample } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { opDefaults } from '../public/js/ops.js';

let fail = 0;
const ok = (cond, msg) => { if (!cond) fail++; console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); };
const square = (x, y, s, z, extra = {}) => ({ pts: [[x, y, z], [x + s, y, z], [x + s, y + s, z], [x, y + s, z]], closed: true, entry: 'plunge', zTop: 10, ...extra });
const lifts = (mv) => mv.filter(m => m.t === RAPID).length - 4; // minus: safe, retract, first approach, final retract
const base = { safeZ: 20, retractZ: 15, feedClear: 1, maxStep: 3 };

// 1. same XY: separate spring pass starting where the previous one ended -> no lift
{
  const a = square(0, 0, 10, 0), s = { ...square(0, 0, 10, 0), spring: true };
  const mv = link([a, s], { ...base, stayDown: 0 });
  const rapids = mv.filter(m => m.t === RAPID).length;
  ok(lifts(mv) === 0, `separate spring pass links without a lift (rapids=${rapids})`);
  // same XY, deeper level
  const mv2 = link([square(0, 0, 10, 0), square(0, 0, 10, -1)], { ...base, stayDown: 0 });
  const i = mv2.findIndex(m => m.z === -1 && m.t === PLUNGE);
  ok(i > 0 && mv2[i - 1].t !== RAPID && lifts(mv2) === 0, 'level step at same XY plunges straight down, no lift');
  // concatenated spring: one pass, one entry
  const c = square(0, 0, 10, 0); c.pts = [...c.pts, ...c.pts]; c.spring = true;
  ok(lifts(link([c], base)) === 0, 'concatenated spring pass: single entry');
}

// 2. level step at a vertical wall (clearance surface jumps at the end point)
{
  const res = 0.1, nx = 200, cl = { nx, ny: 50, x0: 0, y0: -2.5, res, data: new Float32Array(nx * 50) };
  for (let j = 0; j < 50; j++) for (let i = 0; i < nx; i++) cl.data[j * nx + i] = i >= 50 ? 5 : 0;
  const upper = { pts: [[5.6, 0, 5], [5.0, 0, 5]], closed: false, entry: 'plunge', zTop: 6 };
  const lower = { pts: [[4.6, 0, 4.5], [0, 0, 4.5]], closed: false, entry: 'plunge', zTop: 5 };
  const mv = link([upper, lower], { ...base, cl, stayDown: 2 });
  ok(lifts(mv) === 0, 'wall-adjacent level step stays down');
  // but a path that crosses real material must still lift
  const blocked = { pts: [[0, 0, 4.5], [2, 0, 4.5]], closed: false, entry: 'plunge', zTop: 5 };
  const mv2 = link([{ pts: [[7, 0, 5.1], [6, 0, 5.1]], closed: false, entry: 'plunge', zTop: 6 }, blocked], { ...base, cl, stayDown: 6 });
  ok(lifts(mv2) > 0, 'path through the wall still lifts');
}

// 3. level-aware entry: area already cut by an earlier pass starts lower than zTop + 1
{
  const g = { nx: 120, ny: 60, x0: -5, y0: -5, res: 0.5, data: new Float32Array(120 * 60).fill(10) };
  const tool = { type: 'flat', diameter: 2 };
  const cut = [-2, -1, 0, 1, 2].map(y => ({ pts: [[0, y, 2], [20, y, 2]], closed: false, entry: 'plunge', zTop: 10 }));
  const next = { pts: [[10, 0, 1.5], [10, 3, 1.5]], closed: false, entry: 'plunge', zTop: 5 };
  const run = (extra) => link([...cut, next], { ...base, ...extra });
  const entryZ = (mv) => { const i = mv.map(m => m.t).lastIndexOf(PLUNGE); return mv[i - 1].z; };
  const before = entryZ(run({}));
  const after = entryZ(run({ track: g, tool }));
  ok(after < before && after >= 1.5 && after <= 3.1, `entry in cleared area starts lower (${before} -> ${after})`);
  const fresh = { nx: 120, ny: 60, x0: -5, y0: -5, res: 0.5, data: new Float32Array(120 * 60).fill(10) };
  const far = { pts: [[10, 6, 4], [10, 8, 4]], closed: false, entry: 'plunge', zTop: 9 };
  const mv = link([far], { ...base, track: fresh, tool });
  ok(entryZ(mv) === 10, 'entry over uncut stock keeps zTop + clear');
}

// 4. ordering keeps spring passes right behind their pass, never drops passes
{
  const A = square(0, 0, 5, 0), B = square(30, 0, 5, 0), S = { ...square(0, 0, 5, 0), spring: true };
  const out = orderPasses([A, S, B], [31, 1]);
  const ia = out.findIndex(p => p.pts[0][0] === 0 && !p.spring);
  ok(out.length === 3 && out[ia + 1]?.spring === true, 'spring pass stays directly behind its original');
  const lv = orderLevels([A, { ...S, level: 0 }, B].map((p, i) => ({ ...p, level: 0 })), [31, 1]);
  const ig = orderGroups([A, S, B], [31, 1], { stock: { xmin: -5, ymin: -5, xmax: 40, ymax: 10 }, R: 1 });
  ok(lv.length === 3 && ig.length === 3, 'orderLevels / orderGroups keep every pass');
}

// 5. demo part: waterline links stay clean (no cut through the clearance surface away from the end points)
{
  const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
  const n = buf.readUInt32LE(80), T = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
  const part = { xmin: -18.75, ymin: -18.75, zmin: -3, xmax: 18.75, ymax: 18.75, zmax: 6 };
  const stock = { xmin: -20.75, ymin: -20.75, zmin: -3, xmax: 20.75, ymax: 20.75, zmax: 7 };
  const tool = { type: 'flat', diameter: 6 };
  const { q, warn } = resolveParams('contour', opDefaults('contour'), tool, { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 });
  const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.1);
  const out = runStrategy('contour', { H, tool, q, stock, part, warn, tris: T });
  const passes = out.passes.filter(p => p.pts.length >= 2);
  const ordered = out.ordered === 'level' ? orderLevels(passes, [stock.xmin, stock.ymin]) : passes;
  ok(ordered.length === passes.length, 'waterline ordering keeps every pass');
  const base2 = { safeZ: 17, retractZ: 11, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown };
  const mk = (o) => link(o, { safeZ: 17, retractZ: 11, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown });
  const naive = mk(passes), chained = mk(ordered);
  const lifts = (m) => m.filter(x => x.t === RAPID).length;
  ok(lifts(chained) <= lifts(naive), `fewer lifts with region chaining (${lifts(naive)} -> ${lifts(chained)})`);
  // every stay-down link between two ordered passes must stay above the clearance surface (away from the end cells)
  const cl = out.cl; let worst = 0, links = 0;
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1], b = ordered[i];
    const na = link([a], { ...base2 }).length, mv = link([a, b], { ...base2 });
    const m = mv[na - 1], prev = mv[na - 2];
    if (!m || m.t === RAPID) continue;
    links++;
    const L = Math.hypot(m.x - prev.x, m.y - prev.y);
    for (let d = cl.res * 1.25; d <= L - cl.res * 1.25; d += cl.res * 0.5) { const t = d / L; worst = Math.max(worst, sample(cl, prev.x + (m.x - prev.x) * t, prev.y + (m.y - prev.y) * t) - (prev.z + (m.z - prev.z) * t)); }
  }
  ok(links > 0 && worst <= 0.05, `${links} stay-down links stay above the clearance surface (worst ${worst.toFixed(3)} mm)`);
}
process.exit(fail ? 1 : 0);
