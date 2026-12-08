// Turns cutting passes into a full move list: ordering, stay-down links, minimal-lift
// retracts, ramp / helix / plunge entries. Moves are { t, x, y, z } with
// t: 0 rapid, 1 cut, 2 plunge, 3 ramp/lead.
import { sample, NEG, toolProfile } from './field.js';

export const RAPID = 0, CUT = 1, PLUNGE = 2, RAMP = 3;

const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Rotate a closed loop so it starts at the vertex nearest to p.
function rotateTo(pts, p) {
  let bi = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) { const d = d2(pts[i], p); if (d < bd) { bd = d; bi = i; } }
  return bi ? [...pts.slice(bi), ...pts.slice(0, bi)] : pts;
}

// Distance from p to a pass (best orientation). Passes that carry spring passes are pinned (not rotated/reversed).
function unitDist(p, cur, allowReverse, pinned) {
  if (p.closed) {
    if (pinned) return { d: d2(p.pts[0], cur), rev: false, start: p.pts[0] };
    let m = Infinity, sp = p.pts[0];
    const step = Math.max(1, Math.floor(p.pts.length / 64));
    for (let k = 0; k < p.pts.length; k += step) { const d = d2(p.pts[k], cur); if (d < m) { m = d; sp = p.pts[k]; } }
    return { d: m, rev: false, start: sp };
  }
  const a = d2(p.pts[0], cur), b = d2(p.pts[p.pts.length - 1], cur);
  if (allowReverse && !pinned && !p.noReverse && b < a) return { d: b, rev: true, start: p.pts[p.pts.length - 1] };
  return { d: a, rev: false, start: p.pts[0] };
}

// Spring passes must directly follow the pass they repeat. A separate spring pass (pass.spring, starting where the
// previous pass ended) is bound to that pass as one unit. A spring that was concatenated into its own pass
// (pass.spring on the pass itself, repeated loop) simply travels with that pass.
const endOf = (p) => p.closed ? p.pts[0] : p.pts[p.pts.length - 1];
function bindUnits(passes) {
  const units = [];
  for (const p of passes) {
    const u = units[units.length - 1];
    if (p.spring && u && p.pts?.length && d2(p.pts[0], endOf(u.sp.length ? u.sp[u.sp.length - 1] : u.p)) < 0.05) u.sp.push(p);
    else units.push({ p, sp: p._sp ? p._sp.slice() : [] });
  }
  return units;
}
function emitUnit(u, cur, allowReverse, out) {
  const pinned = u.sp.length > 0;
  let p = u.p;
  const { rev } = unitDist(p, cur, allowReverse, pinned);
  if (p.closed && !pinned) p = { ...p, pts: rotateTo(p.pts, cur) };
  else if (rev) p = { ...p, pts: p.pts.slice().reverse() };
  if (p._sp) { const { _sp, ...r } = p; p = r; }
  out.push(p);
  for (const s of u.sp) out.push(s);
  return endOf(u.sp.length ? u.sp[u.sp.length - 1] : p);
}

// Greedy nearest-neighbour ordering. Open passes may be reversed, closed ones rotated.
// Spring passes stay directly behind the pass they repeat.
export function orderPasses(passes, start, { allowReverse = true } = {}) {
  const left = bindUnits(passes);
  const out = [];
  let cur = start;
  while (left.length) {
    let bi = 0, bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const { d } = unitDist(left[i].p, cur, allowReverse, left[i].sp.length > 0);
      if (d < bd) { bd = d; bi = i; }
    }
    cur = emitUnit(left.splice(bi, 1)[0], cur, allowReverse, out);
  }
  return out;
}

// Waterline / contour order: levels stay top-down inside one region (a "chain" of similar loops at successive
// depths), and the chains are visited nearest-first, so the cutter steps down a wall without hopping elsewhere.
export function orderLevels(passes, start) {
  const units = bindUnits(passes);
  // a loop's region: centroid + size (not point count: a spring pass repeats the loop several times)
  const geo = (p) => {
    let x = 0, y = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const a of p.pts) { x += a[0]; y += a[1]; x0 = Math.min(x0, a[0]); x1 = Math.max(x1, a[0]); y0 = Math.min(y0, a[1]); y1 = Math.max(y1, a[1]); }
    return { c: [x / p.pts.length, y / p.pts.length], size: Math.max(x1 - x0, y1 - y0) };
  };
  const chains = [];
  for (const u of units) {
    const { c, size } = geo(u.p);
    let ch = chains.find(h => Math.hypot(h.c[0] - c[0], h.c[1] - c[1]) < 1.5 && Math.abs(h.size - size) < Math.max(1, h.size * 0.3) && !!h.closed === !!u.p.closed);
    if (!ch) { ch = { c, size, closed: u.p.closed, list: [] }; chains.push(ch); }
    ch.list.push(u);
  }
  const out = [];
  let cur = start;
  const rem = chains.slice();
  const lvl = (u) => u.p.level ?? u.p.pts[0][2];
  while (rem.length) {
    let bi = 0, bd = Infinity;
    rem.forEach((ch, i) => {
      const top = Math.max(...ch.list.map(lvl));
      for (const u of ch.list) if (lvl(u) === top) { const d = unitDist(u.p, cur, true, u.sp.length > 0).d; if (d < bd) { bd = d; bi = i; } }
    });
    const ch = rem.splice(bi, 1)[0];
    const byL = new Map();
    for (const u of ch.list) (byL.get(lvl(u)) || byL.set(lvl(u), []).get(lvl(u))).push(u);
    for (const l of [...byL.keys()].sort((a, b) => b - a)) {
      const sub = byL.get(l).map(u => ({ ...u.p, _sp: u.sp }));
      for (const p of orderPasses(sub, cur)) { out.push(p); cur = endOf(p); }
    }
  }
  // springs were emitted by orderPasses (flattened with _sp stripped); keep their bound order
  return out;
}

// Adaptive order: levels top-down; within a level nearest-neighbour, but a pass may only start where the
// level is already cleared (outside the stock, or swept by an earlier pass), because its entry is a plunge.
// If nothing is eligible the lowest remaining wavefront group goes next. Finishing passes (group >= 1e9) last.
export function orderGroups(passes, start, { stock, R = 3 } = {}) {
  const units = bindUnits(passes);
  const key = (u) => u.p.pts[0][2].toFixed(4);
  const levels = new Map();
  for (const u of units) (levels.get(key(u)) || levels.set(key(u), []).get(key(u))).push(u);
  const keys = [...levels.keys()].sort((a, b) => b - a);
  const out = [];
  let cur = start;
  // cleared-this-level mask
  let g = null;
  if (stock) {
    const m = R + 2, w = stock.xmax - stock.xmin + 2 * m, h = stock.ymax - stock.ymin + 2 * m;
    const res = Math.max(0.5, Math.sqrt(w * h / 4e5));
    g = { res, x0: stock.xmin - m, y0: stock.ymin - m, nx: Math.ceil(w / res) + 1, ny: Math.ceil(h / res) + 1 };
    g.data = new Uint8Array(g.nx * g.ny);
  }
  const rr = R * 0.9, n = g ? Math.ceil(rr / g.res) : 0, offs = [];
  if (g) for (let dj = -n; dj <= n; dj++) for (let di = -n; di <= n; di++) if (Math.hypot(di, dj) * g.res <= rr) offs.push(di, dj);
  const resetMask = () => {
    if (!g) return;
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const x = g.x0 + i * g.res, y = g.y0 + j * g.res;
      g.data[j * g.nx + i] = (x < stock.xmin || x > stock.xmax || y < stock.ymin || y > stock.ymax) ? 1 : 0;
    }
  };
  const cleared = (pt) => {
    const i = Math.round((pt[0] - g.x0) / g.res), j = Math.round((pt[1] - g.y0) / g.res);
    return i < 0 || j < 0 || i >= g.nx || j >= g.ny || g.data[j * g.nx + i] === 1;
  };
  const stampPath = (p) => {
    const pts = p.closed ? [...p.pts, p.pts[0]] : p.pts;
    const stampAt = (x, y) => {
      const ci = Math.round((x - g.x0) / g.res), cj = Math.round((y - g.y0) / g.res);
      for (let k = 0; k < offs.length; k += 2) {
        const i = ci + offs[k], j = cj + offs[k + 1];
        if (i >= 0 && j >= 0 && i < g.nx && j < g.ny) g.data[j * g.nx + i] = 1;
      }
    };
    stampAt(pts[0][0], pts[0][1]);
    for (let k = 1; k < pts.length; k++) {
      const L = d2(pts[k], pts[k - 1]), m = Math.max(1, Math.ceil(L / g.res));
      for (let s = 1; s <= m; s++) { const t = s / m; stampAt(pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t); }
    }
  };
  const grp = (u) => u.p.group ?? 0;
  for (const k of keys) {
    const left = levels.get(k);
    resetMask();
    while (left.length) {
      const main = left.filter(u => grp(u) < 1e9);
      const pool = main.length ? main : left;
      const info = pool.map(u => ({ u, ...unitDist(u.p, cur, true, u.sp.length > 0) }));
      let cand = main.length && g ? info.filter(x => cleared(x.start)) : info;
      if (!cand.length) { const mg = Math.min(...info.map(x => grp(x.u))); cand = info.filter(x => grp(x.u) === mg); }
      let best = cand[0];
      for (const x of cand) if (x.d < best.d) best = x;
      left.splice(left.indexOf(best.u), 1);
      const before = out.length;
      cur = emitUnit(best.u, cur, true, out);
      if (g) for (let q = before; q < out.length; q++) stampPath(out[q]);
    }
  }
  return out;
}

// Highest tool-compensated surface along a straight XY line.
function maxAlong(cl, a, b) {
  if (!cl) return NEG;
  const L = d2(a, b), n = Math.max(1, Math.ceil(L / (cl.res * 0.75)));
  let m = NEG;
  for (let s = 0; s <= n; s++) {
    const t = s / n;
    const v = sample(cl, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (v > m) m = v;
  }
  return m;
}

function rampAlong(loop, zFrom, zTo, angleDeg) {
  // Walk backwards from loop[0] far enough to descend (zFrom - zTo) at angleDeg; return
  // a forward ramp ending at loop[0] (z decreasing linearly).
  const drop = zFrom - zTo;
  if (drop <= 1e-4) return [];
  const need = drop / Math.tan(Math.max(0.5, angleDeg) * Math.PI / 180);
  const n = loop.length;
  const back = [loop[0]];
  let acc = 0, i = 0, guard = 0;
  while (acc < need && guard++ < 100000) {
    const a = loop[(i % n + n) % n], b = loop[((i - 1) % n + n) % n];
    const L = d2(a, b);
    if (acc + L >= need) {
      const t = (need - acc) / L;
      back.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      acc = need;
      break;
    }
    acc += L; back.push(b); i--;
    if (back.length > 20000) break;
  }
  back.reverse();
  let run = 0;
  const out = [];
  for (let k = 0; k < back.length; k++) {
    if (k) run += d2(back[k], back[k - 1]);
    out.push([back[k][0], back[k][1], zFrom - drop * (acc > 0 ? run / acc : 1)]);
  }
  return out;
}

function helix(cx, cy, r, zFrom, zTo, angleDeg) {
  const pts = [];
  const circ = 2 * Math.PI * Math.max(r, 0.05);
  const perRev = circ * Math.tan(Math.max(0.5, angleDeg) * Math.PI / 180);
  const revs = Math.max(1, (zFrom - zTo) / perRev);
  const steps = Math.ceil(revs * 48);
  for (let s = 0; s <= steps; s++) {
    const a = (s / steps) * revs * 2 * Math.PI;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), zFrom - (zFrom - zTo) * (s / steps)]);
  }
  // finish with one level circle
  for (let s = 1; s <= 48; s++) {
    const a = revs * 2 * Math.PI + (s / 48) * 2 * Math.PI;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), zTo]);
  }
  return pts;
}

// Is the straight move a -> b (3D) clear of the tool-compensated surface? The first / last grid cell are
// skipped (1.25 cells): at a vertical wall the surface jumps there although both end points are valid positions.
function pathClear(cl, a, b, tol) {
  if (!cl) return true;
  const L = d2(a, b), res = cl.res;
  const skip = res * 1.25; // bilinear sampling reaches one cell beyond a node
  if (L <= 2 * skip) return true;
  const t0 = skip / L, t1 = 1 - t0, n = Math.max(1, Math.ceil((t1 - t0) * L / (res * 0.75)));
  for (let s = 0; s <= n; s++) {
    const t = t0 + (t1 - t0) * s / n;
    const v = sample(cl, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (v > a[2] + (b[2] - a[2]) * t + tol) return false;
  }
  return true;
}

// Coarse record of what the cutter has removed (a heightfield stamped along cutting moves) so that entries
// can start just above the material that is really still there. Conservative: stamps are a little smaller
// than the tool, queries a little larger.
function makeTracker(g, tool) {
  const R = tool.diameter / 2, prof = toolProfile(tool), res = g.res;
  const sr = Math.max(0, R - res * 0.5), qr = R + res, sn = Math.ceil(sr / res), qn = Math.ceil(qr / res);
  const fp = [], qo = [];
  for (let dj = -sn; dj <= sn; dj++) for (let di = -sn; di <= sn; di++) { const rho = Math.hypot(di, dj) * res; if (rho <= sr) fp.push(di, dj, prof(rho)); }
  for (let dj = -qn; dj <= qn; dj++) for (let di = -qn; di <= qn; di++) if (Math.hypot(di, dj) * res <= qr) qo.push(di, dj);
  let top = -Infinity;
  for (let k = 0; k < g.data.length; k++) if (g.data[k] > top) top = g.data[k];
  const stampAt = (x, y, z) => {
    const ci = Math.round((x - g.x0) / res), cj = Math.round((y - g.y0) / res);
    for (let k = 0; k < fp.length; k += 3) {
      const i = ci + fp[k], j = cj + fp[k + 1];
      if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
      const idx = j * g.nx + i, zz = z + fp[k + 2];
      if (zz < g.data[idx]) g.data[idx] = zz;
    }
  };
  return {
    seg(a, b) {
      if (Math.min(a[2], b[2]) > top) return;
      const L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), n = Math.max(1, Math.ceil(L / (res * 0.75)));
      for (let s = 1; s <= n; s++) { const u = s / n; stampAt(a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u); }
    },
    // highest material under the tool footprint at (x, y); Infinity when unknown (outside the record)
    top(x, y) {
      const ci = Math.round((x - g.x0) / res), cj = Math.round((y - g.y0) / res);
      let m = -Infinity;
      for (let k = 0; k < qo.length; k += 2) {
        const i = ci + qo[k], j = cj + qo[k + 1];
        if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return Infinity;
        const v = g.data[j * g.nx + i];
        if (v > m) m = v;
      }
      return m;
    },
  };
}

const SAME_XY = 0.05;

// Tangent lead-in / lead-out quarter arcs for finishing wall passes. loop = open polyline [[x,y,z]..] that ends
// where it starts (closed). Returns { inn, out } (arrays of [x,y,z]; inn[0] is the lead start, inn ends at the loop
// start; out begins after the loop end) or null when unsure / not clear of material.
function leadArcs(loop, D, cl, trk, pass, needIn, needOut) {
  const n = loop.length;
  if (n < 4) return null;
  const rl = Math.min(0.5 * D, 2);
  if (!(rl > 0.05)) return null;
  const z = loop[0][2];
  const dirAt = (a, b) => { const L = d2(a, b); return L > 1e-6 ? [(b[0] - a[0]) / L, (b[1] - a[1]) / L] : null; };
  let tIn = null, tOut = null, tPrev = null, tEnd = null;
  for (let k = 1; k < n && !tOut; k++) tOut = dirAt(loop[0], loop[k]);
  for (let k = n - 2; k >= 0 && !tPrev; k--) tPrev = dirAt(loop[k], loop[n - 1]);
  tIn = tOut; tEnd = tPrev;
  if (!tOut || !tPrev) return null;
  // a corner at the loop start: the arc would not be tangent to both neighbours
  if (tOut[0] * tPrev[0] + tOut[1] * tPrev[1] < Math.cos(30 * Math.PI / 180)) return null;
  const res = cl ? cl.res : 0.2, tol = 0.02;
  const build = (P, t, s, forward) => {
    const nx = -t[1] * s, ny = t[0] * s;                 // unit vector from the wall toward the open side
    const cx = P[0] + nx * rl, cy = P[1] + ny * rl;
    const a0 = Math.atan2(-ny, -nx);
    const steps = 9, pts = [];
    for (let k = 0; k <= steps; k++) {
      const u = k / steps;
      const a = forward ? a0 + s * (Math.PI / 2) * u : a0 - s * (Math.PI / 2) * (1 - u);
      pts.push([cx + rl * Math.cos(a), cy + rl * Math.sin(a), z]);
    }
    // clear check: cl <= z + tol, ignoring the part of the arc hugging the wall (the surface jumps there)
    for (const q of pts) {
      const dw = Math.abs((q[0] - P[0]) * nx + (q[1] - P[1]) * ny);        // distance from the wall tangent
      if (dw < 1.25 * res) continue;
      if (cl && sample(cl, q[0], q[1]) > z + tol) return null;
      if (trk && trk.top(q[0], q[1]) > z + 0.3) return null;
    }
    return pts;
  };
  const sides = pass.openSide === 'left' ? [1] : pass.openSide === 'right' ? [-1]
    : pass.material === 'right' || pass.climb === true ? [1] : pass.material === 'left' || pass.climb === false ? [-1] : cl ? [1, -1] : [];
  for (const s of sides) {
    const inn = needIn ? build(loop[0], tIn, s, false) : [];
    const out = needOut ? build(loop[n - 1], tEnd, s, true) : [];
    if (needIn && !inn || needOut && !out) continue;
    return { inn, out };
  }
  return null;
}

/**
 * passes: [{ pts:[[x,y,z]..], closed, entry:'ramp'|'helix'|'plunge'|'none', zTop, helix:{cx,cy,r} }]
 * opts: { safeZ, retractZ, cl, stayDown, rampAngle, feedClear, start, tool, track }
 *   track: heightfield of the material still standing (mutated: gets stamped by the emitted cuts); needs tool.
 */
export function link(passes, opts) {
  const moves = [];
  const { safeZ, retractZ, cl } = opts;
  const stayDown = opts.stayDown ?? 0;
  const clear = opts.feedClear ?? 1;
  const trk = opts.track && opts.tool ? makeTracker(opts.track, opts.tool) : null;
  let last = null;
  const push = (t, p) => {
    if (trk && t !== RAPID && last) trk.seg(last, p);
    moves.push({ t, x: p[0], y: p[1], z: p[2] });
    last = p;
  };
  let cur = null;
  for (let pi = 0; pi < passes.length; pi++) {
    const pass = passes[pi];
    if (!pass.pts?.length) continue;
    let pts = pass.closed ? [...pass.pts, pass.pts[0]] : pass.pts;
    let entry = pass.entry || 'plunge';
    let leadOut = null;
    if ((pass.wall === true || pass.finish === true) && pass.closed && opts.tool && pass.pts.length >= 3) {
      // a spring pass bound to the previous pass (same start) continues without a lead-in; the pass before a
      // spring pass gets no lead-out (the springs repeat the loop in place, the last one leaves)
      const nx = passes[pi + 1];
      const bound = (q) => q?.spring && q.pts?.length && d2(q.pts[0], pts[0]) < SAME_XY;
      const needIn = !(pass.spring && cur && d2(cur, pts[0]) < SAME_XY), needOut = !bound(nx);
      const ld = leadArcs(pts, opts.tool.diameter, cl, trk, pass, needIn, needOut);
      if (ld) {
        if (needIn && ld.inn.length) { pts = [...ld.inn.slice(0, -1), ...pts]; entry = 'plunge'; }
        if (needOut) leadOut = ld.out.slice(1);
      }
    }
    const p0 = pts[0];
    let linked = false;
    const maxStep = opts.maxStep || 5;
    if (cur && d2(cur, p0) < SAME_XY) {
      // same spot (spring passes, level steps): straight up / down, never lift
      const dz = p0[2] - cur[2];
      if (Math.abs(dz) < 2 * maxStep && (dz > -0.05 || entry === 'plunge' || entry === 'none')) {
        if (Math.hypot(d2(cur, p0), dz) > 1e-6) push(dz < -0.05 ? PLUNGE : CUT, p0);
        linked = true;
      }
    }
    if (!linked && cur && stayDown > 0 && d2(cur, p0) <= stayDown && Math.abs(cur[2] - p0[2]) < 2 * maxStep) {
      if (pathClear(cl, cur, p0, 0.002)) { push(CUT, p0); linked = true; }
    }
    if (!linked) {
      const entryTop = Math.max(pass.zTop ?? p0[2], p0[2]);
      if (cur) {
        // minimal lift: clear the part along the way, but never above retract height
        const hi = maxAlong(cl, cur, p0);
        const lift = Math.min(retractZ, Math.max(hi, cur[2], entryTop) + clear);
        if (lift > cur[2]) push(RAPID, [cur[0], cur[1], lift]);
        push(RAPID, [p0[0], p0[1], lift]);
      } else {
        push(RAPID, [p0[0], p0[1], safeZ]);
        push(RAPID, [p0[0], p0[1], retractZ]);
      }
      // entry start height: just above the material still standing there (never above zTop + clear)
      const capTop = entryTop + clear;
      const above = (x, y, zFloor) => trk ? Math.min(capTop, Math.max(trk.top(x, y) + 1, zFloor)) : capTop;
      // first path point that is within 0.5 of the material: the entry may start there instead of at the top
      const firstLow = (path) => {
        let s = 0;
        for (let k = 1; k < path.length; k++) { if (path[k][2] >= trk.top(path[k][0], path[k][1]) + 0.5) s = k; else break; }
        return s;
      };
      if (entry === 'helix' && pass.helix) {
        const { cx, cy, r } = pass.helix;
        const h = helix(cx, cy, r, entryTop, p0[2], opts.rampAngle ?? 3);
        const sIdx = trk ? firstLow(h) : 0;
        const hs = h[sIdx], ab = sIdx ? Math.min(capTop, hs[2] + clear) : capTop;
        const lz = moves[moves.length - 1].z;
        push(RAPID, [hs[0], hs[1], lz]);
        push(RAPID, [hs[0], hs[1], Math.min(lz, ab)]);
        for (let k = sIdx; k < h.length; k++) push(RAMP, h[k]);
        push(RAMP, p0);
      } else if (entry === 'ramp' && pass.closed && entryTop - p0[2] > 0.01) {
        const r = rampAlong(pass.pts, entryTop, p0[2], opts.rampAngle ?? 3);
        if (r.length) {
          const sIdx = trk ? firstLow(r) : 0;
          const rs = r[sIdx], ab = sIdx ? Math.min(capTop, rs[2] + clear) : above(rs[0], rs[1], rs[2] + 0.5);
          const lz = moves[moves.length - 1].z;
          push(RAPID, [rs[0], rs[1], lz]);
          push(RAPID, [rs[0], rs[1], Math.min(lz, ab)]);
          push(PLUNGE, rs);
          for (let k = sIdx + 1; k < r.length; k++) push(RAMP, r[k]);
        } else {
          push(RAPID, [p0[0], p0[1], Math.min(moves[moves.length - 1].z, capTop)]);
          push(PLUNGE, p0);
        }
      } else {
        const ab = trk ? above(p0[0], p0[1], p0[2] + 0.5) : Math.max(capTop, p0[2] + clear);
        push(RAPID, [p0[0], p0[1], Math.min(moves[moves.length - 1].z, ab)]);
        push(PLUNGE, p0);
      }
    }
    for (let k = 1; k < pts.length; k++) push(CUT, pts[k]);
    if (leadOut) for (const q of leadOut) push(CUT, q);
    cur = leadOut?.length ? leadOut[leadOut.length - 1] : pts[pts.length - 1];
  }
  if (cur) push(RAPID, [cur[0], cur[1], safeZ]);
  return moves;
}

export function packMoves(moves) {
  const a = new Float32Array(moves.length * 4);
  moves.forEach((m, i) => { a[i * 4] = m.t; a[i * 4 + 1] = m.x; a[i * 4 + 2] = m.y; a[i * 4 + 3] = m.z; });
  return a;
}
