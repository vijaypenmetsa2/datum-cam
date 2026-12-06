// Gouge test: every cutting move of every strategy must stay on/above the tool-compensated
// part surface (computed independently at a finer grid). Uses samples/demo-part.stl.
// Run: node scripts/make-sample.mjs && node test/gouge.test.mjs
import fs from 'node:fs';
import { buildHeightmap, toolProfile, NEG } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { link, orderPasses } from '../public/js/cam/link.js';
import { OPS, opDefaults } from '../public/js/ops.js';

const buf = fs.readFileSync(new URL('../samples/demo-part.stl', import.meta.url));
const n = buf.readUInt32LE(80);
const T = new Float32Array(n * 9);
for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
let b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
const part = b;
const stock = { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 };
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const tools = { flat: { type: 'flat', diameter: 6 }, ball: { type: 'ball', diameter: 6 }, bull: { type: 'bull', diameter: 6, cornerRadius: 1 } };
const fine = buildHeightmap(T, { xmin: stock.xmin - 8, ymin: stock.ymin - 8, xmax: stock.xmax + 8, ymax: stock.ymax + 8 }, 0.1);

// Ops that intentionally cut into the part model (edges/holes features) are excluded.
const skip = new Set(['drill', 'bore', 'circular', 'thread', 'chamfer2d', 'engrave', 'vcarve', 'slot', 'trace', 'project']);
let fail = 0;
for (const type of Object.keys(OPS)) {
  if (skip.has(type)) continue;
  const tool = tools[OPS[type].tools.find(t => tools[t]) || 'flat'];
  const { q, warn } = resolveParams(type, opDefaults(type), tool, machine);
  const margin = tool.diameter / 2 + 3;
  const H = buildHeightmap(T, { xmin: stock.xmin - margin, ymin: stock.ymin - margin, xmax: stock.xmax + margin, ymax: stock.ymax + margin }, 0.2);
  const out = runStrategy(type, { H, tool, q, stock, part, warn });
  const passes = out.ordered === 'nn' ? orderPasses(out.passes, [0, 0]) : out.passes;
  const moves = out.moves || link(passes.filter(p => p.pts.length >= 2), { safeZ: stock.zmax + 10, retractZ: stock.zmax + 4, cl: out.cl, stayDown: out.stayDown, rampAngle: 3, maxStep: q.stepdown });
  // independent exact check: tool surface vs every fine heightmap node under the footprint
  const R = tool.diameter / 2, prof = toolProfile(tool), nr = Math.ceil(R / fine.res);
  const depthAt = (x, y, z) => {
    const ci = Math.round((x - fine.x0) / fine.res), cj = Math.round((y - fine.y0) / fine.res);
    let w = 0;
    for (let dj = -nr; dj <= nr; dj++) for (let di = -nr; di <= nr; di++) {
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= fine.nx || j >= fine.ny) continue;
      const px = fine.x0 + i * fine.res, py = fine.y0 + j * fine.res, rho = Math.hypot(px - x, py - y);
      if (rho > R) continue;
      const h = fine.data[j * fine.nx + i];
      if (h <= NEG) continue;
      const d = h - (z + prof(rho));
      if (d > w) w = d;
    }
    return w;
  };
  let worst = 0, at = null, prev = null;
  for (const m of moves) {
    if (prev && (m.z < part.zmax || prev.z < part.zmax)) {
      const L = Math.hypot(m.x - prev.x, m.y - prev.y), steps = Math.max(1, Math.ceil(L / 0.25));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps, x = prev.x + (m.x - prev.x) * t, y = prev.y + (m.y - prev.y) * t, z = prev.z + (m.z - prev.z) * t;
        const d = depthAt(x, y, z);
        if (d > worst) { worst = d; at = [x.toFixed(2), y.toFixed(2), z.toFixed(2), m.t]; }
      }
    }
    prev = m;
  }
  const tol = 0.2 + 0.05; // heightmap grid used by the op (0.2) + finer check grid
  const ok = worst <= tol;
  if (!ok) fail++;
  console.log(`${type.padEnd(14)} ${ok ? 'ok   ' : 'GOUGE'} worst=${worst.toFixed(3)} mm ${ok ? '' : 'at ' + JSON.stringify(at)}`);
}
process.exit(fail ? 1 : 0);
