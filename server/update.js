// Windows updater for installed and portable copies. The helper runs after Electron exits.
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';

const DEFAULT_API = 'https://api.github.com/repos/vijaypenmetsa2/datum-cam/releases/latest';
const ASSET_RE = /^Datum-CAM-.*-portable\.exe$/;
const SETUP_RE = /^Datum-CAM-Setup-.*\.exe$/i;
export const UPDATE_DIR = () => path.join(os.tmpdir(), 'Datum CAM update');

// Which release file to use: the installer for installed copies (and to move portable copies over to
// an installed app), else the portable exe. mode: 'installed' | 'portable' | 'dev'.
export function pickAssets(assets) {
  const list = assets || [];
  return { setup: list.find(a => SETUP_RE.test(a.name || '')) || null, portable: list.find(a => ASSET_RE.test(a.name || '')) || null };
}
export function updatePlan(mode, { setup, portable }, latest, current) {
  const available = !!latest && compareVersions(latest, current) > 0;
  const canAutoUpdate = mode === 'installed' ? !!setup : mode === 'portable' ? !!(setup || portable) : false;
  const useInstaller = mode === 'installed' || (mode === 'portable' && !!setup);
  const installOffer = mode === 'portable' && !!setup && !!latest && compareVersions(latest, current) >= 0;
  return { available, canAutoUpdate, useInstaller, installOffer };
}

// Runs the downloaded installer silently once this app has quit; --force-run starts the app afterwards.
export function buildInstallerScript({ pid, setup }) {
  return `$ErrorActionPreference = 'SilentlyContinue'
$pidToWait = ${Number(pid)}
$setup = '${psq(setup)}'
try { Wait-Process -Id $pidToWait -Timeout 60 } catch {}
Start-Sleep -Milliseconds 800
Start-Process -FilePath $setup -ArgumentList '/S','--force-run' -Wait
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Test-Path -LiteralPath $setup)) { break }
  try { Remove-Item -LiteralPath $setup -Force -ErrorAction Stop } catch { Start-Sleep -Seconds 2 }
}
Remove-Item -LiteralPath $PSCommandPath -Force
`;
}
const CACHE_MS = 10 * 60 * 1000;

function parseVersion(v) {
  const m = String(v ?? '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)], pre: m[4] ? m[4].split('.') : null };
}

// 1 if a > b, -1 if a < b, 0 if equal (or unparseable). A prerelease is lower than its release.
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) { if (Number(p) !== Number(q)) return Number(p) > Number(q) ? 1 : -1; }
    else if (pn) return -1;
    else if (qn) return 1;
    else if (p !== q) return p > q ? 1 : -1;
  }
  return 0;
}

export function isAllowedHost(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === 'http:') return process.env.DATUM_UPDATE_ALLOW_HTTP_LOCAL === '1' && u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  return h === 'github.com' || h === 'api.github.com' || h.endsWith('.githubusercontent.com');
}

const psq = s => String(s).replace(/'/g, "''");

// One GET with no automatic redirects. Resolves to the response (caller consumes it).
function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { headers }, resolve);
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Timed out')));
    rawGet.last = req;
  });
}

// GET following redirects manually; every hop must be an allowed host.
async function getFollow(url, headers, signal) {
  for (let hop = 0; hop < 6; hop++) {
    if (!isAllowedHost(url)) throw new Error('Blocked a download from an unexpected address.');
    if (signal?.aborted) throw new Error('Cancelled');
    const res = await rawGet(url, headers);
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      url = new URL(res.headers.location, url).toString();
      continue;
    }
    if (res.statusCode !== 200) { res.resume(); throw new Error(`The download server answered ${res.statusCode}.`); }
    return res;
  }
  throw new Error('Too many redirects.');
}

async function fetchJson(url) {
  const res = await getFollow(url, { Accept: 'application/vnd.github+json', 'User-Agent': 'Datum-CAM-updater' });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function buildScript({ pid, exe, tmp }) {
  return `$ErrorActionPreference = 'SilentlyContinue'
$pidToWait = ${Number(pid)}
$exe = '${psq(exe)}'
$tmp = '${psq(tmp)}'
$old = $exe + '.old'
# wait for the app (and its launcher) to exit
try { Wait-Process -Id $pidToWait -Timeout 60 } catch {}
$ok = $false
for ($i = 0; $i -lt 120; $i++) {
  try {
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction Stop }
    Move-Item -LiteralPath $exe -Destination $old -Force -ErrorAction Stop
    $ok = $true
    break
  } catch { Start-Sleep -Milliseconds 500 }
}
if ($ok) {
  Move-Item -LiteralPath $tmp -Destination $exe -Force
  if (-not (Test-Path -LiteralPath $exe)) { Move-Item -LiteralPath $old -Destination $exe -Force }
}
Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Test-Path -LiteralPath $old)) { break }
  try { Remove-Item -LiteralPath $old -Force -ErrorAction Stop } catch { Start-Sleep -Seconds 2 }
}
Remove-Item -LiteralPath $PSCommandPath -Force
`;
}

// Start the swap script so it survives this app quitting. A plain detached child is killed with
// the app (the portable launcher's process tree goes down together), so ask WMI to create it:
// WMI-created processes belong to no app. Falls back to a detached child if WMI is unavailable.
export function launchOutsideApp(script) {
  const inner = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;
  const cmd = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${psq(inner)}' }; exit [int]$r.ReturnValue`;
  const encoded = Buffer.from(cmd, 'utf16le').toString('base64');
  return new Promise(resolve => {
    const fallback = () => {
      try { spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
      resolve();
    };
    let p;
    try { p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { stdio: 'ignore', windowsHide: true }); }
    catch { return fallback(); }
    const t = setTimeout(() => { try { p.kill(); } catch {} fallback(); }, 20000);
    p.on('error', () => { clearTimeout(t); fallback(); });
    p.on('exit', code => { clearTimeout(t); if (code === 0) resolve(); else fallback(); });
  });
}

export function updateRouter({ version, onQuit, mode } = {}) {
  const runMode = () => (typeof mode === 'function' ? mode() : mode) || (process.env.PORTABLE_EXECUTABLE_FILE ? 'portable' : 'dev');
  const router = express.Router();
  let cache = null; // { at, data, asset }
  let applying = false;

  async function check(force) {
    if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache;
    let out;
    try {
      const rel = await fetchJson(process.env.DATUM_UPDATE_API || DEFAULT_API);
      const assets = pickAssets(rel.assets);
      const latest = String(rel.tag_name || '').replace(/^v/i, '');
      const notes = String(rel.body || '').trim().slice(0, 1500);
      const plan = updatePlan(runMode(), assets, latest, version);
      const asset = plan.useInstaller ? assets.setup : assets.portable;
      out = {
        at: Date.now(), asset, useInstaller: plan.useInstaller,
        data: {
          available: plan.available, installOffer: plan.installOffer, mode: runMode(),
          current: version, latest, notes, url: rel.html_url || '',
          size: asset?.size ?? 0,
          canAutoUpdate: plan.canAutoUpdate,
        },
      };
    } catch (e) {
      // don't cache failures for long
      return { at: Date.now() - CACHE_MS + 30000, asset: null, useInstaller: false, data: { available: false, current: version, error: "Couldn't check for updates (" + (e.message || 'offline') + ').' } };
    }
    cache = out;
    return out;
  }

  router.get('/check', async (req, res) => {
    try { res.json((await check(req.query.force === '1')).data); }
    catch (e) { res.json({ available: false, error: String(e.message || e) }); }
  });

  const run = install => async (req, res) => {
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const emit = ev => { if (!res.writableEnded) res.write(JSON.stringify(ev) + '\n'); };
    const exe = process.env.PORTABLE_EXECUTABLE_FILE;
    let tmp = null, out = null, finished = false;
    const ac = new AbortController();
    const cleanup = () => { try { out?.destroy(); } catch {} if (tmp) try { fs.rmSync(tmp, { force: true }); } catch {} };
    res.on('close', () => { if (!finished) { ac.abort(); cleanup(); } });
    if (applying) { emit({ type: 'error', message: 'An update is already being downloaded.' }); return res.end(); }
    applying = true;
    try {
      const { asset, data, useInstaller } = await check(true);
      if (!data.canAutoUpdate || !asset || (!useInstaller && !exe)) throw new Error('This copy cannot update itself. Please use the download page instead.');
      if (install ? !data.installOffer : !data.available) throw new Error('There is no applicable installer or update for this copy.');
      if (useInstaller) { fs.mkdirSync(UPDATE_DIR(), { recursive: true }); tmp = path.join(UPDATE_DIR(), 'Datum-CAM-Setup.exe'); }
      else tmp = path.join(path.dirname(exe), 'Datum-CAM-update.tmp');
      const dl = await getFollow(asset.browser_download_url, { 'User-Agent': 'Datum-CAM-updater', Accept: 'application/octet-stream' }, ac.signal);
      const total = Number(asset.size) || Number(dl.headers['content-length']) || 0;
      const hash = crypto.createHash('sha256');
      out = fs.createWriteStream(tmp);
      let received = 0, last = 0;
      dl.on('data', c => {
        received += c.length; hash.update(c);
        if (Date.now() - last > 150) { last = Date.now(); emit({ type: 'progress', received, total }); }
      });
      await new Promise((resolve, reject) => {
        dl.on('error', reject); out.on('error', reject);
        ac.signal.addEventListener('abort', () => reject(new Error('Cancelled')));
        out.on('finish', resolve);
        dl.pipe(out);
      });
      emit({ type: 'progress', received, total });
      if (asset.size && received !== asset.size) throw new Error('The download was incomplete. Please try again.');
      const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '');
      if (m && hash.digest('hex') !== m[1].toLowerCase()) throw new Error('The downloaded file failed its safety check. Please try again.');

      const script = path.join(os.tmpdir(), `datum-cam-update-${process.pid}.ps1`);
      const body = useInstaller ? buildInstallerScript({ pid: process.pid, setup: tmp }) : buildScript({ pid: process.pid, exe, tmp });
      fs.writeFileSync(script, '\ufeff' + body, 'utf8'); // BOM so Windows PowerShell reads non-ASCII paths correctly
      if (useInstaller) tmp = null; // the script runs the installer, then deletes it
      await launchOutsideApp(script);
      finished = true;
      emit({ type: 'ready' });
      res.end();
      setTimeout(() => { try { onQuit?.(); } catch {} }, 500);
    } catch (e) {
      cleanup();
      if (!res.writableEnded) { emit({ type: 'error', message: String(e.message || e) }); res.end(); }
    } finally { applying = false; }
  };
  router.post('/apply', run(false));
  router.post('/install', run(true)); // portable copy -> installed app (same or newer version)

  return router;
}

export default updateRouter;
