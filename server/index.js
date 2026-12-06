import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, status, extractJson } from './ai.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
// Only this app's own page may call the API (blocks other websites from using your AI login).
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return res.status(403).json({ error: 'Forbidden origin' });
  if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'JSON only' });
  next();
});
app.use(express.json({ limit: '80mb' }));

app.use('/', express.static(path.join(root, 'public')));
// packaged app: Three.js addons are copied to vendor/three-addons (see scripts/prepare-dist.mjs)
app.use('/vendor/three/examples/jsm', express.static(path.join(root, 'vendor', 'three-addons')));
app.use('/vendor/three', express.static(path.join(root, 'node_modules', 'three')));
app.use('/samples', express.static(path.join(root, 'samples')));
app.use('/vendor/occt', express.static(path.join(root, 'node_modules', 'occt-import-js', 'dist')));

app.get('/api/ai/status', async (_req, res) => {
  try { res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); }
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

// Body: { provider: 'claude'|'codex', prompt, images:[{name,data:dataURL}], model?, json?:bool }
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
export function startServer(port = Number(process.env.PORT) || 5173) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(port, '127.0.0.1', () => resolve(srv.address().port));
    srv.on('error', e => {
      if (e.code === 'EADDRINUSE' && port !== 0) startServer(0).then(resolve, reject);
      else reject(e);
    });
  });
}

// `npm start` / `node server/index.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().then(p => console.log(`Vanguard AI running at http://localhost:${p}`));
}
