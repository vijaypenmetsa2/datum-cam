import assert from 'node:assert/strict';
import * as THREE from 'three';
import { DEFAULT_SPEC, normalizeSpec, specFromNumbers, envelopeOf, tipZRange, buildMachine, machinePose, applyPose, gantryClearanceIssue } from '../public/js/machinemodel.js';

const near = (a, b, m) => assert.ok(Math.abs(a - b) < 0.01, `${m}: ${a} vs ${b}`);

// garbage never throws, always finite
for (const g of [null, undefined, 'x', 5, NaN, [], { travel: 'a', bed: null, colors: 7, spindle: { dia: NaN }, type: 42 }, { frame: { w: Infinity }, clearance: -1e9 }]) {
  for (const o of [undefined, null, 'z', { travel: { x: NaN, y: 'q' }, clearance: NaN }]) {
    const s = normalizeSpec(g, o);
    const walk = (v) => { if (typeof v === 'number') assert.ok(Number.isFinite(v)); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
    walk(s);
    assert.ok(['gantry', 'moving-table'].includes(s.type));
    for (const c of Object.values(s.colors)) assert.match(c, /^#[0-9a-f]{6}$/);
  }
}
assert.equal(normalizeSpec({ type: 'bogus' }).type, 'gantry');
assert.equal(normalizeSpec({ colors: { bed: 'red' } }).colors.bed, DEFAULT_SPEC.colors.bed);
assert.equal(normalizeSpec({ colors: { bed: '#AABBCC' } }).colors.bed, '#aabbcc');

// user numbers override AI
const ai = { travel: { x: 1, y: 2, z: 3 }, clearance: 999, bed: { w: 100, d: 100, z: 120 }, spindle: { dia: 65, len: 180 } };
const spec = normalizeSpec(ai, { travel: { x: 600, y: 500, z: 90 }, clearance: 140 });
assert.deepEqual(spec.travel, { x: 600, y: 500, z: 90 });
assert.equal(spec.clearance, 140);
assert.ok(spec.bed.w >= 600 && spec.bed.d >= 500 && spec.frame.w >= spec.bed.w);
assert.deepEqual(specFromNumbers({ travel: { x: 700, y: 600, z: 80 }, clearance: 120 }).travel, { x: 700, y: 600, z: 80 });

const env = envelopeOf(spec);
near(env.max[0] - env.min[0], 600, 'env x'); near(env.max[1] - env.min[1], 500, 'env y'); near(env.max[2] - env.min[2], 90, 'env z');
assert.equal(env.tableZ, spec.bed.z);
const tz = tipZRange(spec); near(tz.top - tz.bottom, 90, 'tipZ');

assert.equal(gantryClearanceIssue(spec, spec.bed.z + 140), null);
const iss = gantryClearanceIssue(spec, spec.bed.z + 150);
near(iss.overBy, 10, 'overBy'); near(iss.beamBottomZ, spec.bed.z + 140, 'beamBottomZ');

for (const type of ['gantry', 'moving-table']) {
  const sp = normalizeSpec({ ...ai, type }, { travel: { x: 600, y: 500, z: 90 }, clearance: 140 });
  const rig = buildMachine(THREE, sp);
  const e = envelopeOf(sp);
  // beam bottom
  let beam; rig.root.traverse((o) => { if (o.name === 'beam') beam = o; });
  applyPose(rig, e.min[0], e.min[1], e.max[2]);
  rig.root.updateMatrixWorld(true);
  near(new THREE.Box3().setFromObject(beam).min.z, sp.bed.z + 140, type + ' beam bottom');
  let tool; rig.zGroup.traverse((o) => { if (o.name === 'tool') tool = o; });
  for (const t of [[e.min[0], e.min[1], e.max[2]], [e.max[0], e.max[1], e.min[2]], [e.max[0], e.min[1], e.min[2]], [(e.min[0] + e.max[0]) / 2, e.max[1], e.max[2]]]) {
    applyPose(rig, ...t);
    rig.root.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(tool);
    const c = bb.getCenter(new THREE.Vector3());
    const rel = [c.x - rig.yGroup.position.x * 0, c.y, bb.min.z];
    if (type === 'moving-table') rel[1] = c.y - rig.yGroup.position.y; // tool relative to bed
    near(rel[0], t[0], type + ' x'); near(rel[1], t[1], type + ' y'); near(rel[2], t[2], type + ' z');
  }
  const p = machinePose(sp, e.max[0], e.max[1], e.min[2]);
  near(p.y[1], (type === 'gantry' ? 1 : -1) * 500, type + ' pose y');
}
console.log('machinemodel tests passed');
