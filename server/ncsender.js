// Read-only bridge to an ncSender (grblHAL sender) on this PC or LAN.
// Only ever loads a program (never starts it) and reads status/settings/tools.
import express from 'express';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';

const DEFAULT_PORT = 8090;

export function isPrivateAddress(ip) {
  if (ip === '::1') return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return false;
}

// Resolves to the host string to use, or throws Error with a plain message.
export async function validateHost(host) {
  host = String(host ?? '').trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) throw new Error('Enter the address of the computer running ncSender.');
  if (host === 'localhost' || net.isIP(host)) {
    if (host === 'localhost' || isPrivateAddress(host)) return host;
    throw new Error('Only computers on your own network can be used.');
  }
  if (!/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(host) || host.length > 253)
    throw new Error('That address does not look right.');
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch { throw new Error(`Can't find a computer named "${host}" on your network.`); }
  if (!addrs.length || !addrs.every(a => isPrivateAddress(a.address))) throw new Error('Only computers on your own network can be used.');
  return host;
}

export function validatePort(p) {
  if (p === undefined || p === null || p === '') return DEFAULT_PORT;
  const n = Number(p);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('The port must be a number between 1 and 65535.');
  return n;
}

const baseUrl = (host, port) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
const unreachable = (host, port) => `ncSender isn't answering at ${host}:${port} — is it running and on the same network?`;

async function nc(host, port, path, { method = 'GET', body, headers, timeout = 5000 } = {}) {
  const r = await fetch(baseUrl(host, port) + path, { method, body, headers, signal: AbortSignal.timeout(timeout), redirect: 'error' });
  return r;
}

async function getJson(host, port, path, timeout) {
  const r = await nc(host, port, path, { timeout });
  if (!r.ok) throw Object.assign(new Error(`ncSender replied with an error (${r.status}) for ${path}.`), { http: true });
  return r.json();
}

async function target(req, src) {
  const host = await validateHost(src.host ?? 'localhost');
  const port = validatePort(src.port);
  return { host, port };
}

const router = express.Router();

function wrap(fn) {
  return async (req, res) => {
    let t;
    try { t = await target(req, req.method === 'POST' ? (req.body || {}) : req.query); }
    catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    try { res.json(await fn(t, req)); }
    catch (e) { res.json({ ok: false, error: e.http ? e.message : unreachable(t.host, t.port) }); }
  };
}

router.get('/status', wrap(async ({ host, port }) => ({ ok: true, status: await getJson(host, port, '/api/cnc/status') })));
router.get('/firmware', wrap(async ({ host, port }, req) => {
  const refresh = ['1', 'true'].includes(String(req.query.refresh));
  return { ok: true, firmware: await getJson(host, port, '/api/firmware' + (refresh ? '?refresh=true' : ''), refresh ? 10000 : 5000) };
}));
router.get('/tools', wrap(async ({ host, port }) => ({ ok: true, tools: await getJson(host, port, '/api/tools') })));

router.post('/load', wrap(async ({ host, port }, req) => {
  const { content } = req.body;
  const filename = String(req.body.filename || 'datum-cam.nc').replace(/[\\/:*?"<>|\r\n]/g, '_');
  if (typeof content !== 'string' || !content) return { ok: false, error: 'There is no program to send.' };
  let r = await nc(host, port, '/api/gcode-files/load-temp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, filename }), timeout: 15000,
  });
  if (r.status === 404) {
    const fd = new FormData();
    fd.append('file', new Blob([content], { type: 'text/plain' }), filename);
    r = await nc(host, port, '/api/gcode-files', { method: 'POST', body: fd, timeout: 15000 });
    if (r.status === 404) return { ok: false, error: "This version of ncSender can't receive programs from other apps. Update ncSender, or save the file and open it there." };
  }
  if (!r.ok) return { ok: false, error: `ncSender refused the program (error ${r.status}).` };
  return { ok: true };
}));

async function probe(host, port) {
  for (const p of ['/api/health', '/api/cnc/status']) {
    try { const r = await fetch(baseUrl(host, port) + p, { signal: AbortSignal.timeout(400), redirect: 'error' }); if (r.ok) return true; } catch { /* next */ }
  }
  return false;
}

function localSubnets() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/vethernet|virtualbox|vmware|vbox|docker|wsl|loopback|hyper-v|tailscale|zerotier/i.test(name)) continue;
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivateAddress(a.address) || a.address.startsWith('169.254.')) continue;
      const pre = a.address.split('.').slice(0, 3).join('.');
      if (!out.find(s => s.pre === pre)) out.push({ pre, own: a.address });
    }
  }
  return out.slice(0, 2);
}

router.get('/discover', async (req, res) => {
  const found = [];
  if (await probe('localhost', DEFAULT_PORT)) found.push({ host: 'localhost', port: DEFAULT_PORT, label: 'This computer' });
  const ips = [];
  for (const s of localSubnets()) for (let i = 1; i < 255; i++) { const ip = `${s.pre}.${i}`; if (ip !== s.own) ips.push(ip); }
  let idx = 0;
  const hits = [];
  await Promise.all(Array.from({ length: 64 }, async () => {
    while (idx < ips.length) { const ip = ips[idx++]; if (await probe(ip, DEFAULT_PORT)) hits.push(ip); }
  }));
  hits.sort((a, b) => a.split('.').map(Number).reduce((x, y) => x * 256 + y) - b.split('.').map(Number).reduce((x, y) => x * 256 + y));
  for (const ip of hits) found.push({ host: ip, port: DEFAULT_PORT, label: ip });
  res.json({ ok: true, found });
});

export default router;
