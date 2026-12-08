// Grid-based geometry kernel for 3-axis CAM.
// A Grid is { nx, ny, x0, y0, res, data: Float32Array } sampled at nodes (x0 + i*res, y0 + j*res).

export const NEG = -1e9;
const FAR = 1e12;   // "no feature" squared distance (kept small enough for float64 precision)
const EINF = 1e30;  // envelope sentinel

export function makeGrid(bounds, res, fill = NEG) {
  const nx = Math.max(2, Math.ceil((bounds.xmax - bounds.xmin) / res) + 1);
  const ny = Math.max(2, Math.ceil((bounds.ymax - bounds.ymin) / res) + 1);
  const data = new Float32Array(nx * ny).fill(fill);
  return { nx, ny, x0: bounds.xmin, y0: bounds.ymin, res, data };
}

export function cloneGrid(g, data) {
  return { nx: g.nx, ny: g.ny, x0: g.x0, y0: g.y0, res: g.res, data: data || new Float32Array(g.data) };
}

// Top-down z-buffer of a triangle soup (9 floats per triangle). Triangle edges are also
// sampled so thin vertical walls are never lost between grid nodes (gouge protection).
export function buildHeightmap(tris, bounds, res) {
  const g = makeGrid(bounds, res);
  const { nx, ny, x0, y0, data } = g;
  const n = tris.length / 9;
  const inv = 1 / res;
  for (let t = 0; t < n; t++) {
    const o = t * 9;
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    const bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
    const cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
    // edges
    edge(ax, ay, az, bx, by, bz); edge(bx, by, bz, cx, cy, cz); edge(cx, cy, cz, ax, ay, az);
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-12) continue;
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) * inv));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) * inv));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - y0) * inv));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - y0) * inv));
    const id = 1 / den;
    for (let j = j0; j <= j1; j++) {
      const y = y0 + j * res;
      for (let i = i0; i <= i1; i++) {
        const x = x0 + i * res;
        const w1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) * id;
        const w2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) * id;
        const w3 = 1 - w1 - w2;
        if (w1 < -1e-7 || w2 < -1e-7 || w3 < -1e-7) continue;
        const z = w1 * az + w2 * bz + w3 * cz;
        const k = j * nx + i;
        if (z > data[k]) data[k] = z;
      }
    }
  }
  function edge(ax, ay, az, bx, by, bz) {
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len * inv * 2));
    for (let s = 0; s <= steps; s++) {
      const u = s / steps;
      const i = Math.round((ax + (bx - ax) * u - x0) * inv);
      const j = Math.round((ay + (by - ay) * u - y0) * inv);
      if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
      const z = az + (bz - az) * u;
      const k = j * nx + i;
      if (z > data[k]) data[k] = z;
    }
  }
  return g;
}

// Height of the tool's cutting surface above its tip at radial distance rho.
export function toolProfile(tool) {
  const R = tool.diameter / 2;
  switch (tool.type) {
    case 'ball': return rho => R - Math.sqrt(Math.max(0, R * R - rho * rho));
    case 'bull': {
      const rc = Math.min(tool.cornerRadius || 0, R), flat = R - rc;
      return rho => rho <= flat ? 0 : rc - Math.sqrt(Math.max(0, rc * rc - (rho - flat) * (rho - flat)));
    }
    case 'chamfer': case 'vbit': case 'spot': {
      const half = ((tool.angle || 90) / 2) * Math.PI / 180;
      const tip = (tool.tipDiameter || 0) / 2;
      return rho => rho <= tip ? 0 : (rho - tip) / Math.tan(half);
    }
    case 'drill': {
      const half = ((tool.angle || 118) / 2) * Math.PI / 180;
      return rho => rho / Math.tan(half);
    }
    default: return () => 0; // flat, thread, face mill, slot
  }
}

// Tool-compensated (cutter-location) surface: the lowest tip Z at each XY that does not
// gouge the heightmap. `leave` = radial stock to leave (tool treated as bigger).
// `pad` widens the footprint by the grid's positional uncertainty so walls that fall between
// grid nodes can never be gouged (costs at most ~0.7 x resolution of extra radial stock).
export function clMap(h, tool, leave = 0, pad = h.res * 0.71) {
  const { nx, ny, res, data } = h;
  leave = Math.max(0, leave) + pad;
  const R = tool.diameter / 2 + leave;
  const n = Math.ceil(R / res);
  const prof = toolProfile(tool);
  const out = new Float32Array(nx * ny).fill(NEG);
  const isFlat = !['ball', 'bull', 'chamfer', 'vbit', 'spot', 'drill'].includes(tool.type);
  if (isFlat) {
    for (let dj = 0; dj <= n; dj++) {
      const dy = dj * res;
      if (dy > R + 1e-9) break;
      const w = Math.floor(Math.sqrt(Math.max(0, R * R - dy * dy)) / res + 1e-9);
      const s = rowSlidingMax(data, nx, ny, w);
      for (let j = 0; j < ny; j++) {
        for (const jj of dj === 0 ? [j] : [j + dj, j - dj]) {
          if (jj < 0 || jj >= ny) continue;
          const ro = j * nx, rs = jj * nx;
          for (let i = 0; i < nx; i++) if (s[rs + i] > out[ro + i]) out[ro + i] = s[rs + i];
        }
      }
    }
    return cloneGrid(h, out);
  }
  // general tool: explicit footprint
  const rows = [];
  for (let dj = -n; dj <= n; dj++) {
    const dy = dj * res;
    if (Math.abs(dy) > R) continue;
    const w = Math.floor(Math.sqrt(Math.max(0, R * R - dy * dy)) / res + 1e-9);
    const dz = new Float32Array(2 * w + 1);
    for (let di = -w; di <= w; di++) {
      const rho = Math.hypot(di * res, dy);
      dz[di + w] = prof(Math.max(0, rho - leave));
    }
    rows.push({ dj, w, dz });
  }
  for (let j = 0; j < ny; j++) {
    const ro = j * nx;
    for (const { dj, w, dz } of rows) {
      const jj = j + dj;
      if (jj < 0 || jj >= ny) continue;
      const rs = jj * nx;
      for (let i = 0; i < nx; i++) {
        const a = Math.max(-w, -i), b = Math.min(w, nx - 1 - i);
        let m = out[ro + i];
        for (let di = a; di <= b; di++) {
          const v = data[rs + i + di];
          if (v <= NEG) continue;
          const z = v - dz[di + w];
          if (z > m) m = z;
        }
        out[ro + i] = m;
      }
    }
  }
  return cloneGrid(h, out);
}

function rowSlidingMax(data, nx, ny, w) {
  const out = new Float32Array(nx * ny);
  const dq = new Int32Array(nx);
  for (let j = 0; j < ny; j++) {
    const ro = j * nx;
    let head = 0, tail = 0, next = 0;
    for (let i = 0; i < nx; i++) {
      const hi = Math.min(nx - 1, i + w);
      while (next <= hi) {
        const v = data[ro + next];
        while (tail > head && data[ro + dq[tail - 1]] <= v) tail--;
        dq[tail++] = next++;
      }
      while (dq[head] < i - w) head++;
      out[ro + i] = data[ro + dq[head]];
    }
  }
  return out;
}

// Exact Euclidean distance (in mm) from every node to the nearest node where mask[k] is truthy.
export function distanceTo(mask, nx, ny, res) {
  const f = new Float64Array(Math.max(nx, ny));
  const d = new Float64Array(Math.max(nx, ny));
  const v = new Int32Array(Math.max(nx, ny));
  const z = new Float64Array(Math.max(nx, ny) + 1);
  const tmp = new Float64Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) tmp[k] = mask[k] ? 0 : FAR;
  // columns
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) f[j] = tmp[j * nx + i];
    edt1d(f, ny, d, v, z);
    for (let j = 0; j < ny; j++) tmp[j * nx + i] = d[j];
  }
  // rows
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) f[i] = tmp[j * nx + i];
    edt1d(f, nx, d, v, z);
    for (let i = 0; i < nx; i++) out[j * nx + i] = Math.sqrt(d[i]) * res;
  }
  return out;
}

function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -EINF; z[1] = EINF;
  for (let q = 1; q < n; q++) {
    let p = v[k];
    let s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
    while (s <= z[k]) {
      k--;
      p = v[k];
      s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
    }
    k++;
    v[k] = q; z[k] = s; z[k + 1] = EINF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}

// Signed distance: positive inside `region`, negative outside (mm).
export function signedDistance(region, nx, ny, res) {
  const inv = new Uint8Array(nx * ny);
  for (let k = 0; k < inv.length; k++) inv[k] = region[k] ? 0 : 1;
  const din = distanceTo(inv, nx, ny, res);
  const dout = distanceTo(region, nx, ny, res);
  const out = new Float32Array(nx * ny);
  for (let k = 0; k < out.length; k++) out[k] = region[k] ? din[k] - res * 0.5 : -(dout[k] - res * 0.5);
  return out;
}

// Marching squares iso-lines. Returns [{pts:[[x,y],...], closed}]
export function contours(field, g, level) {
  const { nx, ny, x0, y0, res } = g;
  const hOff = 0, vOff = (nx - 1) * ny;
  const pt = new Map();
  const segs = [];
  const adj = new Map();
  const ep = (e, ax, ay, va, bx, by, vb) => {
    if (!pt.has(e)) {
      const t = Math.abs(vb - va) < 1e-12 ? 0.5 : Math.min(1, Math.max(0, (level - va) / (vb - va)));
      pt.set(e, [x0 + (ax + (bx - ax) * t) * res, y0 + (ay + (by - ay) * t) * res]);
    }
    return e;
  };
  const addSeg = (e1, e2) => {
    const s = segs.length; segs.push([e1, e2]);
    (adj.get(e1) || adj.set(e1, []).get(e1)).push(s);
    (adj.get(e2) || adj.set(e2, []).get(e2)).push(s);
  };
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = field[j * nx + i], b = field[j * nx + i + 1];
      const c = field[(j + 1) * nx + i + 1], d = field[(j + 1) * nx + i];
      const code = (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (d >= level ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const E = [
        () => ep(hOff + j * (nx - 1) + i, i, j, a, i + 1, j, b),
        () => ep(vOff + j * nx + i + 1, i + 1, j, b, i + 1, j + 1, c),
        () => ep(hOff + (j + 1) * (nx - 1) + i, i, j + 1, d, i + 1, j + 1, c),
        () => ep(vOff + j * nx + i, i, j, a, i, j + 1, d),
      ];
      const S = (p, q) => addSeg(E[p](), E[q]());
      const center = (a + b + c + d) / 4 >= level;
      switch (code) {
        case 1: case 14: S(3, 0); break;
        case 2: case 13: S(0, 1); break;
        case 3: case 12: S(3, 1); break;
        case 4: case 11: S(1, 2); break;
        case 6: case 9: S(0, 2); break;
        case 7: case 8: S(3, 2); break;
        case 5: if (center) { S(0, 1); S(2, 3); } else { S(3, 0); S(1, 2); } break;
        case 10: if (center) { S(3, 0); S(1, 2); } else { S(0, 1); S(2, 3); } break;
      }
    }
  }
  const used = new Uint8Array(segs.length);
  const lines = [];
  const walk = (startSeg, fromEdge) => {
    const chain = [];
    let s = startSeg, e = fromEdge;
    for (;;) {
      used[s] = 1;
      const [p, q] = segs[s];
      const nextE = p === e ? q : p;
      chain.push(nextE);
      const cand = adj.get(nextE).find(t => !used[t]);
      if (cand === undefined) break;
      s = cand; e = nextE;
    }
    return chain;
  };
  for (let s = 0; s < segs.length; s++) {
    if (used[s]) continue;
    const [p, q] = segs[s];
    const fwd = walk(s, p); // p -> q -> ...
    const closed = fwd[fwd.length - 1] === p;
    let edges;
    if (closed) edges = [p, ...fwd.slice(0, -1)];
    else {
      // extend backwards from p
      const back = [];
      let e = p;
      for (;;) {
        const cand = adj.get(e).find(t => !used[t]);
        if (cand === undefined) break;
        used[cand] = 1;
        const [a, b] = segs[cand];
        e = a === e ? b : a;
        back.push(e);
      }
      edges = [...back.reverse(), p, ...fwd];
    }
    const pts = edges.map(e => pt.get(e));
    if (pts.length >= 2) lines.push({ pts, closed });
  }
  return lines;
}

export function sample(g, x, y) {
  const fx = (x - g.x0) / g.res, fy = (y - g.y0) / g.res;
  let i = Math.floor(fx), j = Math.floor(fy);
  if (i < 0 || j < 0 || i >= g.nx - 1 || j >= g.ny - 1) {
    i = Math.min(g.nx - 1, Math.max(0, Math.round(fx)));
    j = Math.min(g.ny - 1, Math.max(0, Math.round(fy)));
    return g.data[j * g.nx + i];
  }
  const tx = fx - i, ty = fy - j, d = g.data, k = j * g.nx + i;
  const a = d[k], b = d[k + 1], c = d[k + g.nx + 1], e = d[k + g.nx];
  const hi = Math.max(a, b, c, e);
  if (a <= NEG || b <= NEG || c <= NEG || e <= NEG) return hi;
  // across steep walls bilinear interpolation would cut into the wall: be conservative
  if (hi - Math.min(a, b, c, e) > 2 * g.res) return hi;
  return (a * (1 - tx) + b * tx) * (1 - ty) + (e * (1 - tx) + c * tx) * ty;
}

export function sampleArr(arr, g, x, y) {
  return sample({ ...g, data: arr }, x, y);
}

export function maskAt(mask, g, x, y) {
  const i = Math.round((x - g.x0) / g.res), j = Math.round((y - g.y0) / g.res);
  if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return 0;
  return mask[j * g.nx + i];
}

// Connected component labelling (4-neighbour). Returns { labels:Int32Array, count }
export function label(mask, nx, ny) {
  const labels = new Int32Array(nx * ny).fill(-1);
  let count = 0;
  const stack = new Int32Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) {
    if (!mask[k] || labels[k] >= 0) continue;
    let sp = 0; stack[sp++] = k; labels[k] = count;
    while (sp) {
      const c = stack[--sp], i = c % nx, j = (c / nx) | 0;
      if (i > 0 && mask[c - 1] && labels[c - 1] < 0) { labels[c - 1] = count; stack[sp++] = c - 1; }
      if (i < nx - 1 && mask[c + 1] && labels[c + 1] < 0) { labels[c + 1] = count; stack[sp++] = c + 1; }
      if (j > 0 && mask[c - nx] && labels[c - nx] < 0) { labels[c - nx] = count; stack[sp++] = c - nx; }
      if (j < ny - 1 && mask[c + nx] && labels[c + nx] < 0) { labels[c + nx] = count; stack[sp++] = c + nx; }
    }
    count++;
  }
  return { labels, count };
}

// Surface slope (degrees from horizontal) of a grid, by central differences.
export function slopeDeg(g) {
  const { nx, ny, res, data } = g;
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, z = data[k];
    if (z <= NEG) {
      // an empty cell beside material is the foot of a vertical wall
      out[k] = (i > 0 && data[k - 1] > NEG) || (i < nx - 1 && data[k + 1] > NEG) || (j > 0 && data[k - nx] > NEG) || (j < ny - 1 && data[k + nx] > NEG) ? 90 : 0;
      continue;
    }
    // next to an empty (NEG) cell the part edge is a vertical wall (e.g. a through hole)
    if ((i > 0 && data[k - 1] <= NEG) || (i < nx - 1 && data[k + 1] <= NEG) || (j > 0 && data[k - nx] <= NEG) || (j < ny - 1 && data[k + nx] <= NEG)) { out[k] = 90; continue; }
    const zl = i > 0 ? data[k - 1] : z, zr = i < nx - 1 ? data[k + 1] : z;
    const zd = j > 0 ? data[k - nx] : z, zu = j < ny - 1 ? data[k + nx] : z;
    const gx = (zr - zl) / (2 * res), gy = (zu - zd) / (2 * res);
    out[k] = Math.atan(Math.hypot(gx, gy)) * 180 / Math.PI;
  }
  return out;
}

// Douglas-Peucker on 3D points [x,y,z]
export function simplify(pts, tol) {
  if (pts.length < 3 || tol <= 0) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const A = pts[a], B = pts[b];
    const dx = B[0] - A[0], dy = B[1] - A[1], dz = (B[2] ?? 0) - (A[2] ?? 0);
    const L2 = dx * dx + dy * dy + dz * dz;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const P = pts[i];
      let t = L2 > 0 ? ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy + ((P[2] ?? 0) - (A[2] ?? 0)) * dz) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = A[0] + dx * t - P[0], ey = A[1] + dy * t - P[1], ez = (A[2] ?? 0) + dz * t - (P[2] ?? 0);
      const d = ex * ex + ey * ey + ez * ez;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol * tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

export function polyLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], (pts[i][2] ?? 0) - (pts[i - 1][2] ?? 0));
  return L;
}

// Resample a 2D/3D polyline so no segment is longer than `step`.
export function densify(pts, step, closed = false) {
  const src = closed ? [...pts, pts[0]] : pts;
  const out = [];
  for (let i = 0; i < src.length - 1; i++) {
    const a = src[i], b = src[i + 1];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(L / step));
    for (let s = 0; s < n; s++) {
      const t = s / n;
      out.push(a.map((v, k) => v + ((b[k] ?? v) - v) * t));
    }
  }
  if (!closed) out.push(src[src.length - 1].slice());
  return out;
}

// Split a polyline into the runs that lie where keep(x,y) is true.
export function clipPolyline(pts, keep, closed = false) {
  const runs = [];
  let cur = [];
  for (const p of pts) {
    if (keep(p[0], p[1])) cur.push(p);
    else if (cur.length) { if (cur.length > 1) runs.push(cur); cur = []; }
  }
  if (cur.length > 1) runs.push(cur);
  if (closed) {
    if (runs.length === 1 && runs[0].length === pts.length) return [{ pts: runs[0], closed: true }];
    // join wrap-around run
    if (runs.length > 1 && keep(pts[0][0], pts[0][1]) && keep(pts[pts.length - 1][0], pts[pts.length - 1][1])) {
      const last = runs.pop();
      runs[0] = [...last, ...runs[0]];
    }
  }
  return runs.map(r => ({ pts: r, closed: false }));
}

// Signed area (shoelace) of a closed 2D loop.
export function area(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}
