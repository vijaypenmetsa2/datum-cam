// One-click install + sign-in for the Claude Code and Codex CLIs.
// Only the fixed commands in installPlan() ever run; nothing comes from a request body.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROVIDERS = ['claude', 'codex'];
const NAMES = { claude: 'Claude Code', codex: 'Codex' };

// Official install methods (verified against the vendors' docs):
//   Claude Code: code.claude.com/docs/en/setup  ->  irm https://claude.ai/install.ps1 | iex
//   Codex:       github.com/openai/codex README ->  irm https://chatgpt.com/codex/install.ps1 | iex
//                (standalone installer, no Node/npm needed; npm i -g @openai/codex is the alternative)
// Pure function so it can be unit-tested. hasNpm is accepted for the npm fallback only.
export function installPlan(provider, { platform = process.platform, hasNpm = false } = {}) {
  const table = {
    claude: {
      title: 'Installing Claude Code',
      script: 'irm https://claude.ai/install.ps1 | iex',
      page: 'https://code.claude.com/docs/en/setup',
    },
    codex: {
      title: 'Installing Codex',
      script: 'irm https://chatgpt.com/codex/install.ps1 | iex',
      npmScript: 'npm install -g @openai/codex',
      page: 'https://github.com/openai/codex#readme',
    },
  };
  const p = table[provider];
  if (!p) return null;
  if (platform !== 'win32') return { method: 'page', url: p.page };
  void hasNpm; // the standalone PowerShell installer is preferred over npm
  return { method: 'installer', title: p.title, script: p.script };
}

const state = { claude: null, codex: null };     // install state per provider
const fakeInstalled = new Set();                  // providers "installed" by DATUM_FAKE_CLI_INSTALL
const isFake = () => process.env.DATUM_FAKE_CLI_INSTALL === '1';
const pretendMissing = () => (process.env.DATUM_PRETEND_MISSING || '').split(',').map(s => s.trim()).filter(Boolean);

// Test hook used by status(): returns {installed:false} / {installed:true,version:'fake'} or null (use the real check).
export function statusOverride(provider) {
  if (fakeInstalled.has(provider)) return { installed: true, version: 'fake' };
  if (pretendMissing().includes(provider)) return { installed: false };
  return null;
}

export function installState(provider) {
  const s = state[provider];
  if (!s) return { running: false, done: false, ok: null };
  const r = { running: s.running, done: s.done, ok: s.ok };
  if (s.error) r.error = s.error;
  return r;
}

function encodedPs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const psq = v => `'${String(v).replace(/'/g, "''")}'`;
const logPath = provider => path.join(os.tmpdir(), `datum-install-${provider}.log`);

// Pure: a short human reason from a PowerShell transcript, or "Installer exited with code N".
export function installErrorFromLog(text, code, title) {
  const cap = m => (m.length > 300 ? m.slice(0, 297) + '...' : m);
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // Prefer what our wrapper printed after "Install failed: " (last occurrence wins).
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^Install failed:\s*(.*)$/i.exec(lines[i]);
    if (m && m[1].trim()) return cap(m[1].replace(/\s+/g, ' ').trim());
  }
  const skip = /^(\*{5,}|PS>|PS [^>]*>|transcript (started|ended)|windows powershell transcript|press enter to close|(start time|end time|username|runas user|configuration name|machine|host application|process id|psversion|psedition|platform|pscompatibleversions|psremotingprotocolversion|serializationversion|wsmanstackversion|build ?version|clrversion|command start time)\s*:)/i;
  const ownTitle = title ? title + '...' : null;
  const kept = lines.filter(l => !skip.test(l) && l !== ownTitle && !/^Installing (Claude Code|Codex)\.\.\.$/i.test(l));
  const msg = kept.slice(-3).join(' ').replace(/\s+/g, ' ').trim();
  return msg ? cap(msg) : `Installer exited with code ${code}`;
}

export function installScript(provider, plan, log) {
  const check = provider === 'codex'
    ? `Join-Path $env:LOCALAPPDATA 'Programs\\OpenAI\\Codex\\bin\\codex.exe'`
    : `Join-Path $env:USERPROFILE '.local\\bin\\claude.exe'`;
  const name = NAMES[provider] || provider;
  // Double quotes need a backslash to survive Windows command-line passing to the child powershell.exe.
  const childScript = `$ErrorActionPreference = 'Stop'; try { ${plan.script} } catch { Write-Output ([string]$_.Exception.Message); exit 1 }`.replace(/"/g, '\\"');
  return [
    `$Host.UI.RawUI.WindowTitle = ${psq(plan.title)}`,
    `$ErrorActionPreference = 'Stop'`,
    `try { Start-Transcript -Path ${psq(log)} -Force | Out-Null } catch {}`,
    `Write-Host ${psq(plan.title + '...')}`,
    `try {`,
    `  # Run the installer in a child process so its own "exit N" cannot end this window.`,
    `  $script:last = ''`,
    `  $ErrorActionPreference = 'Continue'`,
    `  & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ${psq(childScript)} 2>&1 | ForEach-Object { $t = "$_".Trim(); if ($t) { $script:last = $t }; Write-Host "$_" }`,
    `  $code = $LASTEXITCODE`,
    `  $ErrorActionPreference = 'Stop'`,
    `  if ($code -ne 0) {`,
    `    $msg = 'The installer stopped with an error (code ' + $code + ').'`,
    `    if ($script:last) { if ($script:last.Length -gt 150) { $script:last = $script:last.Substring(0,150) }; $msg = $script:last + ' - ' + $msg }`,
    `    throw $msg`,
    `  }`,
    `  $exe = ${check}`,
    `  if (-not (Test-Path $exe)) {`,
    `    $env:Path = [Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')`,
    `    if (-not (Get-Command ${psq(provider)} -ErrorAction SilentlyContinue)) { throw ${psq(`The installer finished, but ${name} wasn't found afterwards.`)} }`,
    `  }`,
    `} catch {`,
    `  Write-Host ('Install failed: ' + $_) -ForegroundColor Red`,
    `  try { Stop-Transcript | Out-Null } catch {}`,
    `  Read-Host 'Press Enter to close this window'`,
    `  exit 1`,
    `}`,
    `Write-Host 'Done - you can close this window.' -ForegroundColor Green`,
    `try { Stop-Transcript | Out-Null } catch {}`,
    `Start-Sleep 4`,
    `exit 0`,
  ].join('\n');
}

export function startInstall(provider) {
  if (!PROVIDERS.includes(provider)) return { status: 400, body: { ok: false, error: 'Unknown provider' } };
  if (state[provider]?.running) return { status: 409, body: { ok: false, error: 'An install is already running' } };

  if (isFake()) {
    const s = state[provider] = { running: true, done: false, ok: null };
    setTimeout(() => { s.running = false; s.done = true; s.ok = true; fakeInstalled.add(provider); }, 3000).unref?.();
    return { status: 200, body: { ok: true, method: 'installer' } };
  }

  const plan = installPlan(provider);
  if (plan.method === 'page') return { status: 200, body: { ok: true, method: 'page', url: plan.url } };

  const s = state[provider] = { running: true, done: false, ok: null };
  const log = logPath(provider);
  try { fs.rmSync(log, { force: true }); } catch { /* ignore */ }
  const script = installScript(provider, plan, log);
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedPs(script)],
      { detached: true, windowsHide: false, stdio: 'ignore' });
    const finish = (ok, error) => { s.running = false; s.done = true; s.ok = ok; if (error) s.error = error; else delete s.error; };
    child.on('error', e => finish(false, e.message));
    child.on('exit', async code => {
      if (code !== 0) {
        let text = '';
        try { text = fs.readFileSync(log, 'utf8'); } catch { /* no log */ }
        return finish(false, installErrorFromLog(text, code, plan.title));
      }
      let found = null;
      try {
        const ai = await import('./ai.js');
        ai.refreshPathFromRegistry({ force: true });
        found = provider === 'codex' ? ai.findCodex() : ai.findClaude();
      } catch { /* treat as not found */ }
      if (found) finish(true);
      else finish(false, `The installer finished, but Datum CAM can't find ${NAMES[provider]}. Try again, or use the download page.`);
    });
    child.unref();
  } catch (e) {
    s.running = false; s.done = true; s.ok = false; s.error = e.message;
    return { status: 500, body: { ok: false, error: e.message } };
  }
  return { status: 200, body: { ok: true, method: 'installer' } };
}

// Opens a NEW visible console running the CLI's interactive sign-in. `cliPath` comes from findClaude()/findCodex().
export function startSignin(provider, cliPath) {
  if (!PROVIDERS.includes(provider)) return { status: 400, body: { ok: false, error: 'Unknown provider' } };
  if (isFake()) return { status: 200, body: { ok: true } };
  if (!cliPath) return { status: 404, body: { ok: false, error: `Datum CAM can't find ${NAMES[provider]} on this computer.` } };
  const args = provider === 'codex' ? ['login'] : [];
  try {
    let child;
    if (process.platform === 'win32') {
      // `start` opens a new visible console window; cmd /k keeps it open after sign-in.
      child = spawn('cmd.exe', ['/c', 'start', `"Sign in to ${provider === 'codex' ? 'Codex' : 'Claude'}"`, 'cmd.exe', '/k', `"${cliPath}"`, ...args],
        { detached: true, windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true });
    } else {
      child = spawn(cliPath, args, { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch (e) { return { status: 500, body: { ok: false, error: e.message } }; }
  return { status: 200, body: { ok: true } };
}
