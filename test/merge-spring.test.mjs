// Waterline level merging, spring passes, bore pitch, contour slotting decision.
// Run: node test/merge-spring.test.mjs
import fs from 'node:fs';
import { buildHeightmap } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { opDefaults } from '../public/js/ops.js';

let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fail++; };
const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url)), n = buf.readUInt32LE(80);
const T = new Float32Array(n * 9);
for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
const b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
const part = b, stock = { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 };
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const tool = { type: 'flat', diameter: 6, fluteLength: 18 };
const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
const run = (type, over = {}, ctxOver = {}) => {
  const { q, warn } = resolveParams(type, { ...opDefaults(type), ...over }, tool, machine);
  return { q, warn, out: runStrategy(type, { H, tool, q, stock, part, warn, tris: T, ...ctxOver }) };
};
const len = p => { let L = 0; for (let i = 1; i < p.pts.length; i++) L += Math.hypot(p.pts[i][0] - p.pts[i - 1][0], p.pts[i][1] - p.pts[i - 1][1]); return L; };

// (a) waterline merging
{
  const { q, out } = run('contour', { springPasses: 0 });
  const levels = [...new Set(out.passes.map(p => p.level))].sort((x, y) => y - x);
  const uniform = Math.ceil((part.zmax - part.zmin) / q.stepdown);
  check(levels.length < uniform / 2, `contour levels ${levels.length} vs ${uniform} uniform`);
  check(Math.abs(levels[levels.length - 1] - part.zmin) < 1e-6, 'bottom level present');
  check(levels.every((z, i) => !i || levels[i - 1] - z <= Math.min(3, 17.5) + 1e-6), 'level spacing <= max depth per pass');
  const bottom = out.passes.filter(p => p.level === levels[levels.length - 1]);
  const top = out.passes.filter(p => p.level === levels[0]);
  check(bottom.length > 0 && top.length > 0, 'loops at top and bottom');
}
// (b) spring passes
{
  const base = run('contour', { springPasses: 0 }).out.passes, sp = run('contour', { springPasses: 1 }).out.passes;
  const zb = Math.min(...base.map(p => p.level));
  const lb = base.filter(p => p.level === zb).map(len).sort((a, c) => a - c), ls = sp.filter(p => p.level === zb).map(len).sort((a, c) => a - c);
  check(ls.length === lb.length && ls.every((l, i) => Math.abs(l - 2 * lb[i]) < 0.01 * l), 'contour: bottom loops doubled');
  check(sp.filter(p => p.spring).length === lb.length, 'contour: spring flag set');
  check(run('contour', { springPasses: 0 }).out.passes.every(p => !p.spring), 'contour: springPasses 0 adds nothing');
  const c0 = run('contour2d', { springPasses: 0 }).out.passes, c1 = run('contour2d').out.passes;
  const tot = ps => ps.reduce((a, p) => a + len(p), 0);
  check(tot(c1) > tot(c0) + 1 && c1.length === c0.length && c1.some(p => p.spring), 'contour2d: final loop repeated by default');
  const p0 = run('pocket2d', { springPasses: 0 }).out.passes, p1 = run('pocket2d').out.passes;
  check(tot(p1) > tot(p0) + 1 && p1.some(p => p.spring), 'pocket2d: wall loop repeated by default');
  const f0 = run('flat', {}).out.passes, f1 = run('flat', { springPasses: 1 }).out.passes;
  check(opDefaults('flat').springPasses === 0 && tot(f1) > tot(f0), 'flat: off by default, spring when asked');
  const bq = run('bore', { springPasses: 0 }), bs = run('bore');
  check(bs.out.moves.length > bq.out.moves.length, `bore: spring moves added (${bq.out.moves.length} -> ${bs.out.moves.length})`);
  // spring helix cuts the whole wall: highest cut z of the spring is the hole top
  const zmaxCut = ms => Math.max(...ms.filter(m => m.t === 1 || m.t === 3).map(m => m.z));
  check(zmaxCut(bs.out.moves) >= zmaxCut(bq.out.moves), 'bore: spring reaches up the wall');
  // (c) default pitch
  const hz = bq.out.moves.filter(m => m.t === 3);
  check(Math.abs(bq.q.stepdown - 1.5) < 1e-9, `bore auto pitch ${bq.q.stepdown} (1.5 for D6)`);
  check(hz.length > 0, 'bore helix present');
}
// (3) contour2d slotting decision
{
  const full = { data: new Float32Array(H.data.length).fill(stock.zmax), nx: H.nx, ny: H.ny, x0: H.x0, y0: H.y0, res: H.res };
  const clear = { ...full, data: new Float32Array(H.data.length).fill(part.zmin) };
  const dz = r => { const zs = [...new Set(r.out.passes.map(p => p.pts[0][2]))].sort((a, c) => c - a); return zs[0] - zs[1]; };
  const none = run('contour2d', {}), slot = run('contour2d', {}, { remain: full }), open = run('contour2d', {}, { remain: clear });
  check(Math.abs(dz(none) - dz(slot)) < 1e-6 && dz(slot) <= 1.5 + 1e-6, 'contour2d: slotting cap kept without / with full stock');
  check(open.out.passes.length < slot.out.passes.length, 'contour2d: cleared stock allows normal depth');
  check(open.warn.every(w => !/slotting/.test(w)) && none.warn.some(w => /slotting/.test(w)), 'contour2d: slotting warning only when slotting');
}
process.exit(fail ? 1 : 0);
