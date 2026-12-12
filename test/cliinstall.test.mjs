import assert from 'node:assert/strict';
process.env.DATUM_PRETEND_MISSING = 'claude,codex,gemini';
process.env.DATUM_FAKE_CLI_INSTALL = '1';
const { mergePath, refreshPathFromRegistryAsync, parseGeminiEvent, parseAgyModels } = await import('../server/ai.js');
const { startServer } = await import('../server/index.js');

// mergePath
assert.equal(mergePath('a;b', 'b;c', { platform: 'win32' }), 'a;b;c');
assert.equal(mergePath('C:\\Bin;x', 'c:\\bin\\;y', { platform: 'win32' }), 'C:\\Bin;x;y');
assert.equal(mergePath('/a:/b', '/B:/a:/c', { platform: 'linux' }), '/a:/b:/B:/c');
assert.equal(mergePath('', '', { platform: 'win32' }), '');
assert.equal(mergePath('', 'a;;b', { platform: 'win32' }), 'a;b');
assert.equal(mergePath(undefined, 'a', { platform: 'linux' }), 'a');
assert.equal(mergePath('a', '', { platform: 'linux' }), 'a');
{ const r = await refreshPathFromRegistryAsync({ force: true }); assert.equal(typeof r, 'boolean'); assert.equal(typeof (await refreshPathFromRegistryAsync()), 'boolean'); }

// parseGeminiEvent
assert.deepEqual(parseGeminiEvent({ event: 'init', init: {} }), { kind: 'init' });
assert.deepEqual(parseGeminiEvent({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hi' } }), { kind: 'text', text: 'hi' });
assert.equal(parseGeminiEvent({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'view_file' } }).name, 'view_file');
assert.equal(parseGeminiEvent({ event: 'step_update', step_update: { step_type: 'checkpoint' } }).kind, 'ignore');
assert.deepEqual(parseGeminiEvent({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }), { kind: 'result', ok: true, response: 'done', error: '' });
const bad = parseGeminiEvent({ event: 'result', result: { status: 'ERROR', error: { message: 'quota' } } });
assert.equal(bad.ok, false); assert.equal(bad.error, 'quota');
assert.equal(parseGeminiEvent(null).kind, 'ignore');

// HTTP
const port = await startServer(0);
const base = `http://127.0.0.1:${port}/api/ai`;
const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const get = async u => (await fetch(base + u)).json();

let st = await get('/status');
assert.equal(st.claude.installed, false); assert.equal(st.codex.installed, false); assert.equal(st.gemini.installed, false);
assert.equal((await post('/install', { provider: 'claude' })).status, 404);
assert.equal((await post('/_pretend-installed', { provider: 'bogus' })).status, 400);
assert.equal((await post('/signin', { provider: 'bogus' })).status, 400);
assert.deepEqual(await (await post('/signin', { provider: 'claude' })).json(), { ok: true });

assert.deepEqual(await (await post('/_pretend-installed', { provider: 'claude' })).json(), { ok: true });
st = await get('/status');
assert.deepEqual(st.claude, { installed: true, version: 'fake' });
assert.equal(st.codex.installed, false);
assert.deepEqual(await (await post('/signin', { provider: 'gemini' })).json(), { ok: true });
assert.deepEqual(await (await post('/_pretend-installed', { provider: 'gemini' })).json(), { ok: true });
st = await get('/status');
assert.deepEqual(st.gemini, { installed: true, version: 'fake' });
const u = await get('/usage?provider=gemini');
assert.equal(u.unsupported, true);
assert.deepEqual((await get('/models')).gemini[0].id, '');

console.log('cliinstall tests passed');
process.exitCode = 0;
setTimeout(() => process.exit(0), 100);
