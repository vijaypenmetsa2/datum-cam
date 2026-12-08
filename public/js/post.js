// G-code post processors. Moves are packed Float32Arrays [t,x,y,z]*; t: 0 rapid, 1 cut, 2 plunge, 3 ramp, 4 dwell(x = seconds).

export const POSTS = {
  grbl: { name: 'GRBL 1.1 (Shapeoko, X-Carve, OpenBuilds, Genmitsu…)', toolChange: 'pause', lineNumbers: false, dwell: 's', comment: '()', cycles: false, msg: 'comment', g53: true },
  grblHAL: { name: 'grblHAL / FluidNC', toolChange: 'M6', lineNumbers: false, dwell: 's', comment: '()', cycles: false, msg: 'comment', g53: true },
  linuxcnc: { name: 'LinuxCNC', toolChange: 'M6', lineNumbers: false, dwell: 's', comment: '()', cycles: true, msg: 'MSG', g53: true },
  mach: { name: 'Mach3 / Mach4', toolChange: 'M6', lineNumbers: true, dwell: 's', comment: '()', cycles: true, msg: 'MSG', g53: true },
  uccnc: { name: 'UCCNC', toolChange: 'M6', lineNumbers: false, dwell: 's', comment: '()', cycles: true, msg: 'comment', g53: true },
  fanuc: { name: 'Fanuc (generic)', toolChange: 'M6', lineNumbers: true, dwell: 'ms', comment: '()', percent: true, upper: true, cycles: true, msg: 'comment', g53: true, rigidTapM29: true },
  haas: { name: 'Haas (generic mill)', toolChange: 'M6', lineNumbers: true, dwell: 'ms', comment: '()', percent: true, upper: true, toolLength: true, cycles: true, msg: 'comment', g53: true, rigidTapM29: true },
  marlin: { name: 'Marlin (CNC mode)', toolChange: 'pause', lineNumbers: false, dwell: 'ms-marlin', comment: ';', cycles: false, msg: 'M117', g53: false },
};

const fmt = (v, d = 3) => {
  let s = (Math.abs(v) < 0.5 * Math.pow(10, -d) ? 0 : v).toFixed(d);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
};

// Greedy arc fitting. points: [[x,y,z],...] (point 0 is the start). Returns [{a, b, arc}] covering the
// polyline; arc is null (a straight step a->a+1) or { cx, cy, r, cw } for points a..b (>= 4 points, sweep <= 180 deg).
export function fitArcs(points, tol = 0.005) {
  const n = points.length;
  const segs = [];
  const tryFit = (s, e) => {
    const A = points[s], B = points[(s + e) >> 1], C = points[e];
    const d = 2 * (A[0] * (B[1] - C[1]) + B[0] * (C[1] - A[1]) + C[0] * (A[1] - B[1]));
    if (Math.abs(d) < 1e-12) return null;
    const a2 = A[0] * A[0] + A[1] * A[1], b2 = B[0] * B[0] + B[1] * B[1], c2 = C[0] * C[0] + C[1] * C[1];
    const cx = (a2 * (B[1] - C[1]) + b2 * (C[1] - A[1]) + c2 * (A[1] - B[1])) / d;
    const cy = (a2 * (C[0] - B[0]) + b2 * (A[0] - C[0]) + c2 * (B[0] - A[0])) / d;
    const r = Math.hypot(A[0] - cx, A[1] - cy);
    if (!(r >= 0.05 && r <= 5000)) return null;
    let sign = 0, ang = 0, prevA = Math.atan2(A[1] - cy, A[0] - cx);
    const angs = [0], das = [];
    const MAXSEG = 20 * Math.PI / 180;
    for (let i = s; i <= e; i++) {
      const p = points[i];
      if (Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r) > tol) return null;
      if (i === s) continue;
      const q = points[i - 1];
      let da = Math.atan2(p[1] - cy, p[0] - cx) - prevA;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      prevA = Math.atan2(p[1] - cy, p[0] - cx);
      // Chord sag is not an error (the points are the intended geometry), but a chord on this circle may
      // only sag the natural amount, and no segment may span a wide angle (that would hide a corner).
      if (Math.abs(da) > MAXSEG) return null;
      const L = Math.hypot(p[0] - q[0], p[1] - q[1]);
      const mid = Math.hypot((p[0] + q[0]) / 2 - cx, (p[1] + q[1]) / 2 - cy);
      const sag = L * L / (8 * r);
      if (sag > 3 * tol + 1e-6) return null; // a long chord that sags this much is a straight run, not arc geometry
      if (Math.abs(mid - r) > tol + sag + 1e-6) return null;
      das.push(da);
      if (Math.abs(da) >= 1e-9) {
        const sg = da > 0 ? 1 : -1;
        if (sign === 0) sign = sg; else if (sg !== sign) return null;
      }
      ang += da;
      angs.push(ang);
    }
    if (sign === 0 || Math.abs(ang) > Math.PI + 1e-4) return null;
    // Turn angle at each interior vertex must match an inscribed polygon on this circle (rejects corners).
    for (let i = s + 1; i < e; i++) {
      const p0 = points[i - 1], p1 = points[i], p2 = points[i + 1];
      let turn = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]) - Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
      while (turn > Math.PI) turn -= 2 * Math.PI;
      while (turn < -Math.PI) turn += 2 * Math.PI;
      const k = i - s - 1;
      if (Math.abs(sign * turn - (Math.abs(das[k]) + Math.abs(das[k + 1])) / 2) > 3 * Math.PI / 180) return null;
    }
    const z0 = A[2], z1 = C[2];
    if (Math.abs(z1 - z0) > 1e-6) {
      for (let i = s + 1, j = 1; i < e; i++, j++) if (Math.abs(points[i][2] - (z0 + (z1 - z0) * angs[j] / ang)) > tol) return null;
    } else {
      for (let i = s; i <= e; i++) if (Math.abs(points[i][2] - z0) > 1e-6) return null;
    }
    return { cx, cy, r, cw: sign < 0 };
  };
  let s = 0;
  while (s < n - 1) {
    let best = null, bestE = -1;
    for (let e = s + 3; e < n && e - s < 2000; e++) {
      const arc = tryFit(s, e);
      if (!arc) break;
      best = arc; bestE = e;
    }
    if (best) { segs.push({ a: s, b: bestE, arc: best }); s = bestE; }
    else { segs.push({ a: s, b: s + 1, arc: null }); s++; }
  }
  return segs;
}

// Shared program builder. groups = [{ name, workOffset, wcs, entries }]; multi adds "Setup N" blocks and
// operator pauses between groups (postSetups). A single group with multi=false is the classic postProcess.
function buildProgram(groups, opts, multi) {
  const P = POSTS[opts.post] || POSTS.grbl;
  const inch = opts.units === 'inch';
  const k = inch ? 1 / 25.4 : 1;
  const dec = inch ? 4 : 3;
  const woOf = g => g.workOffset || 'G54';
  const woNum = wo => { const m = /^G5([4-9])$/.exec(wo); return m ? +m[1] - 3 : 1; };
  let wcs = groups[0].wcs || [0, 0, 0];
  const lines = [];
  let n = 10;
  const out = s => { lines.push(P.lineNumbers && !s.startsWith('%') && !s.startsWith('(') ? `N${n} ${s}` : s); if (P.lineNumbers) n += 5; };
  const cmt = s => P.comment === ';' ? `; ${s}` : `(${s.replace(/[()]/g, '')})`;
  // operator message in the way this controller shows one
  const msgLine = text => {
    if (P.msg === 'MSG') lines.push(`(MSG, ${text.replace(/[()]/g, '')})`);
    else if (P.msg === 'M117') out(`M117 ${text}`);
    else lines.push(cmt(text));
  };
  const dwellLine = s => out(`G4 P${P.dwell === 's' ? fmt(s, 2) : Math.round(s * 1000)}`);
  const allEntries = groups.flatMap(g => g.entries);
  if (P.percent) lines.push('%');
  if (P.percent) lines.push(`O${String(opts.programNumber || 1001).padStart(4, '0')} ${cmt(opts.programName || 'DATUM CAM')}`);
  lines.push(cmt(`${opts.programName || 'Datum CAM program'} — generated by Datum CAM`));
  lines.push(cmt(`Post: ${P.name}  Units: ${inch ? 'inch' : 'mm'}  WCS: ${[...new Set(groups.map(woOf))].join('/')}`));
  lines.push(cmt('Verify in simulation and dry-run above the stock before cutting.'));
  const tools = [...new Map(allEntries.filter(e => e.tool).map(e => [e.tool.number, e.tool])).values()];
  for (const t of tools) lines.push(cmt(`T${t.number} D=${fmt(t.diameter * k, dec)} ${t.type}${t.name ? ' ' + t.name : ''}`));
  out(`G90 G94 G17 ${inch ? 'G20' : 'G21'}`);
  let cur = { x: null, y: null, z: null, f: null, g: null };
  const resetCur = () => { cur = { x: null, y: null, z: null, f: null, g: null }; };
  let lastTool = null;
  let curWO = 'G54';
  groups.forEach((grp, gi) => {
    const prevWcs = wcs;
    wcs = grp.wcs || [0, 0, 0];
    curWO = woOf(grp);
    if (multi) {
      lines.push(cmt(`Setup ${gi + 1}: ${grp.name || ''}`));
      if (gi > 0) {
        msgLine(`Turn the part / change setup for ${grp.name || 'next setup'} — set ${curWO} zero, then press start`);
        out('M5');
        out('M9');
        out(P.g53 ? 'G53 G0 Z0' : 'G0 Z' + fmt(((opts.safeZ ?? 10) - prevWcs[2]) * k, dec));
        out('M0');
      }
      resetCur();
    }
    out(curWO);
    for (const entry of grp.entries) {
    const { op, tool } = entry;
    const moves = entry.moves || new Float32Array(0);
    lines.push(cmt(`${op.name} — ${op.type}`));
    if (op.type === 'manual') {
      const p = op.params || {}, kind = p.manualKind, text = String(p.manualText || '').trim();
      if (kind === 'pause') { if (text) msgLine(text); out('M0'); }
      else if (kind === 'optional stop') { if (text) msgLine(text); out('M1'); }
      else if (kind === 'message') { if (text) msgLine(text); }
      else if (kind === 'custom code') { for (const l of String(p.manualText || '').split(/\r?\n/)) { const t = l.trim(); if (t) out(t); } }
      resetCur();
      continue;
    }
    const f = op.feeds || {};
    if (tool && lastTool !== tool.number) {
      out('M5');
      // tool-change mode: 'm6' (controller handles it), 'pause' (M0, re-zero by hand),
      // 'probe' (M0, then measure the new tool with a touch plate). Default follows the post.
      const mode = opts.toolChange === 'probe' ? 'probe' : opts.toolChange === 'pause' ? 'pause' : opts.toolChange === 'm6' && P.toolChange === 'M6' ? 'm6' : (P.toolChange === 'M6' ? 'm6' : 'pause');
      if (lastTool !== null || opts.forceFirstToolChange) {
        if (mode === 'm6') { out(`T${tool.number} M6`); if (P.toolLength) out(`G43 H${tool.number}`); }
        else if (mode === 'probe') {
          const pr = { x: 0, y: 0, plate: 15, feed: 100, depth: 30, ...(opts.probe || {}) };
          const probeCmd = ['mach', 'uccnc', 'fanuc', 'haas'].includes(opts.post) ? 'G31' : 'G38.2';
          out(`G0 Z${fmt((opts.safeZ ?? 10) * k - wcs[2] * k, dec)}`);
          out(`G0 X${fmt(pr.x * k, dec)} Y${fmt(pr.y * k, dec)}`);
          lines.push(cmt(`TOOL CHANGE: load T${tool.number} ${tool.name || ''}, put the touch plate under the bit, then press Resume`));
          out('M0');
          out('G91');
          out(`${probeCmd} Z-${fmt(pr.depth * k, dec)} F${fmt(pr.feed * k, inch ? 2 : 0)}`);
          out('G90');
          out(`G10 L20 P${woNum(curWO)} Z${fmt(pr.plate * k, dec)}`);
          out(`G0 Z${fmt((pr.plate + 10) * k, dec)}`);
          lines.push(cmt('Remove the touch plate, then press Resume'));
          out('M0');
        } else { lines.push(cmt(`TOOL CHANGE: load T${tool.number} ${tool.name || ''}, re-zero Z, then press Resume`)); out('M0'); }
      } else if (mode === 'm6') { out(`T${tool.number} M6`); if (P.toolLength) out(`G43 H${tool.number}`); }
      else lines.push(cmt(`Load T${tool.number} ${tool.name || ''}`));
      lastTool = tool.number;
      resetCur();
    }
    out(`S${Math.round(f.rpm || 10000)} M3`);
    if (opts.spindleDelay) out(`G4 P${P.dwell === 'ms' || P.dwell === 'ms-marlin' ? Math.round(opts.spindleDelay * 1000) : opts.spindleDelay}`);
    if (f.coolant === 'flood') out('M8'); else if (f.coolant === 'mist' || f.coolant === 'air') out('M7');
    const feedFor = t => t === 1 ? f.feed : t === 2 ? f.plunge : t === 3 ? (f.ramp || f.feed) : null;
    const addF = (parts, feed) => {
      if (feed != null) { const F = fmt(feed * k, inch ? 2 : 0); if (F !== cur.f) { parts.push('F' + F); cur.f = F; } }
    };
    const emitLine = (t, mx, my, mz) => {
      const x = (mx - wcs[0]) * k, y = (my - wcs[1]) * k, z = (mz - wcs[2]) * k;
      const g = t === 0 ? 'G0' : 'G1';
      const parts = [];
      if (g !== cur.g) parts.push(g);
      const X = fmt(x, dec), Y = fmt(y, dec), Z = fmt(z, dec);
      if (X !== cur.x) parts.push('X' + X);
      if (Y !== cur.y) parts.push('Y' + Y);
      if (Z !== cur.z) parts.push('Z' + Z);
      if (parts.length === (g !== cur.g ? 1 : 0)) return; // no motion
      addF(parts, feedFor(t));
      out(parts.join(' '));
      cur.g = g; cur.x = X; cur.y = Y; cur.z = Z;
    };
    // Try to write an arc (G2/G3) in output units. Returns false if rounding would make the radii mismatch.
    const emitArc = (t, arc, ex, ey, ez) => {
      const sx = parseFloat(cur.x), sy = parseFloat(cur.y);
      const X = fmt(ex, dec), Y = fmt(ey, dec), Z = fmt(ez, dec);
      const rx = parseFloat(X), ry = parseFloat(Y);
      let cx = (arc.cx - wcs[0]) * k, cy = (arc.cy - wcs[1]) * k;
      // centre on the perpendicular bisector of the rounded endpoints, nearest the fitted centre
      const mx = (sx + rx) / 2, my = (sy + ry) / 2, dx = rx - sx, dy = ry - sy, d = Math.hypot(dx, dy);
      if (d < 1e-9) return false;
      const r = (Math.hypot(cx - sx, cy - sy) + Math.hypot(cx - rx, cy - ry)) / 2;
      const hh = Math.sqrt(Math.max(0, r * r - d * d / 4));
      const nx = -dy / d, ny = dx / d;
      const sgn = ((cx - mx) * nx + (cy - my) * ny) >= 0 ? 1 : -1;
      cx = mx + sgn * hh * nx; cy = my + sgn * hh * ny;
      const I = fmt(cx - sx, dec), J = fmt(cy - sy, dec);
      const ci = sx + parseFloat(I), cj = sy + parseFloat(J);
      if (Math.abs(Math.hypot(ci - sx, cj - sy) - Math.hypot(ci - rx, cj - ry)) / k >= 0.002) return false;
      const g = arc.cw ? 'G2' : 'G3';
      const parts = [g, 'X' + X, 'Y' + Y];
      if (Z !== cur.z) parts.push('Z' + Z);
      parts.push('I' + I, 'J' + J);
      addF(parts, feedFor(t));
      out(parts.join(' '));
      cur.g = g; cur.x = X; cur.y = Y; cur.z = Z;
      return true;
    };
    const useArcs = opts.arcs !== false;
    const arcTol = opts.arcTol || 0.005;
    // a tap op with a cycle is written as the cycle (G84 or the expanded floating-tap block) only:
    // its plain moves are just a stand-in for the simulation and would run the tap in twice
    const tapCy = op.type === 'tap' ? (entry.cycle || op.cycle) : null;
    const nMoves = tapCy && tapCy.holes && tapCy.holes.length ? 0 : moves.length;
    for (let i = 0; i < nMoves; i += 4) {
      const t = moves[i];
      if (t === 4) {
        const s = moves[i + 1];
        out(`G4 P${P.dwell === 's' ? fmt(s, 2) : Math.round(s * 1000)}`);
        continue;
      }
      if (useArcs && (t === 1 || t === 3) && i >= 4 && moves[i - 4] !== 4 && cur.x !== null && cur.g !== null) {
        let end = i;
        while (end + 4 < moves.length && moves[end + 4] === t) end += 4;
        if (end - i >= 8) { // at least 4 points including the start
          const pts = [];
          for (let j = i - 4; j <= end; j += 4) pts.push([moves[j + 1], moves[j + 2], moves[j + 3]]);
          const segs = fitArcs(pts, arcTol);
          if (segs.some(s => s.arc)) {
            for (const s of segs) {
              const ep = pts[s.b];
              if (s.arc && emitArc(t, s.arc, (ep[0] - wcs[0]) * k, (ep[1] - wcs[1]) * k, (ep[2] - wcs[2]) * k)) continue;
              for (let q = s.a + 1; q <= s.b; q++) emitLine(t, pts[q][0], pts[q][1], pts[q][2]);
            }
            i = end;
            continue;
          }
        }
      }
      emitLine(t, moves[i + 1], moves[i + 2], moves[i + 3]);
    }
    const cy = tapCy;
    if (cy && cy.holes && cy.holes.length) {
      const rpm = Math.round(f.rpm || 10000);
      const mode = cy.mode === 'floating' ? 'floating' : 'rigid';
      const feedStr = fmt(rpm * cy.pitch * k, inch ? 2 : 1);
      const X = h => fmt((h.x - wcs[0]) * k, dec), Y = h => fmt((h.y - wcs[1]) * k, dec);
      const Zf = v => fmt((v - wcs[2]) * k, dec);
      const safeZ = cy.safeZ ?? opts.safeZ ?? 10;
      if (P.cycles) {
        out(`G0 Z${Zf(safeZ)}`);
        if (mode === 'rigid' && P.rigidTapM29) out(`M29 S${rpm}`);
        cy.holes.forEach((h, hi) => {
          if (hi === 0) out(`G98 G84 X${X(h)} Y${Y(h)} Z${Zf(h.bottom)} R${Zf(cy.retractZ)} F${feedStr}`);
          else out(`X${X(h)} Y${Y(h)}`);
        });
        out('G80');
      } else if (mode === 'floating') {
        out(`G0 Z${Zf(safeZ)}`);
        for (const h of cy.holes) {
          out(`G0 X${X(h)} Y${Y(h)}`);
          out(`G0 Z${Zf(cy.retractZ)}`);
          out(`G1 Z${Zf(h.bottom)} F${feedStr}`);
          out('M5');
          if (cy.dwell > 0) dwellLine(cy.dwell);
          out(`M4 S${rpm}`);
          out(`G1 Z${Zf(cy.retractZ)} F${feedStr}`);
          out('M5');
          out(`M3 S${rpm}`);
          dwellLine(1);
        }
      } else {
        throw new Error(`Rigid tapping needs a controller with a tapping cycle (G84). ${P.name} can't do it — switch the Tap operation to 'Floating holder' or use Thread mill.`);
      }
      resetCur();
    }
    if (f.coolant && f.coolant !== 'off') out('M9');
    }
  });
  out('M5');
  out(P.upper ? 'G28 G91 Z0' : 'G0 Z' + fmt(((opts.safeZ ?? 10) - wcs[2]) * k, dec));
  if (P.upper) out('G90');
  out('M30');
  if (P.percent) lines.push('%');
  return lines.join('\n') + '\n';
}

export function postProcess(entries, opts) {
  // entries: [{ op, tool, moves }]
  return buildProgram([{ workOffset: opts.workOffset || 'G54', wcs: opts.wcs || [0, 0, 0], entries }], opts, false);
}

// One program for several setups. groups = [{ name, workOffset, wcs: [x,y,z], entries }]
export function postSetups(groups, opts) {
  if (!groups.length) return postProcess([], opts);
  return buildProgram(groups.map(g => ({ ...g, workOffset: g.workOffset || 'G54', wcs: g.wcs || [0, 0, 0] })), opts, true);
}

// Cycle time estimate in seconds, using the machine's real acceleration like a GRBL planner:
// each corner limits the speed (junction deviation), and every move accelerates / decelerates.
// dyn = { accel: {x,y,z} mm/s², junction: mm, factor: calibration multiplier }
export function estimateTime(moves, feeds, rapid = 5000, dyn = {}) {
  const ax = dyn.accel?.x || 500, ay = dyn.accel?.y || 500, az = dyn.accel?.z || 200;
  const jd = dyn.junction ?? 0.01;
  const segs = [];
  let px = null, py, pz, cut = 0, dwell = 0;
  for (let i = 0; i < moves.length; i += 4) {
    const ty = moves[i];
    if (ty === 4) { dwell += moves[i + 1]; continue; }
    const x = moves[i + 1], y = moves[i + 2], z = moves[i + 3];
    if (px !== null) {
      const dx = x - px, dy = y - py, dz = z - pz, L = Math.hypot(dx, dy, dz);
      if (L > 1e-6) {
        const f = ty === 0 ? rapid : ty === 1 ? feeds.feed : ty === 2 ? feeds.plunge : (feeds.ramp || feeds.feed);
        const ux = dx / L, uy = dy / L, uz = dz / L;
        // acceleration limited by the slowest axis taking part in the move
        const a = Math.min(Math.abs(ux) > 1e-9 ? ax / Math.abs(ux) : Infinity, Math.abs(uy) > 1e-9 ? ay / Math.abs(uy) : Infinity, Math.abs(uz) > 1e-9 ? az / Math.abs(uz) : Infinity);
        segs.push({ L, v: Math.max(1, f || 1000) / 60, a, ux, uy, uz });
        if (ty) cut += L;
      }
    }
    px = x; py = y; pz = z;
  }
  const n = segs.length;
  if (!n) return { seconds: dwell, cutLength: 0 };
  // max speed at each junction (start of segment i)
  const vj = new Float64Array(n + 1);
  for (let i = 1; i < n; i++) {
    const p = segs[i - 1], q = segs[i];
    const cos = -(p.ux * q.ux + p.uy * q.uy + p.uz * q.uz); // GRBL convention
    let v;
    if (cos > 0.999999) v = 0;                       // full reversal
    else if (cos < -0.999999) v = Infinity;          // straight line
    else { const s = Math.sqrt(0.5 * (1 - cos)); v = Math.sqrt(Math.min(p.a, q.a) * jd * s / (1 - s)); }
    vj[i] = Math.min(v, p.v, q.v);
  }
  // backward then forward pass: reachable speeds given acceleration over each segment
  for (let i = n - 1; i >= 0; i--) vj[i] = Math.min(vj[i], Math.sqrt(vj[i + 1] ** 2 + 2 * segs[i].a * segs[i].L));
  for (let i = 0; i < n; i++) vj[i + 1] = Math.min(vj[i + 1], Math.sqrt(vj[i] ** 2 + 2 * segs[i].a * segs[i].L));
  let t = 0;
  for (let i = 0; i < n; i++) {
    const { L, v, a } = segs[i], v0 = vj[i], v1 = vj[i + 1];
    const d0 = Math.max(0, (v * v - v0 * v0) / (2 * a)), d1 = Math.max(0, (v * v - v1 * v1) / (2 * a));
    if (d0 + d1 <= L) t += (v - v0) / a + (v - v1) / a + (L - d0 - d1) / v;
    else {
      const vp = Math.sqrt(Math.max(0, (2 * a * L + v0 * v0 + v1 * v1) / 2)); // triangle profile
      t += Math.max(0, vp - v0) / a + Math.max(0, vp - v1) / a;
    }
  }
  return { seconds: (t + dwell) * (dyn.factor || 1), cutLength: cut };
}

export function bounds(moves) {
  const b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < moves.length; i += 4) {
    if (moves[i] === 4) continue;
    for (let a = 0; a < 3; a++) { const v = moves[i + 1 + a]; if (v < b.min[a]) b.min[a] = v; if (v > b.max[a]) b.max[a] = v; }
  }
  return b;
}
