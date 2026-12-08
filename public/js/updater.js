// Self-contained update notifier: topbar pill + small dialog. Call initUpdater() once.
const CHECK_DELAY = 5000;
const CHECK_EVERY = 6 * 60 * 60 * 1000;

let pill = null, info = null, overlay = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text; // textContent: release notes are never treated as HTML
  return e;
}

async function check(force) {
  try {
    const r = await fetch('/api/update/check' + (force ? '?force=1' : ''));
    const d = await r.json();
    if (d.available && d.latest) { info = d; pill.textContent = `Update ${d.latest} available`; pill.classList.remove('hidden'); }
  } catch { /* offline: stay quiet */ }
}

function closeDialog() { overlay?.remove(); overlay = null; }

function openDialog() {
  if (!info || overlay) return;
  overlay = el('div', 'upd-overlay');
  overlay.addEventListener('mousedown', e => { if (e.target === overlay && !overlay.dataset.busy) closeDialog(); });
  const box = el('div', 'upd-box');
  box.append(el('h3', 'upd-title', `Datum CAM ${info.latest} is available`));
  box.append(el('div', 'upd-sub', `You have ${info.current}.`));
  if (info.notes) box.append(el('pre', 'upd-notes', info.notes));
  const status = el('div', 'upd-status');
  const bar = el('div', 'upd-bar'); const fill = el('i'); bar.append(fill); bar.style.display = 'none';
  const row = el('div', 'upd-actions');
  const later = el('button', 'ghost', 'Later');
  later.onclick = closeDialog;
  const main = el('button', 'primary', info.canAutoUpdate ? 'Update now' : 'Open download page');
  main.onclick = info.canAutoUpdate ? () => apply(main, later, status, bar, fill) : () => { window.open(info.url, '_blank'); closeDialog(); };
  row.append(later, main);
  box.append(status, bar, row);
  overlay.append(box);
  document.body.append(overlay);
}

async function apply(main, later, status, bar, fill) {
  main.disabled = later.disabled = true;
  overlay.dataset.busy = '1';
  bar.style.display = '';
  status.classList.remove('err');
  status.textContent = 'Downloading…';
  const fail = msg => {
    delete overlay.dataset.busy;
    main.disabled = later.disabled = false; main.textContent = 'Try again';
    bar.style.display = 'none';
    status.classList.add('err');
    status.textContent = msg || 'The update did not work. Please try again, or use the download page.';
  };
  try {
    const r = await fetch('/api/update/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!r.ok || !r.body) return fail();
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', done = false;
    const handle = ev => {
      if (ev.type === 'progress') {
        const pct = ev.total ? Math.min(100, Math.round(ev.received / ev.total * 100)) : 0;
        fill.style.width = pct + '%';
        status.textContent = ev.total ? `Downloading… ${pct}%` : 'Downloading…';
      } else if (ev.type === 'ready') {
        done = true; fill.style.width = '100%'; status.textContent = 'Restarting…';
      } else if (ev.type === 'error') { done = true; fail(ev.message); }
    };
    for (;;) {
      const { value, done: end } = await reader.read();
      if (value) buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line) { try { handle(JSON.parse(line)); } catch { /* ignore bad line */ } }
      }
      if (end) break;
    }
    if (!done) status.textContent = 'Restarting…'; // app closed the connection while quitting
  } catch {
    // the app quitting mid-stream looks like a network error once the update is ready
    if (status.textContent === 'Restarting…') return;
    fail();
  }
}

export function initUpdater() {
  if (pill) return;
  pill = el('button', 'upd-pill hidden');
  pill.title = 'A newer version of Datum CAM is available';
  pill.onclick = openDialog;
  const actions = document.querySelector('header.topbar .top-actions') || document.querySelector('header.topbar');
  const anchor = actions.querySelector('#ncPill') || actions.querySelector('#usage');
  if (anchor) actions.insertBefore(pill, anchor); else actions.prepend(pill);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && overlay && !overlay.dataset.busy) closeDialog(); });
  setTimeout(() => check(false), CHECK_DELAY);
  setInterval(() => check(false), CHECK_EVERY);
}
