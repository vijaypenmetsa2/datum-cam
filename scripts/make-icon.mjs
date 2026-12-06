// Generates build/icon.png (512x512) — orange rounded tile with a white "D" (Datum CAM).
import fs from 'node:fs';
import zlib from 'node:zlib';

const S = 512, px = Buffer.alloc(S * S * 4);
const segDist = (x, y, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - ax - dx * t, y - ay - dy * t);
};
const strokes = [[175, 135, 175, 377], [175, 135, 250, 135], [175, 377, 250, 377]];
for (let k = 0; k < 32; k++) {
  const a0 = -Math.PI / 2 + Math.PI * k / 32, a1 = -Math.PI / 2 + Math.PI * (k + 1) / 32;
  strokes.push([250 + 110 * Math.cos(a0), 256 + 121 * Math.sin(a0), 250 + 110 * Math.cos(a1), 256 + 121 * Math.sin(a1)]);
}
for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
  // rounded square mask with 1px anti-aliasing
  const r = 110, m = 16, cx = Math.min(Math.max(x, m + r), S - m - r), cy = Math.min(Math.max(y, m + r), S - m - r);
  const tile = Math.max(0, Math.min(1, r - Math.hypot(x - cx, y - cy) + 0.5));
  const g = y / S;
  let R = 255 * (1 - g * 0.05), G = 154 - 60 * g, B = 77 - 65 * g;
  const d = Math.min(...strokes.map(s => segDist(x, y, ...s)));
  const ink = Math.max(0, Math.min(1, 26 - d + 0.5));
  R = R + (255 - R) * ink; G = G + (255 - G) * ink; B = B + (255 - B) * ink;
  const o = (y * S + x) * 4;
  px[o] = R; px[o + 1] = G; px[o + 2] = B; px[o + 3] = 255 * tile;
}
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
fs.mkdirSync(new URL('../build/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../build/icon.png', import.meta.url), png);
console.log('wrote build/icon.png');
