// Desktop app: runs the local server inside Electron and shows it in a window.
import { app, BrowserWindow, shell, Menu, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// A fixed port keeps your saved setup (browser storage is per port) between launches.
const PREFERRED_PORT = 47831;

// keep saved setups from the app's earlier names ("Vanguard AI", "AI CAM")
const userData = process.env.DATUM_USER_DATA || path.join(app.getPath('appData'), 'Datum CAM'); // env override is for tests only
try {
  if (!fs.existsSync(userData)) {
    const old = ['Vanguard AI', 'AI CAM'].map(n => path.join(app.getPath('appData'), n)).find(p => fs.existsSync(p));
    if (old) fs.cpSync(old, userData, { recursive: true });
  }
} catch { /* start fresh */ }
app.setPath('userData', userData);

// Only one copy runs: opening it again just brings the existing window to the front.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

// portable build: clear leftovers from a previous self-update
const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
if (gotLock && portableExe) {
  for (const f of [path.join(path.dirname(portableExe), 'Datum-CAM-update.tmp'), portableExe + '.old']) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
}

// installed app: clear an installer left over from a previous update
if (gotLock && !portableExe && app.isPackaged) {
  try { fs.rmSync(path.join(app.getPath('temp'), 'Datum CAM update'), { recursive: true, force: true }); } catch { /* ignore */ }
}

// Startup log (userData/startup.log): truncated at launch, appended after. Never throws.
const logFile = path.join(userData, 'startup.log');
function log(...parts) {
  try {
    const line = parts.map(p => (p instanceof Error ? (p.stack || p.message) : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never break the app */ }
}
if (gotLock) {
  try { fs.mkdirSync(userData, { recursive: true }); fs.writeFileSync(logFile, ''); } catch { /* ignore */ }
}
const mode = portableExe ? 'portable' : app.isPackaged ? 'installed' : 'dev';
log(`Datum CAM v${app.getVersion()} mode=${mode} gotLock=${gotLock} pid=${process.pid} electron=${process.versions.electron}`);
process.on('uncaughtException', e => log('uncaughtException:', e));
process.on('unhandledRejection', e => log('unhandledRejection:', e instanceof Error ? e : String(e)));

// Show an error without ever blocking the main process (the local server runs on it).
function showError(title, message) {
  try { dialog.showMessageBox({ type: 'error', title: 'Datum CAM', message: title, detail: message }).catch(() => {}); } catch { /* ignore */ }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

let win = null;
async function loadWithRetry(url) {
  const attempts = 4; // first try + 3 retries
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    if (!win || win.isDestroyed()) return;
    // test hook: DATUM_TEST_BAD_URL=1 makes the first attempt fail
    const target = (process.env.DATUM_TEST_BAD_URL && i === 1) ? 'http://127.0.0.1:1/' : url;
    log(`loadURL start (attempt ${i}) ${target}`);
    try {
      await win.loadURL(target);
      log(`loadURL success (attempt ${i})`);
      return;
    } catch (e) {
      lastErr = e;
      log(`loadURL failure (attempt ${i}): code=${e?.code} errno=${e?.errno} message=${e?.message}`);
      if (i < attempts) await sleep(1000);
    }
  }
  showError('Datum CAM could not load its window', String(lastErr?.message || lastErr));
}

async function createWindow() {
  let port;
  try {
    port = await startServer(PREFERRED_PORT, { onQuit: () => app.quit(), mode });
  } catch (e) {
    log('startServer failed:', e);
    showError('Datum CAM could not start', String(e?.message || e));
    setTimeout(() => app.exit(1), 5000);
    return;
  }
  log(`server listening on port ${port}`);
  win = new BrowserWindow({
    width: 1600, height: 960, minWidth: 1000, minHeight: 640,
    backgroundColor: '#14171b', title: 'Datum CAM', show: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  log('window created');
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => { log('ready-to-show'); win.maximize(); win.show(); });
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) =>
    log(`did-fail-load code=${errorCode} desc=${errorDescription} url=${validatedURL} mainFrame=${isMainFrame}`));
  win.webContents.on('render-process-gone', (_e, details) => log('render-process-gone:', details));
  win.on('unresponsive', () => log('window unresponsive'));
  win.on('responsive', () => log('window responsive again'));
  // open external links in the normal browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) win.webContents.reload();
  });
  await loadWithRetry(`http://localhost:${port}/`);
}

app.on('second-instance', () => { log('second-instance'); if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
if (gotLock) app.whenReady().then(createWindow).catch(e => {
  // never exit or block here: the server may already be running fine
  log('createWindow failed:', e);
  showError('Datum CAM hit a problem while starting', String(e?.message || e));
});
app.on('window-all-closed', () => app.quit());
