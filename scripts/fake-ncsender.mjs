// Pretend ncSender for testing Datum CAM's integration: node scripts/fake-ncsender.mjs [port]
import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function createFake() {
  const app = express();
  app.use(express.json({ limit: '80mb' }));
  const settings = { 110: 5000, 111: 5000, 112: 1500, 120: 500, 121: 500, 122: 200, 11: 0.01, 130: 330, 131: 330, 132: 150, 30: 24000, 31: 8000, 13: 0, 22: 7, 341: 0 };
  app.get('/api/health', (q, r) => r.json({ ok: true }));
  app.get('/api/cnc/status', (q, r) => r.json({ connected: true, status: 'Idle' }));
  app.get('/api/firmware', (q, r) => r.json({
    version: '1.1f', firmwareVersion: '1.1f', board: 'BlackBox X32', protocol: 'grblHAL', groups: [],
    settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, { id: Number(k), name: `$${k}`, value: String(v) }])),
  }));
  app.get('/api/tools', (q, r) => r.json([{ id: 1, number: 1, name: '6mm flat', diameter: 6 }]));
  app.post('/api/gcode-files/load-temp', (q, r) => {
    console.log(`[fake ncSender] loaded "${q.body.filename}" (${String(q.body.content || '').length} bytes)`);
    r.json({ ok: true });
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]) || 8090;
  createFake().listen(port, '127.0.0.1', () => console.log(`Fake ncSender on http://127.0.0.1:${port}`));
}
