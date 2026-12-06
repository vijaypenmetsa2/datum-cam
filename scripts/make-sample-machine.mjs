// Generates samples/demo-router.stl: a simple gantry CNC router built from boxes/cylinders.
// Run: node scripts/make-sample-machine.mjs
import fs from 'node:fs';

const tris = [];
function box(x0, y0, z0, x1, y1, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) tris.push([v[a], v[b], v[c]], [v[a], v[c], v[d]]);
}
function cyl(cx, cy, z0, z1, r, n = 32) {
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n, b = 2 * Math.PI * (i + 1) / n;
    const p = [cx + r * Math.cos(a), cy + r * Math.sin(a)], q = [cx + r * Math.cos(b), cy + r * Math.sin(b)];
    tris.push([[p[0], p[1], z0], [q[0], q[1], z0], [q[0], q[1], z1]], [[p[0], p[1], z0], [q[0], q[1], z1], [p[0], p[1], z1]]);
    tris.push([[cx, cy, z0], [q[0], q[1], z0], [p[0], p[1], z0]], [[cx, cy, z1], [p[0], p[1], z1], [q[0], q[1], z1]]);
  }
}
// frame and bed (bed top at z=90)
box(0, 0, 0, 1000, 80, 80); box(0, 820, 0, 1000, 900, 80); box(0, 0, 0, 80, 900, 80); box(920, 0, 0, 1000, 900, 80);
box(80, 80, 60, 920, 820, 90);                       // spoilboard
for (let x = 150; x < 900; x += 150) box(x, 80, 40, x + 30, 820, 60); // cross supports
// Y rails on side frames
box(10, 0, 80, 60, 900, 110); box(940, 0, 80, 990, 900, 110);
// gantry at y = 420
box(0, 400, 110, 70, 500, 330); box(930, 400, 110, 1000, 500, 330);   // uprights
box(0, 400, 330, 1000, 480, 420);                                       // X beam
// Z carriage + spindle at x = 500
box(450, 360, 220, 560, 400, 450);
cyl(505, 330, 170, 330, 40);                                            // 80 mm spindle
cyl(505, 330, 150, 170, 14);                                            // collet nut
cyl(505, 330, 125, 150, 3);                                             // tool

const buf = Buffer.alloc(84 + tris.length * 50);
buf.writeUInt32LE(tris.length, 80);
let o = 84;
for (const t of tris) { o += 12; for (const p of t) for (const v of p) { buf.writeFloatLE(v, o); o += 4; } o += 2; }
fs.mkdirSync(new URL('../samples/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../samples/demo-router.stl', import.meta.url), buf);
console.log(`wrote samples/demo-router.stl (${tris.length} triangles)`);
