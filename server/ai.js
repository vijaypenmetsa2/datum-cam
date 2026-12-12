// AI bridge: drives the locally installed, subscription-authenticated CLIs.
//   Claude  -> `claude -p`      (signed in with a Claude Pro/Max subscription)
//   ChatGPT -> `codex exec`     (signed in with a ChatGPT Plus/Pro subscription)
//   Gemini  -> `agy -p`         (Google Antigravity CLI, signed in with a Google account)
// No API keys are used. API-key env vars are removed from the child environment
// so the CLIs can never silently fall back to pay-per-token API billing.

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statusOverride } from './cliinstall.js';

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

// Pure: current PATH first, then any dirs from `extra` that are not already there.
export function mergePath(current, extra, { platform = process.platform } = {}) {
  const delim = platform === 'win32' ? ';' : ':';
  const norm = d => (platform === 'win32' ? d.toLowerCase().replace(/[\\/]+$/, '') : d);
  const out = [], seen = new Set();
  for (const d of [...String(current || '').split(delim), ...String(extra || '').split(delim)]) {
    const t = d.trim();
    if (!t) continue;
    const k = norm(t);
    if (seen.has(k)) continue;
    seen.add(k); out.push(t);
  }
  return out.join(delim);
}

const execFileP = promisify(execFile);

async function regPath(key) {
  try {
    const { stdout } = await execFileP('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(stdout);
    if (!m) return '';
    return m[1].trim().replace(/%([^%]+)%/g, (all, v) => {
      const k = Object.keys(process.env).find(x => x.toLowerCase() === v.toLowerCase());
      return k ? process.env[k] : all;
    });
  } catch { return ''; }
}

let lastPathRefresh = 0;
let pathRefreshInFlight = null;
// A running process keeps the PATH it started with; installers edit the registry PATH. Pull in new dirs.
// Asynchronous (never blocks the event loop), shared between concurrent callers, throttled to once per 30 s unless forced.
export function refreshPathFromRegistryAsync({ force = false } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  if (pathRefreshInFlight) return pathRefreshInFlight;
  if (!force && Date.now() - lastPathRefresh < 30000) return Promise.resolve(false);
  lastPathRefresh = Date.now();
  pathRefreshInFlight = (async () => {
    try {
      const parts = await Promise.all([regPath('HKCU\\Environment'), regPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')]);
      const extra = parts.filter(Boolean).join(';');
      if (!extra) return false;
      const key = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
      const merged = mergePath(process.env[key], extra, { platform: 'win32' });
      if (merged === process.env[key]) return false;
      process.env[key] = merged;
      return true;
    } catch { return false; } finally { pathRefreshInFlight = null; lastPathRefresh = Date.now(); }
  })();
  return pathRefreshInFlight;
}

// Synchronous and cheap: current PATH plus fixed fallback locations only. Never spawns a process.
function lookup(name, envVar, extras) {
  return process.env[envVar] || whichSync(name) || firstExisting(extras());
}

// Find a CLI; if missing, do one forced async PATH refresh and look again.
async function findWithRefresh(finder) {
  return finder() || ((await refreshPathFromRegistryAsync({ force: true })) ? finder() : null);
}

export function findClaude() {
  const home = os.homedir();
  return lookup('claude', 'CLAUDE_CLI_PATH', () => [
    path.join(home, '.local', 'bin', 'claude' + exe),
    path.join(home, '.claude', 'local', 'claude' + exe),
    path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'),
  ]);
}

export function findCodex() {
  const home = os.homedir();
  return lookup('codex', 'CODEX_CLI_PATH', () => [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex' + exe),
    path.join(home, '.local', 'bin', 'codex' + exe),
    path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'),
  ]);
}

export function findGemini() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || '';
  return lookup('agy', 'AGY_CLI_PATH', () => [
    path.join(local, 'agy', 'bin', 'agy' + exe),            // documented Windows install dir
    path.join(local, 'Antigravity', 'bin', 'agy' + exe),
    path.join(local, 'Antigravity', 'agy' + exe),
    path.join(home, '.local', 'bin', 'agy' + exe),          // documented macOS/Linux dir
  ]);
}

function subscriptionEnv() {
  const env = { ...process.env };
  // Force subscription auth: never let the CLIs bill an API key.
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_ADC_AUTH']) delete env[k];
  return env;
}

// Kill a CLI and everything it started (Windows needs taskkill for the process tree).
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

function run(cmd, args, { input, cwd, timeoutMs = 600000, onLine, onStderr, signal }) {
  return new Promise((resolve, reject) => {
    const needsShell = isWin && /\.(cmd|bat)$/i.test(cmd);
    const child = spawn(needsShell ? `"${cmd}"` : cmd, args, {
      cwd, env: subscriptionEnv(), shell: needsShell, windowsHide: true,
    });
    let out = '', err = '', buf = '', done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); fn(v); };
    const onAbort = () => { killTree(child); finish(reject, Object.assign(new Error('Cancelled'), { cancelled: true })); };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.('abort', onAbort);
    const timer = setTimeout(() => { killTree(child); finish(reject, new Error(`AI CLI timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    child.stdout.on('data', d => {
      out += d;
      if (!onLine) return;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { onLine(line); } catch { /* ignore */ } } }
    });
    child.stderr.on('data', d => { err += d; if (onStderr) { try { onStderr(String(d)); } catch { /* ignore */ } } });
    child.on('error', e => finish(reject, e));
    child.on('close', code => {
      if (buf.trim() && onLine) { try { onLine(buf.trim()); } catch { /* ignore */ } }
      if (code !== 0) finish(reject, new Error(`exit ${code}: ${(err || out).slice(-2000)}`));
      else finish(resolve, { out, err });
    });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

function writeImages(images) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'datum-'));
  const files = (images || []).map((img, i) => {
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/s.exec(img.data || '');
    if (!m) return null;
    const f = path.join(dir, `${String(i).padStart(2, '0')}-${(img.name || 'view').replace(/[^a-z0-9_-]/gi, '')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    fs.writeFileSync(f, Buffer.from(m[2], 'base64'));
    return { file: f, name: img.name || `view ${i}` };
  }).filter(Boolean);
  return { dir, files };
}

// Watches streamed model text and reports "STATUS: ..." lines and planned operation names.
function textWatcher(emit) {
  let text = '', scanned = 0;
  const seen = new Set();
  return {
    add(t) {
      text += t;
      emit({ type: 'progress', chars: text.length });
      const lines = text.slice(scanned).split('\n');
      for (let k = 0; k < lines.length - 1; k++) {
        const m = /^\s*STATUS:\s*(.+)$/i.exec(lines[k]);
        if (m) emit({ type: 'status', text: m[1].trim() });
        scanned += lines[k].length + 1;
      }
      for (const m of text.matchAll(/"name"\s*:\s*"([^"]{3,80})"/g)) {
        if (!seen.has(m[1])) { seen.add(m[1]); emit({ type: 'status', text: `Planned: ${m[1]}` }); }
      }
    },
    get text() { return text; },
  };
}

async function askClaude(prompt, images, model, { emit = () => {}, signal } = {}) {
  const cmd = await findWithRefresh(findClaude);
  if (!cmd) throw new Error('Claude Code CLI not found. Install it and run `claude` once to sign in with your Claude subscription.');
  const { dir, files } = writeImages(images);
  try {
    let full = prompt;
    if (files.length) {
      full = `Before answering, use the Read tool to view each of these rendered screenshots:\n` +
        files.map(f => `- ${f.file}  (${f.name})`).join('\n') + `\n\n` + prompt;
    }
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence',
      '--tools', 'Read', '--allowedTools', 'Read', '--add-dir', dir];
    if (model) args.push('--model', model);
    const w = textWatcher(emit);
    let result = null, isError = false;
    emit({ type: 'status', text: 'Connected to Claude' });
    await run(cmd, args, {
      input: full, cwd: dir, signal,
      onLine: line => {
        const ev = JSON.parse(line);
        if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta') w.add(ev.event.delta.text);
        else if (ev.type === 'assistant') {
          for (const c of ev.message?.content || []) {
            if (c.type === 'tool_use' && c.name === 'Read') {
              const f = files.find(x => x.file === c.input?.file_path);
              emit({ type: 'status', text: `Looking at the ${f ? f.name : 'screenshot'}` });
            }
          }
        } else if (ev.type === 'result') { result = ev.result; isError = !!ev.is_error; }
        else if (ev.type === 'rate_limit_event') { noteClaudeUsage(ev.rate_limit_info); emit({ type: 'usage', usage: usageCache.claude }); }
      },
    });
    if (isError) throw new Error(result || 'Claude returned an error');
    return { text: String(result ?? w.text), provider: 'claude' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function askCodex(prompt, images, model, { emit = () => {}, signal } = {}) {
  const cmd = await findWithRefresh(findCodex);
  if (!cmd) throw new Error('Codex CLI not found. Install it and run `codex` once to sign in with your ChatGPT subscription.');
  const { dir, files } = writeImages(images);
  const outFile = path.join(dir, 'last-message.txt');
  try {
    const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '-C', dir, '-o', outFile];
    for (const f of files) args.push('-i', f.file);
    if (model) args.push('-m', model);
    args.push('-');
    const w = textWatcher(emit);
    emit({ type: 'status', text: 'Connected to ChatGPT' });
    await run(cmd, args, {
      input: prompt, cwd: dir, signal,
      onLine: line => {
        const ev = JSON.parse(line);
        const it = ev.item;
        if (ev.type === 'turn.started') emit({ type: 'status', text: 'ChatGPT is thinking' });
        if (it && ev.type === 'item.completed' && it.type === 'reasoning' && it.text) {
          const first = it.text.replace(/\*\*/g, '').split('\n').find(l => l.trim()) || '';
          if (first) emit({ type: 'status', text: first.trim().slice(0, 140) });
        }
        if (it && ev.type === 'item.completed' && it.type === 'agent_message' && it.text) w.add(it.text + '\n');
        if (ev.type === 'error' || ev.type === 'turn.failed') emit({ type: 'status', text: 'ChatGPT reported a problem' });
      },
    });
    const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : w.text;
    return { text: text.trim(), provider: 'codex' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Pure: interpret one line of `agy --output-format stream-json` (NDJSON, field `event`).
// Returns {kind:'init'|'text'|'tool'|'result'|'ignore', ...}.
export function parseGeminiEvent(ev) {
  if (!ev || typeof ev !== 'object') return { kind: 'ignore' };
  if (ev.event === 'init') return { kind: 'init' };
  if (ev.event === 'step_update' && ev.step_update) {
    const u = ev.step_update;
    if (u.step_type === 'agent_response' && u.text_delta) return { kind: 'text', text: String(u.text_delta) };
    if (u.step_type === 'tool' && u.state === 'ACTIVE') return { kind: 'tool', name: u.tool_name || u.tool_info?.name || '' };
    return { kind: 'ignore' };
  }
  if (ev.event === 'result' && ev.result) {
    const r = ev.result;
    const ok = !r.status || String(r.status).toUpperCase() === 'SUCCESS';
    return { kind: 'result', ok, response: r.response == null ? '' : String(r.response), error: r.error ? (r.error.message || String(r.error)) : (ok ? '' : `Gemini finished with status ${r.status}`) };
  }
  return { kind: 'ignore' };
}

const GEMINI_AUTH_RE = /authentication|log in/i;
const GEMINI_SIGNIN_MSG = "Gemini isn't signed in yet. Click the Gemini button, then Sign in (or type agy in PowerShell) and log in with your Google account.";

// Pure: parse `agy models` output ("slug<TAB>Display Name" lines, plus a "Fetching..." header).
export function parseAgyModels(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.includes('\t')) continue;
    const i = line.indexOf('\t');
    const id = line.slice(0, i).trim(), name = line.slice(i + 1).trim();
    if (id && !/\s/.test(id)) out.push({ id, name: name || id });
  }
  return out;
}

let geminiModelCache = null; // { at, list }
export async function geminiModels() {
  const def = [{ id: '', name: 'Default (Antigravity setting)' }];
  try {
    if (geminiModelCache && Date.now() - geminiModelCache.at < 600000) return geminiModelCache.list;
    const cmd = await findWithRefresh(findGemini);
    if (!cmd) return def;
    const { out } = await run(cmd, ['models'], { timeoutMs: 20000 });
    const list = [...def, ...parseAgyModels(out)];
    if (list.length > 1) geminiModelCache = { at: Date.now(), list };
    return list;
  } catch { return def; }
}

async function askGemini(prompt, images, model, { emit = () => {}, signal } = {}) {
  const cmd = await findWithRefresh(findGemini);
  if (!cmd) throw new Error('Antigravity CLI (agy) not found. Install it and run `agy` once to sign in with your Google account.');
  const { dir, files } = writeImages(images);
  try {
    let full = prompt;
    if (files.length) {
      full = `Before answering, view each of these rendered screenshots (they are in your workspace):\n` +
        files.map(f => `- ${f.file}  (${f.name})`).join('\n') + `\n\n` + prompt;
    }
    // Windows command lines max out near 32k chars; hand very long prompts over as a file.
    if (full.length > 20000) {
      const pf = path.join(dir, 'prompt.md');
      fs.writeFileSync(pf, full);
      full = `Read the file ${pf} and follow the instructions in it exactly. Reply with only the answer it asks for.`;
    }
    const args = ['-p', full, '--output-format', 'stream-json', '--add-dir', dir];
    if (model) args.push('--model', model);
    const w = textWatcher(emit);
    let result = null, error = '';
    emit({ type: 'status', text: 'Connected to Gemini' });
    await run(cmd, args, {
      cwd: dir, signal,
      onLine: line => {
        const p = parseGeminiEvent(JSON.parse(line));
        if (p.kind === 'init') emit({ type: 'status', text: 'Gemini is thinking' });
        else if (p.kind === 'text') w.add(p.text);
        else if (p.kind === 'tool') emit({ type: 'status', text: p.name ? `Gemini is using ${p.name}` : 'Gemini is working' });
        else if (p.kind === 'result') { result = p.response; error = p.ok ? '' : p.error; }
      },
    });
    if (error) throw new Error(error);
    return { text: String(result || w.text).trim(), provider: 'gemini' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function ask({ provider = 'claude', prompt, images = [], model }, opts = {}) {
  if (!prompt) throw new Error('prompt is required');
  if (provider === 'gemini') return askGemini(prompt, images, model, opts);
  return provider === 'codex' ? askCodex(prompt, images, model, opts) : askClaude(prompt, images, model, opts);
}

let statusCache = null;      // { at, value }
let statusInFlight = null;
let anyMissing = true;       // first call counts as "something was missing"

async function computeStatus() {
  if (anyMissing) await refreshPathFromRegistryAsync();
  const result = {};
  let missing = false;
  for (const [name, finder, args] of [['claude', findClaude, ['--version']], ['codex', findCodex, ['--version']], ['gemini', findGemini, ['--version']]]) {
    const p = finder();
    if (!p) { result[name] = { installed: false }; missing = true; continue; }
    try {
      const { out } = await run(p, args, { timeoutMs: 20000 });
      result[name] = { installed: true, version: out.trim().split('\n')[0] };
    } catch (e) {
      // `agy --version` isn't documented; a found agy binary still counts as installed.
      result[name] = name === 'gemini'
        ? { installed: true, version: 'unknown' }
        : { installed: true, version: 'unknown', error: String(e.message).slice(0, 200) };
    }
  }
  anyMissing = missing;
  return result;
}

// Cached for 3 s; concurrent callers share one in-flight computation so polling cannot pile up processes.
function cachedStatus() {
  if (statusCache && Date.now() - statusCache.at < 3000) return Promise.resolve(statusCache.value);
  if (statusInFlight) return statusInFlight;
  statusInFlight = computeStatus().then(v => { statusCache = { at: Date.now(), value: v }; return v; })
    .finally(() => { statusInFlight = null; });
  return statusInFlight;
}

export async function status() {
  const base = await cachedStatus();
  const result = {};
  for (const name of Object.keys(base)) result[name] = statusOverride(name) || base[name]; // test overrides are applied live, never cached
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

// ---------------------------------------------------------------- subscription usage
// Claude reports usage inside every streamed request; Codex answers a direct query.
export const usageCache = { claude: null, codex: null };
// Gemini (agy) has no usage meter we can read from here.

function noteClaudeUsage(info) {
  const w = info?.unifiedWindows || {};
  const win = x => x ? { percent: Math.round((x.utilization ?? 0) * 100), resetsAt: x.resetsAt ? x.resetsAt * 1000 : null, status: x.status } : null;
  usageCache.claude = { session: win(w.five_hour), week: win(w.seven_day), status: info?.status, at: Date.now() };
}

async function claudeUsage() {
  const cmd = await findWithRefresh(findClaude);
  if (!cmd) throw new Error('Claude Code not installed');
  // smallest possible request, just to read the usage meters
  await run(cmd, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--tools', '', '--no-session-persistence'], {
    input: 'Reply with: ok', timeoutMs: 60000,
    onLine: line => { const ev = JSON.parse(line); if (ev.type === 'rate_limit_event') noteClaudeUsage(ev.rate_limit_info); },
  });
  return usageCache.claude;
}

async function codexUsage() {
  const cmd = await findWithRefresh(findCodex);
  if (!cmd) throw new Error('Codex not installed');
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, ['app-server'], { env: subscriptionEnv(), windowsHide: true });
    let buf = '';
    const done = (fn, v) => { clearTimeout(timer); killTree(child); fn(v); };
    const timer = setTimeout(() => done(reject, new Error('Codex usage query timed out')), 20000);
    child.on('error', e => done(reject, e));
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 2) {
          const r = msg.result?.rateLimits;
          if (!r) return done(reject, new Error(msg.error?.message || 'No usage data'));
          const win = x => x ? { percent: Math.round(x.usedPercent ?? 0), resetsAt: x.resetsAt ? x.resetsAt * 1000 : null, minutes: x.windowDurationMins } : null;
          usageCache.codex = { session: win(r.primary), week: win(r.secondary), plan: r.planType, at: Date.now() };
          done(resolve, usageCache.codex);
        }
      }
    });
    child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'datum-cam', version: '1.0.0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 2, method: 'account/rateLimits/read' }) + '\n');
  });
}

export async function usage(provider, refresh = false) {
  if (provider === 'gemini') return { unsupported: true, message: "Usage isn't available for Gemini" };
  if (provider === 'codex') return codexUsage();
  if (!refresh && usageCache.claude) return usageCache.claude;
  return claudeUsage();
}
