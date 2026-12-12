import assert from 'node:assert/strict';
process.env.DATUM_PRETEND_MISSING = 'claude,codex';
process.env.DATUM_FAKE_CLI_INSTALL = '1';
const { installPlan } = await import('../server/cliinstall.js');
const { startServer } = await import('../server/index.js');

// installPlan
let p = installPlan('claude', { platform: 'win32', hasNpm: false });
assert.equal(p.method, 'installer'); assert.equal(p.script, 'irm https://claude.ai/install.ps1 | iex');
p = installPlan('codex', { platform: 'win32', hasNpm: false });
assert.equal(p.method, 'installer'); assert.match(p.script, /^irm https:\/\/chatgpt\.com\/codex\/install\.ps1 \| iex$/);
assert.equal(installPlan('codex', { platform: 'win32', hasNpm: true }).method, 'installer');
for (const prov of ['claude', 'codex']) {
  p = installPlan(prov, { platform: 'linux' });
  assert.equal(p.method, 'page'); assert.match(p.url, /^https:\/\//);
}
assert.equal(installPlan('evil'), null);

// HTTP
const port = await startServer(0);
const base = `http://127.0.0.1:${port}/api/ai`;
const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const get = async u => (await fetch(base + u)).json();

let st = await get('/status');
assert.equal(st.claude.installed, false); assert.equal(st.codex.installed, false);
assert.deepEqual(await get('/install/state?provider=claude'), { running: false, done: false, ok: null });

let r = await post('/install', { provider: 'claude' });
assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, method: 'installer' });
assert.equal((await get('/install/state?provider=claude')).running, true);
assert.equal((await post('/install', { provider: 'claude' })).status, 409);
assert.equal((await post('/install', { provider: 'bogus' })).status, 400);
assert.equal((await post('/signin', { provider: 'bogus' })).status, 400);
assert.deepEqual(await (await post('/signin', { provider: 'claude' })).json(), { ok: true });

await new Promise(r => setTimeout(r, 3600));
const s = await get('/install/state?provider=claude');
assert.equal(s.running, false); assert.equal(s.done, true); assert.equal(s.ok, true);
st = await get('/status');
assert.deepEqual(st.claude, { installed: true, version: 'fake' });
assert.equal(st.codex.installed, false);

console.log('cliinstall tests passed');
process.exitCode = 0;
setTimeout(() => process.exit(0), 100);
