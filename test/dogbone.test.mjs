// Corner relief (dogbone / T-bone) on 2D Pocket and 2D Contour, checked with the stock simulation.
// Also pins the default ('none') output of both ops on the demo part and the test block.
// Run: node test/dogbone.test.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
const ROOT = process.env.DATUM_ROOT ? 'file:///' + process.env.DATUM_ROOT.replace(/\\/g, '/') + '/' : new URL('../public/', import.meta.url).href;
const imp = p => import(ROOT + p);
const { buildHeightmap } = await imp('js/cam/field.js');
const { runStrategy, resolveParams } = await imp('js/cam/strategies.js');
const { link } = await imp('js/cam/link.js');
const { opDefaults } = await imp('js/ops.js');
const { StockSim } = await import(new URL('../public/js/sim.js', import.meta.url).href);

const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 3, maxSlotDepthxD: 1 };
const tool = { type: 'flat', diameter: 6 };
const R = 3;

// ---- part A: 40 x 40 x 10 block with a 20 x 20 x 5 square pocket (x, y in 10..30, floor z = 5)
const tris = [];
const quad = (x0, y0, x1, y1, z) => tris.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z);
quad(0, 0, 40, 10, 10); quad(0, 30, 40, 40, 10); quad(0, 10, 10, 30, 10); quad(30, 10, 40, 30, 10); quad(10, 10, 30, 30, 5);
const TB = new Float32Array(tris);
const partB = { xmin: 0, ymin: 0, zmin: 0, xmax: 40, ymax: 40, zmax: 10 };
const stockB = { xmin: -2, ymin: -2, zmin: 0, xmax: 42, ymax: 42, zmax: 10 };

// ---- part B: the demo part
const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
const nT = buf.readUInt32LE(80), TD = new Float32Array(nT * 9);
for (let t = 0; t < nT; t++) for (let k = 0; k < 9; k++) TD[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
const partD = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
for (let i = 0; i < TD.length; i += 3) {
  partD.xmin = Math.min(partD.xmin, TD[i]); partD.xmax = Math.max(partD.xmax, TD[i]); partD.ymin = Math.min(partD.ymin, TD[i + 1]); partD.ymax = Math.max(partD.ymax, TD[i + 1]);
  partD.zmin = Math.min(partD.zmin, TD[i + 2]); partD.zmax = Math.max(partD.zmax, TD[i + 2]);
}
const stockD = { xmin: partD.xmin - 2, ymin: partD.ymin - 2, zmin: partD.zmin, xmax: partD.xmax + 2, ymax: partD.ymax + 2, zmax: partD.zmax + 1 };

const gen = (type, T, part, stock, params = {}) => {
  const warn = [];
  const { q, warn: w2 } = resolveParams(type, { ...opDefaults(type), ...params }, tool, machine);
  warn.push(...w2);
  const m = R + 3;
  const H = buildHeightmap(T, { xmin: stock.xmin - m, ymin: stock.ymin - m, xmax: stock.xmax + m, ymax: stock.ymax + m }, 0.1);
  const out = runStrategy(type, { H, tool, q, stock, part, warn, tris: T, holes: null, fixtures: [] });
  const passes = out.passes.filter(p => p.pts.length >= 2);
  const moves = link(passes, { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown || 0, rampAngle: 3, maxStep: q.stepdown });
  return { moves, warn };
};
const checksum = moves => {
  let h = 2166136261 >>> 0;
  for (const m of moves) for (const v of [m.t, m.x, m.y, m.z]) h = Math.imul(h ^ (Math.round(v * 1e4) | 0), 16777619) >>> 0;
  return h;
};
const simulate = (moves, stock) => {
  const sim = new StockSim(stock);
  sim.setTool(tool);
  let prev = null;
  for (const m of moves) {
    if (m.t === 4) continue;
    const p = [m.x, m.y, m.z];
    if (prev && m.t !== 0) sim.segment(prev, p);
    prev = p;
  }
  return sim;
};
const hAt = (sim, x, y) => sim.h[Math.round((y - sim.stock.ymin) / sim.ry) * sim.nx + Math.round((x - sim.stock.xmin) / sim.rx)];

const PRINT = !!process.env.DOGBONE_PRINT;
// ---- 1. default output unchanged (recorded before corner relief existed)
const runs = {
  podB: gen('pocket2d', TB, partB, stockB, {}),
  coB: gen('contour2d', TB, partB, stockB, { side: 'all edges', bottom: 5 }),
  podD: gen('pocket2d', TD, partD, stockD, {}),
  coD: gen('contour2d', TD, partD, stockD, {}),
};
const sums = Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, [r.moves.length, checksum(r.moves)]]));
if (PRINT) console.log('SUMS ' + JSON.stringify(sums));
if (!process.env.DOGBONE_ROOT) {
  // recorded from the engine before corner relief existed
  const REC = { podB: [136, 3393123057], coB: [331, 1035088495], podD: [517, 3144603669], coD: [427, 448614893] };
  for (const k of Object.keys(REC)) assert.deepEqual(sums[k], REC[k], `${k}: default ('none') output changed`);
} else process.exit(0);

// ---- 2. relief reaches the corner; nothing is cut away from the corners
const corners = [[10, 10], [30, 10], [30, 30], [10, 30]];
const cornerCell = (sim, c) => hAt(sim, c[0] + (c[0] < 20 ? 0.1 : -0.1), c[1] + (c[1] < 20 ? 0.1 : -0.1));
const FLOOR = 5;
for (const [label, type, params] of [['pocket2d', 'pocket2d', {}], ['contour2d', 'contour2d', { side: 'all edges', bottom: 5 }]]) {
  const none = simulate(gen(type, TB, partB, stockB, { ...params, cornerRelief: 'none' }).moves, stockB);
  for (const mode of ['dogbone', 't-bone']) {
    const r = gen(type, TB, partB, stockB, { ...params, cornerRelief: mode });
    assert.ok(!r.warn.some(w => /relief/i.test(w)), `${label}/${mode}: ${r.warn.join('; ')}`);
    const sim = simulate(r.moves, stockB);
    let worst = 0;
    for (const c of corners) {
      assert.ok(hAt(none, ...[c[0] + (c[0] < 20 ? 0.1 : -0.1), c[1] + (c[1] < 20 ? 0.1 : -0.1)]) > FLOOR + 0.5, `${label}: without relief the corner is rounded (material left)`);
      const h = cornerCell(sim, c);
      worst = Math.max(worst, h - FLOOR);
      assert.ok(h <= FLOOR + 0.05, `${label}/${mode}: corner (${c}) still ${h.toFixed(3)} (floor ${FLOOR})`);
    }
    // away from the corners the walls stay put: cells outside the pocket (0.15..2 mm) beyond 2R of every corner are uncut
    let bad = 0, n = 0;
    for (let y = 6; y <= 34; y += 0.25) for (let x = 6; x <= 34; x += 0.25) {
      const out = Math.max(10 - x, x - 30, 10 - y, y - 30);
      if (out < 0.15 || out > 2) continue;
      if (corners.some(c => Math.hypot(x - c[0], y - c[1]) < 2 * R + 0.3)) continue;
      n++;
      if (hAt(sim, x, y) < stockB.zmax - 0.02) bad++;
    }
    assert.ok(n > 100 && bad === 0, `${label}/${mode}: ${bad} of ${n} wall cells outside the pocket were cut`);
    // the relief only touches the corner region: nothing beyond R + 0.2 outside the pocket corner point
    let far = 0;
    for (const c of corners) for (let dy = -2 * R; dy <= 2 * R; dy += 0.25) for (let dx = -2 * R; dx <= 2 * R; dx += 0.25) {
      const x = c[0] + dx, y = c[1] + dy, out = Math.max(10 - x, x - 30, 10 - y, y - 30);
      if (out > R + 0.15 && hAt(sim, x, y) < stockB.zmax - 0.02) far++;
    }
    assert.equal(far, 0, `${label}/${mode}: cut deeper than the tool radius into the wall`);
    console.log(`${label} ${mode}: corners cleared (worst ${worst.toFixed(3)} above floor), ${r.moves.length} moves`);
  }
}
console.log('dogbone.test.mjs: all checks passed');
