// Sign-in helper for the Claude Code, Codex and Antigravity (agy) CLIs, plus test hooks.
// Installing is done by the user (the card shows the PowerShell command); nothing is installed from here.

import { spawn } from 'node:child_process';

const PROVIDERS = ['claude', 'codex', 'gemini'];
const NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini (Antigravity)' };

const fakeInstalled = new Set();                  // providers marked installed via the test-only route
const isFake = () => process.env.DATUM_FAKE_CLI_INSTALL === '1';
const pretendMissing = () => (process.env.DATUM_PRETEND_MISSING || '').split(',').map(s => s.trim()).filter(Boolean);

// Test hook used by status(): returns {installed:false} / {installed:true,version:'fake'} or null (use the real check).
export function statusOverride(provider) {
  if (fakeInstalled.has(provider)) return { installed: true, version: 'fake' };
  if (pretendMissing().includes(provider)) return { installed: false };
  return null;
}

// Test-only: pretend the user finished installing. Returns false for an unknown provider.
export function markFakeInstalled(provider) {
  if (!PROVIDERS.includes(provider)) return false;
  fakeInstalled.add(provider);
  return true;
}

// Opens a NEW visible console running the CLI's interactive sign-in. `cliPath` comes from findClaude()/findCodex()/findGemini(). agy has no login subcommand: its first run starts Google sign-in.
export function startSignin(provider, cliPath) {
  if (!PROVIDERS.includes(provider)) return { status: 400, body: { ok: false, error: 'Unknown provider' } };
  if (isFake()) return { status: 200, body: { ok: true } };
  if (!cliPath) return { status: 404, body: { ok: false, error: `Datum CAM can't find ${NAMES[provider]} on this computer.` } };
  const args = provider === 'codex' ? ['login'] : [];
  try {
    let child;
    if (process.platform === 'win32') {
      // `start` opens a new visible console window; cmd /k keeps it open after sign-in.
      child = spawn('cmd.exe', ['/c', 'start', `"Sign in to ${provider === 'codex' ? 'Codex' : provider === 'gemini' ? 'Gemini' : 'Claude'}"`, 'cmd.exe', '/k', `"${cliPath}"`, ...args],
        { detached: true, windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true });
    } else {
      child = spawn(cliPath, args, { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch (e) { return { status: 500, body: { ok: false, error: e.message } }; }
  return { status: 200, body: { ok: true } };
}
