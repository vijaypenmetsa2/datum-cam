import assert from 'node:assert/strict';
import { OPS, opDefaults } from '../public/js/ops.js';
import { findMatchingTool, resetPartParams, makeTemplate, validateTemplate, toolSpec } from '../public/js/templates.js';

const tools = [{ id: 'a', type: 'flat', diameter: 6, number: 1 }, { id: 'b', type: 'bull', diameter: 6, cornerRadius: 1, number: 2 }, { id: 'c', type: 'vbit', diameter: 12, angle: 60, number: 3 }];
assert.equal(findMatchingTool(tools, { type: 'flat', diameter: 6.005 }).id, 'a');
assert.equal(findMatchingTool(tools, { type: 'bull', diameter: 6, cornerRadius: 1 }).id, 'b');
assert.equal(findMatchingTool(tools, { type: 'flat', diameter: 8 }), null);
assert.equal(findMatchingTool(tools, { type: 'vbit', diameter: 12, angle: 90 }), null);
assert.equal(findMatchingTool(tools, null), null);

// picked points + heights reset
let r = resetPartParams('drill', { holeSelect: 'picked points', path: [[1, 2, 3]], top: 5, bottom: -3 }, OPS, opDefaults);
assert.equal(r.params.holeSelect, 'all detected'); assert.deepEqual(r.params.path, []);
assert.equal(r.params.top, null); assert.equal(r.params.bottom, null);
assert.ok(r.reset.includes('heights') && r.reset.includes('picked holes'));
r = resetPartParams('contour2d', { tabPoints: [[1, 1]], tabs: true, top: null }, OPS, opDefaults);
assert.deepEqual(r.params.tabPoints, []); assert.equal(r.params.tabs, true); assert.ok(!r.reset.includes('heights'));

// round trip
const ops = [{ type: 'face', name: 'Face', toolId: 'a', params: { top: 2 }, feeds: { feed: 1000 }, feedsAuto: true, reason: 'x' }, { type: 'face', name: 'M', toolId: null, params: {}, feeds: {} }];
const t = makeTemplate('T1', ops, tools, '2026-01-01');
assert.equal(t.ops[0].tool.type, 'flat'); assert.equal(t.ops[1].tool, null);
const back = validateTemplate(JSON.parse(JSON.stringify(t)), OPS);
assert.deepEqual(back.template, t); assert.equal(back.warnings.length, 0);

// unknown types skipped, bad format rejected
const bad = validateTemplate({ ...t, ops: [...t.ops, { type: 'warp9', name: 'x' }] }, OPS);
assert.equal(bad.template.ops.length, 2); assert.equal(bad.warnings.length, 1);
assert.throws(() => validateTemplate({ format: 'nope' }, OPS));
assert.deepEqual(toolSpec({ id: 'z', type: 'flat', diameter: 3, junk: 1 }), { type: 'flat', diameter: 3 });
console.log('templates tests passed');
