import assert from 'node:assert/strict';
import { leftoverReport } from '../public/js/cam/leftover.js';

const nx = 60, ny = 40;
const partZ = new Float32Array(nx * ny), h = new Float32Array(nx * ny);
// part: left half is a 10 mm high block (x < 30), right half is floor at 0
for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) partZ[j * nx + i] = i < 30 ? 10 : 0;

// exact part
for (let k = 0; k < h.length; k++) h[k] = partZ[k];
let r = leftoverReport({ h, partZ, nx, ny, res: 1 });
assert.equal(r.total, 0);
assert.equal(r.walls.cells + r.floors.cells, 0);

// a 3-cell skin left standing beside the block's wall (cells 30-32 at the block's height): skin is
// 3 cells thick; the cell touching the wall is grid aliasing and not counted. 0.3 on the far floor.
for (let j = 0; j < ny; j++) { for (const i of [30, 31, 32]) h[j * nx + i] = 10; h[j * nx + 50] = 0.3; }
r = leftoverReport({ h, partZ, nx, ny, res: 1, maxSkin: 5 });
assert.ok(Math.abs(r.walls.maxMm - 3) < 1e-4, 'walls ' + r.walls.maxMm);
assert.ok(Math.abs(r.floors.maxMm - 0.3) < 1e-4, 'floors ' + r.floors.maxMm);
assert.equal(r.walls.cells, 2 * ny);
assert.equal(r.floors.cells, ny);
assert.equal(r.total, 3 * ny);
assert.ok(r.excess instanceof Float32Array && r.excess.length === nx * ny);
assert.ok(Math.abs(r.excess[5 * nx + 32] - 3) < 1e-4, 'wall skin excess ' + r.excess[5 * nx + 32]);
assert.ok(Math.abs(r.excess[5 * nx + 31] - 2) < 1e-4);
assert.equal(r.excess[5 * nx + 30], 0); // aliasing cell skipped
assert.ok(Math.abs(r.excess[5 * nx + 50] - 0.3) < 1e-4, 'floor excess');
assert.equal(r.excess[5 * nx + 10], 0);
for (let k = 0; k < r.excess.length; k++) assert.ok(r.mask[k] ? r.excess[k] > 0 : r.excess[k] === 0);

// a 1-cell sliver at the wall edge is aliasing: nothing reported
const h1 = Float32Array.from(partZ); for (let j = 0; j < ny; j++) h1[j * nx + 30] = 10;
assert.equal(leftoverReport({ h: h1, partZ, nx, ny, res: 1 }).total, 0);

// non-finite part cells are ignored
const pz2 = Float32Array.from(partZ);
for (let j = 0; j < ny; j++) for (const i of [30, 31, 32, 50]) pz2[j * nx + i] = i === 50 ? NaN : -Infinity;
r = leftoverReport({ h, partZ: pz2, nx, ny, res: 1, maxSkin: 5 });
assert.equal(r.floors.cells, 0);
assert.equal(r.walls.cells, 0);

// intended-cut cells are skipped
r = leftoverReport({ h, partZ, nx, ny, res: 1, maxSkin: 5, intended: k => k % nx === 50 });
assert.equal(r.floors.cells, 0);
assert.equal(r.walls.cells, 2 * ny);

// a skin that also stands 0.3 mm above the wall top (axial stock-to-leave) is still a wall skin, and
// a 0.3 mm strip at the foot of the wall is floor stock
const h3 = Float32Array.from(partZ);
for (let j = 0; j < ny; j++) { for (const i of [30, 31, 32]) h3[j * nx + i] = 10.3; h3[j * nx + 33] = 0.3; }
r = leftoverReport({ h: h3, partZ, nx, ny, res: 1, maxSkin: 5 });
assert.ok(Math.abs(r.walls.maxMm - 3) < 1e-4, 'walls ' + r.walls.maxMm);
assert.ok(Math.abs(r.floors.maxMm - 0.3) < 1e-4, 'floors ' + r.floors.maxMm);

console.log('leftover tests passed');
