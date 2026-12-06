// Desktop app: runs the local server inside Electron and shows it in a window.
import { app, BrowserWindow, shell, Menu } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// A fixed port keeps your saved setup (browser storage is per port) between launches.
const PREFERRED_PORT = 47831;

// keep saved setups from the app's earlier names ("Datum CAM", "AI CAM")
const userData = path.join(app.getPath('appData'), 'Datum CAM');
try {
  if (!fs.existsSync(userData)) {
    const old = ['Datum CAM', 'AI CAM'].map(n => path.join(app.getPath('appData'), n)).find(p => fs.existsSync(p));
    if (old) fs.cpSync(old, userData, { recursive: true });
  }
} catch { /* start fresh */ }
app.setPath('userData', userData);

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
async function createWindow() {
  const port = await startServer(PREFERRED_PORT);
  win = new BrowserWindow({
    width: 1600, height: 960, minWidth: 1000, minHeight: 640,
    backgroundColor: '#14171b', title: 'Datum CAM', show: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  // open external links in the normal browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) win.webContents.reload();
  });
  await win.loadURL(`http://localhost:${port}/`);
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
