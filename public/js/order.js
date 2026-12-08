// Smart operation order: rough everything first, then finish, holes, deburr last.
// Pure module (no DOM, no app state) so it can be unit-tested in Node.

const ROUGH = new Set(['adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'slot']);
const WALL = new Set(['contour', 'contour2d', 'steepShallow', 'scallop', 'parallel', 'pencil', 'spiral', 'radial', 'morphedSpiral', 'ramp', 'horizontal', 'project']);
const HOLES = new Set(['drill', 'bore', 'circular']);
const LAST = new Set(['chamfer2d', 'engrave', 'vcarve', 'trace']);

// phase numbers (6.5 = thread, after bore/drill on the same holes)
function phaseOf(op, ctx) {
  const t = op.type, p = op.params || {};
  if (t === 'face') return 0;
  if (t === 'drill') {
    const tool = ctx?.toolById?.(op.toolId);
    if (tool?.type === 'spot' || Number(p.spotOnly) > 0) return 1;
    return 6;
  }
  if (ROUGH.has(t)) return p.restOnly ? 3 : 2;
  if (WALL.has(t)) return p.restOnly ? 3 : 4;
  if (t === 'flat') return 5;
  if (t === 'thread' || t === 'tap') return 6.5;
  if (HOLES.has(t)) return 6;
  if (LAST.has(t)) return 7;
  return 4;
}

// Group by tool (first appearance order). `first` = tool that should lead if present (saves a change).
function groupByTool(list, first) {
  const keys = [];
  for (const o of list) if (!keys.includes(o.toolId)) keys.push(o.toolId);
  if (first != null && keys.includes(first)) { keys.splice(keys.indexOf(first), 1); keys.unshift(first); }
  const out = [];
  for (const k of keys) for (const o of list) if (o.toolId === k) out.push(o);
  return out;
}

export function toolChanges(ops) {
  let n = 0;
  for (let i = 1; i < ops.length; i++) if (ops[i].toolId !== ops[i - 1].toolId) n++;
  return n;
}

// Indices (into `seq`) of a longest increasing subsequence; everything else counts as "moved".
function stayers(seq) {
  const n = seq.length, tails = [], prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (seq[tails[m]] < seq[i]) lo = m + 1; else hi = m; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Set();
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) keep.add(k);
  return keep;
}

export function smartOrder(allOps, ctx = {}) {
  // G-code / Pause steps are pinned: each stays right after the operation that precedes it (or first, if it was first)
  const isManual = o => o.type === 'manual';
  const ops = allOps.filter(o => !isManual(o));
  const pinned = new Map(); // anchor op id (or null = start) -> manual ops, in original order
  { let anchor = null; for (const o of allOps) { if (isManual(o)) { if (!pinned.has(anchor)) pinned.set(anchor, []); pinned.get(anchor).push(o); } else anchor = o.id; } }
  const nm = o => o.name || o.type;
  const thin = Array.isArray(ctx.thinWalls) && ctx.thinWalls.length > 0;
  const origIdx = new Map(ops.map((o, i) => [o.id, i]));

  // thin-wall exception: wall finishers follow the roughing op that precedes them in the original order
  const anchor = new Map(); // finisher id -> roughing op id
  const thinFinishers = new Set();
  if (thin) {
    ops.forEach((o, i) => {
      if (phaseOf(o, ctx) !== 4) return;
      for (let j = i - 1; j >= 0; j--) {
        const pj = phaseOf(ops[j], ctx);
        if (pj === 2 || pj === 3) { anchor.set(o.id, ops[j].id); thinFinishers.add(o.id); break; }
      }
    });
  }

  const phases = [...new Set(ops.map(o => phaseOf(o, ctx)))].sort((a, b) => a - b);
  let seq = [], lastTool = null;
  for (const ph of phases) {
    const list = ops.filter(o => phaseOf(o, ctx) === ph && !thinFinishers.has(o.id));
    if (!list.length) continue;
    const g = groupByTool(list, lastTool);
    seq = seq.concat(g);
    lastTool = g[g.length - 1].toolId;
  }
  // put thin-wall finishers right after their roughing op
  for (const [fid, rid] of [...anchor].sort((a, b) => origIdx.get(a[0]) - origIdx.get(b[0]))) {
    const f = ops.find(o => o.id === fid);
    let at = seq.findIndex(o => o.id === rid);
    // after earlier finishers already attached to the same roughing op
    while (at + 1 < seq.length && thinFinishers.has(seq[at + 1].id) && anchor.get(seq[at + 1].id) === rid) at++;
    seq.splice(at + 1, 0, f);
    f.params = { ...(f.params || {}), levelOrder: true };
  }

  // reasons: one line per op that jumped (not in the longest already-in-order run)
  const reasons = [];
  const keep = stayers(seq.map(o => origIdx.get(o.id)));
  seq.forEach((o, i) => {
    if (keep.has(i)) return;
    const ph = phaseOf(o, ctx);
    if (thinFinishers.has(o.id)) reasons.push(`Finishing the thin wall right after roughing it, while it still has support (${nm(o)}).`);
    else if (ph === 7) reasons.push(`Moved ${nm(o)} to the end: deburring and engraving go last.`);
    else if (ph === 6.5) reasons.push(`Moved ${nm(o)} after the drilling and boring it follows: threads need the finished hole.`);
    else if (ph === 6) reasons.push(`Moved ${nm(o)} after finishing: holes are made once the surfaces are done.`);
    else if (ph === 5) reasons.push(`Moved ${nm(o)} after the wall finishing: flat floors are finished last of the milling.`);
    else if (ph === 4) reasons.push(`Moved ${nm(o)} after roughing: finish only after the bulk material is gone.`);
    else if (ph === 3) reasons.push(`Moved ${nm(o)} after the main roughing: it cleans up what the big tool left.`);
    else if (ph === 2) reasons.push(`Moved ${nm(o)} earlier: rough out the bulk material first.`);
    else if (ph === 1) reasons.push(`Moved ${nm(o)} early: centre-drilling comes before cutting.`);
    else reasons.push(`Moved ${nm(o)} to the start: facing comes first.`);
  });
  const before = toolChanges(ops), after = toolChanges(seq);
  if (after < before) reasons.push(`Grouped operations by tool: saves ${before - after} tool change${before - after > 1 ? 's' : ''}.`);

  const order = [...(pinned.get(null) || []).map(o => o.id)];
  for (const o of seq) { order.push(o.id); for (const m of pinned.get(o.id) || []) order.push(m.id); }
  return { order, reasons, levelOrder: [...thinFinishers], toolChangesBefore: before, toolChangesAfter: after };
}

// Thin-wall detection from one mid-height slice. `geo` = { sliceAbove, offsetRegion, scale } injected
// so this module stays pure. Returns [{ zmin, zmax, bbox, thickness }] or [] (never throws).
export function findThinWalls(tris, bounds, dFinish, geo) {
  try {
    const SC = geo.scale || 1e4, D = dFinish > 0 ? dFinish : 6;
    const zmid = (bounds.zmin + bounds.zmax) / 2;
    const paths = geo.sliceAbove(tris, zmid);
    if (!paths?.length) return [];
    const area = p => { let a = 0; for (let i = 0, n = p.length; i < n; i++) { const A = p[i], B = p[(i + 1) % n]; a += A.X * B.Y - B.X * A.Y; } return a / 2; };
    const inside = (pt, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a.Y > pt.Y) !== (b.Y > pt.Y) && pt.X < (b.X - a.X) * (pt.Y - a.Y) / (b.Y - a.Y) + a.X) c = !c; } return c; };
    const inset = geo.offsetRegion(paths, -1.5 * D).filter(p => area(p) > 0);
    const H = bounds.zmax - bounds.zmin, out = [];
    for (const o of paths) {
      const a = area(o); if (a <= 0) continue;
      let holeA = 0; for (const h of paths) { const ha = area(h); if (ha < 0 && inside(h[0], o)) holeA += -ha; }
      const mat = (a - holeA) / (SC * SC); if (mat <= 0) continue;
      if (inset.some(p => inside(p[0], o))) continue; // survived the inset: not thin
      let per = 0; for (let i = 0, n = o.length; i < n; i++) per += Math.hypot(o[i].X - o[(i + 1) % n].X, o[i].Y - o[(i + 1) % n].Y);
      for (const h of paths) if (area(h) < 0 && inside(h[0], o)) for (let i = 0, n = h.length; i < n; i++) per += Math.hypot(h[i].X - h[(i + 1) % n].X, h[i].Y - h[(i + 1) % n].Y);
      per /= SC;
      const t = 2 * mat / per, len = per / 2 - t;
      if (len < 3 * t || H <= 4 * t) continue; // pins/bosses are not walls; short walls are stiff
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of o) { x0 = Math.min(x0, q.X); y0 = Math.min(y0, q.Y); x1 = Math.max(x1, q.X); y1 = Math.max(y1, q.Y); }
      out.push({ zmin: bounds.zmin, zmax: bounds.zmax, thickness: +t.toFixed(2), bbox: [x0 / SC, y0 / SC, x1 / SC, y1 / SC] });
    }
    return out;
  } catch { return []; }
}
