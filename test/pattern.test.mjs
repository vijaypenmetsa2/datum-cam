// Pattern / mirror copies of an operation. Run: node test/pattern.test.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { opDefaults } from '../public/js/ops.js';

const replies = [];
globalThis.self = { postMessage: m => replies.push(m) };
await import('../public/js/cam/worker.js');
const call = msg => {
  replies.length = 0;
  globalThis.self.onmessage({ data: { id: 1, ...msg } });
  const r = replies[0];
  if (!r?.ok) throw new Error(r?.error || 'worker gave no reply');
  return r;
};

const buf = fs.readFileSync(new URL('../assets/demo/circle-diamond-square.stl', import.meta.url));
const nT = buf.readUInt32LE(80), T = new Float32Array(nT * 9);
for (let t = 0; t < nT; t++) for (let k = 0; k < 9; k++) T[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
const part = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
for (let i = 0; i < T.length; i += 3) {
  part.xmin = Math.min(part.xmin, T[i]); part.xmax = Math.max(part.xmax, T[i]);
  part.ymin = Math.min(part.ymin, T[i + 1]); part.ymax = Math.max(part.ymax, T[i + 1]);
  part.zmin = Math.min(part.zmin, T[i + 2]); part.zmax = Math.max(part.zmax, T[i + 2]);
}
const stock = { xmin: part.xmin - 2, ymin: part.ymin - 2, zmin: part.zmin, xmax: part.xmax + 2, ymax: part.ymax + 2, zmax: part.zmax + 1 };
const machine = { maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5 };
const tool = { type: 'flat', diameter: 6, fluteLength: 15, stickout: 60, holder: { diameter: 20, length: 40 } };
call({ cmd: 'setModel', tris: T, bounds: part });
const gen = (type, params = {}, t = tool) => call({ cmd: 'generate', op: { type, params: { ...opDefaults(type), ...params } }, tool: t, machine, stock, fixtures: [] });

const bounds = m => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (let i = 0; i < m.length; i += 4) { if (m[i] === 4) continue; b[0] = Math.min(b[0], m[i + 1]); b[1] = Math.min(b[1], m[i + 2]); b[2] = Math.max(b[2], m[i + 1]); b[3] = Math.max(b[3], m[i + 2]); } return b; };
const cutLen = m => { let L = 0, p = null; for (let i = 0; i < m.length; i += 4) { if (m[i] === 4) continue; if (p && m[i] !== 0) L += Math.hypot(m[i + 1] - p[0], m[i + 2] - p[1], m[i + 3] - p[2]); p = [m[i + 1], m[i + 2], m[i + 3]]; } return L; };
const checksum = moves => { let h = 2166136261 >>> 0; for (let i = 0; i < moves.length; i++) h = Math.imul(h ^ (Math.round(moves[i] * 1e4) | 0), 16777619) >>> 0; return h; };

const base = gen('contour2d', {});
const bb = bounds(base.moves), L0 = cutLen(base.moves);
assert.ok(L0 > 50);

// none == absent
assert.equal(checksum(gen('contour2d', { patternType: 'none', patternCountX: 3 }).moves), checksum(base.moves), 'none must be identical');

// grid 2x1
const grid = gen('contour2d', { patternType: 'grid', patternCountX: 2, patternCountY: 1, patternDX: 60, patternDY: 0 });
const gb = bounds(grid.moves);
assert.ok(Math.abs((gb[2] - gb[0]) - ((bb[2] - bb[0]) + 60)) < 0.5, `grid width ${gb[2] - gb[0]}`);
const ratio = cutLen(grid.moves) / L0;
assert.ok(ratio > 1.8 && ratio < 2.3, `grid cut length ratio ${ratio}`);
assert.ok(grid.warnings.some(w => /outside the stock/.test(w)), 'copies outside stock must warn');

// circular x4 about stock centre
const circ = gen('contour2d', { patternType: 'circular', patternCount: 4, patternAngle: 360 });
const cb = bounds(circ.moves);
const cx = (stock.xmin + stock.xmax) / 2, cy = (stock.ymin + stock.ymax) / 2;
assert.ok(Math.abs((cb[0] + cb[2]) / 2 - cx) < 0.5 && Math.abs((cb[1] + cb[3]) / 2 - cy) < 0.5, 'circular copies centred on stock centre');
const cr = cutLen(circ.moves) / L0;
assert.ok(cr > 3.6 && cr < 4.6, `circular ratio ${cr}`);

// mirror X: same cut length x2, symmetric about the stock centre line, climb preserved (loop winding)
const mir = gen('contour2d', { patternType: 'mirror', mirrorAxis: 'X', mirrorKeepOriginal: true });
const mb = bounds(mir.moves);
assert.ok(Math.abs((mb[0] + mb[2]) / 2 - cx) < 0.5, 'mirror bounds symmetric');
const mr = cutLen(mir.moves) / L0;
assert.ok(mr > 1.8 && mr < 2.3, `mirror ratio ${mr}`);
// split the cutting moves into closed loops (consecutive non-rapid runs) and compare winding of original vs mirror copy
const loops = m => { const out = []; let cur = []; for (let i = 0; i < m.length; i += 4) { if (m[i] === 0 || m[i] === 4) { if (cur.length > 8) out.push(cur); cur = []; continue; } cur.push([m[i + 1], m[i + 2]]); } if (cur.length > 8) out.push(cur); return out; };
const area = l => { let a = 0; for (let i = 0; i < l.length; i++) { const p = l[i], q = l[(i + 1) % l.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
const w0 = loops(base.moves).map(l => Math.sign(area(l)));
const wm = loops(mir.moves).map(l => Math.sign(area(l)));
assert.ok(w0.length > 0 && wm.length === 2 * w0.length, `loops ${w0.length} vs ${wm.length}`);
const sum = a => a.reduce((s, v) => s + v, 0);
assert.equal(sum(wm.slice(w0.length)), sum(w0), 'mirrored copy keeps the same winding (climb preserved)');
assert.equal(sum(wm.slice(0, w0.length)), sum(w0));

// mirror without original: only the mirrored copy
const mo = gen('contour2d', { patternType: 'mirror', mirrorAxis: 'Y', mirrorKeepOriginal: false });
const mob = bounds(mo.moves);
assert.ok(Math.abs((mob[1] + mob[3]) / 2 - (2 * cy - (bb[1] + bb[3]) / 2)) < 0.5, 'mirrored-only centre');

// drill: holes double
const drillTool = { type: 'drill', diameter: 3, angle: 118, fluteLength: 15, stickout: 40 };
const d0 = gen('drill', {}, drillTool);
const count = m => { let c = 0; for (let i = 0; i < m.length; i += 4) if (m[i] === 2) c++; return c; };
if (count(d0.moves) > 0) {
  const d2 = gen('drill', { patternType: 'grid', patternCountX: 2, patternCountY: 1, patternDX: 5, patternDY: 0 }, drillTool);
  assert.equal(count(d2.moves), 2 * count(d0.moves), 'hole count doubles');
} else console.log('note: demo part has no holes; drill check skipped');

console.log('pattern.test.mjs: all checks passed');
