// Gouge test: every cutting move of every strategy must stay on/above the tool-compensated
// part surface (computed independently at a finer grid). Uses samples/demo-part.stl.
// Run: node scripts/make-sample.mjs && node test/gouge.test.mjs
import fs from 'node:fs';
import { detectHoles } from '../public/js/cam/features.js';
import { buildHeightmap, toolProfile, NEG } from '../public/js/cam/field.js';
import { runStrategy, resolveParams } from '../public/js/cam/strategies.js';
import { link, orderPasses } from '../public/js/cam/link.js';
import { OPS, opDefaults } from '../public/js/ops.js';

// Exact, heightmap-free check for flat/bull end mills: how far (mm, horizontally) the tool's footprint reaches into
// mesh material that is above the tool's flat bottom. Brute force over the triangles near the tool (spatial hash).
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

let fail = 0;
for (const [name, file] of [['sample', '../samples/demo-part.stl'], ['demo', '../assets/demo/circle-diamond-square.stl']]) {
  const buf = fs.readFileSync(new URL(file, import.meta.url));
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
  const skip = new Set(['tap', 'manual', 'drill', 'bore', 'circular', 'thread', 'chamfer2d', 'engrave', 'vcarve', 'slot', 'trace', 'project']);
  // every op with its first listed tool, plus flat/bull runs of the ops that use exact mesh slicing + offset
  const cases = Object.keys(OPS).filter(t => !skip.has(t)).map(t => [t, OPS[t].tools.find(k => tools[k]) || 'flat']);
  for (const extra of [['contour', 'flat'], ['ramp', 'flat'], ['contour2d', 'bull'], ['adaptive', 'flat'], ['adaptive', 'bull'], ['adaptive2d', 'flat']]) if (!cases.some(c => c[0] === extra[0] && c[1] === extra[1])) cases.push(extra);
  for (const [type, toolKey] of cases) {
    const tool = tools[toolKey];
    const exact = (toolKey === 'flat' && ['contour2d', 'contour', 'ramp', 'adaptive', 'adaptive2d', 'flat', 'horizontal'].includes(type)) || (toolKey === 'bull' && ['contour2d', 'adaptive'].includes(type));
    const { q, warn } = resolveParams(type, opDefaults(type), tool, machine);
    const margin = tool.diameter / 2 + 3;
    const H = buildHeightmap(T, { xmin: stock.xmin - margin, ymin: stock.ymin - margin, xmax: stock.xmax + margin, ymax: stock.ymax + margin }, 0.2);
    const t0 = performance.now();
    const out = runStrategy(type, { H, tool, q, stock, part, warn, tris: T });
    const genMs = performance.now() - t0;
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
    const meter = exact ? intrusionMeter(T, part) : null;
    if (meter && name === 'demo' && toolKey === 'flat' && type === 'contour2d') { // the meter itself must see a tool 0.1 mm into the square plate's wall
      const probe = meter(part.xmin - 2.9, 0, -2, 3);
      if (Math.abs(probe - 0.1) > 0.01) { fail++; console.log('FAIL intrusion meter self-check', probe); }
    }
    const rc = toolKey === 'bull' ? tool.cornerRadius : 0;
    let worst = 0, at = null, prev = null;
    for (const m of moves) {
      if (prev && (m.z < part.zmax || prev.z < part.zmax)) {
        const L = Math.hypot(m.x - prev.x, m.y - prev.y), steps = Math.max(1, Math.ceil(L / (exact ? 0.5 : 0.25)));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps, x = prev.x + (m.x - prev.x) * t, y = prev.y + (m.y - prev.y) * t, z = prev.z + (m.z - prev.z) * t;
          const d = exact ? meter(x, y, z + 0.005 + rc, R) : depthAt(x, y, z);
          if (d > worst) { worst = d; at = [x.toFixed(2), y.toFixed(2), z.toFixed(2), m.t]; }
        }
      }
      prev = m;
    }
    // grid ops: heightmap grid used by the op (0.2) + finer check grid; exact (mesh slice + offset) ops: 0.02
    const tol = exact ? 0.02 : 0.2 + 0.05;
    const ok = worst <= tol;
    if (!ok) fail++;
    console.log(`${name} ${(type + (exact ? ' [exact ' + toolKey + ']' : '')).padEnd(26)} ${ok ? 'ok   ' : 'GOUGE'} worst=${worst.toFixed(3)} mm (limit ${tol}) ${genMs.toFixed(0)} ms ${ok ? '' : 'at ' + JSON.stringify(at)}`);
  }

  if (name === 'demo') {
    // Contour with a flat 6 mm tool on the circle-diamond-square part: the hole wall and the boss
    // must be finished (no stock ring) and round walls must be exact circles.
    const tool = tools.flat, R = 3;
    const { q, warn } = resolveParams('contour', opDefaults('contour'), tool, machine);
    const H = buildHeightmap(T, { xmin: stock.xmin - 6, ymin: stock.ymin - 6, xmax: stock.xmax + 6, ymax: stock.ymax + 6 }, 0.2);
    const out = runStrategy('contour', { H, tool, q, stock, part, warn, tris: T });
    const cx = (b.xmin + b.xmax) / 2, cy = (b.ymin + b.ymax) / 2;
    const rad = p => Math.hypot(p[0] - cx, p[1] - cy);
    let worstBoss = 0, holeLo = Infinity, holeHi = 0, nHole = 0;
    for (const z of [5, 4, 3.5, 2, 0.5, -1, -2.5]) {
      const lv = out.passes.filter(p => p.level != null).map(p => p.level).reduce((a, l) => Math.abs(l - z) < Math.abs(a - z) ? l : a, 1e9);
      const at = out.passes.filter(p => p.level === lv);
      const inner = at.map(p => ({ lo: Math.min(...p.pts.map(rad)), hi: Math.max(...p.pts.map(rad)) })).sort((a, b) => a.lo - b.lo)[0];
      if (inner) { holeLo = Math.min(holeLo, inner.lo); holeHi = Math.max(holeHi, inner.hi); nHole++; }
      if (lv > 3.05) for (const p of at) { const r = p.pts.map(rad); if (Math.min(...r) > 10) worstBoss = Math.max(worstBoss, Math.abs(Math.min(...r) - 13), Math.abs(Math.max(...r) - 13)); }
    }
    const okHole = nHole > 0 && holeLo >= 5 - R - 0.05 && holeHi <= 2 + 0.05;
    const okBoss = worstBoss <= 0.02;
    console.log(`demo contour hole ring r=${holeLo.toFixed(3)}..${holeHi.toFixed(3)} ${okHole ? 'ok' : 'FAIL'}; boss loop |r-13| worst=${worstBoss.toFixed(4)} ${okBoss ? 'ok' : 'FAIL'}`);
    if (!okHole || !okBoss) fail++;
    // no fake zero-depth hole on the boss rim
    const holes = detectHoles(buildHeightmap(T, { xmin: b.xmin - 1, ymin: b.ymin - 1, xmax: b.xmax + 1, ymax: b.ymax + 1 }, 0.1), part);
    const okDet = holes.length === 1 && Math.abs(holes[0].diameter - 10) < 0.3 && holes[0].depth > 5;
    console.log(`demo holes: ${JSON.stringify(holes.map(h => [h.diameter, h.depth]))} ${okDet ? 'ok' : 'FAIL'}`);
    if (!okDet) fail++;
  }
}
process.exit(fail ? 1 : 0);
