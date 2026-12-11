import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { parseFirmware, mapToMachine, diffMachine, applyMachine } from '../public/js/ncsender.js';
import { validateHost, validatePort } from '../server/ncsender.js';
import { startServer } from '../server/index.js';

// parseFirmware shapes
const a = parseFirmware({ board: 'B', settings: { 110: '5000', '$111': { value: '4000' }, 999: 'abc' } });
assert.deepEqual(a.settings, { 110: 5000, 111: 4000 });
assert.equal(a.board, 'B');
const b = parseFirmware({ settings: [{ id: 110, value: '100' }, { key: '$111', value: 200 }, { setting: '112', value: 'x' }] });
assert.deepEqual(b.settings, { 110: 100, 111: 200 });
const c = parseFirmware({ groups: [{ name: 'g', settings: [{ id: '120', value: '500' }] }], settings: [{ name: 'g2', settings: [{ id: 121, value: '7' }] }] });
assert.deepEqual(c.settings, { 120: 500, 121: 7 });

// mapToMachine
const fw = parseFirmware({ board: 'BlackBox X32', protocol: 'grblHAL', settings: { 110: 5000, 111: 4000, 112: 1500, 120: 500, 121: 400, 122: 200, 11: 0.01, 130: 330, 131: 320, 132: 150, 30: 24000, 31: 8000, 13: 0, 22: 7, 341: 3 } });
const cur = { name: 'Generic CNC router', limits: { maxFeedXY: 3000, maxFeedZ: 1000, rapid: 3000, maxRPM: 24000, minRPM: 0, controller: 'grbl' }, accel: { x: 500, y: 500, z: 500 }, junction: 0.01, envelope: { max: [300, 320, 100] } };
const m = mapToMachine(fw, cur);
assert.equal(m.limits.maxFeedXY, 4000); assert.equal(m.limits.rapid, 4000);
assert.equal(m.limits.maxFeedZ, 1500); assert.equal(m.limits.maxRPM, 24000); assert.equal(m.limits.minRPM, 8000);
assert.equal(m.limits.controller, 'grblHAL');
assert.deepEqual(m.accel, { x: 500, y: 400, z: 200 });
assert.equal(m.junction, 0.01); assert.deepEqual(m.envelopeMax, [330, 320, 150]);
assert.equal(m.name, 'BlackBox X32');
assert.equal(m.info.toolChange, 3); assert.equal(m.info.homing, 7); assert.equal(m.info.inchReports, 0);
assert.match(m.info.toolChangeText, /current position/);
assert.equal(mapToMachine(fw, { ...cur, name: 'Mine' }).name, undefined);
const sparse = mapToMachine(parseFirmware({ settings: { 112: 900 } }), cur);
assert.deepEqual(Object.keys(sparse.limits), ['maxFeedZ', 'controller']); assert.equal(sparse.limits.controller, 'grbl');
assert.equal(sparse.accel, undefined); assert.equal(sparse.envelopeMax, undefined);

// diffMachine / applyMachine
const d = diffMachine(cur, m);
const keys = d.map(x => x.key).sort();
assert.deepEqual(keys, ['envelope.max.0', 'envelope.max.2', 'accel.y', 'accel.z', 'limits.controller', 'limits.maxFeedXY', 'limits.maxFeedZ', 'limits.minRPM', 'limits.rapid', 'name'].sort());
const x = d.find(r => r.key === 'envelope.max.0');
assert.deepEqual([x.label, x.from, x.to, x.unit], ['X travel', 300, 330, 'mm']);
assert.equal(diffMachine(cur, { junction: 0.01 + 1e-9 }).length, 0);
const cp = structuredClone(cur);
applyMachine(cp, m, ['envelope.max.0', 'accel.z', 'name']);
assert.deepEqual(cp.envelope.max, [330, 320, 100]); assert.equal(cp.accel.z, 200); assert.equal(cp.accel.y, 500); assert.equal(cp.name, 'BlackBox X32'); assert.equal(cp.limits.maxFeedXY, 3000);

// host validation
await assert.rejects(validateHost('8.8.8.8'));
await assert.rejects(validateHost('172.32.0.1'));
await assert.rejects(validateHost('bad host!'));
for (const h of ['192.168.1.20', '10.0.0.5', '172.16.5.5', '169.254.1.1', '127.0.0.1', 'localhost', '::1']) assert.equal(await validateHost(h), h);
assert.equal(validatePort(undefined), 8090); assert.throws(() => validatePort(70000)); assert.throws(() => validatePort('abc'));

// proxy round-trip
function fakeNc(withLoadTemp) {
  const app = express(); const seen = [];
  app.use(express.json());
  app.get('/api/cnc/status', (q, r) => r.json({ connected: true, status: 'Idle' }));
  app.get('/api/firmware', (q, r) => { seen.push('fw:' + (q.query.refresh || '')); r.json({ board: 'BlackBox X32', protocol: 'grblHAL', settings: { 110: { value: '5000' } } }); });
  app.get('/api/tools', (q, r) => r.json([{ id: 1 }]));
  app.post('/api/gcode-files/load-temp', (q, r) => withLoadTemp ? (seen.push('temp:' + q.body.filename + ':' + q.body.content), r.json({ ok: true })) : r.status(404).end());
  app.post('/api/gcode-files', express.raw({ type: '*/*', limit: '5mb' }), (q, r) => {
    seen.push('multipart:' + /multipart\/form-data/.test(q.get('content-type')) + ':' + q.body.toString().includes('G0 X1'));
    r.json({ ok: true });
  });
  return new Promise(res => { const s = http.createServer(app).listen(0, '127.0.0.1', () => res({ s, seen, port: s.address().port })); });
}
const f1 = await fakeNc(true), f2 = await fakeNc(false);
const appPort = await startServer(0);
const base = `http://127.0.0.1:${appPort}/api/ncsender`;
const get = async p => (await fetch(base + p)).json();
const post = async body => (await fetch(base + '/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

const st = await get(`/status?host=127.0.0.1&port=${f1.port}`);
assert.equal(st.ok, true); assert.equal(st.status.status, 'Idle');
const fwr = await get(`/firmware?host=127.0.0.1&port=${f1.port}&refresh=1`);
assert.equal(fwr.ok, true); assert.equal(parseFirmware(fwr.firmware).settings[110], 5000);
assert.ok(f1.seen.includes('fw:true'));
assert.equal((await get(`/tools?host=127.0.0.1&port=${f1.port}`)).tools[0].id, 1);
assert.deepEqual(await post({ host: '127.0.0.1', port: f1.port, content: 'G0 X1\n', filename: 't.nc' }), { ok: true });
assert.ok(f1.seen.includes('temp:t.nc:G0 X1\n'));
assert.deepEqual(await post({ host: '127.0.0.1', port: f2.port, content: 'G0 X1\n', filename: 't.nc' }), { ok: true });
assert.ok(f2.seen.includes('multipart:true:true'));
const bad = await fetch(`${base}/status?host=8.8.8.8`);
assert.equal(bad.status, 400); assert.equal((await bad.json()).ok, false);
const down = await get('/status?host=127.0.0.1&port=1');
assert.equal(down.ok, false); assert.match(down.error, /isn't answering at 127\.0\.0\.1:1/);

for (const s of [f1.s, f2.s]) { s.closeAllConnections(); await new Promise(r => s.close(r)); }
console.log('ncsender tests passed');
// The app server handle isn't exposed by startServer(), so exit explicitly, but only after
// pending socket closes have finished (avoids a libuv assert on Windows).
process.exitCode = 0;
setTimeout(() => process.exit(0), 100);
