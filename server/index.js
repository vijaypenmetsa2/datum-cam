import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { ask, status, extractJson, usage, findClaude, findCodex, findGemini, geminiModels, refreshPathFromRegistryAsync } from './ai.js';
import { markFakeInstalled, startSignin } from './cliinstall.js';
import ncsender from './ncsender.js';
import { updateRouter } from './update.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const serverOptions = {}; // set by startServer: { onQuit }
// Diagnosis aid: with DATUM_REQUEST_LOG=<file>, append one line when each request starts and when it finishes.
if (process.env.DATUM_REQUEST_LOG) {
  const logFile = process.env.DATUM_REQUEST_LOG;
  const log = line => fs.appendFile(logFile, `${new Date().toISOString()} ${line}\n`, () => {});
  app.use((req, res, next) => {
    const t0 = Date.now();
    log(`${req.method} ${req.originalUrl} start`);
    res.on('finish', () => log(`${req.method} ${req.originalUrl} done ${res.statusCode} ${Date.now() - t0}ms`));
    next();
  });
}
// Only this app's own page may call the API (blocks other websites from using your AI login).
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return res.status(403).json({ error: 'Forbidden origin' });
  if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'JSON only' });
  next();
});
app.use(express.json({ limit: '80mb' }));
app.use('/api/ncsender', ncsender);
app.use('/api/update', updateRouter({ version: pkgVersion, onQuit: () => serverOptions.onQuit?.(), mode: () => serverOptions.mode }));

app.use('/', express.static(path.join(root, 'public')));
// packaged app: Three.js addons are copied to vendor/three-addons (see scripts/prepare-dist.mjs)
app.use('/vendor/three/examples/jsm', express.static(path.join(root, 'vendor', 'three-addons')));
app.use('/vendor/three', express.static(path.join(root, 'node_modules', 'three')));
app.use('/vendor/fonts', express.static(path.join(root, 'node_modules', '@fontsource')));
app.use('/assets', express.static(path.join(root, 'assets')));
app.use('/samples', express.static(path.join(root, 'samples')));
app.use('/vendor/occt', express.static(path.join(root, 'node_modules', 'occt-import-js', 'dist')));

app.get('/api/ai/status', async (_req, res) => {
  try { res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/version', (_req, res) => res.json({ version: pkgVersion }));

// Test-only: lets UI tests simulate the user finishing an install. Not registered in normal runs.
if (process.env.DATUM_PRETEND_MISSING) {
  app.post('/api/ai/_pretend-installed', (req, res) => {
    if (!markFakeInstalled(req.body?.provider)) return res.status(400).json({ ok: false, error: 'Unknown provider' });
    res.json({ ok: true });
  });
}
app.post('/api/ai/signin', async (req, res) => {
  const provider = req.body?.provider;
  const finder = provider === 'codex' ? findCodex : provider === 'gemini' ? findGemini : provider === 'claude' ? findClaude : null;
  let cliPath = finder ? finder() : null;
  if (finder && !cliPath && await refreshPathFromRegistryAsync({ force: true })) cliPath = finder();
  const r = startSignin(provider, cliPath);
  res.status(r.status).json(r.body);
});

// Subscription usage meters for the top bar. ?refresh=1 forces a fresh reading.
app.get('/api/ai/usage', async (req, res) => {
  try { res.json(await usage(['codex', 'gemini'].includes(req.query.provider) ? req.query.provider : 'claude', req.query.refresh === '1')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Models the user can pick. ChatGPT models come from Codex's own cache of what the account offers.
app.get('/api/ai/models', async (_req, res) => {
  const claude = [
    { id: '', name: 'Default (Claude Code setting)' },
    { id: 'opus', name: 'Claude Opus (most capable)' },
    { id: 'sonnet', name: 'Claude Sonnet (fast + smart)' },
    { id: 'haiku', name: 'Claude Haiku (fastest)' },
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
  ];
  let codex = [{ id: '', name: 'Default (Codex setting)' }];
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'models_cache.json'), 'utf8'));
    for (const m of cache.models || []) if (m.slug && m.visibility !== 'hide') codex.push({ id: m.slug, name: m.display_name || m.slug });
  } catch { /* Codex not set up yet */ }
  // Antigravity lists its models via `agy models` (cached; just the default if agy is missing or fails).
  let gemini = [{ id: '', name: 'Default (Antigravity setting)' }];
  try { gemini = await geminiModels(); } catch { /* keep the default */ }
  res.json({ claude, codex, gemini });
});

// Live version: streams NDJSON events {type:'status'|'progress'|'done'|'error'}.
// Closing the request (the app's Cancel button) kills the AI process.
app.post('/api/ai/stream', async (req, res) => {
  const t0 = Date.now();
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  const emit = ev => { if (!res.writableEnded) res.write(JSON.stringify(ev) + '\n'); };
  try {
    const r = await ask(req.body || {}, { emit, signal: ac.signal });
    emit({ type: 'done', ...r, json: extractJson(r.text), ms: Date.now() - t0 });
  } catch (e) {
    emit({ type: 'error', error: e.message, cancelled: !!e.cancelled, ms: Date.now() - t0 });
  }
  res.end();
});

// Body: { provider: 'claude'|'codex'|'gemini', prompt, images:[{name,data:dataURL}], model?, json?:bool }
app.post('/api/ai/ask', async (req, res) => {
  const t0 = Date.now();
  try {
    const r = await ask(req.body || {});
    const out = { ...r, ms: Date.now() - t0 };
    if (req.body?.json) out.json = extractJson(r.text);
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message, ms: Date.now() - t0 });
  }
});

// Start on `port`; if it is taken, fall back to any free port. Resolves to the port used.
// (Express 5's app.listen also calls its callback on errors, so the server is created directly.)
// Call as startServer(port) or startServer(port, { onQuit }) (or startServer({ onQuit })).
export function startServer(port = Number(process.env.PORT) || 5173, options = {}) {
  if (port && typeof port === 'object') { options = port; port = Number(process.env.PORT) || 5173; }
  if (options.onQuit) serverOptions.onQuit = options.onQuit;
  if (options.mode) serverOptions.mode = options.mode; // 'installed' | 'portable' (desktop app), else dev
  return new Promise((resolve, reject) => {
    const srv = http.createServer(app);
    srv.once('listening', () => resolve(srv.address().port));
    srv.once('error', e => {
      if (e.code === 'EADDRINUSE' && port !== 0) startServer(0, options).then(resolve, reject);
      else reject(e);
    });
    srv.listen(port, '127.0.0.1');
  });
}

// `npm start` / `node server/index.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().then(p => console.log(`Datum CAM running at http://localhost:${p}`));
}
