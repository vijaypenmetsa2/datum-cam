// Exact 2.5D geometry from the mesh: slice (material at/above a height) and polygon offset.
// Used by the flat-tool finishing strategies instead of the heightmap/distance-field grid so round
// walls, corners and chamfers come out exact. Clipper (vendored in ./lib) does the booleans/offsets.
import ClipperLib from './lib/clipper.js';

export const SCALE = 1e4; // integer units per mm
const OFF = 2 ** 25, SPAN = 2 ** 26, M = 2 ** 26;

const slicers = new WeakMap(); // tris -> { zmin, zmax, cache }

function slicerFor(tris) {
  let s = slicers.get(tris);
  if (s) return s;
  const n = (tris.length / 9) | 0, zmin = new Float32Array(n), zmax = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const a = tris[t * 9 + 2], b = tris[t * 9 + 5], c = tris[t * 9 + 8];
    zmin[t] = Math.min(a, b, c); zmax[t] = Math.max(a, b, c);
  }
  s = { n, zmin, zmax, cache: new Map() };
  slicers.set(tris, s);
  return s;
}

// Accumulates directed polygon edges; opposite edges (shared by neighbouring triangles) cancel, which
// leaves only boundary edges. The winding-number field is unchanged, so a NonZero union of the
// remaining edges (chained into closed loops) equals the union of all the polygons, much faster.
class EdgePool {
  constructor() { this.ids = new Map(); this.px = []; this.py = []; this.edges = new Map(); }
  vid(x, y) {
    const k = (x + OFF) * SPAN + (y + OFF);
    let id = this.ids.get(k);
    if (id === undefined) { id = this.px.length; this.px.push(x); this.py.push(y); this.ids.set(k, id); }
    return id;
  }
  // poly: flat integer [x0,y0,x1,y1,...], counter-clockwise
  addPoly(poly) {
    const n = poly.length / 2;
    let first = -1, prev = -1;
    for (let i = 0; i <= n; i++) {
      const j = i % n, id = this.vid(poly[j * 2], poly[j * 2 + 1]);
      if (i && id !== prev) this.addEdge(prev, id);
      prev = id; if (first < 0) first = id;
    }
  }
  addEdge(a, b) {
    const rk = b * M + a, c = this.edges.get(rk);
    if (c) { if (c === 1) this.edges.delete(rk); else this.edges.set(rk, c - 1); return; }
    const k = a * M + b;
    this.edges.set(k, (this.edges.get(k) || 0) + 1);
  }
  loops() {
    const out = new Map();
    for (const [k, c] of this.edges) {
      const a = Math.floor(k / M), b = k - a * M;
      let l = out.get(a); if (!l) out.set(a, l = []);
      for (let i = 0; i < c; i++) l.push(b);
    }
    const paths = [];
    for (const [start, list] of out) {
      while (list.length) {
        const path = [], first = start;
        let v = first;
        for (let guard = 0; guard < 1e7; guard++) {
          path.push({ X: this.px[v], Y: this.py[v] });
          const l = out.get(v);
          if (!l || !l.length) break;
          v = l.pop();
          if (v === first) break;
        }
        if (path.length >= 3) paths.push(path);
      }
    }
    return paths;
  }
}

const areaOf = path => { // positive = counter-clockwise
  let a = 0;
  for (let i = 0, n = path.length, p = path[n - 1]; i < n; p = path[i++]) a += (p.Y + path[i].Y) * (p.X - path[i].X);
  return a / 2;
};

function addClipped(pool, T, t, z, buf) {
  const o = t * 9;
  // vertical walls project to a line: skip them (the adjacent top/bottom faces carry the outline) so no
  // sliver polygons reach the boolean engine, where near-parallel edges would intersect inaccurately
  const ax = T[o + 3] - T[o], ay = T[o + 4] - T[o + 1], bx = T[o + 6] - T[o], by = T[o + 7] - T[o + 1];
  const cx = T[o + 6] - T[o + 3], cy = T[o + 7] - T[o + 4];
  if (Math.abs(ax * by - ay * bx) <= 1e-5 * Math.max(ax * ax + ay * ay, bx * bx + by * by, cx * cx + cy * cy)) return;
  let n = 0;
  // clip the triangle to z' >= z (Sutherland-Hodgman); intersections are computed from the lower
  // endpoint so a shared edge gives bit-identical points in both neighbouring triangles
  for (let i = 0; i < 3; i++) {
    const a = o + i * 3, b = o + ((i + 1) % 3) * 3;
    const za = T[a + 2], zb = T[b + 2], ina = za >= z, inb = zb >= z;
    if (ina) { buf[n++] = T[a]; buf[n++] = T[a + 1]; }
    if (ina !== inb) {
      const lo = za < zb ? a : b, hi = za < zb ? b : a;
      const f = (z - T[lo + 2]) / (T[hi + 2] - T[lo + 2]);
      buf[n++] = T[lo] + f * (T[hi] - T[lo]); buf[n++] = T[lo + 1] + f * (T[hi + 1] - T[lo + 1]);
    }
  }
  if (n < 6) return;
  const poly = [];
  for (let i = 0; i < n; i += 2) {
    const x = Math.round(buf[i] * SCALE), y = Math.round(buf[i + 1] * SCALE), m = poly.length;
    if (m >= 2 && poly[m - 2] === x && poly[m - 1] === y) continue;
    poly.push(x, y);
  }
  let m = poly.length;
  if (m >= 4 && poly[0] === poly[m - 2] && poly[1] === poly[m - 1]) { poly.length = m -= 2; }
  if (m < 6) return;
  let a2 = 0;
  for (let i = 0, j = m - 2; i < m; j = i, i += 2) a2 += poly[j] * poly[i + 1] - poly[i] * poly[j + 1];
  if (a2 === 0) return; // vertical or degenerate in projection
  if (a2 < 0) { const r = []; for (let i = m - 2; i >= 0; i -= 2) r.push(poly[i], poly[i + 1]); pool.addPoly(r); } else pool.addPoly(poly);
}

// XY region of all material at or above z: Clipper paths (integer units, SCALE per mm); outer
// boundaries counter-clockwise (positive area), holes clockwise. Cached per (tris, z); a new level
// builds on the nearest cached level above it, so a top-to-bottom sweep only touches the band
// of triangles between two levels.
export function sliceAbove(tris, z) {
  const s = slicerFor(tris);
  const hit = s.cache.get(z);
  if (hit) return hit;
  let zc = Infinity, base = null;
  for (const [k, v] of s.cache) if (k > z && k < zc) { zc = k; base = v; }
  const pool = new EdgePool(), buf = new Array(16);
  if (base) for (const p of base) {
    const flat = []; for (const pt of p) flat.push(pt.X, pt.Y);
    if (flat.length >= 6) pool.addPoly(flat);
  }
  for (let t = 0; t < s.n; t++) {
    if (s.zmax[t] < z || s.zmin[t] >= zc) continue; // below the plane, or already inside the level above
    addClipped(pool, tris, t, z, buf);
  }
  const c = new ClipperLib.Clipper(), out = new ClipperLib.Paths();
  c.AddPaths(pool.loops(), ClipperLib.PolyType.ptSubject, true);
  c.Execute(ClipperLib.ClipType.ctUnion, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  // drop spurious pin-holes (rounding gaps between triangles): smaller than ~0.07 mm across
  const minHole = 0.005 * SCALE * SCALE;
  const res = [];
  for (const p of out) { if (p.length >= 3 && !(areaOf(p) < 0 && -areaOf(p) < minHole)) res.push(p); }
  if (s.cache.size > 600) s.cache.delete(s.cache.keys().next().value);
  s.cache.set(z, res);
  return res;
}

// Douglas-Peucker on a closed integer path (anchored at the vertex farthest from vertex 0). Removes the
// collinear mesh vertices; without it, rounding noise on them makes the offset's inner joins zig-zag.
function simplifyClosed(path, tol) {
  const n = path.length;
  if (n < 4) return path;
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = (path[i].X - path[0].X) ** 2 + (path[i].Y - path[0].Y) ** 2; if (d > fd) { fd = d; far = i; } }
  const keep = new Uint8Array(n); keep[0] = keep[far] = 1;
  const stack = [[0, far], [far, n]]; // second chain wraps to vertex 0
  while (stack.length) {
    const [a, b] = stack.pop();
    const A = path[a], B = path[b % n], dx = B.X - A.X, dy = B.Y - A.Y, L = Math.hypot(dx, dy);
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const P = path[i], d = L > 0 ? Math.abs((P.X - A.X) * dy - (P.Y - A.Y) * dx) / L : Math.hypot(P.X - A.X, P.Y - A.Y);
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return path.filter((_, i) => keep[i]);
}

// Round-join offset by d mm (negative = inset). The offset arc is approximated by chords inside the
// true arc, so the radius is grown by arcTol (plus 0.002 mm for integer rounding / vertex removal) to keep
// the tool from ever moving into the part: the path is never closer than d, and at most arcTol + 0.002 farther.
export function offsetRegion(paths, d, arcTol = 0.005) {
  paths = paths.map(p => simplifyClosed(p, 0.0005 * SCALE)).filter(p => p.length >= 3);
  if (!paths.length) return [];
  const tol = Math.max(1e-4, arcTol);
  const bias = tol + 0.002, delta = (d >= 0 ? d + bias : d - bias) * SCALE;
  const co = new ClipperLib.ClipperOffset(2, Math.max(1, tol * SCALE));
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths();
  co.Execute(out, delta);
  return out;
}

// Closed loops in mm: [{ pts: [[x,y],...], hole, area }]. hole = clockwise (a hole of the region).
export function toLoops(paths) {
  return paths.filter(p => p.length >= 3).map(p => {
    const area = areaOf(p) / (SCALE * SCALE);
    return { pts: p.map(pt => [pt.X / SCALE, pt.Y / SCALE]), hole: area < 0, area };
  });
}

// Keep only the outer boundaries (fill the holes).
export const outersOnly = paths => paths.filter(p => areaOf(p) > 0);

// ---------------------------------------------------------------- region helpers for the adaptive clearing
// (plain Clipper wrappers: integer paths in, integer paths out; polylines are arrays of {X,Y})
const CT = { union: ClipperLib.ClipType.ctUnion, diff: ClipperLib.ClipType.ctDifference, inter: ClipperLib.ClipType.ctIntersection };
export function boolOp(op, subj, clip) {
  const c = new ClipperLib.Clipper(), out = new ClipperLib.Paths();
  c.AddPaths(subj, ClipperLib.PolyType.ptSubject, true);
  if (clip && clip.length) c.AddPaths(clip, ClipperLib.PolyType.ptClip, true);
  c.Execute(CT[op], out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return out;
}
export const rectPath = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) }));
export function diskPath(cx, cy, r, arcTol = 0.005) {
  const n = Math.max(16, Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - Math.min(arcTol, r * 0.5) / Math.max(r, 1e-6)))));
  const p = [];
  for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; p.push({ X: Math.round((cx + r * Math.cos(a)) * SCALE), Y: Math.round((cy + r * Math.sin(a)) * SCALE) }); }
  return p;
}
// plain round-join offset by d mm (no safety bias, no simplification)
export function offsetRaw(paths, d, arcTol = 0.005) {
  if (!paths.length) return [];
  if (Math.abs(d) < 1e-9) return paths;
  const co = new ClipperLib.ClipperOffset(2, Math.max(1, arcTol * SCALE)), out = new ClipperLib.Paths();
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  co.Execute(out, d * SCALE);
  // repeated offsets multiply near-collinear vertices; thinning them (0.002 mm) keeps later offsets fast
  return out.map(p => simplifyClosed(p, 0.002 * SCALE)).filter(p => p.length >= 3);
}
export const areaMM2 = paths => paths.reduce((s, p) => s + areaOf(p), 0) / (SCALE * SCALE);
// connected pieces of a region: [{ paths: [outer, ...holes], area }]
export function splitRegion(paths) {
  const c = new ClipperLib.Clipper(), tree = new ClipperLib.PolyTree(), out = [];
  c.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
  c.Execute(ClipperLib.ClipType.ctUnion, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  const visit = node => {
    const ps = [node.Contour(), ...node.Childs().map(h => h.Contour())];
    out.push({ paths: ps, area: areaMM2(ps) });
    for (const h of node.Childs()) for (const o of h.Childs()) visit(o);
  };
  for (const n of tree.Childs()) visit(n);
  return out;
}
// Parts of the polylines (open paths) that lie inside the region. Returns arrays of {X,Y}.
export function clipOpen(polys, region) {
  if (!polys.length || !region.length) return [];
  const c = new ClipperLib.Clipper(), tree = new ClipperLib.PolyTree();
  c.AddPaths(polys, ClipperLib.PolyType.ptSubject, false);
  c.AddPaths(region, ClipperLib.PolyType.ptClip, true);
  c.Execute(ClipperLib.ClipType.ctIntersection, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return ClipperLib.Clipper.OpenPathsFromPolyTree(tree);
}
// Is the point (mm) inside the region (even-odd over all its paths)?
export function inRegion(paths, x, y) {
  const pt = { X: Math.round(x * SCALE), Y: Math.round(y * SCALE) };
  let n = 0;
  for (const p of paths) if (ClipperLib.Clipper.PointInPolygon(pt, p) !== 0) n++;
  return (n & 1) === 1;
}
export const toMM = p => p.map(pt => [pt.X / SCALE, pt.Y / SCALE]);
// drop vertices closer than d mm to their neighbours / to the line through them (Clipper clean); removes the micro-edges
// that offsetting leaves, which otherwise slow every later boolean / offset a lot
export const cleanPaths = (paths, d = 0.002) => ClipperLib.Clipper.CleanPolygons(paths, d * SCALE).filter(p => p.length >= 3);
// drop polygons (islands or holes) smaller than minA mm²: rounding slivers where two regions meet along a shared edge
export const dropSmall = (paths, minA = 0.01) => paths.filter(p => Math.abs(areaOf(p)) / (SCALE * SCALE) >= minA);
