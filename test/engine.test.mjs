// Smoke test: run every strategy on a synthetic part and check for sane output.
// Run: node test/engine.test.mjs
import { buildHeightmap } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { link, orderPasses } from '../public/js/cam/link.js';
import { partSummary } from '../public/js/cam/features.js';
import { OPS, opDefaults } from '../public/js/ops.js';

// Synthetic part 60 x 40 x 20: through hole Ø10 at (15,20), pocket 20x15 depth 8 at (40,20), dome on the right.
function zAt(x, y) {
  if (Math.hypot(x - 15, y - 20) < 5) return null;
  if (Math.abs(x - 40) < 10 && Math.abs(y - 20) < 7.5) return 12;
  const d = Math.hypot(x - 52, y - 32);
  return 20 + (d < 6 ? Math.sqrt(36 - d * d) * 0.5 : 0);
}
const tris = [];
const s = 0.25;
for (let x = 0; x < 60 - 1e-9; x += s) for (let y = 0; y < 40 - 1e-9; y += s) {
  const c = [[x, y], [x + s, y], [x + s, y + s], [x, y + s]].map(([a, b]) => [a, b, zAt(a, b)]);
  if (c.some(p => p[2] == null)) continue;
  tris.push(...c[0], ...c[1], ...c[2], ...c[0], ...c[2], ...c[3]);
}
const T = new Float32Array(tris);
const part = { xmin: 0, ymin: 0, zmin: 0, xmax: 60, ymax: 40, zmax: 23 };
const stock = { xmin: -2, ymin: -2, zmin: 0, xmax: 62, ymax: 42, zmax: 25 };
const machine = { maxDOC: 6, maxWOC: 6, maxSlotDepth: 2, maxDOCxD: 1.5 };
const tools = {
  flat: { type: 'flat', diameter: 6 }, ball: { type: 'ball', diameter: 6 }, bull: { type: 'bull', diameter: 6, cornerRadius: 1 },
  vbit: { type: 'vbit', diameter: 6, angle: 90 }, chamfer: { type: 'chamfer', diameter: 6, angle: 90 }, drill: { type: 'drill', diameter: 5, angle: 118 },
  thread: { type: 'thread', diameter: 4 }, face: { type: 'flat', diameter: 20 }, spot: { type: 'spot', diameter: 6, angle: 90 }, tap: { type: 'tap', diameter: 6, pitch: 1, flutes: 3 },
};

const H0 = buildHeightmap(T, { xmin: -10, ymin: -10, xmax: 70, ymax: 50 }, 0.2);
const sum = partSummary(H0, part, stock);
console.log('holes', JSON.stringify(sum.holes), 'flats', JSON.stringify(sum.flatLevels), 'pockets', sum.enclosedPockets.length);

let fail = 0;
for (const type of Object.keys(OPS)) {
  if (!OPS[type].tools.length) continue; // program-only ops (manual) cut nothing
  const t0 = Date.now();
  const tool = tools[OPS[type].tools[0]];
  const params = { ...opDefaults(type) };
  if (OPS[type].params.some(p => p.key === 'path')) params.path = type === 'drill' || type === 'tap' || type === 'thread' || type === 'bore' || type === 'circular' ? [] : [[5, 5], [30, 10], [55, 5]];
  const { q, warn } = resolveParams(type, params, tool, machine);
  const margin = tool.diameter / 2 + 3;
  const res = 0.25;
  const H = buildHeightmap(T, { xmin: stock.xmin - margin, ymin: stock.ymin - margin, xmax: stock.xmax + margin, ymax: stock.ymax + margin }, res);
  try {
    const out = runStrategy(type, { H, tool, q, stock, part, warn, holes: null });
    let moves = out.moves;
    if (!moves) {
      const passes = out.ordered === 'nn' ? orderPasses(out.passes, [0, 0]) : out.passes;
      moves = link(passes.filter(p => p.pts.length >= 2), { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown });
    }
    const bad = moves.filter(m => [m.x, m.y, m.z].some(v => !Number.isFinite(v)));
    let zmin = Infinity; for (const m of moves) if (m.t !== 4) zmin = Math.min(zmin, m.z);
    const status = bad.length ? 'NaN!' : moves.length ? 'ok' : 'empty';
    if (bad.length) fail++;
    console.log(`${type.padEnd(14)} ${status.padEnd(6)} moves=${String(moves.length).padStart(7)} zmin=${zmin.toFixed(2).padStart(7)} ${Date.now() - t0}ms ${warn.join('; ')}`);
  } catch (e) {
    fail++;
    console.log(`${type.padEnd(14)} ERROR ${e.stack.split('\n').slice(0, 3).join(' | ')}`);
  }
}
process.exit(fail ? 1 : 0);
