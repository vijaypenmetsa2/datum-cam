import assert from 'node:assert/strict';
process.env.DATUM_PRETEND_MISSING = 'claude,codex';
process.env.DATUM_FAKE_CLI_INSTALL = '1';
const { installPlan, installErrorFromLog } = await import('../server/cliinstall.js');
const { mergePath, refreshPathFromRegistry } = await import('../server/ai.js');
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

// mergePath
assert.equal(mergePath('a;b', 'b;c', { platform: 'win32' }), 'a;b;c');
assert.equal(mergePath('C:\\Bin;x', 'c:\\bin\\;y', { platform: 'win32' }), 'C:\\Bin;x;y');
assert.equal(mergePath('/a:/b', '/B:/a:/c', { platform: 'linux' }), '/a:/b:/B:/c');
assert.equal(mergePath('', '', { platform: 'win32' }), '');
assert.equal(mergePath('', 'a;;b', { platform: 'win32' }), 'a;b');
assert.equal(mergePath(undefined, 'a', { platform: 'linux' }), 'a');
assert.equal(mergePath('a', '', { platform: 'linux' }), 'a');
assert.doesNotThrow(() => refreshPathFromRegistry({ force: true }));

// installErrorFromLog
assert.equal(installErrorFromLog('', 3), 'Installer exited with code 3');
assert.equal(installErrorFromLog(undefined, 1), 'Installer exited with code 1');
const hdr = ['**********************', 'Windows PowerShell transcript start', 'Start time: 20260101120000', 'Username: PC\\me', 'RunAs User: PC\\me',
  'Configuration Name: ', 'Machine: PC (Microsoft Windows NT 10.0.26100.0)', 'Host Application: powershell.exe', 'Process ID: 123', 'PSVersion: 5.1.26100.1',
  'PSEdition: Desktop', 'PSCompatibleVersions: 1.0, 2.0', 'BuildVersion: 10.0.26100.9711', 'CLRVersion: 4.0.30319.42000', 'WSManStackVersion: 3.0',
  'PSRemotingProtocolVersion: 2.3', 'SerializationVersion: 1.1.0.1', '**********************', 'Transcript started, output file is x.log', 'Installing Claude Code...'];
const tail = ['PS>TerminatingError(): "boom"', '**********************', 'Windows PowerShell transcript end', 'End time: 20260101120005', '**********************'];
const failed = [...hdr, 'downloading', 'Install failed: download failed - The installer stopped with an error (code 1).', ...tail].join('\r\n');
assert.equal(installErrorFromLog(failed, 1, 'Installing Claude Code'), 'download failed - The installer stopped with an error (code 1).');
// no "Install failed" line: header, PS> and title lines are dropped, real output stays
assert.equal(installErrorFromLog([...hdr, 'PS>Foo', 'something broke', ...tail].join('\n'), 1, 'Installing Claude Code'), 'something broke');
// nothing meaningful left
assert.equal(installErrorFromLog([...hdr, ...tail].join('\n'), 9, 'Installing Claude Code'), 'Installer exited with code 9');
// last "Install failed" wins
assert.equal(installErrorFromLog('Install failed: first\nInstall failed: second', 1), 'second');
assert.ok(installErrorFromLog('x'.repeat(1000), 1).length <= 300);
assert.equal(installErrorFromLog('*****\nStart time: 1\n*****', 7), 'Installer exited with code 7');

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
