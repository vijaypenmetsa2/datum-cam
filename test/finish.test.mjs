// Finishing quality on the demo part: sharp diamond tip, wall feet cleaned to the floor, no gouge,
// 2D Contour "walls" option. Run: node test/finish.test.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { buildHeightmap, sample, NEG } from '../public/js/cam/field.js';
import { opDefaults } from '../public/js/ops.js';
import { StockSim } from '../public/js/sim.js';

// ---- run the real toolpath worker in-process
const replies = [];
globalThis.self = { postMessage: m => replies.push(m) };
await import('../public/js/cam/worker.js');
const call = msg => {
  replies.length = 0;
  globalThis.self.onmessage({ data: { id: 1, ...msg } });
  const r = replies[0];
  if (!r?.ok) throw new Error(r?.error || 'worker gave no reply');
  return r;
};

// ---- demo part
const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
const nT = buf.readUInt32LE(80), T = new Float32Array(nT * 9);
for (let t = 0; t < nT; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
const part = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
for (let i = 0; i < T.length; i += 3) {
  part.xmin = Math.min(part.xmin, T[i]); part.xmax = Math.max(part.xmax, T[i]);
  part.ymin = Math.min(part.ymin, T[i + 1]); part.ymax = Math.max(part.ymax, T[i + 1]);
  part.zmin = Math.min(part.zmin, T[i + 2]); part.zmax = Math.max(part.zmax, T[i + 2]);
}
const stock = { xmin: part.xmin - 2, ymin: part.ymin - 2, zmin: part.zmin, xmax: part.xmax + 2, ymax: part.ymax + 2, zmax: part.zmax + 1 };
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const tool = { type: 'flat', diameter: 6 };
call({ cmd: 'setModel', tris: T, bounds: part });

const gen = (type, params = {}) => {
  const r = call({ cmd: 'generate', op: { type, params: { ...opDefaults(type), ...params } }, tool, machine, stock, fixtures: [] });
  return r.moves;
};
const checksum = moves => { // order-sensitive hash of the packed moves, rounded to 1e-4 mm
  let h = 2166136261 >>> 0;
  for (let i = 0; i < moves.length; i++) { h = Math.imul(h ^ (Math.round(moves[i] * 1e4) | 0), 16777619) >>> 0; }
  return h;
};
const zLevels = moves => { // z of every cutting move (type 1,3: feed moves), rounded
  const s = new Set();
  for (let i = 0; i < moves.length; i += 4) if (moves[i] === 1) s.add(Math.round(moves[i + 3] * 1000) / 1000);
  return [...s].sort((a, b) => b - a);
};

// ---- 1. Face + Adaptive + Contour + Flat, simulated
const t0 = Date.now();
const times = {};
const plan = [
  ['face', {}],
  ['adaptive', {}],
  ['contour', { radialLeave: 0, axialLeave: 0 }],
  ['flat', { radialLeave: 0, axialLeave: 0 }],
];
const sim = new StockSim(stock);
sim.setTool(tool);
for (const [type, params] of plan) {
  const t1 = Date.now();
  const moves = gen(type, params);
  times[type] = Date.now() - t1;
  let prev = null;
  for (let i = 0; i < moves.length; i += 4) {
    if (moves[i] === 4) continue;
    const p = [moves[i + 1], moves[i + 2], moves[i + 3]];
    if (prev && moves[i] !== 0) sim.segment(prev, p);
    prev = p;
  }
}
const genMs = Date.now() - t0;

// part height under each sim cell (min within +-2 cells so facets / vertical walls are not read as gouges)
const Hp = buildHeightmap(T, { xmin: stock.xmin - 1, ymin: stock.ymin - 1, xmax: stock.xmax + 1, ymax: stock.ymax + 1 }, Math.min(sim.rx, sim.ry));
const partAt = (x, y) => { const v = sample(Hp, x, y); return v <= NEG ? part.zmin : v; };
const cellX = i => stock.xmin + i * sim.rx, cellY = j => stock.ymin + j * sim.ry;
const idx = (i, j) => j * sim.nx + i;

// diamond tip: width of the standing diamond across the column nearest x = 18.7
const iTip = Math.round((18.7 - stock.xmin) / sim.rx), xTip = cellX(iTip);
let nTip = 0;
for (let j = 0; j < sim.ny; j++) if (Math.abs(cellY(j)) < 3 && sim.h[idx(iTip, j)] > 1.5) nTip++;
const tipHalf = nTip * sim.ry / 2, tipIdeal = 18.75 - xTip;

// wall feet: floor cells 0.08..1 mm outside a diamond wall (away from the tips), residue above the part
const wallDist = (x, y) => (18.75 - Math.abs(x) - Math.abs(y)) / Math.SQRT2; // >0 inside the diamond
let residue = 0, nFoot = 0, gouge = 0, nGouge = 0;
const R2 = 2;
for (let j = R2; j < sim.ny - R2; j++) for (let i = R2; i < sim.nx - R2; i++) {
  const x = cellX(i), y = cellY(j), h = sim.h[idx(i, j)];
  if (Math.abs(x) < 18.7 && Math.abs(y) < 18.7) {
    const d = -wallDist(x, y);
    // along-wall distance from the tips: keep 2.5 mm clear of the diamond's corners
    const nearTip = Math.hypot(Math.abs(x) - 18.75, y) < 2.5 || Math.hypot(x, Math.abs(y) - 18.75) < 2.5;
    if (d > 0.08 && d < 1 && !nearTip && partAt(x, y) < 0.01) { residue = Math.max(residue, h - 0); nFoot++; }
  }
  if (Math.abs(x) < 20.5 && Math.abs(y) < 20.5) {
    let m = Infinity;
    for (let dj = -R2; dj <= R2; dj++) for (let di = -R2; di <= R2; di++) m = Math.min(m, partAt(x + di * sim.rx, y + dj * sim.ry));
    const g = m - h;
    if (g > gouge) gouge = g;
    if (g > 0.01) nGouge++;
  }
}
console.log(`sim res ${sim.rx.toFixed(3)}  tip half-width at x=${xTip.toFixed(3)}: ${tipHalf.toFixed(3)} (ideal ${tipIdeal.toFixed(3)})  wall-foot residue ${residue.toFixed(3)} (${nFoot} cells)  worst gouge ${gouge.toFixed(3)} (${nGouge} cells)`);
console.log(`generation ${genMs} ms: ${JSON.stringify(times)}`);
// ---- 2. 2D Contour: 'outer' (default) output must not change; 'levels' cuts every flat height
const outer = gen('contour2d', {});
const outerExplicit = gen('contour2d', { walls: 'outer' });
// recorded from the engine before the 'walls' option existed: the default profile must stay byte-identical
const BEFORE = { count: 639, sum: 919223849 };
process.env.FINISH_PRINT && console.log(`contour2d outer: ${outer.length / 4} moves, checksum ${checksum(outer)}`);
assert.equal(checksum(outerExplicit), checksum(outer), "walls:'outer' must equal the default");
assert.equal(outer.length / 4, BEFORE.count, 'contour2d outer move count changed');
assert.equal(checksum(outer), BEFORE.sum, 'contour2d outer checksum changed');
const lev = gen('contour2d', { walls: 'levels', side: 'outer only', stepdown: 2.5 });
const lz = zLevels(lev);
console.log(`contour2d levels: ${lev.length / 4} moves, cutting z: ${lz.join(', ')}`);
const hasZ = z => lz.some(v => Math.abs(v - z) < 0.011);
assert.ok(hasZ(0) && hasZ(3), 'levels: passes at the diamond floor z=0 and boss floor z=3');
assert.ok(lev.length > outer.length, 'levels cuts more than the outer profile');
// the z=3 pass is the boss outline (tool centre ~13 from the axis), the z=0 pass the diamond outline (~23 along the diagonal)
const around = (z, test) => { let n = 0; for (let i = 0; i < lev.length; i += 4) if (lev[i] === 1 && Math.abs(lev[i + 3] - z) < 0.011 && test(lev[i + 1], lev[i + 2])) n++; return n; };
assert.ok(around(3, (x, y) => Math.abs(Math.hypot(x, y) - 13) < 0.05) > 20, 'z=3 pass follows the boss');
assert.ok(around(0, (x, y) => Math.abs((Math.abs(x) + Math.abs(y) - 18.75) / Math.SQRT2 - 3) < 0.05) > 4, 'z=0 pass follows the diamond');

assert.ok(nFoot > 500, 'wall-foot sample too small: ' + nFoot);
assert.ok(Math.abs(tipHalf - tipIdeal) <= 0.03, `diamond tip half-width ${tipHalf.toFixed(3)} vs ideal ${tipIdeal.toFixed(3)}`);
assert.ok(residue <= 0.05, `wall-foot residue ${residue.toFixed(3)} mm above the part`);
assert.equal(nGouge, 0, `gouged cells: ${nGouge} (worst ${gouge.toFixed(3)} mm)`);

console.log('finish.test.mjs: all checks passed');
