// Minimum stickout check (holder clearance). Run: node test/stickout.test.mjs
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
call({ cmd: 'setModel', tris: T, bounds: part });
const gen = (type, params, t) => call({ cmd: 'generate', op: { type, params: { ...opDefaults(type), ...params } }, tool: t, machine, stock, fixtures: [] });


const mk = stickout => ({ type: 'flat', diameter: 6, fluteLength: 4, stickout, holder: { diameter: 35, length: 45 } });
const short = gen('contour', {}, mk(5));
assert.ok(short.stickoutNeeded > 5, `needed ${short.stickoutNeeded}`);
assert.ok(short.warnings.some(w => /Holder would hit/.test(w)), 'short tool warns');
const long = gen('contour', {}, mk(40));
assert.ok(long.stickoutNeeded > 0 && long.stickoutNeeded <= 40);
assert.ok(!long.warnings.some(w => /Holder would hit/.test(w)), 'long tool does not warn');
console.log('stickout.test.mjs: all checks passed (needed ' + short.stickoutNeeded + ' mm)');
