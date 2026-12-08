// Smart operation order. Run: node test/order.test.mjs
import { smartOrder, toolChanges } from '../public/js/order.js';

let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fail++; };
const op = (id, type, toolId, params = {}) => ({ id, type, toolId, params, name: id });
const tools = { T1: { type: 'flat' }, T2: { type: 'flat' }, T3: { type: 'spot' } };
const ctx = (extra = {}) => ({ tools, toolById: id => tools[id], summary: {}, thinWalls: [], ...extra });
const run = (ops, c = ctx()) => smartOrder(ops, c);
const idx = (r, id) => r.order.indexOf(id);

const scrambled = [
  op('chamfer', 'chamfer2d', 'T3'), op('drill', 'drill', 'T2'), op('floor', 'flat', 'T2'), op('wall', 'contour2d', 'T2'),
  op('rest', 'adaptive', 'T2', { restOnly: 1 }), op('rough', 'adaptive2d', 'T1'), op('face', 'face', 'T1'),
];
let r = run(scrambled);
check(r.order.join() === 'face,rough,rest,wall,floor,drill,chamfer', 'scrambled list -> face, rough, rest, wall, floor, holes, chamfer: ' + r.order.join());
check(r.reasons.length > 0, 'reasons given for moved ops');

const mixed = [op('a', 'adaptive2d', 'T1'), op('b', 'adaptive2d', 'T2'), op('c', 'adaptive2d', 'T1'), op('d', 'adaptive2d', 'T2')];
r = run(mixed);
check(r.order.join() === 'a,c,b,d' && toolChanges(mixed) === 3 && r.toolChangesAfter === 1, 'grouping by tool reduces changes 3 -> 1');
check(r.reasons.some(s => /saves 2 tool changes/.test(s)), 'tool-change reason');

r = run([op('chamfer', 'chamfer2d', 'T1'), op('rough', 'adaptive', 'T1'), op('wall', 'contour', 'T1')]);
check(r.order.at(-1) === 'chamfer', 'chamfer last');

r = run([op('thr', 'thread', 'T1'), op('bore', 'bore', 'T2'), op('dr', 'drill', 'T1')]);
check(idx(r, 'thr') > idx(r, 'bore') && idx(r, 'thr') > idx(r, 'dr'), 'thread after bore and drill');

r = run([op('drill', 'drill', 'T2'), op('spot', 'drill', 'T3'), op('rough', 'adaptive', 'T1')]);
check(r.order[0] === 'spot' && idx(r, 'rough') < idx(r, 'drill'), 'spot drill first, drilling after roughing');

const thin = [op('rough1', 'adaptive', 'T1'), op('rough2', 'adaptive2d', 'T2'), op('wall', 'contour2d', 'T2'), op('floor', 'flat', 'T2')];
r = run(thin, ctx({ thinWalls: [{ zmin: 0, zmax: 20, bbox: [0, 0, 1, 1] }] }));
check(idx(r, 'wall') === idx(r, 'rough2') + 1, 'thin wall finisher right after its roughing: ' + r.order.join());
check(thin[2].params.levelOrder === true, 'levelOrder set on the finisher');
check(r.reasons.some(s => /thin wall/.test(s)) || r.order.join() === 'rough1,rough2,wall,floor', 'thin-wall reason or already in place');

r = run([op('face', 'face', 'T1'), op('rough', 'adaptive', 'T1'), op('wall', 'contour', 'T1'), op('floor', 'flat', 'T1'), op('drill', 'drill', 'T2'), op('chamfer', 'chamfer2d', 'T2')]);
check(r.reasons.length === 0 && r.order.join() === 'face,rough,wall,floor,drill,chamfer', 'already-good order is stable, no reasons');

const man = id => ({ id, type: 'manual', toolId: null, params: {}, name: id });
r = run([man('m0'), op('chamfer', 'chamfer2d', 'T3'), op('wall', 'contour2d', 'T2'), man('m1'), man('m2'), op('rough', 'adaptive2d', 'T1')]);
check(r.order.join() === 'm0,rough,wall,m1,m2,chamfer', 'manual steps stay right after the op that preceded them (first stays first): ' + r.order.join());
r = run([op('rough', 'adaptive2d', 'T1'), man('pause'), op('drill', 'drill', 'T2')]);
check(r.order.join() === 'rough,pause,drill' && r.reasons.length === 0, 'manual between two ops in order is untouched');
r = run([op('tp', 'tap', 'T2'), op('dr', 'drill', 'T2'), op('rough', 'adaptive', 'T1')]);
check(idx(r, 'tp') > idx(r, 'dr'), 'tap after drilling');

process.exit(fail ? 1 : 0);
