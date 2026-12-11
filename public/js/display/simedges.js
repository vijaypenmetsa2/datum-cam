// Crisp CAD-style edges for the material-removal heightfield (StockSim).
//
// extractSimEdges(heights, nx, ny, x0, y0, dx, dy, opts) -> Float32Array, 6 floats per segment (x1 y1 z1 x2 y2 z2),
// ready for createCadEdges({ edges }).
//
// Method: a "wall" is a grid edge (two neighbouring nodes) whose height step exceeds a threshold (near-vertical
// face; gentle 3D-contour slopes stay below it). Inside every 2x2 cell the wall crossings on its four edges are
// joined (marching squares on the "wall crossing" pattern, saddles split around the high corners). Each crossing
// sits halfway between the two nodes. When the per-node sub-cell offsets of the sim (opts.offX / opts.offY, the
// StockSim dx/dy arrays) are given, node positions are the DISPLACED mesh vertices: both sides of a cutter wall
// lie exactly on the cutter circle, so round walls come out as true polygons of the circle, not grid stair-steps.
// Per segment the rim is drawn at the high nodes' heights and (opts.feet) the foot at the low nodes' heights.
// Heights at or below zmin are through-cuts and clamp to zmin (the wall runs down to the bottom).
// Also emitted: the stock's outer top boundary (stepping down vertically where the border is cut), the bottom
// outline and the four vertical corner edges (opts.boundary / opts.bottom).
//
// opts: { zmin, threshold, feet=true, boundary=true, bottom=true, offX, offY, maxSegments=250000 }

export function extractSimEdges(h, nx, ny, x0, y0, dx, dy, opts = {}) {
  let zmin = opts.zmin;
  if (zmin === undefined) { zmin = Infinity; for (let k = 0; k < h.length; k++) if (h[k] < zmin) zmin = h[k]; }
  const res = Math.min(dx, dy);
  const thr = opts.threshold ?? Math.max(0.25, 1.8 * res);
  const feet = opts.feet !== false, boundary = opts.boundary !== false, bottom = opts.bottom !== false;
  const ox = opts.offX || null, oy = opts.offY || null;
  const maxSeg = opts.maxSegments ?? 250000;

  let out = new Float32Array(6 * 4096), n = 0;
  const push = (x1, y1, z1, x2, y2, z2) => {
    if (n + 6 > out.length) { if (out.length >= 6 * maxSeg) return; const o = new Float32Array(out.length * 2); o.set(out); out = o; }
    out[n++] = x1; out[n++] = y1; out[n++] = z1; out[n++] = x2; out[n++] = y2; out[n++] = z2;
  };
  const H = k => (h[k] < zmin ? zmin : h[k]);

  // ---- interior walls: crossings (one per wall grid edge) joined per cell, then chained and lightly smoothed
  const cidx = new Int32Array(2 * nx * ny).fill(-1); // grid edge -> crossing
  const CX = [], CY = [], CZH = [], CZL = [], N0 = [], N1 = [];
  const cross = (key, ia, ja, ib, jb) => {
    let c = cidx[key];
    if (c >= 0) return c;
    const ka = ja * nx + ia, kb = jb * nx + ib;
    let xa = x0 + ia * dx, ya = y0 + ja * dy, xb = x0 + ib * dx, yb = y0 + jb * dy;
    if (ox) { xa += ox[ka]; ya += oy[ka]; xb += ox[kb]; yb += oy[kb]; }
    const ha = H(ka), hb = H(kb);
    // the cutter circle passes through the displaced node(s): prefer a displaced node over an untouched one
    const da = ox && (ox[ka] !== 0 || oy[ka] !== 0), db = ox && (ox[kb] !== 0 || oy[kb] !== 0);
    let x, y;
    if (da && !db) { x = xa; y = ya; } else if (db && !da) { x = xb; y = yb; } else { x = 0.5 * (xa + xb); y = 0.5 * (ya + yb); }
    c = CX.length; cidx[key] = c;
    CX.push(x); CY.push(y); CZH.push(ha >= hb ? ha : hb); CZL.push(ha >= hb ? hb : ha); N0.push(-1); N1.push(-1);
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
    const smoothIters = opts.smooth ?? 6;
    const emitChain = closed => {
      const m = chain.length;
      if (m < 2) return;
      let X = new Float64Array(m), Y = new Float64Array(m);
      for (let t = 0; t < m; t++) { X[t] = CX[chain[t]]; Y[t] = CY[chain[t]]; }
      if (m > 3) { // Taubin smoothing (no shrinkage); open chains keep their end points, real corners stay sharp
        const lo = closed ? 0 : 1, hi = closed ? m : m - 1;
        const pin = new Uint8Array(m), W = 3, at = t => (closed ? ((t % m) + m) % m : Math.max(0, Math.min(m - 1, t)));
        for (let t = lo; t < hi; t++) {
          const a = at(t - W), b = at(t + W);
          const ux = X[t] - X[a], uy = Y[t] - Y[a], vx = X[b] - X[t], vy = Y[b] - Y[t];
          const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
          if (lu > 0 && lv > 0 && (ux * vx + uy * vy) / (lu * lv) < 0.57) for (let q = -1; q <= 1; q++) pin[at(t + q)] = 1; // > ~55 deg turn over +-3 points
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
      // heights: light Laplacian along the chain, but never across a real step (terraces / ragged floor cusps stay put)
      const ZH = new Float64Array(m), ZL = new Float64Array(m);
      for (let t = 0; t < m; t++) { ZH[t] = CZH[chain[t]]; ZL[t] = CZL[chain[t]]; }
      if (m > 2) {
        const smoothZ = Z => {
          const Z2 = Z.slice();
          for (let t = closed ? 0 : 1; t < (closed ? m : m - 1); t++) {
            const a = Z[t === 0 ? m - 1 : t - 1], b = Z[t === m - 1 ? 0 : t + 1];
            let acc = 0, w = 0;
            if (Math.abs(a - Z[t]) <= thr) { acc += a - Z[t]; w++; }
            if (Math.abs(b - Z[t]) <= thr) { acc += b - Z[t]; w++; }
            if (w) Z2[t] = Z[t] + 0.5 * acc / w;
          }
          return Z2;
        };
        let a = ZH, b = ZL;
        for (let it = 0; it < 6; it++) { a = smoothZ(a); b = smoothZ(b); }
        ZH.set(a); ZL.set(b);
      }
      for (let t = 0; t < (closed ? m : m - 1); t++) {
        const u = t + 1 === m ? 0 : t + 1;
        // a jump between neighbours is a terrace step, not a rim: leave it undrawn (its own wall edges cover it)
        if (Math.abs(ZH[t] - ZH[u]) <= thr) push(X[t], Y[t], ZH[t], X[u], Y[u], ZH[u]);
        if (feet && Math.abs(ZL[t] - ZL[u]) <= thr) push(X[t], Y[t], ZL[t], X[u], Y[u], ZL[u]);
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

  // ---- outer boundary: top rim (stepping down vertically at cut-ins), merged into long runs
  if (boundary) {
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
    const step = (ia, ja, ib, jb) => {
      const ka = ja * nx + ia, kb = jb * nx + ib;
      let xa = x0 + ia * dx, ya = y0 + ja * dy, xb = x0 + ib * dx, yb = y0 + jb * dy;
      if (ox) { xa += ox[ka]; ya += oy[ka]; xb += ox[kb]; yb += oy[kb]; }
      const ha = H(ka), hb = H(kb);
      if (Math.abs(ha - hb) > thr) {
        const xm = 0.5 * (xa + xb), ym = 0.5 * (ya + yb);
        add(xa, ya, ha, xm, ym, ha); add(xm, ym, ha, xm, ym, hb); add(xm, ym, hb, xb, yb, hb);
      } else add(xa, ya, ha, xb, yb, hb);
    };
    for (let i = 0; i < nx - 1; i++) step(i, 0, i + 1, 0); flush();
    for (let j = 0; j < ny - 1; j++) step(nx - 1, j, nx - 1, j + 1); flush();
    for (let i = nx - 1; i > 0; i--) step(i, ny - 1, i - 1, ny - 1); flush();
    for (let j = ny - 1; j > 0; j--) step(0, j, 0, j - 1); flush();
  }

  // ---- bottom outline and vertical corner edges
  if (bottom) {
    const xa = x0, xb = x0 + (nx - 1) * dx, ya = y0, yb = y0 + (ny - 1) * dy, z = zmin;
    push(xa, ya, z, xb, ya, z); push(xb, ya, z, xb, yb, z); push(xb, yb, z, xa, yb, z); push(xa, yb, z, xa, ya, z);
    const corner = (x, y, k) => { const t = H(k); if (t > z + 1e-6) push(x, y, t, x, y, z); };
    corner(xa, ya, 0); corner(xb, ya, nx - 1); corner(xb, yb, nx * ny - 1); corner(xa, yb, (ny - 1) * nx);
  }
  return out.slice(0, n);
}
