// AI bridge: drives the locally installed, subscription-authenticated CLIs.
//   Claude  -> `claude -p`      (signed in with a Claude Pro/Max subscription)
//   ChatGPT -> `codex exec`     (signed in with a ChatGPT Plus/Pro subscription)
// No API keys are used. API-key env vars are removed from the child environment
// so the CLIs can never silently fall back to pay-per-token API billing.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isWin = process.platform === 'win32';
const exe = isWin ? '.exe' : '';

function firstExisting(paths) {
  for (const p of paths) {
    try { if (p && fs.statSync(p).isFile()) return p; } catch { /* keep looking */ }
  }
  return null;
}

function whichSync(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of dirs) for (const e of exts) {
    const p = path.join(d, name + e);
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

export function findClaude() {
  const home = os.homedir();
  return process.env.CLAUDE_CLI_PATH || whichSync('claude') || firstExisting([
    path.join(home, '.local', 'bin', 'claude' + exe),
    path.join(home, '.claude', 'local', 'claude' + exe),
    path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'),
  ]);
}

export function findCodex() {
  const home = os.homedir();
  return process.env.CODEX_CLI_PATH || whichSync('codex') || firstExisting([
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex' + exe),
    path.join(home, '.local', 'bin', 'codex' + exe),
    path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'),
  ]);
}

function subscriptionEnv() {
  const env = { ...process.env };
  // Force subscription auth: never let the CLIs bill an API key.
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[k];
  return env;
}

function run(cmd, args, { input, cwd, timeoutMs = 300000 }) {
  return new Promise((resolve, reject) => {
    const needsShell = isWin && /\.(cmd|bat)$/i.test(cmd);
    const child = spawn(needsShell ? `"${cmd}"` : cmd, args, {
      cwd, env: subscriptionEnv(), shell: needsShell, windowsHide: true,
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`AI CLI timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`exit ${code}: ${(err || out).slice(-2000)}`));
      else resolve({ out, err });
    });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

function writeImages(images) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicam-'));
  const files = (images || []).map((img, i) => {
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/s.exec(img.data || '');
    if (!m) return null;
    const f = path.join(dir, `${String(i).padStart(2, '0')}-${(img.name || 'view').replace(/[^a-z0-9_-]/gi, '')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    fs.writeFileSync(f, Buffer.from(m[2], 'base64'));
    return { file: f, name: img.name || `view ${i}` };
  }).filter(Boolean);
  return { dir, files };
}

async function askClaude(prompt, images, model) {
  const cmd = findClaude();
  if (!cmd) throw new Error('Claude Code CLI not found. Install it and run `claude` once to sign in with your Claude subscription.');
  const { dir, files } = writeImages(images);
  try {
    let full = prompt;
    if (files.length) {
      full = `Before answering, use the Read tool to view each of these rendered screenshots:\n` +
        files.map(f => `- ${f.file}  (${f.name})`).join('\n') + `\n\n` + prompt;
    }
    const args = ['-p', '--output-format', 'json', '--no-session-persistence',
      '--tools', 'Read', '--allowedTools', 'Read', '--add-dir', dir];
    if (model) args.push('--model', model);
    const { out } = await run(cmd, args, { input: full, cwd: dir });
    let parsed;
    try { parsed = JSON.parse(out); } catch { return { text: out.trim(), provider: 'claude' }; }
    if (parsed.is_error) throw new Error(parsed.result || 'Claude returned an error');
    return { text: String(parsed.result ?? ''), provider: 'claude', meta: { duration_ms: parsed.duration_ms, turns: parsed.num_turns } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function askCodex(prompt, images, model) {
  const cmd = findCodex();
  if (!cmd) throw new Error('Codex CLI not found. Install it and run `codex` once to sign in with your ChatGPT subscription.');
  const { dir, files } = writeImages(images);
  const outFile = path.join(dir, 'last-message.txt');
  try {
    const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '-C', dir, '-o', outFile];
    for (const f of files) args.push('-i', f.file);
    if (model) args.push('-m', model);
    args.push('-');
    const { out } = await run(cmd, args, { input: prompt, cwd: dir });
    const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : out;
    return { text: text.trim(), provider: 'codex' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function ask({ provider = 'claude', prompt, images = [], model }) {
  if (!prompt) throw new Error('prompt is required');
  return provider === 'codex' ? askCodex(prompt, images, model) : askClaude(prompt, images, model);
}

export async function status() {
  const result = {};
  for (const [name, finder, args] of [['claude', findClaude, ['--version']], ['codex', findCodex, ['--version']]]) {
    const p = finder();
    if (!p) { result[name] = { installed: false }; continue; }
    try {
      const { out } = await run(p, args, { timeoutMs: 20000 });
      result[name] = { installed: true, version: out.trim().split('\n')[0] };
    } catch (e) {
      result[name] = { installed: true, version: 'unknown', error: String(e.message).slice(0, 200) };
    }
  }
  return result;
}

// Pull the first JSON object/array out of a model reply (handles ```json fences and chatter).
export function extractJson(text) {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  candidates.push(text);
  for (const c of candidates) {
    const start = c.search(/[{[]/);
    if (start < 0) continue;
    const open = c[start], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < c.length; i++) {
      const ch = c[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === open) depth++;
      else if (ch === close) { depth--; if (depth === 0) { try { return JSON.parse(c.slice(start, i + 1)); } catch { break; } } }
    }
  }
  return null;
}
