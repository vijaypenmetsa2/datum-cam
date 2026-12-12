// Small card under the Claude / ChatGPT / Gemini buttons that offers to install a missing AI tool.
import { signinCli } from './ai.js';

const TOOLS = {
  claude: { name: 'Claude Code', sub: 'uses your Claude subscription', cmd: 'irm https://claude.ai/install.ps1 | iex', page: 'https://code.claude.com/docs/en/setup', login: 'claude' },
  codex: { name: 'Codex', sub: 'uses your ChatGPT subscription', cmd: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"', page: 'https://github.com/openai/codex', login: 'codex login' },
  gemini: { name: 'Antigravity CLI', sub: 'uses your Google AI subscription (Gemini)', cmd: 'irm https://antigravity.google/cli/install.ps1 | iex', page: 'https://antigravity.google/docs/cli/install', login: 'agy' },
};
const OFF_KEY = 'datum.cliPrompt.off';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lsGet = () => { try { return localStorage.getItem(OFF_KEY) === '1'; } catch { return false; } };
const lsSet = on => { try { on ? localStorage.setItem(OFF_KEY, '1') : localStorage.removeItem(OFF_KEY); } catch { /* ignore */ } };

let refresh = async () => {};
let status = null;
let card = null;
let shownThisLaunch = false;
const rows = {};   // provider -> { st: 'missing'|'signin'|'signinfail', error }
let pollTimer = null;

const missing = k => !(status?.[k]?.installed);
const anyMissing = () => Object.keys(TOOLS).some(missing);

export function initCliPrompt({ onRefresh }) {
  refresh = onRefresh;
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && card) close(); });
  document.querySelectorAll('#providerSwitch button').forEach(b => b.addEventListener('click', () => {
    if (missing(b.dataset.p) && status) open();
  }));
}

// Called by checkAI() with each fresh status.
export function updateCliPrompt(s) {
  status = s;
  if (card) { render(); return; }
  if (!shownThisLaunch && anyMissing() && !lsGet()) open();
}

function open() {
  if (card) return;
  shownThisLaunch = true;
  card = document.createElement('div');
  card.className = 'cli-card';
  card.setAttribute('role', 'dialog');
  document.body.appendChild(card);
  place();
  window.addEventListener('resize', place);
  render();
  document.addEventListener('pointerdown', onOutside, true);
  pollTimer = setInterval(() => { if (anyMissing()) refresh(); else stopPoll(); }, 5000);
}

function onOutside(e) {
  if (!card || card.contains(e.target) || e.target.closest?.('#providerSwitch')) return;
  close();
}

function stopPoll() { clearInterval(pollTimer); pollTimer = null; }

function close() {
  if (!card) return;
  stopPoll();
  document.removeEventListener('pointerdown', onOutside, true);
  card.remove(); card = null;
  window.removeEventListener('resize', place);
}

function place() {
  const sw = document.getElementById('providerSwitch');
  if (!card || !sw) return;
  const r = sw.getBoundingClientRect();
  card.style.top = Math.round(r.bottom + 10) + 'px';
  card.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + 'px';
}

const link = t => `<a href="${t.page}" target="_blank" rel="noopener">Download page</a>`;

function rowHtml(k) {
  const t = TOOLS[k], r = rows[k], head = `<div class="cli-name">${esc(t.name)}<span>${esc(t.sub)}</span></div>`;
  const found = !missing(k);
  const signinHint = `<div class="cli-hint cli-tiny">or type ${esc(t.login)} in PowerShell</div>`;
  let body;
  if (!found) {
    body = `<div class="cli-hint">Open PowerShell (Start menu → type PowerShell), paste this line and press Enter:</div>
      <div class="cli-cmdrow"><code class="cli-cmd" data-cmd="${k}">${esc(t.cmd)}</code><button data-a="copy" data-k="${k}">Copy</button></div>
      <div class="cli-hint">Then come back here — this updates by itself.</div>
      <div class="cli-acts"><button data-a="check" data-k="${k}">Check again</button>${link(t)}</div>`;
  } else if (r?.st === 'signin') body = `<div class="cli-ok">✓ Installed</div><div class="cli-hint">Sign in in the window that opened, then you're ready</div>`;
  else if (r?.st === 'signinfail') body = `<div class="cli-ok">✓ Installed</div><div class="cli-bad">Couldn't open the sign-in window</div>${r.error ? `<div class="cli-err">${esc(r.error)}</div>` : ''}<div class="cli-acts"><button data-a="signin" data-k="${k}">Try again</button>${link(t)}</div>${signinHint}`;
  else body = `<div class="cli-ok">✓ Installed</div><button class="primary" data-a="signin" data-k="${k}">Sign in</button>${signinHint}`;
  return `<div class="cli-row">${head}<div class="cli-body">${body}</div></div>`;
}

function render() {
  if (!card) return;
  // keep rows that were missing when the card opened so "✓ Installed" stays visible
  for (const k of Object.keys(TOOLS)) if (missing(k) && !rows[k]) rows[k] = { st: 'missing' };
  const keys = Object.keys(TOOLS).filter(k => missing(k) || rows[k]);
  if (!keys.length) { close(); return; }
  card.innerHTML = `<div class="cli-title">Set up your AI helper</div>${keys.map(rowHtml).join('')}
    <div class="cli-foot"><label><input type="checkbox" data-a="off"${lsGet() ? ' checked' : ''}> Don't ask again</label><button data-a="close">Not now</button></div>`;
  card.onclick = onClick;
  card.querySelector('[data-a="off"]').onchange = e => lsSet(e.target.checked);
}

async function copyCmd(b, k) {
  const el = card.querySelector(`[data-cmd="${k}"]`);
  const select = () => { const sel = getSelection(), rg = document.createRange(); rg.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(rg); };
  try {
    await navigator.clipboard.writeText(TOOLS[k].cmd);
    b.textContent = 'Copied ✓';
    setTimeout(() => { if (b.isConnected) b.textContent = 'Copy'; }, 2000);
  } catch { select(); }
}

async function onClick(e) {
  const b = e.target.closest('button[data-a]');
  if (!b) return;
  const a = b.dataset.a, k = b.dataset.k;
  if (a === 'close') close();
  else if (a === 'copy') copyCmd(b, k);
  else if (a === 'check') { b.disabled = true; await refresh(); render(); }
  else if (a === 'signin') {
    b.disabled = true;
    try {
      const res = await signinCli(k);
      rows[k] = res.ok ? { st: 'signin' } : { st: 'signinfail', error: res.error };
    } catch (err) { rows[k] = { st: 'signinfail', error: err.message }; }
    render(); refresh();
  }
}
