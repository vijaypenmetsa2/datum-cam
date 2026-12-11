// Crisp CAD-style edges for the material-removal heightfield (StockSim).
//
// extractSimEdges(heights, nx, ny, x0, y0, dx, dy, opts) -> Float32Array, 6 floats per segment (x1 y1 z1 x2 y2 z2),
// ready for createCadEdges({ edges }).
//
// Rule: a line is better missing than noisy. Only clean, real features are drawn:
//  * Wall rims. A wall is a grid edge whose height step exceeds `threshold`; crossings (one per wall grid edge) are
//    joined per 2x2 cell (marching squares), chained and lightly smoothed (Taubin, corners pinned). With the sim's
//    per-node offsets (opts.offX / offY) node positions are the displaced mesh vertices, so round walls lie exactly on
//    the cutter circle. Only the TOP rim is drawn (no feet). A crossing counts only if the wall is tall: the step
//    across the whole wall (profile over ~0.4 mm each side; a rim with higher ground within that reach is a terrace and is skipped) is >= max(0.8 mm, 3 cells). Chains are cut where the wall
//    is short, where the rim height is jagged (windowed std-dev) or where the direction reverses, and the remaining
//    runs are dropped if shorter than 3 mm or 6 segments.
//  * Outer boundary: the top edge of the side faces where material exists (stepping vertically at cut-ins), the
//    bottom edge of the side faces where material exists, and vertical corner edges where the corner is still full height.
// Heights at or below zmin are through-cuts (clamped to zmin, no material).
//
// opts: { zmin, zmax, threshold, minWall, minLength=3, minSegments=6, maxStd=0.15, offX, offY, boundary=true,
//         bottom=true, maxSegments=250000, smooth=6 }

export function extractSimEdges(h, nx, ny, x0, y0, dx, dy, opts = {}) {
  let zmin = opts.zmin, zmax = opts.zmax;
  if (zmin === undefined || zmax === undefined) {
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < h.length; k++) { if (h[k] < lo) lo = h[k]; if (h[k] > hi) hi = h[k]; }
    if (zmin === undefined) zmin = lo;
    if (zmax === undefined) zmax = hi;
  }
  const res = Math.min(dx, dy);
  const thr = opts.threshold ?? Math.max(0.25, 1.8 * res);
  const minWall = opts.minWall ?? Math.max(0.8, 3 * res);
  const minLen = opts.minLength ?? 3, minSegs = opts.minSegments ?? 6, maxStd = opts.maxStd ?? 0.15;
  const boundary = opts.boundary !== false, bottom = opts.bottom !== false;
  const ox = opts.offX || null, oy = opts.offY || null;
  const maxSeg = opts.maxSegments ?? 250000;
  const smoothIters = opts.smooth ?? 6;
  const reach = Math.max(3, Math.ceil(0.4 / res)); // nodes sampled each side of a wall to judge its whole height

  let out = new Float32Array(6 * 4096), n = 0;
  const push = (x1, y1, z1, x2, y2, z2) => {
    if (n + 6 > out.length) { if (out.length >= 6 * maxSeg) return; const o = new Float32Array(out.length * 2); o.set(out); out = o; }
    out[n++] = x1; out[n++] = y1; out[n++] = z1; out[n++] = x2; out[n++] = y2; out[n++] = z2;
  };
  const H = k => (h[k] < zmin ? zmin : h[k]);
  const solid = k => h[k] > zmin + 1e-3;

  // ---- interior wall rims
  const cidx = new Int32Array(2 * nx * ny).fill(-1); // grid edge -> crossing
  const CX = [], CY = [], CZH = [], CWH = [], N0 = [], N1 = [];
  const cross = (key, ia, ja, ib, jb) => {
    let c = cidx[key];
    if (c >= 0) return c;
    const ka = ja * nx + ia, kb = jb * nx + ib;
    let xa = x0 + ia * dx, ya = y0 + ja * dy, xb = x0 + ib * dx, yb = y0 + jb * dy;
    if (ox) { xa += ox[ka]; ya += oy[ka]; xb += ox[kb]; yb += oy[kb]; }
    const ha = H(ka), hb = H(kb);
    // whole-wall height: profile of 3 nodes on each side along the edge direction
    const hiI = ha >= hb ? ia : ib, hiJ = ha >= hb ? ja : jb, loI = ha >= hb ? ib : ia, loJ = ha >= hb ? jb : ja;
    const sI = loI - hiI, sJ = loJ - hiJ;
    let top = -Infinity, low = Infinity;
    for (let q = 0; q < reach; q++) {
      const ai = hiI - q * sI, aj = hiJ - q * sJ, bi = loI + q * sI, bj = loJ + q * sJ;
      if (ai >= 0 && ai < nx && aj >= 0 && aj < ny) { const v = H(aj * nx + ai); if (v > top) top = v; }
      if (bi >= 0 && bi < nx && bj >= 0 && bj < ny) { const v = H(bj * nx + bi); if (v < low) low = v; }
    }
    const da = ox && (ox[ka] !== 0 || oy[ka] !== 0), db = ox && (ox[kb] !== 0 || oy[kb] !== 0);
    let x, y;
    if (da && !db) { x = xa; y = ya; } else if (db && !da) { x = xb; y = yb; } else { x = 0.5 * (xa + xb); y = 0.5 * (ya + yb); }
    const zh = ha >= hb ? ha : hb;
    // a rim below higher ground within reach is a terrace, not a rim: wall height 0
    c = CX.length; cidx[key] = c;
    CX.push(x); CY.push(y); CZH.push(ha >= hb ? ha : hb); CWH.push(top - zh > 0.3 ? 0 : zh - low); N0.push(-1); N1.push(-1);
    return c;
  };
  const link = (p, q) => { if (N0[p] < 0) N0[p] = q; else N1[p] = q; if (N0[q] < 0) N0[q] = p; else N1[q] = p; };
  const E = [0, 0, 0, 0];
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const ka = j * nx + i, kd = ka + nx;
      const a = H(ka), b = H(ka + 1), c = H(kd + 1), d = H(kd);
      const f0 = Math.abs(a - b) > thr, f1 = Math.abs(b - c) > thr, f2 = Math.abs(c - d) > thr, f3 = Math.abs(d - a) > thr;
      const cnt = (f0 ? 1 : 0) + (f1 ? 1 : 0) + (f2 ? 1 : 0) + (f3 ? 1 : 0);
      if (cnt < 2 || cnt === 3) continue;
      // edge keys: 2*node + 0 for the +x edge of a node, 2*node + 1 for its +y edge
      if (f0) E[0] = cross(2 * ka, i, j, i + 1, j);
      if (f1) E[1] = cross(2 * (ka + 1) + 1, i + 1, j, i + 1, j + 1);
      if (f2) E[2] = cross(2 * kd, i, j + 1, i + 1, j + 1);
      if (f3) E[3] = cross(2 * ka + 1, i, j, i, j + 1);
      if (cnt === 2) link(E[f0 ? 0 : f1 ? 1 : 2], E[f3 ? 3 : f2 ? 2 : 1]); // lowest / highest flagged edge
      else if (a > b) { link(E[3], E[0]); link(E[1], E[2]); } // saddle: isolate the high corners a and c
      else { link(E[0], E[1]); link(E[2], E[3]); }           // saddle: isolate the high corners b and d
    }
  }
  {
    const nc = CX.length, seen = new Uint8Array(nc), chain = [];
    const emitChain = closed => {
      const m = chain.length;
      if (m < 2) return;
      let X = new Float64Array(m), Y = new Float64Array(m);
      for (let t = 0; t < m; t++) { X[t] = CX[chain[t]]; Y[t] = CY[chain[t]]; }
      const at = t => (closed ? ((t % m) + m) % m : Math.max(0, Math.min(m - 1, t)));
      if (m > 3) { // Taubin smoothing (no shrinkage); open chains keep their end points, real corners stay sharp
        const lo = closed ? 0 : 1, hi = closed ? m : m - 1, W = 3;
        const pin = new Uint8Array(m);
        for (let t = lo; t < hi; t++) {
          const a = at(t - W), b = at(t + W);
          const ux = X[t] - X[a], uy = Y[t] - Y[a], vx = X[b] - X[t], vy = Y[b] - Y[t];
          const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
          if (lu > 0 && lv > 0 && (ux * vx + uy * vy) / (lu * lv) < 0.57) for (let q = -1; q <= 1; q++) pin[at(t + q)] = 1;
        }
        const X2 = new Float64Array(m), Y2 = new Float64Array(m);
        for (let it = 0; it < 2 * smoothIters; it++) {
          const lam = it & 1 ? -0.53 : 0.5;
          for (let t = lo; t < hi; t++) {
            if (pin[t]) { X2[t] = X[t]; Y2[t] = Y[t]; continue; }
            const tp = t === 0 ? m - 1 : t - 1, tn = t === m - 1 ? 0 : t + 1;
            X2[t] = X[t] + lam * (0.5 * (X[tp] + X[tn]) - X[t]); Y2[t] = Y[t] + lam * (0.5 * (Y[tp] + Y[tn]) - Y[t]);
          }
          if (!closed) { X2[0] = X[0]; Y2[0] = Y[0]; X2[m - 1] = X[m - 1]; Y2[m - 1] = Y[m - 1]; }
          X = X2.slice(); Y = Y2.slice();
        }
      }
      const Z = new Float64Array(m);
      for (let t = 0; t < m; t++) Z[t] = CZH[chain[t]];
      // per-vertex "good" flag: tall wall, calm rim height, no direction reversal
      const good = new Uint8Array(m).fill(1);
      for (let t = 0; t < m; t++) if (CWH[chain[t]] < minWall) good[t] = 0;
      const win = 3; // window +-3 points
      for (let t = 0; t < m; t++) {
        let s = 0, s2 = 0, c = 0;
        for (let q = -win; q <= win; q++) {
          const u = closed ? at(t + q) : t + q;
          if (u < 0 || u >= m) continue;
          s += Z[u]; s2 += Z[u] * Z[u]; c++;
        }
        const mean = s / c, v = s2 / c - mean * mean;
        if (v > maxStd * maxStd) good[t] = 0;
      }
      { // zig-zag: the turn direction keeps alternating (left/right/left) within a short window
        const turn = new Float64Array(m);
        for (let t = 0; t < m; t++) {
          if (!closed && (t === 0 || t === m - 1)) continue;
          const a = at(t - 1), b = at(t + 1);
          const ux = X[t] - X[a], uy = Y[t] - Y[a], vx = X[b] - X[t], vy = Y[b] - Y[t];
          turn[t] = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        }
        for (let t = 0; t < m; t++) {
          let flips = 0, last = 0;
          for (let q = -5; q <= 5; q++) {
            const u = closed ? at(t + q) : t + q;
            if (u < 0 || u >= m) continue;
            const sg = turn[u] > 0.2 ? 1 : turn[u] < -0.2 ? -1 : 0; // ~11 degrees
            if (sg !== 0) { if (last !== 0 && sg !== last) flips++; last = sg; }
          }
          if (flips >= 1) good[t] = 0;
        }
      }
      for (let t = 0; t < m; t++) { // direction reversal (hairpin) at t
        if (!closed && (t === 0 || t === m - 1)) continue;
        const a = at(t - 1), b = at(t + 1);
        const ux = X[t] - X[a], uy = Y[t] - Y[a], vx = X[b] - X[t], vy = Y[b] - Y[t];
        const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
        if (lu > 1e-9 && lv > 1e-9 && (ux * vx + uy * vy) / (lu * lv) < -0.5) for (let q = -2; q <= 2; q++) good[at(t + q)] = 0;
      }
      // split into runs of good vertices; draw runs that are long enough
      const total = closed ? m : m - 1;
      let runStart = -1, runLen = 0, runSegs = 0;
      const runs = [];
      const flushRun = () => { if (runStart >= 0 && runSegs >= minSegs && runLen >= minLen) runs.push([runStart, runSegs]); runStart = -1; runLen = 0; runSegs = 0; };
      let begin = 0;
      if (closed) { // start at a bad vertex so runs do not wrap
        let b0 = -1; for (let t = 0; t < m; t++) if (!good[t]) { b0 = t; break; }
        if (b0 < 0) { // whole loop is good
          let L = 0; for (let t = 0; t < m; t++) { const u = (t + 1) % m; L += Math.hypot(X[u] - X[t], Y[u] - Y[t]); }
          let jump = false; for (let t = 0; t < m; t++) if (Math.abs(Z[t] - Z[(t + 1) % m]) > thr) jump = true;
          if (!jump && m >= minSegs && L >= minLen) runs.push([0, m]);
          begin = -1;
        } else begin = b0;
      }
      if (begin >= 0) {
        for (let q = 0; q < total; q++) {
          const t = closed ? (begin + q) % m : q, u = closed ? (t + 1) % m : t + 1;
          if (good[t] && good[u] && Math.abs(Z[t] - Z[u]) <= thr) {
            if (runStart < 0) runStart = t;
            runLen += Math.hypot(X[u] - X[t], Y[u] - Y[t]); runSegs++;
          } else flushRun();
        }
        flushRun();
      }
      for (const [s, cntSeg] of runs) {
        for (let q = 0; q < cntSeg; q++) {
          const t = (s + q) % m, u = (t + 1) % m;
          push(X[t], Y[t], Z[t], X[u], Y[u], Z[u]);
        }
      }
    };
    const walk = (start) => {
      chain.length = 0;
      let prev = -1, cur = start;
      while (cur >= 0 && !seen[cur]) {
        seen[cur] = 1; chain.push(cur);
        const nx0 = N0[cur], nx1 = N1[cur];
        const nxt = nx0 >= 0 && nx0 !== prev && !seen[nx0] ? nx0 : nx1 >= 0 && nx1 !== prev && !seen[nx1] ? nx1 : -1;
        prev = cur; cur = nxt;
      }
    };
    for (let c = 0; c < nc; c++) if (!seen[c] && (N1[c] < 0)) { walk(c); emitChain(false); }  // open chains from their ends
    for (let c = 0; c < nc; c++) if (!seen[c]) { walk(c); emitChain(true); }                  // closed loops
  }

  // ---- outer boundary, only where material exists
  if (boundary || bottom) {
    let px1 = 0, py1 = 0, pz1 = 0, px2 = 0, py2 = 0, pz2 = 0, has = false;
    const flush = () => { if (has) push(px1, py1, pz1, px2, py2, pz2); has = false; };
    const add = (x1, y1, z1, x2, y2, z2) => {
      if (x1 === x2 && y1 === y2 && z1 === z2) return;
      if (has && Math.abs(px2 - x1) < 1e-7 && Math.abs(py2 - y1) < 1e-7 && Math.abs(pz2 - z1) < 1e-7) {
        const ax = px2 - px1, ay = py2 - py1, az = pz2 - pz1, bx = x2 - x1, by = y2 - y1, bz = z2 - z1;
        const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
        if (cx * cx + cy * cy + cz * cz < 1e-10 * (ax * ax + ay * ay + az * az) * (bx * bx + by * by + bz * bz)) { px2 = x2; py2 = y2; pz2 = z2; return; }
      }
      flush(); px1 = x1; py1 = y1; pz1 = z1; px2 = x2; py2 = y2; pz2 = z2; has = true;
    };
    let mode = 0; // 0: top edges, 1: bottom edges (separate passes so each merges into long runs)
    // border node is "jagged" when the border height alternates up/down within +-3 nodes: no line there
    const jag = new Uint8Array(nx * ny);
    const markSide = (cells) => {
      const L = cells.length, dh = new Float64Array(L);
      for (let q = 0; q < L - 1; q++) dh[q] = H(cells[q + 1]) - H(cells[q]);
      for (let q = 0; q < L; q++) {
        let last = 0, flips = 0;
        for (let r = Math.max(0, q - 3); r <= Math.min(L - 2, q + 2); r++) {
          const sg = dh[r] > 0.08 ? 1 : dh[r] < -0.08 ? -1 : 0;
          if (sg) { if (last && sg !== last) flips++; last = sg; }
        }
        if (flips >= 2) jag[cells[q]] = 1;
      }
    };
    { const a = [], b = [], c = [], d = [];
      for (let i = 0; i < nx; i++) { a.push(i); c.push((ny - 1) * nx + i); }
      for (let j = 0; j < ny; j++) { b.push(j * nx + nx - 1); d.push(j * nx); }
      markSide(a); markSide(b); markSide(c); markSide(d); }
    const step = (ia, ja, ib, jb) => {
      const ka = ja * nx + ia, kb = jb * nx + ib;
      let xa = x0 + ia * dx, ya = y0 + ja * dy, xb = x0 + ib * dx, yb = y0 + jb * dy;
      if (ox) { xa += ox[ka]; ya += oy[ka]; xb += ox[kb]; yb += oy[kb]; }
      const sa = solid(ka), sb = solid(kb), ha = H(ka), hb = H(kb);
      const xm = 0.5 * (xa + xb), ym = 0.5 * (ya + yb);
      if (!sa && !sb) return;
      if (mode === 1) { if (sa && sb) add(xa, ya, zmin, xb, yb, zmin); return; }
      if (mode === 0 && (jag[ka] || jag[kb])) return;
      if (sa && sb) {
        if (Math.abs(ha - hb) >= minWall) { add(xa, ya, ha, xm, ym, ha); add(xm, ym, ha, xm, ym, hb); add(xm, ym, hb, xb, yb, hb); }
        else add(xa, ya, ha, xb, yb, hb);
      } else if (sa) { add(xa, ya, ha, xm, ym, ha); add(xm, ym, ha, xm, ym, zmin); } // edge of a through-cut notch
      else { add(xm, ym, zmin, xm, ym, hb); add(xm, ym, hb, xb, yb, hb); }
    };
    for (mode = 0; mode < 2; mode++) {
      if ((mode === 0 && !boundary) || (mode === 1 && !bottom)) continue;
      for (let i = 0; i < nx - 1; i++) step(i, 0, i + 1, 0); flush();
      for (let j = 0; j < ny - 1; j++) step(nx - 1, j, nx - 1, j + 1); flush();
      for (let i = nx - 1; i > 0; i--) step(i, ny - 1, i - 1, ny - 1); flush();
      for (let j = ny - 1; j > 0; j--) step(0, j, 0, j - 1); flush();
    }
    if (bottom) { // vertical corner edges where the corner is still (nearly) full height
      const xa = x0, xb = x0 + (nx - 1) * dx, ya = y0, yb = y0 + (ny - 1) * dy;
      const corner = (x, y, k) => { if (solid(k) && H(k) >= zmax - minWall) push(x, y, H(k), x, y, zmin); };
      corner(xa, ya, 0); corner(xb, ya, nx - 1); corner(xb, yb, nx * ny - 1); corner(xa, yb, (ny - 1) * nx);
    }
  }
  return out.slice(0, n);
}
