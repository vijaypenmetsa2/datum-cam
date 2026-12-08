// Adaptive clearing (exact path): constant engagement, corner radius, step-ups, ordering.
// Run: node test/adaptive.test.mjs
import fs from 'node:fs';
import { buildHeightmap } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { OPS, opDefaults } from '../public/js/ops.js';

let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fail++; };

function loadStl(file) {
  const buf = fs.readFileSync(new URL(file, import.meta.url)), n = buf.readUInt32LE(80), T = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
  const b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
  for (let i = 0; i < T.length; i += 3) { b.xmin = Math.min(b.xmin, T[i]); b.xmax = Math.max(b.xmax, T[i]); b.ymin = Math.min(b.ymin, T[i + 1]); b.ymax = Math.max(b.ymax, T[i + 1]); b.zmin = Math.min(b.zmin, T[i + 2]); b.zmax = Math.max(b.zmax, T[i + 2]); }
  return { T, part: b, stock: { xmin: b.xmin - 2, ymin: b.ymin - 2, zmin: b.zmin, xmax: b.xmax + 2, ymax: b.ymax + 2, zmax: b.zmax + 1 } };
}
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const tool = { type: 'flat', diameter: 6 };
function run(m, params = {}, type = 'adaptive') {
  const { q, warn } = resolveParams(type, { ...opDefaults(type), ...params }, tool, machine);
  const H = buildHeightmap(m.T, { xmin: m.stock.xmin - 6, ymin: m.stock.ymin - 6, xmax: m.stock.xmax + 6, ymax: m.stock.ymax + 6 }, 0.2);
  return { q, out: runStrategy(type, { H, tool, q, stock: m.stock, part: m.part, warn, tris: m.T }) };
}

// ---- parameter resolution
{
  const mk = sd => resolveParams('adaptive', { ...opDefaults('adaptive'), stepdown: sd }, tool, machine).q.stepUps;
  check(mk(3) === 2 && mk(1.5) === 0 && mk(1) === 0, `stepUps auto: stepdown 3 -> ${mk(3)}, 1.5 -> ${mk(1.5)}, 1 -> ${mk(1)}`);
  check(resolveParams('adaptive', { ...opDefaults('adaptive'), stepUps: 4 }, tool, machine).q.stepUps === 4, 'stepUps explicit value kept');
  check(OPS.adaptive.params.some(p => p.key === 'stepUps') && OPS.adaptive2d.params.some(p => p.key === 'stepUps'), 'stepUps listed for adaptive and adaptive2d');
}

// ---- demo part (flat Ø6)
const demo = loadStl('../assets/demo/circle-diamond-square.stl');
{
  const { q, out } = run(demo);
  const so = q.stepover, D = tool.diameter;
  const ring = out.passes.filter(p => p.region && !p.finish && p.entry !== 'helix');
  check(out.passes.length > 50 && out.ordered === 'as-is', `demo: ${out.passes.length} passes, ordered=${out.ordered}`);
  // regions stay together (no interleaving)
  const seen = new Set(); let last = null, inter = 0;
  for (const p of out.passes) { if (p.region !== last) { if (seen.has(p.region)) inter++; seen.add(p.region); last = p.region; } }
  check(inter === 0, `demo: rings of a region are consecutive (${seen.size} regions)`);
  // levels top-down
  let up = 0; for (let i = 1; i < out.passes.length; i++) if (out.passes[i].zTop > out.passes[i - 1].zTop + 1e-9) up++;
  check(up === 0, 'demo: levels cut top-down');
  // engagement: every ring point is within 1.3 stepover of the previous ring / wall / helix of its region
  const byRegion = new Map();
  for (const p of out.passes) if (p.region) (byRegion.get(p.region) || byRegion.set(p.region, []).get(p.region)).push(p);
  const segsOf = ps => { const s = []; for (const p of ps) { const pts = p.closed ? [...p.pts, p.pts[0]] : p.pts; for (let i = 1; i < pts.length; i++) s.push([pts[i - 1], pts[i]]); } return s; };
  const dist = (x, y, segs) => { let m = Infinity; for (const [a, b] of segs) { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, u = l2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0; m = Math.min(m, Math.hypot(x - a[0] - u * dx, y - a[1] - u * dy)); } return m; };
  let worstGap = 0, nChecked = 0;
  for (const ps of byRegion.values()) {
    const walls = ps.filter(p => p.finish), rings = new Map();
    for (const p of ps) if (!p.finish) (rings.get(p.ring) || rings.set(p.ring, []).get(p.ring)).push(p);
    for (const [j, list] of rings) {
      if (j < 2 || !rings.has(j - 1)) continue;
      const segs = segsOf([...rings.get(j - 1), ...walls]);
      for (const p of list) for (const v of p.pts) {
        if (p.sharp && p.sharp.pts.some(c => Math.hypot(v[0] - c[0], v[1] - c[1]) < p.sharp.r)) continue;
        // ring pieces end at walls: the previous ring's wall-hugging part was dropped, measure to the wall loop instead
        worstGap = Math.max(worstGap, dist(v[0], v[1], segs) / so); nChecked++;
      }
    }
  }
  check(worstGap <= 1.3 + 0.03, `demo: engagement gap worst ${worstGap.toFixed(3)} x stepover (limit 1.3) over ${nChecked} points`);
  // corner radius: circumradius of consecutive vertices where the path turns by more than 8 degrees
  let minR = Infinity, nCorners = 0;
  for (const p of ring) {
    const pts = p.closed ? p.pts : p.pts, n = pts.length;
    for (let i = p.closed ? 0 : 1; i < (p.closed ? n : n - 1); i++) {
      const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n];
      if (p.sharp && p.sharp.pts.some(s => Math.hypot(b[0] - s[0], b[1] - s[1]) < p.sharp.r)) continue;
      const v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]], l1 = Math.hypot(...v1), l2 = Math.hypot(...v2);
      if (l1 < 1e-6 || l2 < 1e-6) continue;
      const turn = Math.abs(Math.atan2(v1[0] * v2[1] - v1[1] * v2[0], v1[0] * v2[0] + v1[1] * v2[1]));
      if (turn < 8 * Math.PI / 180) continue;
      const ab = l1, bc = l2, ca = Math.hypot(c[0] - a[0], c[1] - a[1]), area2 = Math.abs(v1[0] * v2[1] - v1[1] * v2[0]);
      const r = area2 > 1e-9 ? ab * bc * ca / (2 * area2) : Infinity;
      nCorners++; minR = Math.min(minR, r);
    }
  }
  check(minR >= 0.1 * D - 0.03, `demo: min corner radius ${minR.toFixed(3)} mm (>= ${(0.1 * D).toFixed(2)}) over ${nCorners} corners`);
  // finish loops: wall + finish flags, exact (tool centre R + radialLeave from the part)
  const fin = out.passes.filter(p => p.finish);
  check(fin.length > 0 && fin.every(p => p.wall === true), `demo: ${fin.length} finish loops flagged wall+finish`);
}

// ---- step-ups on a sloped part: a cone frustum on a plate
{
  const tris = [];
  const N = 96, quad = (a, b, c, d) => tris.push(...a, ...b, ...c, ...a, ...c, ...d);
  const ring = (r, z) => Array.from({ length: N }, (_, i) => [30 + r * Math.cos(2 * Math.PI * i / N), 20 + r * Math.sin(2 * Math.PI * i / N), z]);
  const r0 = ring(18, 0), r1 = ring(8, 12), c1 = [30, 20, 12];
  for (let i = 0; i < N; i++) { const j = (i + 1) % N; quad(r0[i], r0[j], r1[j], r1[i]); tris.push(...r1[i], ...r1[j], ...c1); }
  const T = new Float32Array(tris);
  const m = { T, part: { xmin: 12, ymin: 2, zmin: 0, xmax: 48, ymax: 38, zmax: 12 }, stock: { xmin: 8, ymin: -2, zmin: 0, xmax: 52, ymax: 42, zmax: 13 } };
  const lv = new Set(), up = run(m, { stepdown: 3, flatDetect: false });
  const none = run(m, { stepdown: 3, flatDetect: false, stepUps: 0 });
  const zs = out => [...new Set(out.passes.map(p => +p.pts[0][2].toFixed(3)))].sort((a, b) => b - a);
  const zu = zs(up.out), zn = zs(none.out);
  void lv;
  check(up.q.stepUps === 2 && zn.length > 0 && zu.length > zn.length, `cone: step-up heights added (${zn.length} levels -> ${zu.length} cut heights)`);
  const stepPasses = up.out.passes.filter(p => !zn.some(z => Math.abs(z - p.pts[0][2]) < 1e-3));
  check(stepPasses.length > 0 && stepPasses.every(p => p.pts[0][2] < p.zTop - 1e-6), `cone: ${stepPasses.length} step-up passes, each below its level above`);
  // a step-up pass cuts only the strip the lower height could not reach: it never revisits the area inside the lower cut
  const R = 3;
  let bad = 0;
  for (const p of stepPasses.filter(p => !p.finish)) for (const v of p.pts) {
    const r = Math.hypot(v[0] - 30, v[1] - 20), zc = v[2];
    // cone surface radius at height zc: 18 - zc * 10/12 ; tool centre must stay >= R outside it
    if (zc < 12 && r < 18 - zc * 10 / 12 + R - 0.02) bad++;
  }
  check(bad === 0, 'cone: step-up passes keep the tool outside the cone (no gouge)');
}

process.exit(fail ? 1 : 0);
