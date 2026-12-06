// Toolpath worker: keeps the part mesh, builds heightmaps, runs strategies off the UI thread.
import { buildHeightmap } from './field.js';
import { runStrategy, resolveParams } from './strategies.js';
import { link, orderPasses, packMoves } from './link.js';
import { partSummary } from './features.js';

let model = null;          // { tris: Float32Array, bounds }
const hmCache = new Map(); // key -> heightmap

function gridBounds(stock, margin) {
  return { xmin: stock.xmin - margin, ymin: stock.ymin - margin, xmax: stock.xmax + margin, ymax: stock.ymax + margin };
}

function heightmap(stock, margin, res) {
  const key = `${res.toFixed(4)}|${margin.toFixed(2)}|${stock.xmin},${stock.ymin},${stock.xmax},${stock.ymax}`;
  if (!hmCache.has(key)) {
    if (hmCache.size > 6) hmCache.delete(hmCache.keys().next().value);
    hmCache.set(key, buildHeightmap(model.tris, gridBounds(stock, margin), res));
  }
  return hmCache.get(key);
}

function autoRes(type, tool, q, stock, margin) {
  const D = tool.diameter;
  const finishing = !['face', 'adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'drill', 'bore', 'thread', 'circular'].includes(type);
  let r = Number(q.resolution) > 0 ? Number(q.resolution) : (finishing ? Math.min(D / 24, Math.max(q.stepover / 3, 0.05)) : Math.min(D / 12, Math.max(q.stepover / 2, 0.1)));
  r = Math.max(0.04, Math.min(r, 1));
  const area = (stock.xmax - stock.xmin + 2 * margin) * (stock.ymax - stock.ymin + 2 * margin);
  const flat = !['ball', 'bull', 'vbit', 'chamfer', 'spot', 'drill'].includes(tool.type);
  // keep the work bounded: cells <= 1.6M and (for non-flat tools) cells * footprint <= 6e8
  for (let i = 0; i < 40; i++) {
    const cells = area / (r * r);
    const foot = flat ? 1 : Math.PI * Math.pow(D / 2 / r, 2);
    if (cells <= 1.6e6 && cells * foot <= 6e8) break;
    r *= 1.15;
  }
  return r;
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.cmd === 'setModel') {
      model = { tris: msg.tris, bounds: msg.bounds };
      hmCache.clear();
      self.postMessage({ id: msg.id, ok: true });
    } else if (msg.cmd === 'analyze') {
      if (!model) throw new Error('No part loaded');
      const res = Math.max(0.1, Math.sqrt((msg.stock.xmax - msg.stock.xmin) * (msg.stock.ymax - msg.stock.ymin) / 400000));
      const h = heightmap(msg.stock, 2, res);
      self.postMessage({ id: msg.id, ok: true, summary: partSummary(h, model.bounds, msg.stock) });
    } else if (msg.cmd === 'generate') {
      if (!model) throw new Error('No part loaded');
      const t0 = performance.now();
      const { op, tool, machine, stock } = msg;
      const { q, warn } = resolveParams(op.type, op.params || {}, tool, machine || {});
      const margin = tool.diameter / 2 + 3;
      const res = autoRes(op.type, tool, q, stock, margin);
      const H = heightmap(stock, margin, res);
      const ctx = { H, tool, q, stock, part: model.bounds, warn, holes: null };
      const out = runStrategy(op.type, ctx);
      let moves;
      if (out.moves) moves = out.moves;
      else {
        let passes = out.passes.filter(p => p.pts && p.pts.length >= 2);
        if (out.ordered === 'nn') passes = orderPasses(passes, [stock.xmin, stock.ymin]);
        else if (out.ordered === 'level') {
          const byLevel = new Map();
          for (const p of passes) (byLevel.get(p.level) || byLevel.set(p.level, []).get(p.level)).push(p);
          let cur = [stock.xmin, stock.ymin]; passes = [];
          for (const lv of [...byLevel.keys()].sort((a, b) => b - a)) {
            const o = orderPasses(byLevel.get(lv), cur);
            passes.push(...o);
            const last = o[o.length - 1]; cur = last.closed ? last.pts[0] : last.pts[last.pts.length - 1];
          }
        } else if (out.ordered === 'group' || out.ordered === 'ring') {
          // keep level order (by zTop/z) but nearest-neighbour inside each group
          const key = p => `${p.pts[0][2].toFixed(4)}|${out.ordered === 'group' ? p.group : p.ring}`;
          const groups = [];
          const map = new Map();
          for (const p of passes) { const k = key(p); if (!map.has(k)) { map.set(k, []); groups.push(k); } map.get(k).push(p); }
          let cur = [stock.xmin, stock.ymin]; passes = [];
          for (const k of groups) {
            const o = orderPasses(map.get(k), cur);
            passes.push(...o);
            const last = o[o.length - 1]; cur = last.closed ? last.pts[0] : last.pts[last.pts.length - 1];
          }
        }
        moves = link(passes, {
          safeZ: stock.zmax + q.clearance, retractZ: stock.zmax + q.retract, cl: out.cl,
          stayDown: out.stayDown || 0, rampAngle: q.rampAngle, feedClear: 1, maxStep: q.stepdown,
        });
      }
      const packed = packMoves(moves);
      self.postMessage({
        id: msg.id, ok: true, moves: packed, warnings: warn,
        resolved: { stepover: q.stepover, stepdown: q.stepdown, resolution: res, clearanceZ: stock.zmax + q.clearance, retractZ: stock.zmax + q.retract },
        ms: Math.round(performance.now() - t0),
      }, [packed.buffer]);
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String(err && err.stack || err) });
  }
};
