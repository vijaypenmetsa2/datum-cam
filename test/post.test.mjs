// Post-processor checks: number formatting, feeds, tool changes, WCS shift.
// Run: node test/post.test.mjs
import assert from 'node:assert/strict';
import { postProcess, POSTS } from '../public/js/post.js';

const mv = (...m) => new Float32Array(m.flat());
const entries = [
  { op: { name: 'A', type: 'face', feeds: { rpm: 18000, feed: 1000, plunge: 250, ramp: 500 } }, tool: { number: 1, diameter: 6, type: 'flat' },
    moves: mv([0, 0, 0, 10], [0, 0, 0, 1], [2, 0, 0, -1], [1, 10, 0, -1], [3, 20, 0, -1.5], [0, 20, 0, 10]) },
  { op: { name: 'B', type: 'drill', feeds: { rpm: 8000, feed: 480, plunge: 480 } }, tool: { number: 6, diameter: 5, type: 'drill' },
    moves: mv([0, 5, 5, 10], [2, 5, 5, -5], [4, 0.5, 0, -5], [0, 5, 5, 10]) },
];
for (const post of Object.keys(POSTS)) {
  const g = postProcess(entries, { post, units: 'mm', programName: 'test', wcs: [0, 0, 0], safeZ: 15 });
  assert.match(g, /F1000\b/, `${post}: cut feed`);
  assert.match(g, /F250\b/, `${post}: plunge feed`);
  assert.match(g, /F500\b/, `${post}: ramp feed`);
  assert.match(g, /S18000 M3/, `${post}: spindle`);
  assert.match(g, /X10\b/, `${post}: integer coordinate`);
  assert.match(g, /Z-1\.5\b/, `${post}: decimal coordinate`);
  assert.match(g, /M30/, `${post}: program end`);
  if (POSTS[post].toolChange === 'M6') assert.match(g, /T6 M6/, `${post}: tool change`);
  else assert.match(g, /M0/, `${post}: manual tool change pause`);
}
const shifted = postProcess(entries, { post: 'grbl', units: 'mm', wcs: [10, 0, 5], safeZ: 15 });
assert.match(shifted, /X0 /, 'WCS shift X');
const inch = postProcess(entries, { post: 'linuxcnc', units: 'inch', wcs: [0, 0, 0], safeZ: 15 });
assert.match(inch, /G20/); assert.match(inch, /F39\.37\b/, 'inch feed');
console.log('post tests passed for', Object.keys(POSTS).join(', '));

// touch-plate probe at tool changes (GRBL-family uses G38.2, then G10 L20 sets Z from the plate)
const probe = postProcess(entries, { post: 'grblHAL', units: 'mm', wcs: [0, 0, 0], safeZ: 15, toolChange: 'probe', probe: { x: 5, y: 6, plate: 15, feed: 100, depth: 30 } });
assert.match(probe, /G0 X5 Y6/, 'probe: move to plate');
assert.match(probe, /G38\.2 Z-30 F100/, 'probe: probe move');
assert.match(probe, /G10 L20 P1 Z15/, 'probe: set Z from plate');
assert.ok((probe.match(/\bM0\b/g) || []).length >= 2, 'probe: pauses for tool + plate removal');
assert.doesNotMatch(probe, /T6 M6/, 'probe mode replaces M6');
const machProbe = postProcess(entries, { post: 'mach', units: 'mm', wcs: [0, 0, 0], safeZ: 15, toolChange: 'probe' });
assert.match(machProbe, /G31 Z-30/, 'Mach uses G31');
console.log('probe tool-change tests passed');
