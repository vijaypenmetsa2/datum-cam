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
    this.owner = new Int16Array(this.nx * this.ny).fill(-1); // which timeline entry last cut each cell
    this.cur = -1;
    const geo = new THREE.PlaneGeometry(w, h, this.nx - 1, this.ny - 1);
    geo.translate((stock.xmin + stock.xmax) / 2, (stock.ymin + stock.ymax) / 2, 0);
    this.geo = geo;
    this.pos = geo.attributes.position;
    // PlaneGeometry rows go top (+y) to bottom; build index map
    this.map = new Int32Array(this.nx * this.ny);
    for (let r = 0; r < this.ny; r++) for (let c = 0; c < this.nx; c++) this.map[(this.ny - 1 - r) * this.nx + c] = r * this.nx + c;
    const colors = new Float32Array(this.pos.count * 3);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.colors = geo.attributes.color;
    const normals = new Float32Array(this.pos.count * 3);
    for (let q = 2; q < normals.length; q += 3) normals[q] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    this.normals = geo.attributes.normal;
    // bounding sphere of the stock box, computed once (heights never leave the box)
    geo.boundingSphere = new THREE.Box3(new THREE.Vector3(stock.xmin, stock.ymin, stock.zmin), new THREE.Vector3(stock.xmax, stock.ymax, stock.zmax)).getBoundingSphere(new THREE.Sphere());
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: false, metalness: 0.25, roughness: 0.55, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(geo, mat);
    // side skirt so the block reads as a solid
    this.skirt = this.makeSkirt();
    this.group = new THREE.Group();
    this.group.add(this.mesh, this.skirt);
    this.dirty = true; this.dirtyRect = null;
    this.markAllDirty();
    this.sync();
  }

  markAllDirty() { this.dirty = true; this.dirtyRect = { i0: 0, i1: this.nx - 1, j0: 0, j1: this.ny - 1 }; }

  makeSkirt() {
    const s = this.stock;
    const geo = new THREE.BoxGeometry(s.xmax - s.xmin, s.ymax - s.ymin, s.zmax - s.zmin);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x8c96a3, transparent: true, opacity: 0.18, depthWrite: false }));
    m.position.set((s.xmin + s.xmax) / 2, (s.ymin + s.ymax) / 2, (s.zmin + s.zmax) / 2);
    return m;
  }

  // remember the current stock as the starting point for rewinds
  snapshot() { this.base = this.h.slice(); this.markAllDirty(); }
  reset() { if (this.base) this.h.set(this.base); else this.h.fill(this.stock.zmax); this.owner.fill(-1); this.markAllDirty(); this.sync(this.lastPartHeight); }
  heightAt(x, y) {
    const i = Math.round((x - this.stock.xmin) / this.rx), j = Math.round((y - this.stock.ymin) / this.ry);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) return -Infinity;
    return this.h[j * this.nx + i];
  }

  setTool(tool) {
    this.tool = tool;
    this.R = tool.diameter / 2;
    this.prof = toolProfile(tool);
  }

  // exact sub-cell stamp: each cell's distance is measured from the true (x,y)
  stamp(x, y, z) {
    const s = this.stock, R = this.R, prof = this.prof;
    if (z >= s.zmax) return;
    const { nx, ny, h, rx, ry } = this;
    const i0 = Math.max(0, Math.ceil((x - R - s.xmin) / rx)), i1 = Math.min(nx - 1, Math.floor((x + R - s.xmin) / rx));
    const j0 = Math.max(0, Math.ceil((y - R - s.ymin) / ry)), j1 = Math.min(ny - 1, Math.floor((y + R - s.ymin) / ry));
    const R2 = R * R;
    let ci0 = nx, ci1 = -1, cj0 = ny, cj1 = -1;
    for (let j = j0; j <= j1; j++) {
      const dy = s.ymin + j * ry - y, dy2 = dy * dy, row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const dx = s.xmin + i * rx - x, d2 = dx * dx + dy2;
        if (d2 > R2) continue;
        const zz = z + prof(Math.sqrt(d2)), idx = row + i;
        if (zz < h[idx]) {
          h[idx] = zz; this.owner[idx] = this.cur;
          if (i < ci0) ci0 = i; if (i > ci1) ci1 = i; if (j < cj0) cj0 = j; if (j > cj1) cj1 = j;
        }
      }
    }
    if (ci1 < 0) return;
    this.dirty = true;
    const d = this.dirtyRect;
    if (!d) this.dirtyRect = { i0: ci0, i1: ci1, j0: cj0, j1: cj1 };
    else { if (ci0 < d.i0) d.i0 = ci0; if (ci1 > d.i1) d.i1 = ci1; if (cj0 < d.j0) d.j0 = cj0; if (cj1 > d.j1) d.j1 = cj1; }
  }

  segment(a, b) {
    const L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const n = Math.max(1, Math.ceil(L / (Math.min(this.rx, this.ry) * 0.7)));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      this.stamp(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
    }
  }

  // Refresh positions, colours and normals for the dirty rectangle (+1 cell border) only.
  sync(partHeight) {
    if (partHeight) this.lastPartHeight = partHeight;
    if (!this.dirty || !this.dirtyRect) return;
    const { pos, colors, normals, h, map, stock, nx, ny, rx, ry } = this;
    const d = this.dirtyRect;
    const i0 = Math.max(0, d.i0 - 1), i1 = Math.min(nx - 1, d.i1 + 1);
    const j0 = Math.max(0, d.j0 - 1), j1 = Math.min(ny - 1, d.j1 + 1);
    const top = stock.zmax, span = Math.max(1, stock.zmax - stock.zmin);
    const P = pos.array, C = colors.array, N = normals.array;
    const ix = 1 / (2 * rx), iy = 1 / (2 * ry);
    for (let j = j0; j <= j1; j++) {
      const jm = j > 0 ? j - 1 : 0, jp = j < ny - 1 ? j + 1 : ny - 1, sy = iy * (jp === jm ? 0 : 2 / (jp - jm));
      for (let i = i0; i <= i1; i++) {
        const k = j * nx + i, v = map[k] * 3, hk = h[k];
        P[v + 2] = hk;
        const cut = (top - hk) / span;
        let r, g, b;
        if (hk >= top - 1e-4) { r = 0.78; g = 0.6; b = 0.38; }          // untouched stock
        else { r = 0.62 - cut * 0.25; g = 0.68 - cut * 0.2; b = 0.76 - cut * 0.1; }
        if (partHeight && partHeight(k) - hk > 0.05) { r = 1; g = 0.15; b = 0.15; } // gouge
        C[v] = r; C[v + 1] = g; C[v + 2] = b;
        // central differences (one-sided at the edges); +y of the grid is +y in the world
        const im = i > 0 ? i - 1 : 0, ip = i < nx - 1 ? i + 1 : nx - 1;
        const gx = -(h[j * nx + ip] - h[j * nx + im]) * (ip === im ? 0 : ix * 2 / (ip - im));
        const gy = -(h[jp * nx + i] - h[jm * nx + i]) * sy;
        const inv = 1 / Math.sqrt(gx * gx + gy * gy + 1);
        N[v] = gx * inv; N[v + 1] = gy * inv; N[v + 2] = inv;
      }
    }
    // rows are contiguous in the PlaneGeometry: one range per attribute covering the spanned rows
    const full = i0 === 0 && i1 === nx - 1 && j0 === 0 && j1 === ny - 1;
    const r0 = ny - 1 - j1, r1 = ny - 1 - j0;
    for (const a of [pos, colors, normals]) {
      a.clearUpdateRanges();
      if (!full) a.addUpdateRange(r0 * nx * 3, (r1 - r0 + 1) * nx * 3);
      a.needsUpdate = true;
    }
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
