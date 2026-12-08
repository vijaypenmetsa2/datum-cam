// Toolpath strategies. Each returns { passes, cl, stayDown } (linked later) or { moves } (drilling-type cycles).
import {
  NEG, clMap, distanceTo, signedDistance, contours, sample, sampleArr, maskAt, label, slopeDeg,
  densify, clipPolyline, simplify, polyLength,
} from './field.js';
import { detectHoles, flatLevels } from './features.js';
import { RAPID, CUT, PLUNGE, RAMP } from './link.js';
import { sliceAbove, offsetRegion, toLoops, outersOnly, boolOp, rectPath, diskPath, offsetRaw, areaMM2, splitRegion, clipOpen, inRegion, toMM, cleanPaths, dropSmall, SCALE } from './slice.js';

// ---- exact (mesh slice + polygon offset) path generation for flat tools. null/false => use the grid method.
const ROUND_TOOLS = ['ball', 'bull', 'chamfer', 'vbit', 'spot', 'drill'];
const exactTool = (ctx, allowBull) => !!ctx.tris && !ctx.noExact && !(allowBull ? ['ball', 'chamfer', 'vbit', 'spot', 'drill'] : ROUND_TOOLS).includes(ctx.tool.type);
const EXACT_SIMPLIFY = 0.0005; // mm: only drops collinear vertices
const arcTolOf = q => Math.min(0.003, Math.max(2e-4, (Number(q.tolerance) || 0.01) / 4)); // chord error of offset arcs, mm (<= 0.005)
// Clipper loops have the material on their left; a climb cut keeps it on the right
const orientExact = (pts, climb) => climb ? pts.slice().reverse() : pts;
const exactLoops = (ctx, z, d, outerOnly) => {
  let region = sliceAbove(ctx.tris, z);
  if (outerOnly) region = outersOnly(region);
  // (a hole that shrinks to under 0.25 mm² is a tool that barely fits: no pass worth cutting)
  return toLoops(offsetRegion(region, d, arcTolOf(ctx.q))).filter(l => !(l.hole && -l.area < 0.25)).map(l => {
    // drop collinear / redundant vertices (the mesh itself can be denser than needed)
    const open = simplify([...l.pts, l.pts[0]], EXACT_SIMPLIFY);
    open.pop();
    return open.length >= 3 ? { ...l, pts: open } : l;
  });
};

// Corner relief (dogbone / T-bone) on a tool-centre loop in Clipper orientation (material on the left).
// The loop of a rounded offset only has sharp single-vertex right turns where the cut has an inside corner the
// tool cannot reach (convex sides are small-step arcs). At each such vertex the tool goes out and back:
// dogbone along the bisector towards the corner (R/cos(turn/2) - R), T-bone along the longer adjacent edge (R*tan(turn/2)).
// The loop is restarted at the middle of its longest edge so every corner (also the first) gets its relief.
export function cornerRelief(pts, mode, r) {
  const n = pts.length;
  if ((mode !== 'dogbone' && mode !== 't-bone') || n < 3 || !(r > 0)) return pts;
  const sharp = [];
  const info = [];
  for (let i = 0; i < n; i++) {
    const p = pts[(i + n - 1) % n], v = pts[i], q = pts[(i + 1) % n];
    let ax = v[0] - p[0], ay = v[1] - p[1], bx = q[0] - v[0], by = q[1] - v[1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 1e-9 || lb < 1e-9) continue;
    ax /= la; ay /= la; bx /= lb; by /= lb;
    const cross = ax * by - ay * bx, theta = Math.atan2(Math.abs(cross), ax * bx + ay * by);
    if (cross < 0 && theta > Math.PI / 6 && theta < Math.PI * 0.89) { sharp.push(i); info[i] = { ax, ay, bx, by, la, lb, theta }; }
  }
  if (!sharp.length) return pts;
  let j = 0, best = -1;
  for (let i = 0; i < n; i++) { const L = Math.hypot(pts[(i + 1) % n][0] - pts[i][0], pts[(i + 1) % n][1] - pts[i][1]); if (L > best) { best = L; j = i; } }
  const a0 = pts[j], b0 = pts[(j + 1) % n];
  const out = [a0.length > 2 ? [(a0[0] + b0[0]) / 2, (a0[1] + b0[1]) / 2, (a0[2] + b0[2]) / 2] : [(a0[0] + b0[0]) / 2, (a0[1] + b0[1]) / 2]];
  const isSharp = new Set(sharp);
  for (let k = 1; k <= n; k++) {
    const i = (j + k) % n, v = pts[i];
    out.push(v);
    if (!isSharp.has(i)) continue;
    const m = info[i], half = m.theta / 2;
    let ux, uy, t;
    if (mode === 'dogbone') {
      ux = m.ax - m.bx; uy = m.ay - m.by;
      const l = Math.hypot(ux, uy); ux /= l; uy /= l;
      t = r / Math.cos(half) - r;
    } else {
      // along the longer adjacent wall: forward on the incoming edge, or backwards along the outgoing one
      if (m.la >= m.lb) { ux = m.ax; uy = m.ay; } else { ux = -m.bx; uy = -m.by; }
      t = r * Math.tan(half);
    }
    const w = v.length > 2 ? [v[0] + ux * t, v[1] + uy * t, v[2]] : [v[0] + ux * t, v[1] + uy * t];
    out.push(w, v);
  }
  // the loop is closed implicitly: last point is pts[j], first is the midpoint of j -> j+1
  return out;
}

const SLOTTING = new Set(['contour2d', 'slot', 'trace', 'engrave', 'chamfer2d']);
const FINISH3D = new Set(['steepShallow', 'parallel', 'contour', 'scallop', 'pencil', 'spiral', 'radial', 'morphedSpiral', 'project', 'ramp']);

// ---------------------------------------------------------------- parameter resolution
export function resolveParams(type, p, tool, m) {
  const D = tool.diameter, warn = [];
  const q = { ...p };
  const num = v => (v === '' || v === null || v === undefined || v === 'auto' || Number.isNaN(Number(v))) ? null : Number(v);
  const autoSO = { face: 0.7, adaptive2d: 0.15, adaptive: 0.15, pocket2d: 0.45, pocket: 0.45, circular: 0.4, flat: 0.5, horizontal: 0.4, contour2d: 0.2 }[type] ?? (tool.type === 'ball' ? 0.08 : 0.1);
  const autoSD = { face: 1, adaptive2d: 1.5, adaptive: 1.5, pocket2d: 0.5, pocket: 0.5, circular: 0.5, bore: 0.25, contour2d: 0.5, slot: 0.3, trace: 1, engrave: 1 }[type] ?? 0.08;
  // machine stiffness and "safe first cut" scale the automatic values (never the user's own numbers)
  const stiff = { light: 0.5, hobby: 0.75, rigid: 1, mill: 1.25 }[m.rigidity] ?? 1;
  const safe = m.safeMode ? 0.6 : 1;
  const rough = ['adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'face', 'contour2d', 'slot', 'circular', 'bore'].includes(type);
  q.stepover = num(p.stepover) ?? D * autoSO * (rough ? Math.sqrt(stiff) * safe : 1);
  q.stepdown = num(p.stepdown) ?? D * autoSD * (rough ? stiff * safe : 1);
  q.restOnly = !!p.restOnly;
  // ---- machine limits ----
  const maxDOC = Math.min(m.maxDOC ?? Infinity, (m.maxDOCxD ?? Infinity) * D);
  const maxWOC = Math.min(m.maxWOC ?? Infinity, (m.maxWOCxD ?? Infinity) * D);
  const maxSlot = Math.min(m.maxSlotDepth ?? Infinity, (m.maxSlotDepthxD ?? Infinity) * D);
  if (!FINISH3D.has(type)) {
    if (q.stepdown > maxDOC) { warn.push(`Stepdown ${q.stepdown.toFixed(2)} → ${maxDOC.toFixed(2)} mm (machine max depth of cut)`); q.stepdown = maxDOC; }
    if (type === 'contour2d') { q._stepNoSlot = q.stepdown; q._slotCapped = q.stepdown > maxSlot; q._slotWarn = `Stepdown ${q.stepdown.toFixed(2)} → ${maxSlot.toFixed(2)} mm (machine max slotting depth)`; }
    if (SLOTTING.has(type) && q.stepdown > maxSlot) { warn.push(`Stepdown ${q.stepdown.toFixed(2)} → ${maxSlot.toFixed(2)} mm (machine max slotting depth)`); q.stepdown = maxSlot; }
    if (q.stepover > maxWOC) { warn.push(`Stepover ${q.stepover.toFixed(2)} → ${maxWOC.toFixed(2)} mm (machine max width of cut)`); q.stepover = maxWOC; }
  }
  if (q.stepover > D) q.stepover = D * 0.95;
  q.stepover = Math.max(q.stepover, 0.01);
  q.stepdown = Math.max(q.stepdown, 0.01);
  // deepest cut one pass may take: machine depth limits, and never more than the cutting flutes (0.5 mm spare)
  q._maxDOC = Math.min(maxDOC, tool.fluteLength > 0 ? tool.fluteLength - 0.5 : Infinity);
  q.springPasses = Math.max(0, Math.round(num(p.springPasses) ?? ({ contour2d: 1, contour: 1, bore: 1, pocket2d: 1 }[type] ?? 0)));
  q.stepUps = ['adaptive', 'adaptive2d'].includes(type) ? Math.max(0, Math.round(num(p.stepUps) ?? (q.stepdown > 1.5 ? 2 : 0))) : 0;
  q.stayDown = num(p.stayDown) ?? q.stepover * 2.2;
  q.radialLeave = num(p.radialLeave) ?? 0;
  q.axialLeave = num(p.axialLeave) ?? 0;
  q.top = num(p.top); q.bottom = num(p.bottom);
  q.clearance = num(p.clearance) ?? 10; q.retract = num(p.retract) ?? 4;
  q.tolerance = num(p.tolerance) ?? 0.02;
  q.rampAngle = num(p.rampAngle) ?? 3;
  if (m.maxToolDiameter && D > m.maxToolDiameter) warn.push(`Tool Ø${D} exceeds machine max tool diameter Ø${m.maxToolDiameter}`);
  return { q, warn };
}

function levelsFrom(top, bottom, step) {
  if (!(top > bottom)) return [bottom];
  const n = Math.max(1, Math.ceil((top - bottom) / step - 1e-6));
  const out = [];
  for (let i = 1; i <= n; i++) out.push(top - (top - bottom) * i / n);
  return out;
}

// Spring pass: repeat a closed loop n more times inside the same pass (no lift, stays on the same path).
function springCopy(pass, n) {
  if (!n || !pass.closed || pass.pts.length < 3) return pass;
  let pts = pass.pts;
  for (let k = 0; k < n; k++) pts = pts.concat(pass.pts);
  return { ...pass, pts, spring: true };
}

// Does the final contour cut with material right beside the tool (a real slot)? ctx.remain = rest-stock grid.
function contourSlots(ctx, loops, bottom) {
  const { q, tool } = ctx;
  if (!ctx.remain) return true; // unknown: assume the worst
  const off = 1.5 * tool.diameter;
  let n = 0, any = false;
  for (const lp of loops) {
    const N = lp.length;
    if (N < 3) continue;
    const m = Math.min(N, 12);
    for (let s = 0; s < m; s++) {
      const i = Math.floor(s * N / m), a = lp[i], b = lp[(i + 1) % N];
      const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
      if (L < 1e-9) continue;
      const nx = -dy / L, ny = dx / L;
      const cand = [[a[0] + nx * off, a[1] + ny * off], [a[0] - nx * off, a[1] - ny * off]];
      // the outside is the side with less part height
      const hp = cand.map(c => ctx.H ? sample(ctx.H, c[0], c[1]) : NEG);
      const outs = hp[0] === hp[1] ? cand : [hp[0] < hp[1] ? cand[0] : cand[1]];
      for (const c of outs) { n++; if (sample(ctx.remain, c[0], c[1]) > bottom + 0.5) any = true; }
    }
  }
  return !n || any;
}

// Stepdown for the 2D contour: the slotting cap only applies where the tool really slots.
function contourStep(ctx, loops, bottom) {
  const { q } = ctx;
  if (!q._slotCapped || !ctx.remain) return q.stepdown;
  if (contourSlots(ctx, loops, bottom)) return q.stepdown;
  const i = ctx.warn.indexOf(q._slotWarn);
  if (i >= 0) ctx.warn.splice(i, 1);
  return q._stepNoSlot;
}

const inRect = (r, x, y, e = 0) => x >= r.xmin - e && x <= r.xmax + e && y >= r.ymin - e && y <= r.ymax + e;

// Make a loop travel so that the "material" side is on the right (climb with a CW spindle).
function orient(pts, f, materialHigh, climb) {
  const n = pts.length;
  if (n < 3) return pts;
  let vote = 0;
  const eps = 0.05;
  for (let s = 0; s < 8; s++) {
    const i = Math.floor((s + 0.5) * n / 8) % n, j = (i + 1) % n;
    const dx = pts[j][0] - pts[i][0], dy = pts[j][1] - pts[i][1], L = Math.hypot(dx, dy);
    if (L < 1e-9) continue;
    const nx = -dy / L, ny = dx / L, mx = (pts[i][0] + pts[j][0]) / 2, my = (pts[i][1] + pts[j][1]) / 2;
    const left = f(mx + nx * eps, my + ny * eps), right = f(mx - nx * eps, my - ny * eps);
    if (Math.abs(left - right) < 1e-9) continue;
    vote += (right > left) === materialHigh ? 1 : -1;
  }
  const materialOnRight = vote >= 0;
  return materialOnRight === climb ? pts : pts.slice().reverse();
}

const with3 = (pts, z) => pts.map(p => [p[0], p[1], typeof z === 'function' ? z(p[0], p[1]) : z]);

function isoLoops(field, g, level, minLen) {
  return contours(field, g, level).filter(c => polyLength(c.pts) >= minLen);
}

// ---------------------------------------------------------------- clearing (adaptive / pocket)
function rectLoop(r, d, step) {
  // offset of rectangle r by -d (inset if d>0, rounded outset if d<0), clockwise
  const pts = [];
  if (d >= 0) {
    const x0 = r.xmin + d, x1 = r.xmax - d, y0 = r.ymin + d, y1 = r.ymax - d;
    if (x1 - x0 < 1e-6 || y1 - y0 < 1e-6) {
      if (x1 - x0 >= -1e-6 && y1 - y0 >= -1e-6) return [[x0, y0], [x1, y1]];
      return null;
    }
    return densify([[x0, y0], [x0, y1], [x1, y1], [x1, y0]], step, true);
  }
  const o = -d, corners = [[r.xmin, r.ymin, Math.PI, 1.5 * Math.PI], [r.xmin, r.ymax, Math.PI / 2, Math.PI], [r.xmax, r.ymax, 0, Math.PI / 2], [r.xmax, r.ymin, -Math.PI / 2, 0]];
  // clockwise: go around corners in order (xmin,ymin)->(xmin,ymax)->(xmax,ymax)->(xmax,ymin)
  for (const [cx, cy, a0, a1] of corners) {
    const n = Math.max(2, Math.ceil((Math.PI / 2) * o / step));
    for (let s = 0; s <= n; s++) { const a = a1 - (a1 - a0) * s / n; pts.push([cx + o * Math.cos(a), cy + o * Math.sin(a)]); }
  }
  return densify(pts, step, true);
}

function circleLoop(cx, cy, r, step, ccw = true) {
  const n = Math.max(12, Math.ceil(2 * Math.PI * r / step));
  const pts = [];
  for (let s = 0; s < n; s++) { const a = (ccw ? 1 : -1) * 2 * Math.PI * s / n; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return pts;
}

// ---------------------------------------------------------------- exact adaptive clearing (flat / bull tools)
// Tool-centre space throughout. cutRegion(z) = stock grown by (R - stepover), minus the part above the floor grown by
// R + radialLeave. A region's "cleared set" E starts outside the stock (or as the helix core of a closed pocket) and
// grows by one stepover per ring (round offset, clipped to the cutRegion); each ring is the boundary of E, so every
// pass removes a constant-width strip. Convex tool-path corners are rounded to >= 0.1 D by a morphological closing.
const sameP = (a, b) => a.X === b.X && a.Y === b.Y;
function splitClosed(poly, region) { // closed polygon (as an open path, first point repeated) -> pieces inside region, mm
  const out = clipOpen([poly], region);
  if (!out.length) return [];
  const last = o => o[o.length - 1];
  if (out.length === 1 && sameP(out[0][0], last(out[0])) && out[0].length >= 4) return [{ pts: toMM(out[0].slice(0, -1)), closed: true }];
  if (out.length > 1 && sameP(out[0][0], poly[0]) && sameP(last(out[out.length - 1]), poly[0])) { const m = out.pop().concat(out[0].slice(1)); out[0] = m; }
  return out.filter(o => o.length >= 2).map(o => ({ pts: toMM(o), closed: false }));
}
// "is any segment of these closed loops (mm) within L of (x,y)?"
function nearChecker(loops, L) {
  const cell = Math.max(L, 0.5), map = new Map(), key = (i, j) => i * 100003 + j;
  for (const lp of loops) for (let a = 0; a < lp.length; a++) {
    const p = lp[a], q = lp[(a + 1) % lp.length], seg = [p[0], p[1], q[0], q[1]];
    const i0 = Math.floor((Math.min(p[0], q[0]) - L) / cell), i1 = Math.floor((Math.max(p[0], q[0]) + L) / cell);
    const j0 = Math.floor((Math.min(p[1], q[1]) - L) / cell), j1 = Math.floor((Math.max(p[1], q[1]) + L) / cell);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = key(i, j); (map.get(k) || map.set(k, []).get(k)).push(seg); }
  }
  return (x, y) => {
    const list = map.get(key(Math.floor(x / cell), Math.floor(y / cell)));
    if (!list) return false;
    for (const [ax, ay, bx, by] of list) {
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const u = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      if (Math.hypot(x - ax - u * dx, y - ay - u * dy) <= L) return true;
    }
    return false;
  };
}
const closeLoopMM = pts => [...pts, pts[0]];

function clearingExact(ctx) {
  const { tool, q, stock, part, tris } = ctx;
  const R = tool.diameter / 2, D = tool.diameter, so = q.stepover, al = q.axialLeave, rl = q.radialLeave;
  const climb = q.direction !== 'conventional';
  const top = q.top ?? stock.zmax, bottom = q.bottom ?? part.zmin;
  const levels = levelsFrom(top, bottom, q.stepdown);
  if (q.flatDetect && ctx.H) {
    for (const f of flatLevels(ctx.H)) {
      const z = f.z + al;
      if (z < top - 1e-3 && z > bottom + 1e-3 && !levels.some(l => Math.abs(l - z) < 0.05)) levels.push(z);
    }
    levels.sort((a, b) => b - a);
  }
  const nUp = Math.max(0, Math.round(q.stepUps || 0));
  const aTol = Math.min(0.01, Math.max(5e-4, q.tolerance / 2)), kTol = arcTolOf(q);
  const rmin = 0.1 * D, remainThr = (0.25 * so) ** 2, minPiece = Math.max(0.4, 0.6 * so), gapLimit = 1.3 * so;
  const rect = rectPath(stock.xmin, stock.ymin, stock.xmax, stock.ymax);
  const bigM = R + 2 * so + 2;
  const Big = [rectPath(stock.xmin - bigM, stock.ymin - bigM, stock.xmax + bigM, stock.ymax + bigM)];
  const bigLarge = [rectPath(stock.xmin - bigM - 5, stock.ymin - bigM - 5, stock.xmax + bigM + 5, stock.ymax + bigM + 5)];
  const rr1 = offsetRaw([rect], R - so, aTol), rrZone = offsetRaw(rr1, 0.01, aTol);
  const Eout = boolOp('diff', Big, offsetRaw([rect], R, aTol));
  const keepMemo = new Map(), cutMemo = new Map();
  const keepAt = z => {
    const k = z.toFixed(5);
    if (!keepMemo.has(k)) { const reg = sliceAbove(tris, z - al + 1e-3); keepMemo.set(k, reg.length ? cleanPaths(offsetRegion(reg, R + rl, kTol)) : []); }
    return keepMemo.get(k);
  };
  const cutAt = z => {
    const k = z.toFixed(5);
    if (!cutMemo.has(k)) cutMemo.set(k, boolOp('diff', rr1, keepAt(z)));
    return cutMemo.get(k);
  };

  // all rings of one connected region of T
  const growRegion = (comp, E0, E0g, keep, pclip) => {
    const Ci = comp.paths, region = { rings: [], finish: [], helix: null };
    const ciZone = offsetRaw(Ci, 0.05, aTol);
    const open = areaMM2(boolOp('inter', Ci, E0g)) > 0.02;
    let E, K;
    if (open) {
      E = boolOp('inter', E0, offsetRaw(Ci, 2 * so + 0.3, aTol));
      K = boolOp('diff', boolOp('union', Ci, offsetRaw(E, so + 0.02, aTol)), keep);
    } else {
      // helix at the point farthest from the walls: inset the region until it vanishes (bisection)
      let xs = Infinity, xe = -Infinity, ys = Infinity, ye = -Infinity;
      for (const pt of Ci[0]) { xs = Math.min(xs, pt.X); xe = Math.max(xe, pt.X); ys = Math.min(ys, pt.Y); ye = Math.max(ye, pt.Y); }
      let lo = 0, hi = Math.min(xe - xs, ye - ys) / SCALE / 2 + 0.01;
      for (let it = 0; it < 14; it++) { const mid = (lo + hi) / 2; if (offsetRaw(Ci, -mid, aTol).length) lo = mid; else hi = mid; }
      const core = splitRegion(offsetRaw(Ci, -lo * 0.98, aTol)).sort((a, b) => b.area - a.area)[0] || { paths: Ci };
      let cx = 0, cy = 0, n = 0;
      for (const pt of core.paths[0]) { cx += pt.X; cy += pt.Y; n++; }
      cx = cx / n / SCALE; cy = cy / n / SCALE;
      const rh = Math.max(0.05, Math.min(R * 0.5, lo * 0.8));
      E = [diskPath(cx, cy, rh, aTol)];
      K = Ci;
      region.helix = { cx, cy, r: rh };
    }
    const Kc = boolOp('diff', bigLarge, K);
    let remain = areaMM2(boolOp('diff', Ci, E));
    for (let j = 1; j <= 800 && remain > remainThr; j++) {
      // grow the cleared set one stepover: offset E together with everything outside K (so the walls drop out of the
      // offset and only the free front moves), then round the corners (closing) and clip back to K
      const Su = offsetRaw(dropSmall(boolOp('union', E, Kc)), so, aTol);
      let En = boolOp('inter', offsetRaw(offsetRaw(Su, rmin, aTol), -rmin, aTol), K);
      if (!En.length) break;
      const extract = paths => {
        const out = [];
        for (const path of paths) for (const pc of splitClosed([...path, path[0]], pclip)) {
          const mid = pc.pts[pc.pts.length >> 1];
          if (!inRegion(ciZone, mid[0], mid[1])) continue;
          if (polyLength(pc.closed ? closeLoopMM(pc.pts) : pc.pts) < minPiece) continue;
          out.push(pc);
        }
        return out;
      };
      let pieces = extract(En), sharp = null;
      // engagement guard: where the rounded ring lies farther than 1.3 stepover from the previous cleared boundary
      // (a rounded concave corner), keep the exact offset there (the "relief"): the ring stays inside the limit
      if (pieces.length) {
        const near = nearChecker(E.map(toMM), gapLimit), bad = [];
        for (const pc of pieces) {
          const pts = pc.closed ? closeLoopMM(pc.pts) : pc.pts;
          for (let i = 0; i < pts.length; i++) {
            const a = pts[i], b = pts[i + 1];
            if (!near(a[0], a[1])) bad.push(a);
            if (b) { const L = Math.hypot(b[0] - a[0], b[1] - a[1]), m = Math.floor(L / (0.5 * so)) + 1; for (let s = 1; s < m && L > 0.5 * so; s++) { const t = s / m, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t; if (!near(x, y)) bad.push([x, y]); } }
          }
        }
        if (bad.length) {
          const disks = [], rz = 2 * rmin + 0.5 * so;
          sharp = [];
          for (const b of bad) { if (sharp.length && sharp.some(c => Math.hypot(b[0] - c[0], b[1] - c[1]) < 0.5 * rz)) continue; sharp.push(b); disks.push(diskPath(b[0], b[1], rz, aTol)); if (disks.length > 400) break; }
          sharp = { pts: sharp, r: rz };
          const zone = boolOp('union', disks), N = boolOp('inter', Su, K);
          En = cleanPaths(dropSmall(boolOp('union', N.length ? boolOp('inter', N, zone) : [], boolOp('diff', En, zone)), 0.0005), 0.01);
          pieces = extract(En);
        }
      }
      if (pieces.length) region.rings.push({ j, pieces, sharp });
      const grew = areaMM2(En) - areaMM2(E);
      E = En;
      remain = areaMM2(boolOp('diff', Ci, E));
      if (grew < 1e-5) break;
    }
    if (keep.length) {
      const wall = offsetRaw(keep, 0.02, aTol);
      for (const path of Ci) for (const pc of splitClosed([...path, path[0]], wall)) if (polyLength(pc.closed ? closeLoopMM(pc.pts) : pc.pts) >= 0.3) region.finish.push(pc);
    }
    return region;
  };

  const planRegions = (z, T, E0) => {
    const comps = splitRegion(T).filter(c => c.area > (0.5 * so) ** 2);
    if (!comps.length) return [];
    const keep = keepAt(z), E0g = offsetRaw(E0, so + 0.05, aTol);
    const pclip = boolOp('diff', rrZone, offsetRaw(keep, 0.01, aTol));
    return comps.map(c => growRegion(c, E0, E0g, keep, pclip)).filter(r => r.rings.length || r.finish.length || r.helix);
  };

  const passes = [];
  let cur = [stock.xmin - R, stock.ymin - R];
  const dist = (pc, p) => { // distance from p to a piece's start (closed pieces start anywhere)
    if (!pc.closed) return Math.hypot(pc.pts[0][0] - p[0], pc.pts[0][1] - p[1]);
    let m = Infinity; const st = Math.max(1, pc.pts.length >> 6);
    for (let i = 0; i < pc.pts.length; i += st) m = Math.min(m, Math.hypot(pc.pts[i][0] - p[0], pc.pts[i][1] - p[1]));
    return m;
  };
  const emitPieces = (list, z, zTop, tag) => {
    const left = list.slice();
    while (left.length) {
      let bi = 0, bd = Infinity;
      left.forEach((pc, i) => { const d = dist(pc, cur); if (d < bd) { bd = d; bi = i; } });
      const pc = left.splice(bi, 1)[0];
      let pts = pc.pts;
      if (pc.closed) {
        let bk = 0, b2 = Infinity;
        for (let i = 0; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - cur[0], pts[i][1] - cur[1]); if (d < b2) { b2 = d; bk = i; } }
        if (bk) pts = [...pts.slice(bk), ...pts.slice(0, bk)];
      }
      if (!climb) pts = pts.slice().reverse();
      let sp = pc.closed ? simplify([...pts, pts[0]], EXACT_SIMPLIFY).slice(0, -1) : simplify(pts, EXACT_SIMPLIFY);
      if (sp.length < 2 || (pc.closed && sp.length < 3)) continue;
      passes.push({ pts: with3(sp, z), closed: pc.closed, entry: 'plunge', zTop, ...tag });
      cur = pc.closed ? sp[0] : sp[sp.length - 1];
    }
  };
  const emitRegions = (regions, z, zTop, stepUp) => {
    const left = regions.slice();
    const startOf = r => { const l = r.helix ? [{ pts: [[r.helix.cx, r.helix.cy]], closed: false }] : (r.rings[0] ? r.rings[0].pieces : r.finish); return Math.min(...l.map(pc => dist(pc, cur))); };
    let id = 0;
    while (left.length) {
      let bi = 0, bd = Infinity;
      left.forEach((r, i) => { const d = startOf(r); if (d < bd) { bd = d; bi = i; } });
      const r = left.splice(bi, 1)[0], base = { region: `${z.toFixed(4)}:${stepUp ? 'u' : 'l'}:${id++}`, level: z };
      if (r.helix) {
        const { cx, cy, r: rh } = r.helix, n = Math.max(24, Math.ceil(2 * Math.PI * rh / (arcTolOf(q) * 40)));
        const pts = []; for (let i = 0; i < n; i++) { const a = (climb ? 1 : -1) * 2 * Math.PI * i / n; pts.push([cx + rh * Math.cos(a), cy + rh * Math.sin(a)]); }
        passes.push({ pts: with3(pts, z), closed: true, entry: 'helix', helix: r.helix, zTop, ring: 0, ...base });
        cur = pts[0];
      }
      for (const ring of r.rings) {
        emitPieces(ring.pieces, z, zTop, { ...base, ring: ring.j, ...(ring.sharp ? { sharp: ring.sharp } : {}) });
      }
      emitPieces(r.finish, z, zTop, { ...base, ring: 1e6, wall: true, finish: true });
    }
  };

  let zPrev = top;
  levels.forEach((z, li) => {
    const T = cutAt(z);
    if (T.length) emitRegions(planRegions(z, T, Eout), z, zPrev, false);
    if (li > 0 && nUp > 0 && zPrev - z > 0.05) {
      // step-ups: cut upward from this level; at each height only the strip the previous cut could not reach
      let Clow = T;
      for (let k = 1; k <= nUp; k++) {
        const zk = z + k * (zPrev - z) / (nUp + 1), Ck = cutAt(zk);
        const Tk = boolOp('diff', Ck, Clow);
        const Tn = Tk.length ? offsetRaw(offsetRaw(Tk, -0.02, aTol), 0.02, aTol) : [];
        if (Tn.length) emitRegions(planRegions(zk, Tn, boolOp('union', Eout, Clow)), zk, zPrev, true);
        Clow = Ck;
      }
    }
    zPrev = z;
  });
  const Cl = clMap(ctx.Hfix || ctx.H, tool, rl);
  return { passes, cl: offsetGrid(Cl, al), stayDown: q.stayDown, ordered: 'as-is' };
}

function clearing(ctx, mode, enclosedOnly) { // eslint-disable-line prefer-const
  if (mode === 'adaptive' && !enclosedOnly && !ctx.Hfix && exactTool(ctx, true) && !(ctx.q.restOnly && ctx.remain)) return clearingExact(ctx);
  const { H, tool, q, stock, part, warn } = ctx;
  const R = tool.diameter / 2, so = q.stepover, g = H;
  const Cl = clMap(ctx.Hfix || H, tool, q.radialLeave);
  const top = q.top ?? stock.zmax;
  const bottom = q.bottom ?? part.zmin;
  const rest = q.restOnly && ctx.remain;
  if (rest) mode = 'pocket'; // leftover pockets are small: offset pattern from their edges
  let levels = levelsFrom(top, bottom, q.stepdown);
  if (q.flatDetect) {
    for (const f of flatLevels(H)) {
      const z = f.z + q.axialLeave;
      if (z < top - 1e-3 && z > bottom + 1e-3 && !levels.some(l => Math.abs(l - z) < 0.05)) levels.push(z);
    }
    levels.sort((a, b) => b - a);
  }
  const { nx, ny } = g;
  const climb = q.direction !== 'conventional';
  const outer = R - so; // tool centre may go this far outside the stock
  const inBound = new Uint8Array(nx * ny), outside = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = g.x0 + i * g.res, y = g.y0 + j * g.res, k = j * nx + i;
    inBound[k] = inRect(stock, x, y, outer) ? 1 : 0;
    outside[k] = inRect(stock, x, y, 0) ? 0 : 1;
  }
  const passes = [];
  const step = g.res * 0.5;
  let zPrev = top;
  for (const z of levels) {
    const allowed = new Uint8Array(nx * ny);
    let any = false;
    for (let k = 0; k < allowed.length; k++) {
      const c = Cl.data[k];
      allowed[k] = inBound[k] && (c <= NEG || c + q.axialLeave <= z + 1e-6) ? 1 : 0;
      if (allowed[k]) any = true;
    }
    if (rest) {
      // rest machining: only where material is still left at this level (from earlier operations)
      const mat = new Uint8Array(nx * ny);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) mat[j * nx + i] = sample(ctx.remain, g.x0 + i * g.res, g.y0 + j * g.res) > z + 0.05 ? 1 : 0;
      const dm = distanceTo(mat, nx, ny, g.res);
      any = false;
      for (let k = 0; k < allowed.length; k++) { if (dm[k] > R + so * 0.5) allowed[k] = 0; if (allowed[k]) any = true; }
    }
    if (enclosedOnly) {
      const { labels, count } = label(allowed, nx, ny);
      const open = new Uint8Array(count);
      for (let k = 0; k < allowed.length; k++) if (labels[k] >= 0 && outside[k]) open[labels[k]] = 1;
      any = false;
      for (let k = 0; k < allowed.length; k++) { if (labels[k] >= 0 && open[labels[k]]) allowed[k] = 0; if (allowed[k]) any = true; }
    }
    if (!any) { zPrev = z; continue; }
    const B = signedDistance(allowed, nx, ny, g.res);
    const fB = (x, y) => sampleArr(B, g, x, y);
    const keep = (x, y) => maskAt(allowed, g, x, y) === 1;
    const levelPasses = [];
    if (mode === 'pocket') {
      let maxB = 0;
      for (let k = 0; k < B.length; k++) if (B[k] > maxB) maxB = B[k];
      const offs = [];
      for (let d = g.res * 0.5; d <= maxB; d += so) offs.push(d);
      offs.reverse(); // inside-out
      for (const [ri, d] of offs.entries()) {
        for (const c of isoLoops(B, g, d, g.res * 3)) {
          const pts = orient(simplify(c.pts, q.tolerance * 0.5), fB, false, climb);
          levelPasses.push({ pts: with3(pts, z), closed: c.closed, entry: ri === 0 ? 'ramp' : 'ramp', zTop: zPrev, ring: ri });
        }
      }
      passes.push(...levelPasses);
    } else {
      // adaptive: wavefronts from the open stock edge, or from a helix in closed pockets
      const { labels, count } = label(allowed, nx, ny);
      const open = new Uint8Array(count), best = new Float32Array(count).fill(-1), bestK = new Int32Array(count).fill(-1);
      for (let k = 0; k < allowed.length; k++) {
        const lb = labels[k];
        if (lb < 0) continue;
        if (outside[k]) open[lb] = 1;
        if (B[k] > best[lb]) { best[lb] = B[k]; bestK[lb] = k; }
      }
      const groups = new Map();
      const add = (k, pass) => { (groups.get(k) || groups.set(k, []).get(k)).push(pass); };
      if (open.some(Boolean)) {
        const keepOpen = (x, y) => { const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res); if (i < 0 || j < 0 || i >= nx || j >= ny) return false; const kk = j * nx + i; return allowed[kk] && open[labels[kk]]; };
        for (let k = 1; ; k++) {
          const d = so - R + (k - 1) * so;
          const loop = rectLoop(stock, d, step);
          if (!loop) break;
          let pts = loop;
          if (!climb) pts = pts.slice().reverse();
          for (const run of clipPolyline(pts, keepOpen, true)) {
            if (polyLength(run.pts) < g.res * 2) continue;
            add(k, { pts: with3(simplify(run.pts, q.tolerance * 0.5), z), closed: run.closed, entry: 'plunge', zTop: zPrev });
          }
          if (d > Math.min(stock.xmax - stock.xmin, stock.ymax - stock.ymin) / 2) break;
        }
      }
      for (let c = 0; c < count; c++) {
        if (open[c] || bestK[c] < 0) continue;
        const k0 = bestK[c], cx = g.x0 + (k0 % nx) * g.res, cy = g.y0 + Math.floor(k0 / nx) * g.res;
        const keepC = (x, y) => { const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res); if (i < 0 || j < 0 || i >= nx || j >= ny) return false; return labels[j * nx + i] === c; };
        const rh = Math.max(0.05, Math.min(R * 0.5, best[c] * 0.8));
        const helixPass = { pts: with3(circleLoop(cx, cy, rh, step, climb), z), closed: true, entry: 'helix', helix: { cx, cy, r: rh }, zTop: zPrev };
        add(0, helixPass);
        for (let k = 1; ; k++) {
          const r = rh + k * so;
          if (r > best[c] + 2 * R + so * 2 && r > 4 * so) {
            // stop once the circle no longer touches the pocket
            const probe = circleLoop(cx, cy, r, step, climb);
            if (!probe.some(p => keepC(p[0], p[1]))) break;
          }
          if (r > 5000) break;
          const loop = circleLoop(cx, cy, r, step, climb);
          for (const run of clipPolyline(loop, keepC, true)) {
            if (polyLength(run.pts) < g.res * 2) continue;
            add(k, { pts: with3(simplify(run.pts, q.tolerance * 0.5), z), closed: run.closed, entry: 'plunge', zTop: zPrev });
          }
        }
      }
      const ks = [...groups.keys()].sort((a, b) => a - b);
      for (const k of ks) for (const p of groups.get(k)) levelPasses.push({ ...p, group: k });
      // finishing pass along walls and islands at this level
      for (const c of isoLoops(B, g, g.res * 0.5, g.res * 3)) {
        const pts = orient(simplify(c.pts, q.tolerance * 0.5), fB, false, climb);
        levelPasses.push({ pts: with3(pts, z), closed: c.closed, entry: 'plunge', zTop: zPrev, group: 1e9 });
      }
      passes.push(...levelPasses);
    }
    zPrev = z;
    void keep;
  }
  return { passes, cl: offsetGrid(Cl, q.axialLeave), stayDown: q.stayDown, ordered: mode === 'pocket' ? 'ring' : 'group' };
}

function offsetGrid(g, dz) {
  if (!dz) return g;
  const d = new Float32Array(g.data.length);
  for (let k = 0; k < d.length; k++) d[k] = g.data[k] <= NEG ? NEG : g.data[k] + dz;
  return { ...g, data: d };
}

// ---------------------------------------------------------------- 2D operations
function face(ctx) {
  const { tool, q, stock, part } = ctx;
  const R = tool.diameter / 2, so = q.stepover;
  const top = q.top ?? stock.zmax, bottom = q.bottom ?? Math.min(stock.zmax, part.zmax) + q.axialLeave;
  const levels = top - bottom > 1e-3 ? levelsFrom(top, bottom, q.stepdown) : [bottom];
  const ext = R + (Number(q.passExtension) || 2);
  const a = (Number(q.angle) || 0) * Math.PI / 180, ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux;
  const cs = [[stock.xmin, stock.ymin], [stock.xmax, stock.ymin], [stock.xmax, stock.ymax], [stock.xmin, stock.ymax]];
  const us = cs.map(c => c[0] * ux + c[1] * uy), vs = cs.map(c => c[0] * vx + c[1] * vy);
  const u0 = Math.min(...us) - ext, u1 = Math.max(...us) + ext, v0 = Math.min(...vs), v1 = Math.max(...vs);
  const lines = [];
  for (let v = v0 + R * 0.5; ; v += so) { lines.push(Math.min(v, v1 - R * 0.5)); if (v >= v1 - R * 0.5) break; }
  const passes = [];
  for (const z of levels) {
    const pts = [];
    lines.forEach((v, i) => {
      const s = i % 2 ? [u1, u0] : [u0, u1];
      for (const u of s) pts.push([u * ux + v * vx, u * uy + v * vy, z]);
    });
    passes.push({ pts, closed: false, entry: 'plunge', zTop: z, noReverse: true });
  }
  return { passes, cl: null, stayDown: 0, ordered: 'as-is' };
}

function contour2d(ctx) {
  if (exactTool(ctx, true)) { try { return contour2dExact(ctx); } catch (e) { ctx.warn.push('Exact outline failed (' + e.message + '); used the grid method'); } }
  if (ctx.q.cornerRelief === 'dogbone' || ctx.q.cornerRelief === 't-bone') ctx.warn.push('Corner relief needs the exact outline (flat tool and a loaded model) — skipped');
  return contour2dGrid(ctx);
}

function contour2dExact(ctx) {
  const { tool, q, stock, part } = ctx;
  const R = tool.diameter / 2;
  const bottom = q.bottom ?? part.zmin, top = q.top ?? stock.zmax;
  const climb = q.direction !== 'conventional';
  const nFin = Math.max(1, Math.round(Number(q.finishPasses) || 1));
  const mkLoops = z => {
    const out = [];
    for (let i = nFin - 1; i >= 0; i--) out.push(exactLoops(ctx, z, R + q.radialLeave + i * q.stepover, q.side === 'outer only').map(l => orientExact(i === 0 ? cornerRelief(l.pts, q.cornerRelief, R + q.radialLeave) : l.pts, climb)));
    return out;
  };
  if (/^(levels|every)/i.test(String(q.walls || '')) && ctx.H) return contour2dLevels(ctx, mkLoops, bottom, top, climb);
  const loopsByOff = mkLoops(bottom + 1e-3);
  const onion = Math.max(0, Number(q.onionSkin) || 0);
  const levels = levelsFrom(top, bottom + q.axialLeave + onion, contourStep(ctx, loopsByOff[loopsByOff.length - 1], bottom));
  if (onion > 0 && q.finalThrough) levels.push(bottom + q.axialLeave);
  const tabTop = bottom + (Number(q.tabHeight) || 0);
  const tabW = (Number(q.tabWidth) || 6) + 2 * R;
  const picked = q.tabMode === 'picked' ? (q.tabPoints || []).map(p => [+p[0], +p[1]]) : null;
  const passes = [];
  let zPrev = top;
  for (const [li, z] of levels.entries()) {
    for (const [oi, loops] of loopsByOff.entries()) for (const lp of loops) {
      let pts = with3(lp, z);
      if (q.tabs && z < tabTop) pts = applyTabs(pts, Number(q.tabCount) || 4, tabW, tabTop, 0.1, picked, ctx.fixtures, R);
      const pass = { pts, closed: true, entry: 'ramp', zTop: zPrev, wall: true, climb };
      passes.push(li === levels.length - 1 && oi === loopsByOff.length - 1 ? springCopy(pass, q.springPasses) : pass);
    }
    zPrev = z;
  }
  return { passes, cl: null, stayDown: q.stayDown, ordered: 'as-is' };
}

// Walls = 'every level': the outline is profiled at every flat floor height (stepped parts), each wall segment down to
// its own floor, so a boss on a plate gets a clean wall from its top to its base and the plate its own below.
// Segments partition the depth, so nothing is cut twice; floors whose outline equals the next one down are merged.
function contour2dLevels(ctx, mkLoops, bottom, top, climb) {
  const { tool, q } = ctx;
  const R = tool.diameter / 2, al = q.axialLeave;
  const onion = Math.max(0, Number(q.onionSkin) || 0);
  const sigOf = lbo => lbo.map(ls => ls.map(pts => {
    let a = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach((p, i) => { const b = pts[(i + 1) % pts.length]; a += p[0] * b[1] - b[0] * p[1]; x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
    return [pts.length, a / 2, x0, y0, x1, y1];
  }).sort((u, v) => u[2] - v[2] || u[3] - v[3] || u[1] - v[1]));
  const same = (A, B) => A.length === B.length && A.every((ls, k) => ls.length === B[k].length && ls.every((u, i) => u.every((v, j) => Math.abs(v - B[k][i][j]) < (j === 0 ? 0.5 : 0.01))));
  const floors = flatLevels(ctx.H).map(f => f.z).filter(z => z > bottom + 1e-3 && z < top - 1e-3).sort((a, b) => b - a);
  floors.push(bottom);
  const segs = [];
  let zHi = top;
  for (const f of floors) {
    const isBottom = f === bottom;
    const lbo = mkLoops(f + 1e-3);
    if (!isBottom && !lbo.some(ls => ls.length)) { zHi = f + al; continue; } // nothing stands above this floor
    const sig = sigOf(lbo), last = segs[segs.length - 1];
    if (last && same(last.sig, sig)) { last.zLo = isBottom ? bottom + al + onion : f + al; last.bottom = isBottom; last.loops = lbo; continue; }
    segs.push({ zHi, zLo: isBottom ? bottom + al + onion : f + al, loops: lbo, sig, bottom: isBottom });
    zHi = f + al;
  }
  const tabTop = bottom + (Number(q.tabHeight) || 0);
  const tabW = (Number(q.tabWidth) || 6) + 2 * R;
  const picked = q.tabMode === 'picked' ? (q.tabPoints || []).map(p => [+p[0], +p[1]]) : null;
  const passes = [];
  for (const seg of segs) {
    if (!(seg.zHi > seg.zLo + 1e-6)) continue;
    const loopsByOff = seg.loops;
    const levels = levelsFrom(seg.zHi, seg.zLo, contourStep(ctx, loopsByOff[loopsByOff.length - 1], seg.zLo));
    if (seg.bottom && onion > 0 && q.finalThrough) levels.push(bottom + al);
    let zPrev = seg.zHi;
    for (const [li, z] of levels.entries()) {
      for (const [oi, loops] of loopsByOff.entries()) for (const lp of loops) {
        let pts = with3(lp, z);
        if (q.tabs && z < tabTop) pts = applyTabs(pts, Number(q.tabCount) || 4, tabW, tabTop, 0.1, picked, ctx.fixtures, R);
        const pass = { pts, closed: true, entry: 'ramp', zTop: zPrev, wall: true, climb };
        passes.push(seg.bottom && li === levels.length - 1 && oi === loopsByOff.length - 1 ? springCopy(pass, q.springPasses) : pass);
      }
      zPrev = z;
    }
  }
  return { passes, cl: null, stayDown: q.stayDown, ordered: 'as-is' };
}

function contour2dGrid(ctx) {
  const { H, tool, q, stock, part } = ctx;
  const R = tool.diameter / 2, g = H, { nx, ny } = g;
  const bottom = q.bottom ?? part.zmin, top = q.top ?? stock.zmax;
  const mask = new Uint8Array(nx * ny);
  for (let k = 0; k < mask.length; k++) mask[k] = H.data[k] > bottom + 1e-3 ? 1 : 0;
  if (q.side === 'outer only') fillHoles(mask, nx, ny);
  const D = distanceTo(mask, nx, ny, g.res);
  const fD = (x, y) => sampleArr(D, g, x, y);
  const climb = q.direction !== 'conventional';
  const nFin = Math.max(1, Math.round(Number(q.finishPasses) || 1));
  const offsets = [];
  for (let i = nFin - 1; i >= 0; i--) offsets.push(R + q.radialLeave + g.res * 0.71 + i * q.stepover);
  const snapOff = o => R + q.radialLeave + (o - (R + q.radialLeave + g.res * 0.71)); // same offset without the grid pad
  const loopsByOff = offsets.map(o => isoLoops(D, g, o, g.res * 3).map(c => {
    const exact = trueCircle(c.pts, ctx, bottom, snapOff(o), q.tolerance);
    return orient(exact || simplify(c.pts, q.tolerance * 0.5), fD, false, climb);
  }));
  // onion skin: stop a thin layer above the bottom so parts stay attached; optional final pass removes it
  const onion = Math.max(0, Number(q.onionSkin) || 0);
  const levels = levelsFrom(top, bottom + q.axialLeave + onion, contourStep(ctx, loopsByOff[loopsByOff.length - 1], bottom));
  if (onion > 0 && q.finalThrough) levels.push(bottom + q.axialLeave);
  const tabTop = bottom + (Number(q.tabHeight) || 0);
  const tabW = (Number(q.tabWidth) || 6) + 2 * R;
  const picked = q.tabMode === 'picked' ? (q.tabPoints || []).map(p => [+p[0], +p[1]]) : null;
  const passes = [];
  let zPrev = top;
  for (const [li, z] of levels.entries()) {
    for (const [oi, loops] of loopsByOff.entries()) for (const lp of loops) {
      let pts = with3(lp, z);
      if (q.tabs && z < tabTop) pts = applyTabs(pts, Number(q.tabCount) || 4, tabW, tabTop, g.res * 0.5, picked, ctx.fixtures, R);
      const pass = { pts, closed: true, entry: 'ramp', zTop: zPrev, wall: true, climb };
      passes.push(li === levels.length - 1 && oi === loopsByOff.length - 1 ? springCopy(pass, q.springPasses) : pass);
    }
    zPrev = z;
  }
  return { passes, cl: null, stayDown: q.stayDown, ordered: 'as-is' };
}

// Least-squares (Kasa) circle fit. Returns { cx, cy, r, err } (err = worst radial residual).
function fitCircle(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= n; my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of pts) {
    const u = p[0] - mx, v = p[1] - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12) return null;
  const a = 0.5 * (suuu + suvv), b = 0.5 * (svvv + svuu);
  const uc = (a * svv - b * suv) / det, vc = (b * suu - a * suv) / det;
  const cx = mx + uc, cy = my + vc;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  let err = 0;
  for (const p of pts) err = Math.max(err, Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r));
  return { cx, cy, r, err };
}

// A grid contour loop that is really a circle (round boss or hole) is replaced by an exact circle
// at the true offset, measured from the part mesh, so round features come out round and to size.
// Returns null when the loop is not a circle (it is then used as is).
function trueCircle(pts, ctx, bottom, off, tolerance, level = null) {
  const g = ctx.H;
  if (!ctx.tris || pts.length < 16) return null;
  const c = fitCircle(pts);
  if (!c || c.r < g.res * 4 || c.err > Math.max(g.res, 0.02)) return null;
  // material inside the loop = boss (cut outside it); otherwise a hole (cut inside it)
  // (sampled just past the wall on each side, since a round boss can have a hole in its middle)
  // (in a waterline only material above the level counts)
  const zMat = level != null ? level : bottom;
  let inside = 0, outside = 0;
  for (let k = 0; k < 16; k++) {
    const a = k * Math.PI / 8, ca = Math.cos(a), sa = Math.sin(a), ri = c.r - off - g.res * 2, ro = c.r + off + g.res * 2;
    if (ri > 0 && sample(g, c.cx + ri * ca, c.cy + ri * sa) > zMat + 1e-3) inside++;
    if (sample(g, c.cx + ro * ca, c.cy + ro * sa) > zMat + 1e-3) outside++;
  }
  if (inside === outside) return null;
  const boss = inside > outside;
  const rGuess = boss ? c.r - off : c.r + off;
  if (rGuess <= 0) return null;
  // mesh vertices on that circle give its true radius
  const T = ctx.tris, band = Math.max(g.res * 3, 0.3);
  let cnt = 0, rmin = Infinity, rmax = 0, wBelow = false, wAbove = false;
  const angles = new Set();
  for (let i = 0; i < T.length; i += 3) {
    if (level == null && T[i + 2] <= bottom + 1e-3) continue; // (a waterline wall may end on the bottom)
    const d = Math.hypot(T[i] - c.cx, T[i + 1] - c.cy);
    if (Math.abs(d - rGuess) > band) continue;
    if (level != null) { if (T[i + 2] <= level + 0.02) wBelow = true; if (T[i + 2] >= level - 0.02) wAbove = true; }
    cnt++; rmin = Math.min(rmin, d); rmax = Math.max(rmax, d);
    angles.add(Math.round(Math.atan2(T[i + 1] - c.cy, T[i] - c.cx) * 36 / Math.PI));
  }
  // need vertices all the way round and all at one radius
  if (level != null && !(wBelow && wAbove)) return null; // the wall must span this level
  if (cnt < 8 || angles.size < 24 || rmax - rmin > Math.max(g.res, 0.05)) return null;
  // facets of a tessellated hole sit inside the vertex circle by the chord sagitta
  const nSeg = Math.max(8, angles.size);
  const rWall = boss ? rmax : rmin * Math.cos(Math.PI / nSeg);
  const safety = 0.005;
  const r = boss ? rWall + off + safety : rWall - off - safety;
  if (r <= 0 || Math.abs(r - c.r) > g.res * 2 + 0.05) return null;
  // point spacing from the chord tolerance
  const step = Math.max(0.02, Math.min(1, Math.sqrt(8 * r * Math.max(0.001, tolerance || 0.01))));
  return circleLoop(c.cx, c.cy, r, step, true);
}

function fillHoles(mask, nx, ny) {
  const free = new Uint8Array(mask.length);
  for (let k = 0; k < mask.length; k++) free[k] = mask[k] ? 0 : 1;
  const { labels, count } = label(free, nx, ny);
  const border = new Uint8Array(count);
  for (let i = 0; i < nx; i++) { if (labels[i] >= 0) border[labels[i]] = 1; const k = (ny - 1) * nx + i; if (labels[k] >= 0) border[labels[k]] = 1; }
  for (let j = 0; j < ny; j++) { const a = j * nx, b = j * nx + nx - 1; if (labels[a] >= 0) border[labels[a]] = 1; if (labels[b] >= 0) border[labels[b]] = 1; }
  for (let k = 0; k < mask.length; k++) if (labels[k] >= 0 && !border[labels[k]]) mask[k] = 1;
}

function applyTabs(pts, n, width, zTab, step, picked, fixtures = [], R = 0) {
  const loop = densify(pts, step, true);
  const L = polyLength([...loop, loop[0]]);
  const arc = [0];
  for (let i = 1; i < loop.length; i++) arc.push(arc[i - 1] + Math.hypot(loop[i][0] - loop[i - 1][0], loop[i][1] - loop[i - 1][1]));
  const at = s => loop[Math.max(0, arc.findIndex(a => a >= s % L))] || loop[0];
  const inFixture = p => fixtures.some(f => p[0] > f.xmin - R - 3 && p[0] < f.xmax + R + 3 && p[1] > f.ymin - R - 3 && p[1] < f.ymax + R + 3);
  let centers;
  if (picked?.length) {
    // tabs where the user clicked: nearest point on this outline
    centers = picked.map(pp => { let bi = 0, bd = Infinity; loop.forEach((p, i) => { const d = Math.hypot(p[0] - pp[0], p[1] - pp[1]); if (d < bd) { bd = d; bi = i; } }); return bd < 15 ? arc[bi] : null; }).filter(c => c != null);
  } else {
    centers = Array.from({ length: n }, (_, i) => L * (i + 0.5) / n).map(c => {
      // slide a tab along the outline until it is clear of clamps
      for (let k = 0; k < 40; k++) { const t = c + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * width; if (!inFixture(at((t + L) % L))) return (t + L) % L; }
      return c;
    });
  }
  let s = 0;
  return loop.map((p, i) => {
    if (i) s += Math.hypot(p[0] - loop[i - 1][0], p[1] - loop[i - 1][1]);
    const inTab = centers.some(c => Math.abs(s - c) < width / 2);
    return inTab ? [p[0], p[1], Math.max(p[2], zTab)] : p;
  });
}

function pathPasses(ctx, zAt, multiLevelFrom) {
  const { q, tool } = ctx;
  const pts = (q.path || []).map(p => [Number(p[0]), Number(p[1])]).filter(p => isFinite(p[0]) && isFinite(p[1]));
  if (pts.length < 2) { ctx.warn.push('Pick at least 2 points in the viewport (Geometry tab → Pick)'); return { passes: [], cl: null }; }
  const dense = densify(pts, Math.max(0.1, tool.diameter / 10));
  const passes = [];
  if (multiLevelFrom != null) {
    const target = dense.map(p => zAt(p[0], p[1]));
    const minT = Math.min(...target);
    const levels = levelsFrom(multiLevelFrom, minT, q.stepdown);
    let zPrev = multiLevelFrom;
    for (const z of levels) {
      passes.push({ pts: dense.map((p, i) => [p[0], p[1], Math.max(target[i], z)]), closed: false, entry: 'plunge', zTop: zPrev });
      zPrev = z;
    }
  } else passes.push({ pts: dense.map(p => [p[0], p[1], zAt(p[0], p[1])]), closed: false, entry: 'plunge' });
  passes.forEach(p => { p.pts = simplify(p.pts, q.tolerance || 0.01); });
  return { passes, cl: null, stayDown: 0, ordered: 'as-is' };
}

function chamfer2d(ctx, engrave) {
  const { H, tool, q, part, stock } = ctx;
  const g = H, { nx, ny } = g;
  if (engrave && (q.path || []).length >= 2) {
    const top = q.top ?? null;
    return pathPasses(ctx, (x, y) => { const h = sample(H, x, y); return (top ?? (h > NEG ? h : stock.zmax)) - (Number(q.depth) || 0.3); }, null);
  }
  const edgeZ = q.edgeZ ?? (flatLevels(H, 9)[0]?.z ?? part.zmax);
  if (!engrave && exactTool({ ...ctx, tool: { type: 'flat' } }, true)) { try { return chamfer2dExact(ctx, edgeZ); } catch (e) { ctx.warn.push('Exact outline failed (' + e.message + '); used the grid method'); } }
  const mask = new Uint8Array(nx * ny);
  for (let k = 0; k < mask.length; k++) mask[k] = H.data[k] >= edgeZ - 0.01 ? 1 : 0;
  if (q.side === 'outer only') fillHoles(mask, nx, ny);
  const D = distanceTo(mask, nx, ny, g.res);
  const fD = (x, y) => sampleArr(D, g, x, y);
  let off, z;
  if (engrave) { off = g.res * 0.5; z = edgeZ - (Number(q.depth) || 0.3); }
  else {
    const half = ((tool.angle || 90) / 2) * Math.PI / 180;
    const w = Number(q.width) || 0.5, t = Number(q.tipOffset) || 0;
    off = Math.max(g.res * 0.5, t);
    const d = (w + off) / Math.tan(half);
    if ((w + off) > tool.diameter / 2) ctx.warn.push('Chamfer wider than the tool can reach — reduce width or use a bigger tool');
    z = edgeZ - d;
  }
  const climb = q.direction !== 'conventional';
  const passes = isoLoops(D, g, off, g.res * 3).map(c => ({
    pts: with3(orient(simplify(c.pts, (q.tolerance || 0.02) * 0.5), fD, false, climb), z), closed: c.closed, entry: 'plunge', zTop: edgeZ,
  }));
  return { passes, cl: null, stayDown: 0, ordered: 'nn' };
}

function chamfer2dExact(ctx, edgeZ) {
  const { tool, q } = ctx;
  const half = ((tool.angle || 90) / 2) * Math.PI / 180;
  const w = Number(q.width) || 0.5, t = Number(q.tipOffset) || 0;
  const off = Math.max(0.05, t);
  if ((w + off) > tool.diameter / 2) ctx.warn.push('Chamfer wider than the tool can reach — reduce width or use a bigger tool');
  const z = edgeZ - (w + off) / Math.tan(half);
  const climb = q.direction !== 'conventional';
  const passes = exactLoops(ctx, edgeZ - 0.01, off, q.side === 'outer only').map(l => ({
    pts: with3(orientExact(l.pts, climb), z), closed: true, entry: 'plunge', zTop: edgeZ,
  }));
  return { passes, cl: null, stayDown: 0, ordered: 'nn' };
}

// pocket2d corner relief: after the grid clearing of every level, one exact wall loop (tool-centre offset R + radial leave)
// around each enclosed pocket / island of that level, with dogbone or T-bone reliefs in its inside corners.
function pocketReliefLoops(ctx, passes) {
  const { tool, q } = ctx;
  const R = tool.diameter / 2, climb = q.direction !== 'conventional';
  const res = [];
  const flush = (z, zTop, maxRing) => {
    const loops = exactLoops(ctx, z + 1e-3, R + q.radialLeave, false);
    const holes = loops.filter(l => l.hole);
    const inside = (pt, poly) => { let c = false; for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) { const a = poly[i], b = poly[k]; if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < (b[0] - a[0]) * (pt[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
    for (const l of loops) {
      if (!l.hole && !holes.some(h => inside(l.pts[0], h.pts))) continue; // the part's own outer boundary is not a pocket wall
      const pts = orientExact(cornerRelief(l.pts, q.cornerRelief, R + q.radialLeave), climb);
      res.push({ pts: with3(pts, z), closed: true, entry: 'ramp', zTop, ring: maxRing + 1, wall: true, climb });
    }
  };
  let curZ = null, zTop = null, maxRing = 0;
  for (const p of passes) {
    const z = p.pts[0][2];
    if (curZ !== null && Math.abs(z - curZ) > 1e-6) { flush(curZ, zTop, maxRing); maxRing = 0; }
    if (curZ === null || Math.abs(z - curZ) > 1e-6) { curZ = z; zTop = p.zTop; }
    maxRing = Math.max(maxRing, p.ring ?? 0);
    res.push(p);
  }
  if (curZ !== null) flush(curZ, zTop, maxRing);
  return res;
}

// ---------------------------------------------------------------- holes
function holeList(ctx) {
  const { H, q, part, stock, tool } = ctx;
  if (q.holeSelect === 'picked points') {
    return (q.path || []).map(p => {
      const h = sample(H, p[0], p[1]);
      return { x: +p[0], y: +p[1], diameter: tool.diameter, top: q.top ?? (h > NEG ? h : stock.zmax), bottom: q.bottom ?? part.zmin, through: q.bottom == null };
    });
  }
  let holes = ctx.holes || (ctx.holes = detectHoles(H, part));
  if (q.holeSelect === 'diameter range') holes = holes.filter(h => h.diameter >= (Number(q.minDia) || 0) && h.diameter <= (Number(q.maxDia) || 1e9));
  return holes.map(h => ({ ...h, top: q.top ?? h.top, bottom: q.bottom ?? h.bottom }));
}

function orderHoles(holes) {
  const out = [], left = holes.slice();
  let cur = [0, 0];
  while (left.length) {
    let bi = 0, bd = Infinity;
    left.forEach((h, i) => { const d = Math.hypot(h.x - cur[0], h.y - cur[1]); if (d < bd) { bd = d; bi = i; } });
    const h = left.splice(bi, 1)[0]; out.push(h); cur = [h.x, h.y];
  }
  return out;
}

function drill(ctx) {
  const { tool, q, stock } = ctx;
  const holes = orderHoles(holeList(ctx));
  if (!holes.length) ctx.warn.push('No holes found for drilling');
  const safeZ = stock.zmax + q.clearance, retractZ = stock.zmax + q.retract;
  const half = ((tool.angle || 118) / 2) * Math.PI / 180;
  const tipLen = tool.type === 'drill' ? (tool.diameter / 2) / Math.tan(half) : 0;
  const peck = Number(q.peck) > 0 ? Number(q.peck) : tool.diameter;
  const moves = [];
  const M = (t, x, y, z) => moves.push({ t, x, y, z });
  for (const h of holes) {
    const rPlane = Math.max(h.top, stock.zmax) + 1.5;
    let zb = h.bottom;
    if (Number(q.spotOnly) > 0) zb = h.top - Number(q.spotOnly);
    else if (h.through && q.tipThrough) zb = h.bottom - tipLen - (Number(q.breakthrough) || 0);
    if (!moves.length) M(RAPID, h.x, h.y, safeZ);
    M(RAPID, h.x, h.y, retractZ); M(RAPID, h.x, h.y, rPlane);
    if (q.cycle === 'drill' || q.cycle === 'dwell' || Number(q.spotOnly) > 0) {
      M(PLUNGE, h.x, h.y, zb);
      if (q.cycle === 'dwell') moves.push({ t: 4, x: Number(q.dwell) || 0.3, y: 0, z: zb, dwell: true, px: h.x, py: h.y });
    } else {
      let z = h.top;
      while (z > zb + 1e-6) {
        const zn = Math.max(zb, z - peck);
        M(PLUNGE, h.x, h.y, zn);
        if (zn <= zb + 1e-6) break;
        if (q.cycle === 'peck') { M(RAPID, h.x, h.y, rPlane); M(RAPID, h.x, h.y, zn + 0.5); }
        else M(RAPID, h.x, h.y, zn + 0.5);
        z = zn;
      }
    }
    M(RAPID, h.x, h.y, retractZ);
  }
  if (moves.length) M(RAPID, moves[moves.length - 1].px ?? moves[moves.length - 1].x, moves[moves.length - 1].py ?? moves[moves.length - 1].y, safeZ);
  return { moves };
}

function tap(ctx) {
  const { tool, q, stock } = ctx;
  const holes = orderHoles(holeList(ctx));
  if (!holes.length) ctx.warn.push('No holes found for tapping');
  const safeZ = stock.zmax + q.clearance, retractZ = stock.zmax + q.retract;
  const dwell = q.dwell === '' || q.dwell == null || Number.isNaN(Number(q.dwell)) ? 0.3 : Math.max(0, Number(q.dwell));
  const depth = Number(q.threadDepth) || 0;
  const moves = [], cycleHoles = [];
  const M = (t, x, y, z) => moves.push({ t, x, y, z });
  let r0 = null;
  for (const h of holes) {
    const rPlane = Math.max(h.top, stock.zmax) + 2;
    const zb = depth > 0 ? Math.max(h.bottom, h.top - depth) : h.bottom;
    if (r0 === null) r0 = rPlane;
    if (!moves.length) M(RAPID, h.x, h.y, safeZ);
    M(RAPID, h.x, h.y, Math.max(retractZ, rPlane)); M(RAPID, h.x, h.y, rPlane);
    M(CUT, h.x, h.y, zb);
    moves.push({ t: 4, x: dwell, y: 0, z: zb, dwell: true, px: h.x, py: h.y });
    M(CUT, h.x, h.y, rPlane);
    M(RAPID, h.x, h.y, Math.max(retractZ, rPlane));
    cycleHoles.push({ x: h.x, y: h.y, top: h.top, bottom: zb, r: rPlane });
  }
  if (moves.length) { const l = moves[moves.length - 1]; M(RAPID, l.px ?? l.x, l.py ?? l.y, safeZ); }
  const cycle = { kind: 'tap', holes: cycleHoles, pitch: Number(tool.pitch) || 0, mode: /^rigid/i.test(String(q.tapMode || '')) ? 'rigid' : 'floating', dwell, retractZ: r0 ?? retractZ, safeZ };
  return { moves, cycle };
}

function helixPts(cx, cy, r, z0, z1, pitch, ccw = true, a0 = 0) {
  const revs = z0 === z1 ? 1 : Math.max(1e-3, Math.abs(z0 - z1) / pitch);
  const n = Math.max(24, Math.ceil(revs * 72));
  const pts = [];
  for (let s = 0; s <= n; s++) {
    const a = a0 + (ccw ? 1 : -1) * (s / n) * revs * 2 * Math.PI;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z0 + (z1 - z0) * s / n]);
  }
  return pts;
}

function bore(ctx) {
  const { tool, q, stock } = ctx;
  const R = tool.diameter / 2;
  const holes = orderHoles(holeList(ctx));
  const pitch = Number(q.pitch) > 0 ? Number(q.pitch) : Math.min(q.stepdown, q._maxDOC, R * 0.5); // auto: 0.25·D, within machine depth limits
  const safeZ = stock.zmax + q.clearance, retractZ = stock.zmax + q.retract;
  const moves = [];
  const M = (t, p) => moves.push({ t, x: p[0], y: p[1], z: p[2] });
  for (const h of holes) {
    const rh = h.diameter / 2 - R - q.radialLeave;
    if (rh < 0.02) { ctx.warn.push(`Hole Ø${h.diameter} too small for Ø${tool.diameter} tool`); continue; }
    const top = Math.max(h.top, stock.zmax) , zb = h.bottom + q.axialLeave;
    if (!moves.length) M(RAPID, [h.x + rh, h.y, safeZ]);
    M(RAPID, [h.x + rh, h.y, retractZ]); M(RAPID, [h.x + rh, h.y, top + 1]);
    const hx = helixPts(h.x, h.y, rh, top + 0.5, zb, pitch, q.direction !== 'conventional');
    M(PLUNGE, hx[0]);
    for (const p of hx) M(RAMP, p);
    const a = Math.atan2(hx[hx.length - 1][1] - h.y, hx[hx.length - 1][0] - h.x);
    if (q.finishPass !== false) for (const p of helixPts(h.x, h.y, rh, zb, zb, 1, q.direction !== 'conventional', a).slice(1)) M(CUT, p);
    // spring passes: a full circle at the bottom, then a full-depth large-pitch helix up the finished wall (and back down for more)
    let atBottom = true, aEnd = a;
    const depth = Math.max(0, h.top - zb), ccw = q.direction !== 'conventional';
    const sPitch = Math.max(pitch * 2, depth / 3, 0.5);
    for (let k = 0; k < q.springPasses && depth > 0.01; k++) {
      const seg = atBottom
        ? [...helixPts(h.x, h.y, rh, zb, zb, 1, ccw, aEnd).slice(1), ...helixPts(h.x, h.y, rh, zb, h.top, sPitch, ccw, aEnd).slice(1)]
        : [...helixPts(h.x, h.y, rh, h.top, zb, sPitch, ccw, aEnd).slice(1), ...helixPts(h.x, h.y, rh, zb, zb, 1, ccw, aEnd).slice(1)];
      for (const p of seg) M(CUT, p);
      const l = moves[moves.length - 1];
      aEnd = Math.atan2(l.y - h.y, l.x - h.x);
      atBottom = !atBottom;
    }
    if (atBottom) M(CUT, [h.x, h.y, zb]);
    M(RAPID, [h.x, h.y, retractZ]);
  }
  if (moves.length) { const l = moves[moves.length - 1]; M(RAPID, [l.x, l.y, safeZ]); }
  return { moves };
}

function circular(ctx) {
  const { tool, q, stock } = ctx;
  const R = tool.diameter / 2, so = q.stepover;
  const passes = [];
  for (const h of orderHoles(holeList(ctx))) {
    const rmax = h.diameter / 2 - R - q.radialLeave;
    if (rmax < 0.02) { ctx.warn.push(`Hole Ø${h.diameter} too small for Ø${tool.diameter} tool`); continue; }
    const top = Math.max(h.top, stock.zmax);
    let zPrev = top;
    for (const z of levelsFrom(top, h.bottom + q.axialLeave, q.stepdown)) {
      const rs = [];
      for (let r = Math.min(rmax, Math.max(0.05, so * 0.5)); r < rmax - 1e-6; r += so) rs.push(r);
      rs.push(rmax);
      rs.forEach((r, i) => passes.push({
        pts: with3(circleLoop(h.x, h.y, r, 0.2, q.direction !== 'conventional'), z), closed: true,
        entry: i === 0 ? 'helix' : 'plunge', helix: { cx: h.x, cy: h.y, r: rs[0] }, zTop: zPrev,
      }));
      zPrev = z;
    }
  }
  return { passes, cl: null, stayDown: so * 1.6, ordered: 'as-is' };
}

function thread(ctx) {
  const { tool, q, stock } = ctx;
  const R = tool.diameter / 2, pitch = Number(q.pitch) || 1;
  const safeZ = stock.zmax + q.clearance, retractZ = stock.zmax + q.retract;
  const moves = [];
  const M = (t, p) => moves.push({ t, x: p[0], y: p[1], z: p[2] });
  for (const h of orderHoles(holeList(ctx))) {
    const Dm = Number(q.threadDia) > 0 ? Number(q.threadDia) : h.diameter;
    const internal = q.internal !== false;
    const rh = internal ? Dm / 2 - R : Dm / 2 + R;
    if (internal && rh <= 0.05) { ctx.warn.push(`Thread Ø${Dm} too small for Ø${tool.diameter} thread mill`); continue; }
    const len = Number(q.threadDepth) > 0 ? Number(q.threadDepth) : (h.top - h.bottom);
    const zTop = h.top, zBot = h.top - len;
    // right-hand internal, bottom-up = CCW (climb); left-hand reverses
    const ccw = (q.rightHand !== false) === internal;
    const start = internal ? [h.x, h.y] : [h.x + rh + R + 1, h.y];
    if (!moves.length) M(RAPID, [start[0], start[1], safeZ]);
    M(RAPID, [start[0], start[1], retractZ]);
    M(RAPID, [start[0], start[1], Math.max(zTop, stock.zmax) + 1]);
    M(PLUNGE, [start[0], start[1], zBot]);
    // lead-in quarter arc
    for (let s = 1; s <= 12; s++) { const t = s / 12; M(RAMP, [start[0] + (h.x + rh - start[0]) * t, h.y + (internal ? Math.sin(t * Math.PI / 2) * rh * 0.3 * (1 - t) : 0), zBot]); }
    for (const p of helixPts(h.x, h.y, rh, zBot, zTop, pitch, ccw)) M(CUT, p);
    const l = moves[moves.length - 1];
    M(CUT, [internal ? h.x : l.x + 1, internal ? h.y : l.y, l.z]);
    M(RAPID, [moves[moves.length - 1].x, moves[moves.length - 1].y, retractZ]);
  }
  if (moves.length) { const l = moves[moves.length - 1]; M(RAPID, [l.x, l.y, safeZ]); }
  return { moves };
}

// ---------------------------------------------------------------- 3D finishing
function finishPrep(ctx, toolOverride) {
  const { H, q, stock, tool } = ctx;
  const Cl = offsetGrid(clMap(H, toolOverride || tool, q.radialLeave), q.axialLeave);
  const slope = slopeDeg(Cl);
  const { nx, ny } = Cl;
  const lo = Number(q.minSlope) || 0, hi = q.maxSlope == null || q.maxSlope === '' ? 90 : Number(q.maxSlope);
  const bottom = q.bottom ?? -Infinity, top = q.top ?? Infinity;
  const domain = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, c = Cl.data[k];
    if (c <= NEG) continue;
    const x = Cl.x0 + i * Cl.res, y = Cl.y0 + j * Cl.res;
    if (!inRect(stock, x, y, 0)) continue;
    if (slope[k] < lo - 1e-6 || slope[k] > hi + 1e-6) continue;
    if (c < bottom - 1e-6 || c > top + 1e-6) continue;
    domain[k] = 1;
  }
  const zAt = (x, y) => Math.max(sample(Cl, x, y), bottom);
  const keep = (x, y) => maskAt(domain, Cl, x, y) === 1;
  return { Cl, slope, domain, zAt, keep };
}

function rasterPasses(ctx, fp, angleDeg, zigzag) {
  const { q } = ctx; const g = fp.Cl;
  const a = angleDeg * Math.PI / 180, ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
    if (!fp.domain[j * g.nx + i]) continue;
    const x = g.x0 + i * g.res, y = g.y0 + j * g.res, u = x * ux + y * uy, v = x * vx + y * vy;
    if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const passes = [];
  if (!isFinite(u0)) return passes;
  const step = g.res * 0.5;
  let line = 0;
  for (let v = v0; v <= v1 + 1e-9; v += q.stepover, line++) {
    const pts = [];
    for (let u = u0; u <= u1 + 1e-9; u += step) pts.push([u * ux + v * vx, u * uy + v * vy]);
    const runs = clipPolyline(pts, fp.keep, false);
    const rev = zigzag && line % 2 === 1;
    const list = rev ? runs.reverse() : runs;
    for (const r of list) {
      const p3 = with3(rev ? r.pts.reverse() : r.pts, fp.zAt);
      passes.push({ pts: simplify(p3, q.tolerance), closed: false, entry: 'plunge', noReverse: !zigzag });
    }
  }
  return passes;
}

// Waterline levels on a vertical wall are identical loops: where the exact slice does not change between
// consecutive levels, keep only levels at most one effective depth of cut apart. The bottom level and the
// levels either side of every geometry change are always kept; sloped walls keep every level.
function mergeWaterlineLevels(ctx, levels) {
  const { q } = ctx;
  if (levels.length < 3 || !ctx.tris || ctx.noExact || !exactTool(ctx, false)) return levels;
  const maxStep = Math.max(q._maxDOC ?? Infinity, 1e-3);
  if (!isFinite(maxStep)) return levels;
  const T = 0.005;
  const sig = z => toLoops(sliceAbove(ctx.tris, z - (q.axialLeave || 0) + 1e-3)).map(l => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, per = 0;
    l.pts.forEach((p, i) => { const b = l.pts[(i + 1) % l.pts.length]; per += Math.hypot(b[0] - p[0], b[1] - p[1]); x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
    return { a: l.area, per, x0, y0, x1, y1, hole: !!l.hole };
  }).sort((u, v) => u.x0 - v.x0 || u.y0 - v.y0 || u.a - v.a);
  const same = (A, B) => A.length === B.length && A.every((u, i) => { const v = B[i]; return u.hole === v.hole && Math.abs(u.x0 - v.x0) < T && Math.abs(u.y0 - v.y0) < T && Math.abs(u.x1 - v.x1) < T && Math.abs(u.y1 - v.y1) < T && Math.abs(u.per - v.per) < 4 * T && Math.abs(u.a - v.a) < T * Math.max(1, u.per); });
  const sigs = levels.map(sig);
  const n = levels.length, keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  for (let i = 1; i < n; i++) if (!same(sigs[i - 1], sigs[i])) { keep[i] = 1; keep[i - 1] = 1; }
  // inside each run of identical levels keep a level at least every maxStep
  let last = 0;
  for (let i = 1; i < n; i++) {
    if (keep[i]) { last = i; continue; }
    // farthest level within maxStep of the last kept one, within this run
    let j = i;
    while (j + 1 < n && !keep[j + 1] && levels[last] - levels[j + 1] <= maxStep + 1e-6) j++;
    if (j + 1 < n && keep[j + 1] && levels[last] - levels[j + 1] <= maxStep + 1e-6) { i = j; continue; }
    keep[j] = 1; last = j; i = j;
  }
  return levels.filter((_, i) => keep[i]);
}

// Walls end at a flat floor: make sure there is a level exactly at the floor (plus axial leave) so the foot of every
// wall is finished, never lower than floor + leave. A level that sits within 0.05 above one is moved onto it.
function addFloorLevels(ctx, levels, top, bottom) {
  if (!ctx.H || !ctx.tris || !exactTool(ctx, false)) return levels;
  const al = ctx.q.axialLeave || 0, out = levels.slice();
  for (const f of flatLevels(ctx.H)) {
    const z = f.z + al;
    if (!(z > bottom + 1e-3 && z < top - 1e-3)) continue;
    const near = out.findIndex(l => l >= z - 1e-6 && l - z < 0.05);
    if (near >= 0) out[near] = z; else out.push(z);
  }
  return [...new Set(out)].sort((a, b) => b - a);
}

function waterline(ctx, fp, levels, slopeMin, slopeMax, rampMode) {
  const { q } = ctx; const g = fp.Cl;
  const climb = q.direction !== 'conventional';
  const mask = new Uint8Array(g.data.length);
  const stock = ctx.stock;
  const keep = (x, y) => {
    if (!inRect(stock, x, y, ctx.tool.diameter / 2)) return false;
    const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res);
    if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return false;
    const s = fp.slope[j * g.nx + i];
    return s >= slopeMin - 3 && s <= slopeMax + 1e-6;
  };
  const passes = [];
  let zPrev = null;
  let exact = exactTool(ctx, false), keepX = null;
  // exact loops sit on the true tool-centre boundary, a pad (0.7 cell) inside the grid's own step, so judge
  // the slope filter over the nodes within ~1.7 cells instead of the single nearest node
  const nearOk = () => {
    const { nx, ny } = g, ok = new Uint8Array(nx * ny), tmp = new Uint8Array(nx * ny), dil = new Uint8Array(nx * ny);
    for (let k = 0; k < ok.length; k++) { const sl = fp.slope[k]; ok[k] = g.data[k] > NEG && sl >= slopeMin - 3 && sl <= slopeMax + 1e-6 ? 1 : 0; }
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let v = 0; for (let d = -2; d <= 2 && !v; d++) { const ii = i + d; if (ii >= 0 && ii < nx && ok[j * nx + ii]) v = 1; } tmp[j * nx + i] = v; }
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let v = 0; for (let d = -2; d <= 2 && !v; d++) { const jj = j + d; if (jj >= 0 && jj < ny && tmp[jj * nx + i]) v = 1; } dil[j * nx + i] = v; }
    return (x, y) => {
      if (!inRect(stock, x, y, ctx.tool.diameter / 2)) return false;
      const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res);
      return i >= 0 && j >= 0 && i < nx && j < ny && dil[j * nx + i] === 1;
    };
  };
  for (const z of levels) {
    if (exact) {
      // exact: offset of the mesh slice at this level by the tool radius, then the same keep filter
      try {
        const R = ctx.tool.diameter / 2 + (q.radialLeave || 0);
        const lvl = [];
        for (const l of exactLoops(ctx, z - (q.axialLeave || 0) + 1e-3, R, false)) {
          const pts = orientExact(l.pts, climb);
          for (const r of clipPolyline(densify(pts, g.res * 0.5, true), keepX || (keepX = nearOk()), true)) lvl.push(r);
        }
        for (const r of lvl) {
          let p3;
          if (rampMode && r.closed && zPrev != null) {
            const L = polyLength([...r.pts, r.pts[0]]);
            let s = 0;
            p3 = r.pts.map((p, i) => { if (i) s += Math.hypot(p[0] - r.pts[i - 1][0], p[1] - r.pts[i - 1][1]); const zz = zPrev + (z - zPrev) * (s / L); return [p[0], p[1], Math.max(zz, fp.zAt(p[0], p[1]))]; });
          } else p3 = with3(r.pts, z);
          passes.push({ pts: simplify(p3, EXACT_SIMPLIFY), closed: r.closed && !rampMode, entry: 'plunge', zTop: z, level: z, ...(r.closed && !rampMode ? { wall: true, climb } : {}) });
        }
        zPrev = z;
        continue;
      } catch (e) {
        if (passes.length) throw e;
        exact = false; ctx.warn.push('Exact outline failed (' + e.message + '); used the grid method');
      }
    }
    // waterline = boundary of the region where the tool at height z would touch the part,
    // traced on a distance field so vertical walls between grid nodes are handled safely
    for (let k = 0; k < mask.length; k++) mask[k] = g.data[k] > z + 1e-6 ? 1 : 0;
    const D = distanceTo(mask, g.nx, g.ny, g.res);
    const fD = (x, y) => sampleArr(D, g, x, y);
    for (const c of isoLoops(D, g, g.res * 0.5, g.res * 3)) {
      let pts = orient(c.pts, fD, false, climb);
      let runs = clipPolyline(densify(pts, g.res * 0.5, c.closed), keep, c.closed);
      // round walls: replace a closed grid loop that survives the filter by an exact circle
      // (trueCircle never returns one inside the true offset)
      if (c.closed && ctx.tool.type !== 'ball') {
        const ex = trueCircle(c.pts, ctx, ctx.part.zmin, ctx.tool.diameter / 2 + (q.radialLeave || 0), q.tolerance, z);
        if (ex) {
          const dense = densify(orient(ex, fD, false, climb), g.res * 0.5, true);
          const kept = runs.reduce((a, r) => a + r.pts.length, 0);
          const orig = densify(pts, g.res * 0.5, true).length;
          if (kept >= orig * 0.5 && dense.every(p => inRect(stock, p[0], p[1], ctx.tool.diameter / 2))) runs = [{ pts: dense, closed: true }];
          else if (!kept) runs = [];
        }
      }
      for (const r of runs) {
        let p3;
        if (rampMode && r.closed && zPrev != null) {
          const L = polyLength([...r.pts, r.pts[0]]);
          let s = 0;
          p3 = r.pts.map((p, i) => { if (i) s += Math.hypot(p[0] - r.pts[i - 1][0], p[1] - r.pts[i - 1][1]); const zz = zPrev + (z - zPrev) * (s / L); return [p[0], p[1], Math.max(zz, fp.zAt(p[0], p[1]))]; });
        } else p3 = with3(r.pts, z);
        passes.push({ pts: simplify(p3, q.tolerance), closed: r.closed && !rampMode, entry: 'plunge', zTop: z, level: z, ...(r.closed && !rampMode ? { wall: true, climb } : {}) });
      }
    }
    zPrev = z;
  }
  return passes;
}

function surfaceDistance(fp) {
  // Dijkstra over the domain, 8-neighbour, 3D edge length -> constant-scallop offsets.
  const g = fp.Cl, { nx, ny, res } = g, N = nx * ny;
  const dist = new Float32Array(N).fill(Infinity);
  const heap = new MinHeap(N);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    if (!fp.domain[k]) continue;
    let edge = i === 0 || j === 0 || i === nx - 1 || j === ny - 1;
    if (!edge) edge = !fp.domain[k - 1] || !fp.domain[k + 1] || !fp.domain[k - nx] || !fp.domain[k + nx];
    if (edge) { dist[k] = 0; heap.push(k, 0); }
  }
  const nb = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  while (heap.size) {
    const [k, d] = heap.pop();
    if (d > dist[k]) continue;
    const i = k % nx, j = (k / nx) | 0;
    for (const [di, dj] of nb) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
      const kk = jj * nx + ii;
      if (!fp.domain[kk]) continue;
      const dz = g.data[kk] - g.data[k];
      const nd = d + Math.sqrt((di * di + dj * dj) * res * res + dz * dz);
      if (nd < dist[kk]) { dist[kk] = nd; heap.push(kk, nd); }
    }
  }
  for (let k = 0; k < N; k++) if (!fp.domain[k]) dist[k] = -1;
  return dist;
}

class MinHeap {
  constructor(cap) { this.k = new Int32Array(cap * 2 + 16); this.v = new Float32Array(cap * 2 + 16); this.size = 0; }
  push(key, val) {
    if (this.size >= this.k.length) { const k = new Int32Array(this.k.length * 2), v = new Float32Array(this.v.length * 2); k.set(this.k); v.set(this.v); this.k = k; this.v = v; }
    let i = this.size++; this.k[i] = key; this.v[i] = val;
    while (i > 0) { const p = (i - 1) >> 1; if (this.v[p] <= this.v[i]) break; this.swap(i, p); i = p; }
  }
  pop() {
    const r = [this.k[0], this.v[0]];
    this.size--; this.k[0] = this.k[this.size]; this.v[0] = this.v[this.size];
    let i = 0;
    for (;;) { const l = 2 * i + 1, rr = l + 1; let m = i; if (l < this.size && this.v[l] < this.v[m]) m = l; if (rr < this.size && this.v[rr] < this.v[m]) m = rr; if (m === i) break; this.swap(i, m); i = m; }
    return r;
  }
  swap(a, b) { const tk = this.k[a]; this.k[a] = this.k[b]; this.k[b] = tk; const tv = this.v[a]; this.v[a] = this.v[b]; this.v[b] = tv; }
}

function scallopPasses(ctx, fp) {
  const { q } = ctx; const g = fp.Cl;
  const dist = surfaceDistance(fp);
  let max = 0;
  for (let k = 0; k < dist.length; k++) if (dist[k] > max) max = dist[k];
  const fd = (x, y) => sampleArr(dist, g, x, y);
  const climb = q.direction !== 'conventional';
  const passes = [];
  for (let d = q.stepover * 0.5; d < max; d += q.stepover) {
    for (const c of isoLoops(dist, g, d, g.res * 3)) {
      const pts = orient(c.pts, fd, false, climb);
      for (const r of clipPolyline(densify(pts, g.res * 0.5, c.closed), fp.keep, c.closed))
        passes.push({ pts: simplify(with3(r.pts, fp.zAt), q.tolerance), closed: r.closed, entry: 'plunge' });
    }
  }
  return passes;
}

function domainCenter(fp, q) {
  const g = fp.Cl;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) if (fp.domain[j * g.nx + i]) {
    const x = g.x0 + i * g.res, y = g.y0 + j * g.res;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const cx = q.centerX ?? (x0 + x1) / 2, cy = q.centerY ?? (y0 + y1) / 2;
  const rmax = Math.max(...[[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(p => Math.hypot(p[0] - cx, p[1] - cy)));
  return { cx: Number(cx), cy: Number(cy), rmax: isFinite(rmax) ? rmax : 0 };
}

function spiral(ctx, fp) {
  const { q } = ctx; const { cx, cy, rmax } = domainCenter(fp, q);
  const pts = [];
  const res = fp.Cl.res * 0.5;
  for (let th = 0, r = 0; r <= rmax; ) {
    pts.push([cx + r * Math.cos(th), cy + r * Math.sin(th)]);
    th += res / Math.max(r, res * 2);
    r = q.stepover * th / (2 * Math.PI);
  }
  return clipPolyline(pts, fp.keep, false).map(r => ({ pts: simplify(with3(r.pts, fp.zAt), q.tolerance), closed: false, entry: 'plunge' }));
}

function radial(ctx, fp) {
  const { q } = ctx; const { cx, cy, rmax } = domainCenter(fp, q);
  const step = Math.max(0.1, Number(q.angleStep) || 2), r0 = Number(q.innerRadius) || 0;
  const passes = [];
  let n = 0;
  for (let a = 0; a < 360 - 1e-6; a += step, n++) {
    const t = a * Math.PI / 180, pts = [];
    for (let r = r0; r <= rmax; r += fp.Cl.res * 0.5) pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
    if (n % 2) pts.reverse();
    for (const r of clipPolyline(pts, fp.keep, false)) passes.push({ pts: simplify(with3(r.pts, fp.zAt), q.tolerance), closed: false, entry: 'plunge' });
  }
  return passes;
}

function morphedSpiral(ctx, fp) {
  const { q } = ctx; const g = fp.Cl;
  const { cx, cy, rmax } = domainCenter(fp, q);
  const NA = 360, Rb = new Float32Array(NA);
  for (let a = 0; a < NA; a++) {
    const t = a / NA * 2 * Math.PI;
    let far = 0;
    for (let r = 0; r <= rmax; r += g.res * 0.5) if (fp.keep(cx + r * Math.cos(t), cy + r * Math.sin(t))) far = r;
    Rb[a] = far;
  }
  const maxR = Math.max(...Rb);
  const turns = Math.max(1, Math.ceil(maxR / q.stepover));
  const total = turns * 2 * Math.PI;
  const pts = [];
  for (let phi = 0; phi <= total; ) {
    const ai = ((phi / (2 * Math.PI)) * NA) % NA, a0 = Math.floor(ai), a1 = (a0 + 1) % NA, f = ai - a0;
    const rb = Rb[a0] * (1 - f) + Rb[a1] * f;
    const r = rb * (1 - phi / total);
    pts.push([cx + r * Math.cos(phi), cy + r * Math.sin(phi)]);
    phi += (g.res * 0.5) / Math.max(r, g.res * 2);
  }
  return clipPolyline(pts, fp.keep, false).map(r => ({ pts: simplify(with3(r.pts, fp.zAt), q.tolerance), closed: false, entry: 'plunge' }));
}

function pencil(ctx) {
  const { H, tool, q } = ctx;
  const R = tool.diameter / 2, delta = R * 0.5;
  const fp = finishPrep(ctx);
  const big = clMap(H, { ...tool, type: 'ball', diameter: tool.diameter + 2 * delta }, q.radialLeave);
  const g = fp.Cl, { nx, ny } = g;
  const thr = Number(q.threshold) > 0 ? Number(q.threshold) : Math.max(0.01, 0.015 * tool.diameter);
  const mask = new Uint8Array(nx * ny);
  for (let k = 0; k < mask.length; k++) {
    if (!fp.domain[k] || big.data[k] <= NEG) continue;
    const th = Math.min(80, fp.slope[k]) * Math.PI / 180;
    const ind = (big.data[k] - (fp.Cl.data[k] - q.axialLeave)) - delta * (1 / Math.cos(th) - 1);
    if (ind > thr) mask[k] = 1;
  }
  const S = signedDistance(mask, nx, ny, g.res);
  const passes = [];
  const n = Math.max(1, Math.round(Number(q.passes) || 1));
  for (let i = 0; i < n; i++) {
    const lvl = i === 0 ? 0 : -i * q.stepover;
    for (const c of isoLoops(S, g, lvl, g.res * 4))
      for (const r of clipPolyline(densify(c.pts, g.res * 0.5, c.closed), fp.keep, c.closed))
        passes.push({ pts: simplify(with3(r.pts, fp.zAt), q.tolerance), closed: r.closed, entry: 'plunge' });
  }
  if (!passes.length) ctx.warn.push('No concave corners found for pencil with this tool');
  return { passes, cl: fp.Cl, stayDown: q.stayDown, ordered: 'nn' };
}

// Exact tool-centre path along the walls that rise from a flat floor at z (flat tools only): the mesh slice just above
// the floor, grown by tool radius + radial leave, kept where it borders the floor's cleared cells (region, on grid g).
// Returns [{ pts, closed }] oriented for climb/conventional, or null when the grid method should be used.
function exactFloorWalls(ctx, z, region, g) {
  const { q, stock } = ctx;
  if (!exactTool(ctx, false)) return null;
  try {
    const { nx, ny } = g, r = 3;
    const tmp = new Uint8Array(nx * ny), dil = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let v = 0; for (let d = -r; d <= r && !v; d++) { const ii = i + d; if (ii >= 0 && ii < nx && region[j * nx + i + d]) v = 1; } tmp[j * nx + i] = v; }
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let v = 0; for (let d = -r; d <= r && !v; d++) { const jj = j + d; if (jj >= 0 && jj < ny && tmp[jj * nx + i]) v = 1; } dil[j * nx + i] = v; }
    const keep = (x, y) => {
      if (!inRect(stock, x, y, 0)) return false;
      const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res);
      return i >= 0 && j >= 0 && i < nx && j < ny && dil[j * nx + i] === 1;
    };
    const climb = q.direction !== 'conventional';
    const out = [];
    // (+ the arc chord error: offset arcs are chords inside the true circle, and the tool must never touch the wall)
    for (const l of exactLoops(ctx, z + 1e-3, ctx.tool.diameter / 2 + (q.radialLeave || 0) + arcTolOf(q), false)) {
      for (const run of clipPolyline(densify(orientExact(l.pts, climb), g.res * 0.5, true), keep, true)) {
        const pts = simplify(run.pts, EXACT_SIMPLIFY);
        if (pts.length >= 2) out.push({ pts, closed: run.closed });
      }
    }
    return out.length ? out : null;
  } catch (e) { return null; }
}

function flatOps(ctx, full) {
  const { H, q, stock } = ctx;
  const Cl = offsetGrid(clMap(H, ctx.tool, q.radialLeave), 0);
  const g = Cl, { nx, ny } = g;
  const climb = q.direction !== 'conventional';
  const passes = [];
  const lv = flatLevels(H).filter(f => (q.bottom == null || f.z >= q.bottom - 1e-3) && (q.top == null || f.z <= q.top + 1e-3));
  if (!lv.length) ctx.warn.push('No flat areas detected');
  for (const f of lv) {
    const region = new Uint8Array(nx * ny);
    let any = false;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i, c = Cl.data[k];
      if (c <= NEG || Math.abs(c - f.z) > 0.005) continue;
      if (!inRect(stock, g.x0 + i * g.res, g.y0 + j * g.res, 0)) continue;
      region[k] = 1; any = true;
    }
    if (!any) continue;
    const B = signedDistance(region, nx, ny, g.res);
    let max = 0; for (let k = 0; k < B.length; k++) if (B[k] > max) max = B[k];
    const fB = (x, y) => sampleArr(B, g, x, y);
    const count = full ? Infinity : Math.max(1, Math.round(Number(q.passes) || 1));
    const offs = [];
    for (let d = g.res * 0.5, i = 0; d <= max && i < count; d += q.stepover, i++) offs.push(d);
    if (full) offs.reverse();
    // exact wall ring: the true offset of the wall by the tool radius, where it borders this floor
    // (the grid ring next to the wall sits up to ~1.5 cells off it)
    const ex = exactFloorWalls(ctx, f.z, region, g);
    const near = ex ? nearChecker(ex.map(r => r.pts), 0.3 + g.res * 1.5) : null;
    const z3 = f.z + q.axialLeave;
    const pushExact = last => { for (const r of ex) {
      const pass = { pts: with3(r.pts, z3), closed: r.closed, entry: 'plunge', zTop: f.z + 1 };
      if (r.closed) { pass.wall = true; pass.climb = climb; }
      passes.push(last ? springCopy(pass, q.springPasses) : pass);
    } };
    offs.forEach((d, oi) => {
      const isWall = full ? oi === offs.length - 1 : oi === 0;
      for (const c of isoLoops(B, g, d, g.res * 3)) {
        const oriented = orient(simplify(c.pts, 0.005), fB, false, climb);
        // the grid ring is replaced by the exact one wherever the two coincide
        const parts = isWall && ex ? clipPolyline(densify(oriented, g.res * 0.5, c.closed), (x, y) => !near(x, y), c.closed).map(r => ({ pts: simplify(r.pts, 0.005), closed: r.closed })) : [{ pts: oriented, closed: c.closed }];
        for (const r of parts) {
          if (r.pts.length < 2) continue;
          const pass = { pts: with3(r.pts, z3), closed: r.closed, entry: 'plunge', zTop: f.z + 1 };
          if (r.closed && isWall) { pass.wall = true; pass.climb = climb; }
          // spring passes (flat): repeat the ring next to the wall (the last one, offsets run inside-out)
          passes.push(full && oi === offs.length - 1 ? springCopy(pass, q.springPasses) : pass);
        }
      }
      if (isWall && ex) pushExact(full);
    });
  }
  return { passes, cl: offsetGrid(Cl, q.axialLeave), stayDown: q.stayDown, ordered: full ? 'as-is' : 'nn' };
}

// ---------------------------------------------------------------- V-carve
// Carves recessed shapes (or the area around raised shapes, for inlay plugs) with a V-bit:
// depth follows the distance to the nearest edge, capped at a flat depth.
function vcarve(ctx) {
  const { H, tool, q, part } = ctx;
  const g = H, { nx, ny } = g;
  const half = ((tool.angle || 90) / 2) * Math.PI / 180, tanH = Math.tan(half);
  const topZ = q.top ?? (flatLevels(H, 9)[0]?.z ?? part.zmax);
  const start = Number(q.startDepth) || 0;
  const flatDepth = Number(q.flatDepth) > 0 ? Number(q.flatDepth) : Infinity;
  const outside = q.region === 'around raised shapes (plug)';
  const region = new Uint8Array(nx * ny);
  if (outside) {
    // area below the top of raised shapes, within reach of them
    const shapes = new Uint8Array(nx * ny);
    for (let k = 0; k < region.length; k++) shapes[k] = H.data[k] >= topZ - 0.01 ? 1 : 0;
    const d = distanceTo(shapes, nx, ny, g.res);
    const reach = Math.min(flatDepth, 50) * tanH + (Number(q.margin) || 3);
    for (let k = 0; k < region.length; k++) region[k] = !shapes[k] && d[k] <= reach ? 1 : 0;
  } else {
    // recessed shapes on the top face (lower than the top, surrounded by top)
    for (let k = 0; k < region.length; k++) region[k] = H.data[k] > NEG && H.data[k] < topZ - 0.01 ? 1 : 0;
    const { labels, count } = label(region, nx, ny);
    const open = new Uint8Array(count);
    for (let k = 0; k < region.length; k++) if (labels[k] >= 0) { const i = k % nx, j = (k / nx) | 0; if (i === 0 || j === 0 || i === nx - 1 || j === ny - 1) open[labels[k]] = 1; }
    for (let k = 0; k < region.length; k++) if (labels[k] >= 0 && open[labels[k]]) region[k] = 0;
  }
  const D = distanceTo(region.map(v => (v ? 0 : 1)), nx, ny, g.res);
  const fD = (x, y) => sampleArr(D, g, x, y);
  const maxReach = flatDepth === Infinity ? Infinity : flatDepth * tanH;
  let maxD = 0; for (let k = 0; k < D.length; k++) if (region[k] && D[k] > maxD) maxD = D[k];
  const so = q.stepover;
  const passes = [];
  const zAt = (x, y) => topZ - start - Math.min(fD(x, y), maxReach) / tanH;
  for (let d = Math.min(g.res * 0.5, maxD); d <= maxD + 1e-9; d += so) {
    for (const c of isoLoops(D, g, d, g.res * 2)) {
      const pts = densify(simplify(c.pts, 0.01), g.res, c.closed);
      passes.push({ pts: simplify(pts.map(p => [p[0], p[1], zAt(p[0], p[1])]), q.tolerance || 0.01), closed: c.closed, entry: 'plunge', zTop: topZ });
    }
    if (d >= maxReach) break; // beyond the flat depth everything is a flat floor already covered by offsets
  }
  if (!passes.length) ctx.warn.push(outside ? 'No raised shapes found to carve around' : 'No recessed shapes found on the top face');
  if (maxD > maxReach && flatDepth !== Infinity) ctx.warn.push('Wide areas are cut flat at the flat depth — consider clearing them with an end mill first');
  return { passes, cl: null, stayDown: so * 2.5, ordered: 'nn' };
}

// ---------------------------------------------------------------- dispatcher
export function runStrategy(type, ctx) {
  const { q, part, stock } = ctx;
  switch (type) {
    case 'face': return face(ctx);
    case 'adaptive2d': return clearing(ctx, 'adaptive', false);
    case 'adaptive': return clearing(ctx, 'adaptive', false);
    case 'pocket2d': {
      const out = clearing(ctx, 'pocket', true);
      if ((q.cornerRelief === 'dogbone' || q.cornerRelief === 't-bone') && out.passes.length) {
        if (exactTool(ctx, true)) { try { out.passes = pocketReliefLoops(ctx, out.passes); } catch (e) { ctx.warn.push('Corner relief failed (' + e.message + ')'); } }
        else ctx.warn.push('Corner relief needs a flat tool and a loaded model — skipped');
      }
      if (q.springPasses && out.passes.length) {
        // the wall loops (outermost ring) of the lowest level get repeated in place
        const zb = Math.min(...out.passes.map(p => p.pts[0][2]));
        const low = out.passes.filter(p => Math.abs(p.pts[0][2] - zb) < 1e-6);
        const wall = Math.max(...low.map(p => p.ring ?? 0));
        out.passes = out.passes.map(p => Math.abs(p.pts[0][2] - zb) < 1e-6 && (p.ring ?? 0) === wall ? springCopy(p, q.springPasses) : p);
      }
      return out;
    }
    case 'pocket': return clearing(ctx, 'pocket', false);
    case 'contour2d': return contour2d(ctx);
    case 'slot': { const top = q.top ?? stock.zmax; return pathPasses(ctx, () => top - (Number(q.depth) || 1), top); }
    case 'trace': { const top = q.top ?? stock.zmax; return pathPasses(ctx, () => top - (Number(q.depth) || 0), top); }
    case 'engrave': return chamfer2d(ctx, true);
    case 'chamfer2d': return chamfer2d(ctx, false);
    case 'drill': return drill(ctx);
    case 'tap': return tap(ctx);
    case 'manual': return { moves: [] };
    case 'bore': return bore(ctx);
    case 'circular': return circular(ctx);
    case 'thread': return thread(ctx);
    case 'parallel': { const fp = finishPrep(ctx); return { passes: rasterPasses(ctx, fp, Number(q.angle) || 0, q.zigzag !== false), cl: fp.Cl, stayDown: q.stayDown, ordered: 'as-is' }; }
    case 'scallop': { const fp = finishPrep(ctx); return { passes: scallopPasses(ctx, fp), cl: fp.Cl, stayDown: q.stayDown, ordered: 'nn' }; }
    case 'contour': case 'ramp': {
      const fp = finishPrep(ctx, null);
      const top = q.top ?? part.zmax, bottom = q.bottom ?? part.zmin;
      let levels = levelsFrom(top, bottom, q.stepdown);
      if (type === 'contour') levels = addFloorLevels(ctx, mergeWaterlineLevels(ctx, levels), top, bottom);
      let passes = waterline(ctx, fp, levels, Number(q.minSlope) || 0, q.maxSlope == null ? 90 : Number(q.maxSlope), type === 'ramp');
      if (type === 'contour' && q.springPasses && passes.length) {
        const zb = Math.min(...passes.map(p => p.level));
        passes = passes.map(p => p.level === zb ? springCopy(p, q.springPasses) : p);
      }
      return { passes, cl: fp.Cl, stayDown: q.stayDown, ordered: 'level' };
    }
    case 'steepShallow': {
      const t = Number(q.threshold) || 40;
      const fpS = finishPrep({ ...ctx, q: { ...q, minSlope: 0, maxSlope: t + 2 } });
      const shallow = q.shallowMode === 'parallel' ? rasterPasses(ctx, fpS, 45, true) : scallopPasses(ctx, fpS);
      const fpA = finishPrep({ ...ctx, q: { ...q, minSlope: 0, maxSlope: 90 } });
      const levels = addFloorLevels(ctx, mergeWaterlineLevels(ctx, levelsFrom(q.top ?? part.zmax, q.bottom ?? part.zmin, q.stepdown)), q.top ?? part.zmax, q.bottom ?? part.zmin);
      const steep = waterline(ctx, fpA, levels, t, 90, false);
      return { passes: [...shallow, ...steep], cl: fpA.Cl, stayDown: q.stayDown, ordered: 'nn' };
    }
    case 'pencil': return pencil(ctx);
    case 'horizontal': return flatOps(ctx, false);
    case 'flat': return flatOps(ctx, true);
    case 'spiral': { const fp = finishPrep(ctx); return { passes: spiral(ctx, fp), cl: fp.Cl, stayDown: q.stayDown, ordered: 'as-is' }; }
    case 'radial': { const fp = finishPrep(ctx); return { passes: radial(ctx, fp), cl: fp.Cl, stayDown: q.stayDown, ordered: 'as-is' }; }
    case 'morphedSpiral': { const fp = finishPrep(ctx); return { passes: morphedSpiral(ctx, fp), cl: fp.Cl, stayDown: q.stayDown, ordered: 'as-is' }; }
    case 'vcarve': return vcarve(ctx);
    case 'project': {
      const fp = finishPrep({ ...ctx, q: { ...q, minSlope: 0, maxSlope: 90 } });
      return pathPasses(ctx, (x, y) => { const z = sample(fp.Cl, x, y); return (z > NEG ? z : stock.zmax) - (Number(q.depth) || 0); }, null);
    }
    default: throw new Error(`Unknown operation type: ${type}`);
  }
}
