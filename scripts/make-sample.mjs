// Generates samples/demo-part.stl: a closed solid built from a height function.
// Run: node scripts/make-sample.mjs
import fs from 'node:fs';

const W = 80, L = 50, res = 0.4;
function h(x, y) {
  if (x < 0 || y < 0 || x > W || y > L) return 0;
  for (const [cx, cy, r] of [[10, 10, 3.25], [70, 10, 3.25], [10, 40, 3.25], [70, 40, 3.25]]) if (Math.hypot(x - cx, y - cy) < r) return 0;
  if (Math.hypot(x - 22, y - 25) < 6) return 10;                       // counterbore floor
  if (Math.hypot(x - 22, y - 25) < 9) return 14;                       // counterbore step
  const px = 48, py = 25;
  if (Math.abs(x - px) < 9 && Math.abs(y - py) < 13) {                // pocket with rounded corners
    const dx = Math.max(Math.abs(x - px) - 5, 0), dy = Math.max(Math.abs(y - py) - 9, 0);
    if (Math.hypot(dx, dy) < 4) return 8;
  }
  const d = Math.hypot(x - 66, y - 25);
  if (d < 8) return 20 + Math.sqrt(64 - d * d) * 0.6;                  // dome
  return 20;
}
const nx = Math.round(W / res), ny = Math.round(L / res);
const H = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny) ? 0 : h((i + 0.5) * res, (j + 0.5) * res);
const tris = [];
const quad = (a, b, c, d) => { tris.push([a, b, c], [a, c, d]); };
for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
  const z = H(i, j); if (z <= 0) continue;
  const x0 = i * res, x1 = x0 + res, y0 = j * res, y1 = y0 + res;
  // smooth top: average corner heights of solid neighbours
  const cz = (a, b) => { let s = 0, n = 0; for (const [di, dj] of [[0, 0], [-1, 0], [0, -1], [-1, -1]]) { const v = H(a + di, b + dj); if (v > 0 && Math.abs(v - z) < 1.5) { s += v; n++; } } return n ? s / n : z; };
  quad([x0, y0, cz(i, j)], [x1, y0, cz(i + 1, j)], [x1, y1, cz(i + 1, j + 1)], [x0, y1, cz(i, j + 1)]);
  quad([x0, y0, 0], [x0, y1, 0], [x1, y1, 0], [x1, y0, 0]);
  // walls where neighbour is lower
  const walls = [[1, 0, [x1, y0], [x1, y1]], [-1, 0, [x0, y1], [x0, y0]], [0, 1, [x1, y1], [x0, y1]], [0, -1, [x0, y0], [x1, y0]]];
  for (const [di, dj, a, b] of walls) {
    const zn = H(i + di, j + dj);
    if (zn >= z - 1.5 && zn > 0) continue;
    const lo = zn > 0 ? zn : 0;
    quad([a[0], a[1], lo], [b[0], b[1], lo], [b[0], b[1], z], [a[0], a[1], z]);
  }
}
const buf = Buffer.alloc(84 + tris.length * 50);
buf.write('Vanguard AI demo part', 0);
buf.writeUInt32LE(tris.length, 80);
let o = 84;
for (const [a, b, c] of tris) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const l = Math.hypot(...n) || 1;
  for (const val of [n[0] / l, n[1] / l, n[2] / l, ...a, ...b, ...c]) { buf.writeFloatLE(val, o); o += 4; }
  o += 2;
}
fs.mkdirSync(new URL('../samples/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../samples/demo-part.stl', import.meta.url), buf);
console.log(`wrote samples/demo-part.stl (${tris.length} triangles, ${(buf.length / 1e6).toFixed(1)} MB)`);
