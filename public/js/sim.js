// Material-removal simulation on a stock heightfield, rendered as a displaced plane.
import * as THREE from 'three';
import { toolProfile } from './cam/field.js';

export class StockSim {
  constructor(stock, maxCells = 2000000) {
    this.stock = stock;
    const w = stock.xmax - stock.xmin, h = stock.ymax - stock.ymin;
    this.res = Math.max(0.04, Math.sqrt(w * h / maxCells));
    this.nx = Math.max(2, Math.round(w / this.res) + 1);
    this.ny = Math.max(2, Math.round(h / this.res) + 1);
    this.rx = w / (this.nx - 1); this.ry = h / (this.ny - 1);
    this.h = new Float32Array(this.nx * this.ny).fill(stock.zmax);
    this.dx = new Float32Array(this.nx * this.ny); this.dy = new Float32Array(this.nx * this.ny); // sub-cell wall offsets (mm)
    this.deep = new Uint8Array(this.nx * this.ny); // floor cell already seen well inside a cutter: no wall offset
    this.snx = new Float32Array(this.nx * this.ny); this.sny = new Float32Array(this.nx * this.ny); // stored surface normal (x,y); nz = sqrt(1-x²-y²)
    this.owner = new Int16Array(this.nx * this.ny).fill(-1); // which timeline entry last cut each cell
    this.cur = -1;
    const geo = new THREE.PlaneGeometry(w, h, this.nx - 1, this.ny - 1);
    geo.translate((stock.xmin + stock.xmax) / 2, (stock.ymin + stock.ymax) / 2, 0);
    this.geo = geo;
    this.pos = geo.attributes.position;
    // PlaneGeometry rows go top (+y) to bottom; build index map
    this.map = new Int32Array(this.nx * this.ny);
    for (let r = 0; r < this.ny; r++) for (let c = 0; c < this.nx; c++) this.map[(this.ny - 1 - r) * this.nx + c] = r * this.nx + c;
    const colors = new Float32Array(this.pos.count * 4);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 4)); // RGBA: alpha 0 marks cut-through cells
    this.colors = geo.attributes.color;
    const normals = new Float32Array(this.pos.count * 3);
    for (let q = 2; q < normals.length; q += 3) normals[q] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    this.normals = geo.attributes.normal;
    // bounding sphere of the stock box, computed once (heights never leave the box)
    geo.boundingSphere = new THREE.Box3(new THREE.Vector3(stock.xmin, stock.ymin, stock.zmin), new THREE.Vector3(stock.xmax, stock.ymax, stock.zmax)).getBoundingSphere(new THREE.Sphere());
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, alphaTest: 0.01, flatShading: false, metalness: 0.25, roughness: 0.55, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(geo, mat);
    this.bottom = this.makeBottom(geo, mat);
    this.makeWalls(mat);
    this.group = new THREE.Group();
    this.group.add(this.mesh, this.bottom, this.walls);
    this.dirty = true; this.dirtyRect = null;
    this.markAllDirty();
    this.sync();
  }

  markAllDirty() { this.dirty = true; this.dirtyRect = { i0: 0, i1: this.nx - 1, j0: 0, j1: this.ny - 1 }; }

  // opaque underside at zmin sharing the top's index buffer; alpha 0 where the top is cut through
  makeBottom(top, mat) {
    const st = this.stock, n = this.pos.count, P = new Float32Array(n * 3), C = new Float32Array(n * 4), N = new Float32Array(n * 3);
    for (let k = 0; k < this.nx * this.ny; k++) {
      const v = this.map[k], i = k % this.nx, j = (k - i) / this.nx;
      P[v * 3] = st.xmin + i * this.rx; P[v * 3 + 1] = st.ymin + j * this.ry; P[v * 3 + 2] = st.zmin;
      C[v * 4] = 0.78; C[v * 4 + 1] = 0.6; C[v * 4 + 2] = 0.38; C[v * 4 + 3] = 1;
      N[v * 3 + 2] = 1; // flipped automatically when seen from below (DoubleSide)
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    g.setAttribute('color', new THREE.BufferAttribute(C, 4));
    g.setIndex(top.index);
    g.boundingSphere = top.boundingSphere;
    this.bcolors = g.attributes.color;
    return new THREE.Mesh(g, mat);
  }

  // four outward-facing side walls: per border cell a top vertex (follows the surface) and a bottom vertex at zmin
  makeWalls(mat) {
    const { nx, ny, stock: st } = this;
    this.wallN = [nx, ny, nx, ny];
    this.wallBase = []; let tot = 0;
    for (const n of this.wallN) { this.wallBase.push(tot); tot += 2 * n; }
    const P = new Float32Array(tot * 3), C = new Float32Array(tot * 4), N = new Float32Array(tot * 3), idx = [];
    const nrm = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (let sd = 0; sd < 4; sd++) {
      const n = this.wallN[sd], b = this.wallBase[sd];
      for (let m = 0; m < n; m++) {
        const o = b + 2 * m;
        for (let q = 0; q < 2; q++) { N[(o + q) * 3] = nrm[sd][0]; N[(o + q) * 3 + 1] = nrm[sd][1]; }
        if (m < n - 1) idx.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    g.setAttribute('color', new THREE.BufferAttribute(C, 4));
    g.setIndex(idx);
    g.boundingSphere = this.geo.boundingSphere;
    this.wpos = g.attributes.position; this.wcolors = g.attributes.color;
    this.walls = new THREE.Mesh(g, mat);
    // bottom vertices are static
    for (let k = 0; k < nx * ny; k++) {
      const i = k % nx, j = (k - i) / nx;
      if (j === 0) this._wallBottom(0, i, i, j);
      if (i === nx - 1) this._wallBottom(1, j, i, j);
      if (j === ny - 1) this._wallBottom(2, nx - 1 - i, i, j);
      if (i === 0) this._wallBottom(3, ny - 1 - j, i, j);
    }
  }

  _wallBottom(sd, m, i, j) {
    const o = (this.wallBase[sd] + 2 * m + 1) * 3, P = this.wpos.array;
    P[o] = this.stock.xmin + i * this.rx; P[o + 1] = this.stock.ymin + j * this.ry; P[o + 2] = this.stock.zmin;
  }

  _wallSet(sd, m, x, y, z, r, g, b, a) {
    const o = this.wallBase[sd] + 2 * m, P = this.wpos.array, C = this.wcolors.array;
    P[o * 3] = x; P[o * 3 + 1] = y; P[o * 3 + 2] = z;
    for (let q = 0; q < 2; q++) { const c = (o + q) * 4; C[c] = r; C[c + 1] = g; C[c + 2] = b; C[c + 3] = a; }
  }

  // remember the current stock as the starting point for rewinds
  snapshot() { this.base = this.h.slice(); this.baseDeep = this.deep.slice(); this.baseDx = this.dx.slice(); this.baseDy = this.dy.slice(); this.baseNx = this.snx.slice(); this.baseNy = this.sny.slice(); this.markAllDirty(); }
  reset() { if (this.base) { this.h.set(this.base); this.dx.set(this.baseDx); this.dy.set(this.baseDy); this.deep.set(this.baseDeep); this.snx.set(this.baseNx); this.sny.set(this.baseNy); } else { this.h.fill(this.stock.zmax); this.dx.fill(0); this.dy.fill(0); this.deep.fill(0); this.snx.fill(0); this.sny.fill(0); } this.owner.fill(-1); this.markAllDirty(); this.sync(this.lastPartHeight); }
  heightAt(x, y) {
    const i = Math.round((x - this.stock.xmin) / this.rx), j = Math.round((y - this.stock.ymin) / this.ry);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) return -Infinity;
    return this.h[j * this.nx + i];
  }

  setTool(tool) {
    this.tool = tool;
    this.R = tool.diameter / 2;
    this.prof = toolProfile(tool);
    this.flat = !['ball', 'bull', 'chamfer', 'vbit', 'spot', 'drill'].includes(tool.type);
    // analytic profile slope d prof / d rho (clamped), for exact surface normals
    const R = this.R, SMAX = 25;
    if (tool.type === 'ball') this.slope = rho => Math.min(SMAX, rho / Math.sqrt(Math.max(1e-12, R * R - rho * rho)));
    else if (tool.type === 'bull') {
      const rc = Math.min(tool.cornerRadius || 0, R), fl = R - rc;
      this.slope = rho => { if (rho <= fl) return 0; const u = rho - fl; return Math.min(SMAX, u / Math.sqrt(Math.max(1e-12, rc * rc - u * u))); };
    } else if (tool.type === 'drill') { const k = 1 / Math.tan(((tool.angle || 118) / 2) * Math.PI / 180); this.slope = () => k; }
    else if (!this.flat) { const k = 1 / Math.tan(((tool.angle || 90) / 2) * Math.PI / 180), tip = (tool.tipDiameter || 0) / 2; this.slope = rho => rho <= tip ? 0 : k; }
    else this.slope = null;
  }

  // single point: a zero-length move
  stamp(x, y, z) { this.segment([x, y, z], [x, y, z]); }

  // Sweep one move: every cell of the capsule's bounding box is visited once.
  segment(a, b) {
    const zmax = this.stock.zmax;
    if (a[2] >= zmax && b[2] >= zmax) return;
    if (this.flat) { this._sweep(a[0], a[1], a[2], b[0], b[1], b[2], true); return; }
    const res = Math.min(this.rx, this.ry);
    const n = Math.max(1, Math.ceil(Math.abs(b[2] - a[2]) / (0.25 * res)));
    if (n === 1) { this._sweep(a[0], a[1], a[2], b[0], b[1], b[2], false); return; }
    let px = a[0], py = a[1], pz = a[2];
    for (let k = 1; k <= n; k++) {
      const t = k / n, qx = a[0] + (b[0] - a[0]) * t, qy = a[1] + (b[1] - a[1]) * t, qz = a[2] + (b[2] - a[2]) * t;
      this._sweep(px, py, pz, qx, qy, qz, false);
      px = qx; py = qy; pz = qz;
    }
  }

  _sweep(ax, ay, az, bx, by, bz, flat) {
    const s = this.stock, R = this.R, prof = this.prof;
    const { nx, ny, h, rx, ry, dx, dy, owner, deep, snx, sny } = this;
    const slope = this.slope;
    const res = Math.min(rx, ry), M = R + res, M2 = M * M, R2 = R * R, maxOff = 1.0 * res;
    const Rin = Math.max(0, R - res), Rin2 = Rin * Rin, top = s.zmax - 1e-4;
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx) - M - s.xmin) / rx)), i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx) + M - s.xmin) / rx));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by) - M - s.ymin) / ry)), j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by) + M - s.ymin) / ry));
    if (i0 > i1 || j0 > j1) return;
    const ex = bx - ax, ey = by - ay, ez = bz - az, L2 = ex * ex + ey * ey, point = L2 < 1e-12;
    const zlow = Math.min(az, bz), profR = flat ? 0 : prof(R);
    let ci0 = nx, ci1 = -1, cj0 = ny, cj1 = -1;
    for (let j = j0; j <= j1; j++) {
      const qy = s.ymin + j * ry - ay, row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const qx = s.xmin + i * rx - ax;
        let t = 0;
        if (!point) { t = (qx * ex + qy * ey) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t; }
        const cx = qx - t * ex, cy = qy - t * ey, d2 = cx * cx + cy * cy;
        if (d2 > M2) continue;
        const idx = row + i, hk = h[idx];
        if (d2 <= R2) {
          let zz;
          if (point) zz = zlow + (flat ? 0 : prof(Math.sqrt(d2)));
          else if (flat) {
            const B = qx * ex + qy * ey, disc = B * B - L2 * (qx * qx + qy * qy - R2), sq = Math.sqrt(disc > 0 ? disc : 0);
            let t0 = (B - sq) / L2, t1 = (B + sq) / L2;
            t0 = t0 < 0 ? 0 : t0; t1 = t1 > 1 ? 1 : t1;
            if (t0 > t1) t0 = t1 = t;
            zz = az + ez * (ez >= 0 ? t0 : t1);
          } else zz = az + ez * t + prof(Math.sqrt(d2));
          let lowered = false;
          if (zz < hk) { h[idx] = zz; owner[idx] = this.cur; lowered = true; deep[idx] = 0;
            if (flat || d2 < 1e-18) { snx[idx] = 0; sny[idx] = 0; }
            else { const rr = Math.sqrt(d2), sl = slope(rr), inv = -sl / (rr * Math.sqrt(1 + sl * sl)); snx[idx] = cx * inv; sny[idx] = cy * inv; }
          }
          else if (!(zz <= hk + 1e-4 && zz < top) || deep[idx]) continue;
          if (d2 <= Rin2) deep[idx] = 1;
          let ox = 0, oy = 0;
          if (d2 > Rin2) {
            const rho = Math.sqrt(d2);
            if (rho > 1e-9) { const m = Math.min(R - rho, maxOff) / rho; ox = cx * m; oy = cy * m; }
          }
          const k = idx;
          if (!lowered && (d2 > Rin2 ? ox * ox + oy * oy <= dx[k] * dx[k] + dy[k] * dy[k] : dx[k] === 0 && dy[k] === 0)) continue;
          if (i === 0 && ox < 0) ox = 0; else if (i === nx - 1 && ox > 0) ox = 0;
          if (j === 0 && oy < 0) oy = 0; else if (j === ny - 1 && oy > 0) oy = 0;
          dx[k] = ox; dy[k] = oy;
        } else {
          const zEdge = (point ? zlow : az + ez * t) + profR;
          if (!(zEdge < hk - 1e-4)) continue;
          const rho = Math.sqrt(d2), m = Math.min(rho - R, maxOff), cur = Math.hypot(dx[idx], dy[idx]);
          if (cur !== 0 && m > cur) continue;
          let ox = -cx / rho * m, oy = -cy / rho * m;
          if (i === 0 && ox < 0) ox = 0; else if (i === nx - 1 && ox > 0) ox = 0;
          if (j === 0 && oy < 0) oy = 0; else if (j === ny - 1 && oy > 0) oy = 0;
          if (ox === dx[idx] && oy === dy[idx]) continue;
          dx[idx] = ox; dy[idx] = oy; snx[idx] = -cx / rho; sny[idx] = -cy / rho;
        }
        if (i < ci0) ci0 = i; if (i > ci1) ci1 = i; if (j < cj0) cj0 = j; if (j > cj1) cj1 = j;
      }
    }
    if (ci1 < 0) return;
    this.dirty = true;
    const d = this.dirtyRect;
    if (!d) this.dirtyRect = { i0: ci0, i1: ci1, j0: cj0, j1: cj1 };
    else { if (ci0 < d.i0) d.i0 = ci0; if (ci1 > d.i1) d.i1 = ci1; if (cj0 < d.j0) d.j0 = cj0; if (cj1 > d.j1) d.j1 = cj1; }
  }

  // Refresh positions, colours and normals for the dirty rectangle (+1 cell border) only.
  sync(partHeight) {
    if (partHeight) this.lastPartHeight = partHeight;
    if (!this.dirty || !this.dirtyRect) return;
    const { pos, colors, normals, h, map, stock, nx, ny, rx, ry } = this;
    const d = this.dirtyRect;
    const i0 = Math.max(0, d.i0 - 1), i1 = Math.min(nx - 1, d.i1 + 1);
    const j0 = Math.max(0, d.j0 - 1), j1 = Math.min(ny - 1, d.j1 + 1);
    const top = stock.zmax, zmin = stock.zmin, span = Math.max(1, stock.zmax - stock.zmin);
    const P = pos.array, C = colors.array, N = normals.array, BC = this.bcolors.array;
    let wallTouched = false;
    const { dx, dy, snx, sny } = this;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * nx + i, v = map[k] * 3, c4 = map[k] * 4, hk = h[k], thru = hk <= zmin + 1e-3;
        P[v] = stock.xmin + i * rx + dx[k]; P[v + 1] = stock.ymin + j * ry + dy[k]; P[v + 2] = thru ? zmin : hk;
        const cut = (top - hk) / span;
        let r, g, b;
        if (hk >= top - 1e-4) { r = 0.78; g = 0.6; b = 0.38; }          // untouched stock
        else { r = 0.62 - cut * 0.25; g = 0.68 - cut * 0.2; b = 0.76 - cut * 0.1; }
        if (partHeight && partHeight(k) - hk > 0.05) { r = 1; g = 0.15; b = 0.15; } // gouge
        C[c4] = r; C[c4 + 1] = g; C[c4 + 2] = b; C[c4 + 3] = thru ? 0 : 1;
        BC[c4 + 3] = thru ? 0 : 1;
        if (i === 0 || j === 0 || i === nx - 1 || j === ny - 1) {
          wallTouched = true;
          const x = P[v], y = P[v + 1], z = P[v + 2], a = thru ? 0 : 1;
          if (j === 0) this._wallSet(0, i, x, y, z, r, g, b, a);
          if (i === nx - 1) this._wallSet(1, j, x, y, z, r, g, b, a);
          if (j === ny - 1) this._wallSet(2, nx - 1 - i, x, y, z, r, g, b, a);
          if (i === 0) this._wallSet(3, ny - 1 - j, x, y, z, r, g, b, a);
        }
        // stored exact normal (0,0,1 for never-touched cells; horizontal for wall tops)
        const sx = snx[k], sy = sny[k], q = 1 - sx * sx - sy * sy;
        N[v] = sx; N[v + 1] = sy; N[v + 2] = q > 0 ? Math.sqrt(q) : 0;
      }
    }
    // rows are contiguous in the PlaneGeometry: one range per attribute covering the spanned rows
    const full = i0 === 0 && i1 === nx - 1 && j0 === 0 && j1 === ny - 1;
    const r0 = ny - 1 - j1, r1 = ny - 1 - j0;
    for (const a of [pos, colors, normals, this.bcolors]) {
      const sz = a.itemSize;
      a.clearUpdateRanges();
      if (!full) a.addUpdateRange(r0 * nx * sz, (r1 - r0 + 1) * nx * sz);
      a.needsUpdate = true;
    }
    if (wallTouched) for (const a of [this.wpos, this.wcolors]) { a.clearUpdateRanges(); a.needsUpdate = true; }
    this.dirty = false; this.dirtyRect = null;
  }
}

// Timeline over multiple operations: [{ op, tool, moves, feeds }]
export class Timeline {
  constructor(entries, rapid = 5000) {
    this.entries = entries;
    this.segs = []; // flat: entry index, move index (end), t0, t1
    let t = 0;
    entries.forEach((e, ei) => {
      const m = e.moves;
      let prev = null;
      const first = this.segs.length, tStart = t;
      for (let i = 0; i < m.length; i += 4) {
        const ty = m[i];
        if (ty === 4) { this.segs.push({ ei, i, t0: t, t1: t + m[i + 1], dwell: true }); t += m[i + 1]; continue; }
        const p = [m[i + 1], m[i + 2], m[i + 3]];
        if (prev) {
          const L = Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]);
          const f = ty === 0 ? rapid : ty === 1 ? e.feeds.feed : ty === 2 ? e.feeds.plunge : (e.feeds.ramp || e.feeds.feed);
          const dt = L / Math.max(1, f || 1000) * 60;
          this.segs.push({ ei, i, a: prev, b: p, t0: t, t1: t + dt, cut: ty !== 0 });
          t += dt;
        }
        prev = p;
      }
      // stretch this operation's timeline to its acceleration-aware estimate
      const nominal = t - tStart;
      if (e.seconds > 0 && nominal > 0) {
        const k = e.seconds / nominal;
        for (let i = first; i < this.segs.length; i++) { const sg = this.segs[i]; sg.t0 = tStart + (sg.t0 - tStart) * k; sg.t1 = tStart + (sg.t1 - tStart) * k; }
        t = tStart + e.seconds;
      }
    });
    this.total = t;
  }
  indexAt(t) {
    let lo = 0, hi = this.segs.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.segs[m].t1 < t) lo = m + 1; else hi = m; }
    return lo;
  }
}
