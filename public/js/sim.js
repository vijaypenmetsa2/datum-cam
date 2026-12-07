// Material-removal simulation on a stock heightfield, rendered as a displaced plane.
import * as THREE from 'three';
import { toolProfile } from './cam/field.js';

export class StockSim {
  constructor(stock, maxCells = 600000) {
    this.stock = stock;
    const w = stock.xmax - stock.xmin, h = stock.ymax - stock.ymin;
    this.res = Math.max(0.1, Math.sqrt(w * h / maxCells));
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
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: false, metalness: 0.25, roughness: 0.55, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(geo, mat);
    // side skirt so the block reads as a solid
    this.skirt = this.makeSkirt();
    this.group = new THREE.Group();
    this.group.add(this.mesh, this.skirt);
    this.dirty = true;
    this.sync();
  }

  makeSkirt() {
    const s = this.stock;
    const geo = new THREE.BoxGeometry(s.xmax - s.xmin, s.ymax - s.ymin, s.zmax - s.zmin);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x8c96a3, transparent: true, opacity: 0.18, depthWrite: false }));
    m.position.set((s.xmin + s.xmax) / 2, (s.ymin + s.ymax) / 2, (s.zmin + s.zmax) / 2);
    return m;
  }

  // remember the current stock as the starting point for rewinds
  snapshot() { this.base = this.h.slice(); this.dirty = true; }
  reset() { if (this.base) this.h.set(this.base); else this.h.fill(this.stock.zmax); this.owner.fill(-1); this.dirty = true; this.sync(); }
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
    for (let j = j0; j <= j1; j++) {
      const dy = s.ymin + j * ry - y, dy2 = dy * dy, row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const dx = s.xmin + i * rx - x, d2 = dx * dx + dy2;
        if (d2 > R2) continue;
        const zz = z + prof(Math.sqrt(d2)), idx = row + i;
        if (zz < h[idx]) { h[idx] = zz; this.dirty = true; this.owner[idx] = this.cur; }
      }
    }
  }

  segment(a, b) {
    const L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const n = Math.max(1, Math.ceil(L / (Math.min(this.rx, this.ry) * 0.7)));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      this.stamp(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
    }
  }

  sync(partHeight) {
    if (!this.dirty) return;
    const { pos, colors, h, map, stock } = this;
    const top = stock.zmax, span = Math.max(1, stock.zmax - stock.zmin);
    for (let k = 0; k < h.length; k++) {
      const v = map[k];
      pos.setZ(v, h[k]);
      const cut = (top - h[k]) / span;
      let r, g, b;
      if (h[k] >= top - 1e-4) { r = 0.78; g = 0.6; b = 0.38; }          // untouched stock
      else { r = 0.62 - cut * 0.25; g = 0.68 - cut * 0.2; b = 0.76 - cut * 0.1; }
      if (partHeight && partHeight(k) - h[k] > 0.05) { r = 1; g = 0.15; b = 0.15; } // gouge
      colors.setXYZ(v, r, g, b);
    }
    pos.needsUpdate = true; colors.needsUpdate = true;
    this.geo.computeVertexNormals();
    this.geo.computeBoundingSphere();
    this.dirty = false;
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
