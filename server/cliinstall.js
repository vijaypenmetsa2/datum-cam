// One-click install + sign-in for the Claude Code and Codex CLIs.
// Only the fixed commands in installPlan() ever run; nothing comes from a request body.

import { spawn } from 'node:child_process';

const PROVIDERS = ['claude', 'codex'];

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
  const script = [
    `$Host.UI.RawUI.WindowTitle = '${plan.title}'`,
    `Write-Host '${plan.title}...'`,
    `$failed = $false`,
    `try { ${plan.script} } catch { Write-Host $_ -ForegroundColor Red; $failed = $true }`,
    `if ($failed) { Write-Host 'Install failed - see the message above.' -ForegroundColor Red; Start-Sleep 8; exit 1 }`,
    `Write-Host 'Done - you can close this window.' -ForegroundColor Green`,
    `Start-Sleep 4`,
    `exit 0`,
  ].join('\n');
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedPs(script)],
      { detached: true, windowsHide: false, stdio: 'ignore' });
    const finish = (ok, error) => { s.running = false; s.done = true; s.ok = ok; if (error) s.error = error; };
    child.on('error', e => finish(false, e.message));
    child.on('exit', code => finish(code === 0, code === 0 ? undefined : `Installer exited with code ${code}`));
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
  if (!cliPath) return { status: 404, body: { ok: false, error: 'CLI not found' } };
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
