// Small card under the Claude / ChatGPT buttons that offers to install a missing AI tool.
import { installCli, installState, signinCli } from './ai.js';

const TOOLS = {
  claude: { name: 'Claude Code', sub: 'uses your Claude subscription', page: 'https://code.claude.com/docs/en/setup' },
  codex: { name: 'Codex', sub: 'uses your ChatGPT subscription', page: 'https://github.com/openai/codex' },
};
const OFF_KEY = 'datum.cliPrompt.off';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lsGet = () => { try { return localStorage.getItem(OFF_KEY) === '1'; } catch { return false; } };
const lsSet = on => { try { on ? localStorage.setItem(OFF_KEY, '1') : localStorage.removeItem(OFF_KEY); } catch { /* ignore */ } };

let refresh = async () => {};
let status = null;
let card = null;
let shownThisLaunch = false;
const rows = {};   // provider -> { st: 'installing'|'page'|'installed'|'signin'|'signinfail'|'failed', error, timer }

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
  for (const [k, r] of Object.entries(rows)) {
    if ((r.st === 'page' || r.st === 'failed') && !missing(k)) r.st = 'installed';
  }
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
}

function close() {
  if (!card) return;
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

function rowHtml(k) {
  const t = TOOLS[k], r = rows[k], head = `<div class="cli-name">${esc(t.name)}<span>${esc(t.sub)}</span></div>`;
  let body;
  if (r?.st === 'installing') body = `<button disabled><i class="spinner"></i> Installing…</button><div class="cli-hint">Follow the installer window</div>`;
  else if (r?.st === 'page') body = `<div class="cli-hint">Finish the install in your browser, then click Check again</div><button data-a="check" data-k="${k}">Check again</button>`;
  else if (r?.st === 'installed') body = `<div class="cli-ok">✓ Installed</div><button class="primary" data-a="signin" data-k="${k}">Sign in</button>`;
  else if (r?.st === 'signin') body = `<div class="cli-ok">✓ Installed</div><div class="cli-hint">Sign in in the window that opened, then you're ready</div>`;
  else if (r?.st === 'signinfail') body = `<div class="cli-ok">✓ Installed</div><div class="cli-bad">Couldn't open the sign-in window</div>${r.error ? `<div class="cli-err">${esc(r.error)}</div>` : ''}<div class="cli-acts"><button data-a="signin" data-k="${k}">Try again</button><button data-a="install" data-k="${k}">Install again</button><a href="${t.page}" target="_blank" rel="noopener">Download page</a></div>`;
  else if (r?.st === 'failed') body =`<div class="cli-bad">Install didn't finish</div>${r.error ? `<div class="cli-err">${esc(r.error)}</div>` : ''}<div class="cli-acts"><button data-a="install" data-k="${k}">Try again</button><a href="${t.page}" target="_blank" rel="noopener">Download page</a></div>`;
  else body = `<button class="primary" data-a="install" data-k="${k}">Install</button>`;
  return `<div class="cli-row">${head}<div class="cli-body">${body}</div></div>`;
}

function render() {
  if (!card) return;
  const keys = Object.keys(TOOLS).filter(k => missing(k) || rows[k]);
  if (!keys.length) { close(); return; }
  card.innerHTML = `<div class="cli-title">Set up your AI helper</div>${keys.map(rowHtml).join('')}
    <div class="cli-foot"><label><input type="checkbox" data-a="off"${lsGet() ? ' checked' : ''}> Don't ask again</label><button data-a="close">Not now</button></div>`;
  card.onclick = onClick;
  card.querySelector('[data-a="off"]').onchange = e => lsSet(e.target.checked);
}

async function onClick(e) {
  const b = e.target.closest('button[data-a]');
  if (!b) return;
  const a = b.dataset.a, k = b.dataset.k;
  if (a === 'close') close();
  else if (a === 'install') install(k);
  else if (a === 'check') { b.disabled = true; await refresh(); render(); }
  else if (a === 'signin') {
    b.disabled = true;
    try {
      const res = await signinCli(k);
      if (res.ok) rows[k].st = 'signin'; else { rows[k] = { st: 'signinfail', error: res.error }; }
    } catch (err) { rows[k] = { st: 'signinfail', error: err.message }; }
    render(); refresh();
  }
}

async function install(k) {
  clearInterval(rows[k]?.timer);
  rows[k] = { st: 'installing' }; render();
  try {
    const res = await installCli(k);
    if (!res.ok) { rows[k] = { st: 'failed', error: res.error }; render(); return; }
    if (res.method === 'page') {
      rows[k] = { st: 'page' }; render();
      if (res.url) window.open(res.url, '_blank');
      return;
    }
  } catch (err) { rows[k] = { st: 'failed', error: err.message }; render(); return; }
  const row = rows[k];
  row.timer = setInterval(async () => {
    try {
      const s = await installState(k);
      if (rows[k] !== row || s.running || !s.done) return;
      clearInterval(row.timer);
      if (s.ok) {
        await refresh();
        if (missing(k)) rows[k] = { st: 'failed', error: "The installer finished, but Datum CAM can't find it yet." };
        else row.st = 'installed';
      } else { rows[k] = { st: 'failed', error: s.error }; }
      render();
    } catch { /* server hiccup, keep polling */ }
  }, 2000);
}
