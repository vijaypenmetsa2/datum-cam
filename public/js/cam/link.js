// Turns cutting passes into a full move list: ordering, stay-down links, minimal-lift
// retracts, ramp / helix / plunge entries. Moves are { t, x, y, z } with
// t: 0 rapid, 1 cut, 2 plunge, 3 ramp/lead.
import { sample, NEG } from './field.js';

export const RAPID = 0, CUT = 1, PLUNGE = 2, RAMP = 3;

const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Rotate a closed loop so it starts at the vertex nearest to p.
function rotateTo(pts, p) {
  let bi = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) { const d = d2(pts[i], p); if (d < bd) { bd = d; bi = i; } }
  return bi ? [...pts.slice(bi), ...pts.slice(0, bi)] : pts;
}

// Greedy nearest-neighbour ordering. Open passes may be reversed, closed ones rotated.
export function orderPasses(passes, start, { allowReverse = true } = {}) {
  const left = passes.slice();
  const out = [];
  let cur = start;
  while (left.length) {
    let bi = 0, bd = Infinity, rev = false;
    for (let i = 0; i < left.length; i++) {
      const p = left[i];
      if (p.closed) {
        let m = Infinity;
        const step = Math.max(1, Math.floor(p.pts.length / 64));
        for (let k = 0; k < p.pts.length; k += step) m = Math.min(m, d2(p.pts[k], cur));
        if (m < bd) { bd = m; bi = i; rev = false; }
      } else {
        const a = d2(p.pts[0], cur), b = d2(p.pts[p.pts.length - 1], cur);
        if (a < bd) { bd = a; bi = i; rev = false; }
        if (allowReverse && !p.noReverse && b < bd) { bd = b; bi = i; rev = true; }
      }
    }
    let p = left.splice(bi, 1)[0];
    if (p.closed) p = { ...p, pts: rotateTo(p.pts, cur) };
    else if (rev) p = { ...p, pts: p.pts.slice().reverse() };
    out.push(p);
    cur = p.closed ? p.pts[0] : p.pts[p.pts.length - 1];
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

/**
 * passes: [{ pts:[[x,y,z]..], closed, entry:'ramp'|'helix'|'plunge'|'none', zTop, helix:{cx,cy,r} }]
 * opts: { safeZ, retractZ, cl, stayDown, rampAngle, feedClear, start }
 */
export function link(passes, opts) {
  const moves = [];
  const { safeZ, retractZ, cl } = opts;
  const stayDown = opts.stayDown ?? 0;
  const clear = opts.feedClear ?? 1;
  const push = (t, p) => moves.push({ t, x: p[0], y: p[1], z: p[2] });
  let cur = null;
  for (const pass of passes) {
    if (!pass.pts?.length) continue;
    let pts = pass.closed ? [...pass.pts, pass.pts[0]] : pass.pts;
    const p0 = pts[0];
    let linked = false;
    if (cur && stayDown > 0 && d2(cur, p0) <= stayDown && Math.abs(cur[2] - p0[2]) < 2 * (opts.maxStep || 5)) {
      const hi = maxAlong(cl, cur, p0);
      if (hi <= Math.min(cur[2], p0[2]) + 0.002) { push(CUT, p0); linked = true; }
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
      const above = entryTop + clear;
      const entry = pass.entry || 'plunge';
      if (entry === 'helix' && pass.helix) {
        const { cx, cy, r } = pass.helix;
        const h = helix(cx, cy, r, entryTop, p0[2], opts.rampAngle ?? 3);
        const last = moves[moves.length - 1];
        push(RAPID, [h[0][0], h[0][1], last.z]);
        push(RAPID, [h[0][0], h[0][1], Math.min(last.z, above)]);
        for (const q of h) push(RAMP, q);
        push(RAMP, p0);
      } else if (entry === 'ramp' && pass.closed && entryTop - p0[2] > 0.01) {
        const r = rampAlong(pass.pts, entryTop, p0[2], opts.rampAngle ?? 3);
        if (r.length) {
          const last = moves[moves.length - 1];
          push(RAPID, [r[0][0], r[0][1], last.z]);
          push(RAPID, [r[0][0], r[0][1], Math.min(last.z, above)]);
          push(PLUNGE, r[0]);
          for (let k = 1; k < r.length; k++) push(RAMP, r[k]);
        } else {
          push(RAPID, [p0[0], p0[1], Math.min(moves[moves.length - 1].z, above)]);
          push(PLUNGE, p0);
        }
      } else {
        push(RAPID, [p0[0], p0[1], Math.min(moves[moves.length - 1].z, Math.max(above, p0[2] + clear))]);
        push(PLUNGE, p0);
      }
    }
    for (let k = 1; k < pts.length; k++) push(CUT, pts[k]);
    cur = pts[pts.length - 1];
  }
  if (cur) push(RAPID, [cur[0], cur[1], safeZ]);
  return moves;
}

export function packMoves(moves) {
  const a = new Float32Array(moves.length * 4);
  moves.forEach((m, i) => { a[i * 4] = m.t; a[i * 4 + 1] = m.x; a[i * 4 + 2] = m.y; a[i * 4 + 3] = m.z; });
  return a;
}
