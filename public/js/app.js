import * as THREE from 'three';
import { Viewer } from './viewer.js';
import { loadModelFile, flatten, prepareGeometry, geometryStats, ACCEPT, UNIT_SCALE } from './loaders.js';
import { OPS, GROUPS, opDefaults } from './ops.js';
import { DEFAULT_TOOLS, TOOL_TYPES, MATERIALS, calcFeeds, clampFeeds, toolLabel } from './tools.js';
import { POSTS, postProcess, estimateTime, bounds as moveBounds } from './post.js';
import { StockSim, Timeline } from './sim.js';
import { aiStatus, askAI, streamAI, machinePrompt, machineDescribePrompt, planPrompt, chatPrompt, fixPrompt } from './ai.js';
import { buildHeightmap, sample, NEG } from './cam/field.js';
import { icon } from './icons.js';
import * as store from './store.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9);
const fmtTime = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`; };
const num = v => (v === '' || v == null || Number.isNaN(Number(v))) ? null : Number(v);

// icon placeholders in static HTML
document.querySelectorAll('button').forEach(b => { b.innerHTML = b.innerHTML.replace(/__(\w+)__/g, (_, n) => icon(n)); });

// ------------------------------------------------------------------ state
const DEFAULT_LIMITS = { maxFeedXY: 5000, maxFeedZ: 1500, rapid: 5000, minRPM: 8000, maxRPM: 24000, maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5, maxToolDiameter: 12.7, controller: 'grbl' };
const state = {
  provider: 'claude',
  machine: { name: 'Generic CNC router', units: 'mm', upAxis: 'Z', envelope: { min: [0, 0, 0], max: [800, 800, 100] }, tableZ: 0, placement: [50, 50], showModel: true, limits: { ...DEFAULT_LIMITS }, ai: null, modelName: null },
  part: null,
  stock: { mode: 'offset', side: 2, top: 1, bottom: 0, fixed: [100, 100, 25], wcs: 'top-front-left' },
  material: 'Aluminum 6061',
  tools: structuredClone(DEFAULT_TOOLS),
  ops: [],
  selected: 'setup',
  chat: [],
  post: { post: 'grbl', units: 'mm', programName: 'part', programNumber: 1001 },
  summary: null,
  view: { machine: true, part: true, stock: true, paths: true },
  models: { claude: '', codex: '' },
  theme: 'auto',
};
let machineRaw = null;   // THREE.Object3D as imported
let machineStats = null; // bbox stats in display frame

const viewer = new Viewer($('#viewport'));
const markers = new THREE.Group(); viewer.setupGroup.add(markers);

// ------------------------------------------------------------------ worker
let worker, reqId = 0; const pending = new Map();
function startWorker() {
  worker = new Worker('/js/cam/worker.js', { type: 'module' });
  worker.onmessage = e => { const p = pending.get(e.data.id); if (!p) return; pending.delete(e.data.id); e.data.ok ? p.resolve(e.data) : p.reject(new Error(e.data.error)); };
}
startWorker();
// Stop whatever toolpath is being computed right now (used by Cancel).
function cancelWork() {
  worker.terminate();
  for (const p of pending.values()) p.reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
  pending.clear();
  startWorker();
  workerVersion = -1;
}
const work = (cmd, data, transfer) => new Promise((resolve, reject) => { const id = ++reqId; pending.set(id, { resolve, reject }); worker.postMessage({ id, cmd, ...data }, transfer || []); });
let modelVersion = 0, workerVersion = -1;
async function ensureWorkerModel() {
  if (!state.part) throw new Error('Import a part first');
  if (workerVersion === modelVersion) return;
  const tris = new Float32Array(state.part.geometry.attributes.position.array);
  await work('setModel', { tris, bounds: state.part.bounds }, [tris.buffer]);
  workerVersion = modelVersion;
}

// ------------------------------------------------------------------ helpers
function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = `toast ${kind}`; t.textContent = msg;
  $('#toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'err' ? 9000 : 4500);
}
function status(msg) { $('#status').textContent = msg; }
let busyTimer = null;
function busy(text) {
  const el = $('#busy');
  clearInterval(busyTimer);
  if (!text) { el.classList.add('hidden'); return; }
  const t0 = Date.now();
  el.classList.remove('hidden');
  const upd = () => { $('#busyText').textContent = `${text}  ${Math.round((Date.now() - t0) / 1000)}s`; };
  upd(); busyTimer = setInterval(upd, 1000);
}
const providerName = () => state.provider === 'codex' ? 'ChatGPT (Codex CLI)' : 'Claude (Claude Code CLI)';
const toolById = id => state.tools.find(t => t.id === id);
const opById = id => state.ops.find(o => o.id === id);

function stockBox() {
  if (!state.part) return null;
  const b = state.part.bounds, s = state.stock;
  if (s.mode === 'fixed') {
    const [w, l, h] = s.fixed.map(Number);
    const cx = (b.xmin + b.xmax) / 2, cy = (b.ymin + b.ymax) / 2, zmax = b.zmax + Number(s.top);
    return { xmin: cx - w / 2, xmax: cx + w / 2, ymin: cy - l / 2, ymax: cy + l / 2, zmin: zmax - h, zmax };
  }
  return { xmin: b.xmin - s.side, ymin: b.ymin - s.side, zmin: b.zmin - s.bottom, xmax: b.xmax + +s.side, ymax: b.ymax + +s.side, zmax: b.zmax + +s.top };
}
function wcsPoint() {
  const s = stockBox(); if (!s) return [0, 0, 0];
  switch (state.stock.wcs) {
    case 'top-center': return [(s.xmin + s.xmax) / 2, (s.ymin + s.ymax) / 2, s.zmax];
    case 'bottom-front-left': return [s.xmin, s.ymin, s.zmin];
    case 'part origin': return [0, 0, 0];
    default: return [s.xmin, s.ymin, s.zmax];
  }
}
function machineOffset() {
  const s = stockBox() || { xmin: 0, ymin: 0, zmin: 0 };
  const e = state.machine.envelope, p = state.machine.placement;
  return new THREE.Vector3(s.xmin - (e.min[0] + +p[0]), s.ymin - (e.min[1] + +p[1]), s.zmin - +state.machine.tableZ);
}

// ------------------------------------------------------------------ persistence + projects
// Global (shared by every project): machine, tools, AI choice, post, view, theme.
// Per project: part, stock, material, operations, chat. Each project keeps its part file in IndexedDB.
const GLOBAL_KEYS = ['provider', 'machine', 'tools', 'post', 'view', 'models', 'theme'];
const PER_PROJECT = ['part', 'stock', 'material', 'ops', 'selected', 'chat', 'summary', 'lastPlan'];
const DEFAULT_STOCK = () => ({ mode: 'offset', side: 2, top: 1, bottom: 0, fixed: [100, 100, 25], wcs: 'top-front-left' });
const projects = { list: [], active: null };
const runtime = new Map();            // live state of projects opened this session → instant switching
const partKey = id => `part:${id}`;
const activeProject = () => projects.list.find(p => p.id === projects.active);
const freshProject = () => ({ part: null, stock: DEFAULT_STOCK(), material: state.material || 'Aluminum 6061', ops: [], selected: 'setup', chat: [], summary: null, lastPlan: null });

function serializeProject() {
  return {
    stock: state.stock, material: state.material, chat: state.chat.slice(-60),
    ops: state.ops.map(op => ({ id: op.id, type: op.type, name: op.name, toolId: op.toolId, params: op.params, feeds: op.feeds, visible: op.visible, reason: op.reason })),
    part: state.part ? { name: state.part.name, units: state.part.units, upAxis: state.part.upAxis, rotation: state.part.rotation } : null,
  };
}
function persist() {
  const g = {}; for (const k of GLOBAL_KEYS) g[k] = state[k];
  if (state._viewBefore) g.view = { ...state.view, ...state._viewBefore }; // don't save simulation-only visibility
  localStorage.setItem('datum.global', JSON.stringify(g));
  localStorage.setItem('datum.projects', JSON.stringify(projects));
  if (projects.active) localStorage.setItem('datum.project.' + projects.active, JSON.stringify(serializeProject()));
}
let persistT = null; const persistSoon = () => { clearTimeout(persistT); persistT = setTimeout(persist, 400); };

async function restore() {
  try {
    const old = JSON.parse(localStorage.getItem('aicam.v1') || 'null');   // single-project format from earlier versions
    const g = JSON.parse(localStorage.getItem('datum.global') || 'null') || old;
    if (g) for (const k of GLOBAL_KEYS) if (g[k] !== undefined) state[k] = k === 'machine' ? { ...state.machine, ...g[k], limits: { ...DEFAULT_LIMITS, ...g[k].limits } } : k === 'models' ? { ...state.models, ...g[k] } : g[k];
    const mf = await store.get('machineFile');
    if (mf) await loadMachineFile(new File([mf.blob], mf.name), { keepSettings: true, silent: true });
    let p = JSON.parse(localStorage.getItem('datum.projects') || 'null');
    if (!p || !p.list?.length) {
      const id = uid();
      p = { list: [{ id, name: old?.projectName && old.projectName !== 'Untitled setup' ? old.projectName : 'Project 1' }], active: id };
      const pf = await store.get('partFile');
      if (old || pf) {
        localStorage.setItem('datum.project.' + id, JSON.stringify({ stock: old?.stock, material: old?.material, ops: old?.ops || [], chat: [], part: pf ? { name: pf.name, units: pf.units, upAxis: pf.upAxis, rotation: pf.rotation } : null }));
        if (pf) await store.put(partKey(id), { name: pf.name, blob: pf.blob });
      }
    }
    projects.list = p.list;
    projects.active = null;
    await switchProject(p.list.some(x => x.id === p.active) ? p.active : p.list[0].id);
  } catch (e) { console.warn('restore failed', e); if (!projects.list.length) await newProject(); }
}

async function switchProject(id) {
  if (id === projects.active) return;
  stopSim(); stopPick(); closeMenus();
  if (projects.active && projects.list.some(p => p.id === projects.active)) {
    persist();
    const snap = {}; for (const k of PER_PROJECT) snap[k] = state[k];
    runtime.set(projects.active, snap);
  }
  for (const op of state.ops) viewer.removeToolpath(op.id);
  projects.active = id;
  const rt = runtime.get(id);
  let regenerate = false;
  if (rt) {
    Object.assign(state, rt);
    viewer.setPart(state.part?.geometry || null);
    modelVersion++;
    for (const op of state.ops) if (op.moves) viewer.setToolpath(op.id, op.moves, { visible: op.visible !== false });
  } else {
    Object.assign(state, freshProject());
    viewer.setPart(null);
    const saved = JSON.parse(localStorage.getItem('datum.project.' + id) || 'null');
    if (saved) {
      state.stock = { ...DEFAULT_STOCK(), ...(saved.stock || {}) };
      if (saved.material) state.material = saved.material;
      state.chat = saved.chat || [];
      state.ops = (saved.ops || []).map(op => ({ ...op, moves: null, status: 'pending', warnings: [] }));
      if (saved.part) {
        const pf = await store.get(partKey(id));
        if (pf) { await loadPartFile(new File([pf.blob], pf.name), { ...saved.part, silent: true }); regenerate = true; }
      }
    }
  }
  renderProjectTabs(); renderChatLog();
  refreshScene(); select(opById(state.selected) ? state.selected : 'setup');
  viewer.fit(new THREE.Vector3(1, -1.2, 0.9));
  if (regenerate) for (const op of state.ops) generateOp(op, { noFix: true }); // quiet regenerate of saved work
  persist();
}

async function newProject(name) {
  const id = uid();
  const n = projects.list.length + 1;
  projects.list.push({ id, name: name || `Project ${n}` });
  await switchProject(id);
  return id;
}

async function deleteProject(id) {
  const p = projects.list.find(x => x.id === id);
  if (!p) return;
  const ok = await confirmDialog(`Delete “${p.name}”?`, 'This removes its part, stock and all toolpaths. This can’t be undone.', 'Delete project');
  if (!ok) return;
  const idx = projects.list.indexOf(p);
  projects.list.splice(idx, 1);
  localStorage.removeItem('datum.project.' + id);
  runtime.delete(id);
  await store.del(partKey(id));
  if (projects.active === id) {
    for (const op of state.ops) viewer.removeToolpath(op.id);
    state.ops = [];
    projects.active = null;
    if (!projects.list.length) await newProject('Project 1');
    else await switchProject(projects.list[Math.max(0, idx - 1)].id);
  } else { renderProjectTabs(); persist(); }
  toast(`Deleted ${p.name}`, 'ok');
}

// Remove the part, stock settings and operations from the current project (keeps the tab).
async function clearSetup() {
  const ok = await confirmDialog('Delete this setup?', 'This removes the part, the stock settings and every operation in this project. This can’t be undone.', 'Delete setup');
  if (!ok) return;
  stopSim();
  for (const op of state.ops) viewer.removeToolpath(op.id);
  Object.assign(state, freshProject());
  viewer.setPart(null);
  await store.del(partKey(projects.active));
  modelVersion++;
  refreshScene(); select('setup'); persist();
  toast('Setup deleted', 'ok');
}

function renderProjectTabs() {
  const el = $('#projTabs');
  el.innerHTML = projects.list.map(p => `<div class="ptab ${p.id === projects.active ? 'on' : ''}" data-id="${p.id}" title="${esc(p.name)} — double-click to rename"><span class="pname">${esc(p.name)}</span><button class="px" data-x="${p.id}" title="Delete project">${icon('close', 12)}</button></div>`).join('')
    + `<button class="ptab-add" id="ptabAdd" title="New project">${icon('plus', 16)}</button>`;
  el.querySelectorAll('.ptab').forEach(t => {
    t.onclick = e => { if (!e.target.closest('.px')) switchProject(t.dataset.id); };
    t.ondblclick = () => renameProject(t);
  });
  el.querySelectorAll('.px').forEach(b => b.onclick = e => { e.stopPropagation(); deleteProject(b.dataset.x); });
  $('#ptabAdd').onclick = () => newProject();
}
function renameProject(tab) {
  const p = projects.list.find(x => x.id === tab.dataset.id);
  const span = tab.querySelector('.pname');
  span.contentEditable = 'true'; span.focus();
  document.getSelection().selectAllChildren(span);
  let finished = false;
  const done = keep => { if (finished) return; finished = true; span.contentEditable = 'false'; if (keep) p.name = span.textContent.trim() || p.name; renderProjectTabs(); persist(); };
  span.onblur = () => done(true);
  span.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); done(true); } if (e.key === 'Escape') done(false); };
}
function renderChatLog() {
  $('#chatLog').innerHTML = '';
  const msgs = state.chat; state.chat = [];
  for (const m of msgs) addChat(m.role, m.text);
}
function confirmDialog(title, text, okLabel = 'OK') {
  return new Promise(resolve => {
    const dlg = modal({ title, iconName: 'warn', narrow: true, body: `<p class="muted-p" style="font-size:13.5px">${esc(text)}</p>`, foot: `<button id="cNo">Cancel</button><button class="danger" id="cYes">${esc(okLabel)}</button>` });
    dlg.querySelector('#cNo').onclick = () => { closeModal(); resolve(false); };
    dlg.querySelector('#cYes').onclick = () => { closeModal(); resolve(true); };
    dlg.querySelector('#mClose').onclick = () => { closeModal(); resolve(false); };
  });
}

// ------------------------------------------------------------------ ribbon
// Ribbon: workspace button + tabs (SolidCraft/Fusion style). Each tab lists its button groups.
const RIBBON_TABS = {
  Milling: [
    { label: 'Setup', items: [{ icon: 'machine', text: 'Machine', act: () => openMachineDialog() }, { icon: 'part', text: 'Part', act: () => importPart() }, { icon: 'setup', text: 'Stock', act: () => select('setup') }] },
    { label: '2D', ops: ['face', 'adaptive2d', 'pocket2d', 'contour2d'], more: '2D' },
    { label: 'Drilling', ops: ['drill', 'bore', 'thread'], more: 'Drilling' },
    { label: '3D', ops: ['adaptive', 'steepShallow', 'parallel', 'scallop', 'contour'], more: '3D' },
    { label: 'AI', items: [{ icon: 'ai', text: 'AI Toolpaths', ai: true, act: () => openPlanDialog() }, { icon: 'chat', text: 'Assistant', ai: true, act: () => toggleChat() }] },
    { label: 'Actions', items: [{ icon: 'generate', text: 'Generate', act: () => generateAll() }, { icon: 'simulate', text: 'Simulate All', act: () => startSim() }, { icon: 'post', text: 'Post', act: () => openPostDialog() }] },
  ],
  AI: [
    { label: 'Plan', items: [{ icon: 'ai', text: 'AI Toolpaths', ai: true, act: () => openPlanDialog() }, { icon: 'chat', text: 'Assistant', ai: true, act: () => toggleChat() }] },
    { label: 'Machine', items: [{ icon: 'machine', text: 'Set up machine', ai: true, act: () => openMachineDialog() }] },
  ],
  Manage: [
    { label: 'Library', items: [{ icon: 'tools', text: 'Tools', act: () => openToolDialog() }, { icon: 'machine', text: 'Machine', act: () => openMachineDialog() }] },
    { label: 'Output', items: [{ icon: 'simulate', text: 'Simulate All', act: () => startSim() }, { icon: 'post', text: 'Post', act: () => openPostDialog() }] },
    { label: 'Project', items: [{ icon: 'save', text: 'Save file', act: () => $('#btnSaveProject').click() }, { icon: 'folder', text: 'Open file', act: () => $('#btnOpenProject').click() }] },
  ],
};
let ribbonTab = 'Milling';
function buildRibbon() {
  const r = $('#ribbon');
  r.innerHTML = `<div class="ws-btn" title="Workspace">${icon('drill', 24)}<b>Manufacture</b><small>Workspace</small></div>
    <div class="rib-main"><div class="rib-tabs">${Object.keys(RIBBON_TABS).map(t => `<div class="rib-tab ${t === ribbonTab ? 'on' : ''}" data-t="${t}">${t}</div>`).join('')}</div><div class="rib-groups"></div></div>`;
  r.querySelectorAll('.rib-tab').forEach(t => t.onclick = () => { ribbonTab = t.dataset.t; buildRibbon(); });
  const holder = r.querySelector('.rib-groups');
  for (const g of RIBBON_TABS[ribbonTab]) {
    const el = document.createElement('div'); el.className = 'rgroup';
    const btns = document.createElement('div'); btns.className = 'rbtns';
    for (const it of g.items || []) {
      const b = document.createElement('button'); b.className = 'rbtn' + (it.ai ? ' ai' : '');
      b.innerHTML = icon(it.icon, 21) + `<span>${it.text}</span>`; b.onclick = it.act; btns.appendChild(b);
    }
    for (const t of g.ops || []) {
      const b = document.createElement('button'); b.className = 'rbtn'; b.title = OPS[t].desc;
      b.innerHTML = icon(OPS[t].icon, 21) + `<span>${OPS[t].name.replace('Adaptive Clearing', 'Adaptive').replace('Steep and Shallow', 'Steep/Shallow')}</span>`;
      b.onclick = () => addOp(t); btns.appendChild(b);
    }
    if (g.more) {
      const b = document.createElement('button'); b.className = 'rbtn drop';
      b.innerHTML = icon('plus', 21) + '<span>More</span>';
      b.onclick = e => opMenu(e.currentTarget, g.more); btns.appendChild(b);
    }
    el.appendChild(btns);
    const lab = document.createElement('div'); lab.className = 'rlabel'; lab.textContent = g.label;
    el.appendChild(lab); holder.appendChild(el);
  }
}
function opMenu(anchor, group) {
  closeMenus();
  const m = document.createElement('div'); m.className = 'menu';
  const groups = group ? [group] : GROUPS;
  for (const gname of groups) {
    m.insertAdjacentHTML('beforeend', `<div class="sep">${gname.toUpperCase()}</div>`);
    for (const [k, o] of Object.entries(OPS).filter(([, o]) => o.group === gname)) {
      const it = document.createElement('div'); it.className = 'mi';
      it.innerHTML = `${icon(o.icon, 20)}<div><b>${o.name}</b><small>${o.desc}</small></div>`;
      it.onclick = () => { closeMenus(); addOp(k); }; m.appendChild(it);
    }
  }
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 320) + 'px'; m.style.top = r.bottom + 4 + 'px';
  setTimeout(() => document.addEventListener('click', closeMenus, { once: true }), 0);
}
function closeMenus() { document.querySelectorAll('.menu').forEach(m => m.remove()); }

// ------------------------------------------------------------------ operations timeline (bottom bar)
function renderTimeline() {
  const el = $('#timeline'); if (!el) return;
  el.innerHTML = state.ops.map((o, i) => `<div class="tl-chip ${state.selected === o.id ? 'sel' : ''} ${failed(o) ? 'err' : ''} ${o.visible === false ? 'off' : ''}" data-id="${o.id}" title="${esc(o.name)}${o.stats ? ' · ' + fmtTime(o.stats.seconds) : ''} — click to select, double-click to simulate">${icon(OPS[o.type]?.icon, 13)}<span class="tl-n">${i + 1}</span><span>${esc(o.name)}</span></div>`).join('');
  el.querySelectorAll('.tl-chip').forEach(c => { c.onclick = () => select(c.dataset.id); c.ondblclick = () => { const op = opById(c.dataset.id); if (op) startSim([op]); }; });
  const cnt = $('#browserCount'); if (cnt) cnt.textContent = state.ops.length ? `${state.ops.length} ops` : '';
}
$('#browserHead').onclick = () => $('#browserPanel').classList.toggle('collapsed');
$('#tlPlay').onclick = () => startSim();

// ------------------------------------------------------------------ browser tree
function renderTree() {
  renderTimeline();
  const t = $('#tree'); t.innerHTML = '';
  const node = (html, d, sel, onclick, cls = '') => {
    const n = document.createElement('div'); n.className = `node ${cls} ${sel ? 'sel' : ''}`; n.style.setProperty('--d', d);
    n.innerHTML = html; n.onclick = onclick; t.appendChild(n); return n;
  };
  t.insertAdjacentHTML('beforeend', '<div class="section">MACHINE</div>');
  const lim = state.machine.limits;
  const mn = node(`${icon('machine')}<span class="nm">${esc(state.machine.name)}</span><span class="meta">${esc(lim.controller)}</span><span class="acts"><button class="ghost" data-a="eye" title="Show/hide machine model">${icon(state.view.machine ? 'eye' : 'eyeOff', 15)}</button></span>`, 0, state.selected === 'machine', () => select('machine'));
  mn.querySelector('[data-a=eye]').onclick = e => { e.stopPropagation(); toggleView('machine'); };
  t.insertAdjacentHTML('beforeend', '<div class="section">SETUP</div>');
  const sn = node(`${icon('setup')}<span class="nm">Setup</span><span class="meta">${esc(state.material)}</span><span class="acts"><button class="ghost" data-a="clear" title="Delete this setup (part + operations)">${icon('trash', 15)}</button></span>`, 0, state.selected === 'setup', () => select('setup'));
  sn.querySelector('[data-a=clear]').onclick = e => { e.stopPropagation(); clearSetup(); };
  if (state.part) {
    const s = stockBox();
    node(`${icon('part', 16)}<span class="nm">${esc(state.part.name)}</span>`, 1, false, () => select('setup'));
    node(`${icon('cube', 16)}<span class="nm">Stock</span><span class="meta">${(s.xmax - s.xmin).toFixed(1)}×${(s.ymax - s.ymin).toFixed(1)}×${(s.zmax - s.zmin).toFixed(1)}</span>`, 1, false, () => select('setup'));
    node(`${icon('pick', 16)}<span class="nm">WCS</span><span class="meta">${esc(state.stock.wcs)}</span>`, 1, false, () => select('setup'));
  } else {
    const b = document.createElement('button'); b.className = 'primary cta'; b.innerHTML = icon('upload') + 'Import part (STL, STEP, OBJ…)'; b.onclick = importPart; t.appendChild(b);
    const d = document.createElement('button'); d.className = 'cta'; d.innerHTML = icon('part') + 'Try the demo part'; t.appendChild(d);
    d.onclick = async () => {
      // Demo: "Circle Diamond Square Test" by cyberreefguru (printables.com/model/50282), CC BY-NC-SA.
      let r = await fetch('/assets/demo/circle-diamond-square.stl');
      let name = 'circle-diamond-square.stl';
      if (!r.ok) { r = await fetch('/samples/demo-part.stl'); name = 'demo-part.stl'; }
      if (!r.ok) return toast('Demo part missing', 'warn');
      await loadPartFile(new File([await r.blob()], name), { units: 'mm' });
      if (name.startsWith('circle')) toast('Demo part: “Circle Diamond Square Test” by cyberreefguru on Printables (CC BY-NC-SA 4.0)', 'ok');
    };
  }
  const tot = totalTime();
  t.insertAdjacentHTML('beforeend', `<div class="section ops-head"><span>OPERATIONS (${state.ops.length})</span>${tot.ops ? `<span class="ct" title="Total machining time for all operations">⏱ ${fmtTime(tot.seconds)}</span>` : ''}</div>`);
  if (tot.ops) { const b = document.createElement('button'); b.className = 'cta'; b.innerHTML = icon('simulate', 15) + 'Simulate all operations'; b.onclick = () => startSim(); t.appendChild(b); }
  if (!state.ops.length) t.insertAdjacentHTML('beforeend', '<div class="empty">Add toolpaths from the ribbon, or let AI Plan build them.</div>');
  state.ops.forEach((op, i) => {
    const tool = toolById(op.toolId);
    const st = op.status === 'ok' ? (!op.moves?.length ? 'err' : op.warnings?.length ? 'warn' : 'ok') : (op.status === 'running' || op.status === 'fixing') ? 'run' : op.status === 'error' ? 'err' : '';
    const n = node(`<i class="state ${st}"></i>${icon(OPS[op.type]?.icon, 16, 'type')}<span class="nm">${esc(op.name)}</span><span class="meta">T${tool?.number ?? '?'}</span>
      <span class="acts"><button class="ghost" data-a="eye" title="Show/hide">${icon(op.visible === false ? 'eyeOff' : 'eye', 15)}</button><button class="ghost" data-a="up" title="Move up">${icon('up', 15)}</button><button class="ghost" data-a="down" title="Move down">${icon('down', 15)}</button><button class="ghost" data-a="dup" title="Duplicate">${icon('copy', 15)}</button><button class="ghost" data-a="del" title="Delete">${icon('trash', 15)}</button></span>`,
    1, state.selected === op.id, () => select(op.id), 'op');
    n.querySelectorAll('[data-a]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      const a = b.dataset.a;
      if (a === 'eye') { op.visible = op.visible === false; viewer.setToolpathVisible(op.id, op.visible); }
      if (a === 'up' && i > 0) [state.ops[i - 1], state.ops[i]] = [state.ops[i], state.ops[i - 1]];
      if (a === 'down' && i < state.ops.length - 1) [state.ops[i + 1], state.ops[i]] = [state.ops[i], state.ops[i + 1]];
      if (a === 'dup') { const c = { ...structuredClone({ ...op, moves: null }), id: uid(), name: op.name + ' (copy)', status: 'pending', moves: null }; state.ops.splice(i + 1, 0, c); select(c.id); }
      if (a === 'del') deleteOp(op.id);
      renderTree(); persistSoon(); updateTotals();
    });
  });
}

function select(id) {
  state.selected = id;
  if (state.picking && state.picking.opId !== id) stopPick();
  viewer.highlight(opById(id) ? id : null);
  const op = opById(id);
  if (op) { viewer.setTool(toolById(op.toolId)); viewer.hideTool(); }
  renderTree(); renderProps(); renderMarkers();
}

// ------------------------------------------------------------------ properties panel
let propTab = {};
function field(p, value, onchange) {
  const id = 'f_' + p.key;
  let input;
  if (p.type === 'select') input = `<select id="${id}">${p.options.map(o => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  else if (p.type === 'bool') input = `<input type="checkbox" id="${id}" ${value ? 'checked' : ''} style="justify-self:start" />`;
  else input = `<div class="unit"><input id="${id}" value="${value == null ? '' : esc(value)}" placeholder="${p.def === 'auto' || p.def === null ? 'auto' : ''}" />${p.unit ? `<span>${p.unit}</span>` : ''}</div>`;
  const html = `<label for="${id}">${esc(p.label)}${p.help ? `<small>${esc(p.help)}</small>` : ''}</label>${input}`;
  return { html, bind: root => {
    const el = root.querySelector('#' + id);
    el.onchange = () => onchange(p.type === 'bool' ? el.checked : p.type === 'select' ? el.value : (el.value.trim() === '' ? null : (el.value.trim() === 'auto' ? 'auto' : Number(el.value))));
  } };
}

function renderProps() {
  const P = $('#propsPanel');
  const op = opById(state.selected);
  if (op) return renderOpProps(P, op);
  if (state.selected === 'machine') return renderMachineProps(P);
  return renderSetupProps(P);
}

function renderOpProps(P, op) {
  const def = OPS[op.type];
  const tool = toolById(op.toolId);
  const tabs = ['Tool', ...new Set(def.params.map(p => p.tab))];
  const tab = propTab[op.id] || 'Tool';
  let body = '';
  const binds = [];
  if (tab === 'Tool') {
    const compatible = state.tools.filter(t => def.tools.includes(t.type));
    const others = state.tools.filter(t => !def.tools.includes(t.type));
    body += `<div class="fields"><label>Tool</label><select id="f_tool" class="wide" style="grid-column:1/-1">${[...compatible, ...others].map(t => `<option value="${t.id}" ${t.id === op.toolId ? 'selected' : ''}>${esc(toolLabel(t))} — ${esc(t.name || '')}${def.tools.includes(t.type) ? '' : ' (not typical)'}</option>`).join('')}</select></div>`;
    if (tool) body += `<div class="box tool-card">${icon('tools', 22)}<div><b>${esc(tool.name || toolLabel(tool))}</b><div class="meta" style="color:var(--muted);font-size:12px">${TOOL_TYPES[tool.type]} · Ø${tool.diameter} · ${tool.flutes || '?'} flutes · flute ${tool.fluteLength || '?'} mm</div></div></div>`;
    const f = op.feeds || {};
    const fp = [
      { key: 'rpm', label: 'Spindle speed', unit: 'rpm' }, { key: 'feed', label: 'Cutting feed', unit: 'mm/min' },
      { key: 'plunge', label: 'Plunge feed', unit: 'mm/min' }, { key: 'ramp', label: 'Ramp / lead feed', unit: 'mm/min' },
      { key: 'coolant', label: 'Coolant', type: 'select', options: ['off', 'air', 'mist', 'flood'] },
    ];
    body += `<div class="fields">${fp.map(p => { const x = field(p, f[p.key], v => { op.feeds = { ...op.feeds, [p.key]: v }; invalidate(op); }); binds.push(x.bind); return x.html; }).join('')}</div>`;
    body += `<div style="padding:0 14px"><button id="calcFeeds">${icon('spark', 15)}Calculate feeds for ${esc(state.material)}</button></div>`;
  } else {
    const ps = def.params.filter(p => p.tab === tab);
    body += '<div class="fields">';
    for (const p of ps) {
      if (p.type === 'points') {
        const pts = op.params[p.key] || [];
        body += `<label class="wide">${esc(p.label)}</label><div class="wide"><div class="pts">${pts.length ? pts.map(q => `(${(+q[0]).toFixed(2)}, ${(+q[1]).toFixed(2)})`).join(' → ') : 'No points picked'}</div>
          <div style="display:flex;gap:6px;margin-top:6px"><button id="pickBtn">${icon('pick', 15)}Pick in viewport</button><button id="pickClr">Clear</button></div></div>`;
        continue;
      }
      const x = field(p, op.params[p.key], v => { op.params = { ...op.params, [p.key]: v }; invalidate(op); });
      binds.push(x.bind); body += x.html;
    }
    body += '</div>';
  }
  const st = op.stats;
  const info = op.status === 'ok' && st ? `<div class="box"><h4>TOOLPATH</h4>
      <div class="stat"><span>Moves</span><span>${st.moves.toLocaleString()}</span></div>
      <div class="stat"><span>Cutting length</span><span>${(st.cutLength / 1000).toFixed(2)} m</span></div>
      <div class="stat"><span>Est. machining time</span><span>${fmtTime(st.seconds)}</span></div>
      <div class="stat"><span>Stepover / stepdown used</span><span>${st.resolved.stepover.toFixed(2)} / ${st.resolved.stepdown.toFixed(2)} mm</span></div>
      <div class="stat"><span>Z range</span><span>${st.bounds.min[2].toFixed(2)} → ${st.bounds.max[2].toFixed(2)}</span></div>
      <div class="stat"><span>Computed in</span><span>${st.ms} ms @ ${st.resolved.resolution.toFixed(3)} mm grid</span></div></div>`
    : op.status === 'error' ? `<div class="box"><div class="err-line">${esc(op.error)}</div></div>`
      : op.status === 'running' ? '<div class="box">Generating…</div>' : '<div class="box" style="color:var(--muted)">Not generated yet.</div>';
  const warns = (op.warnings || []).length ? `<div class="warns">${op.warnings.map(w => `<div class="warn-line">${icon('warn', 14)}<span>${esc(w)}</span></div>`).join('')}</div>` : '';
  const reason = op.reason ? `<div class="reason"><b>AI:</b> ${esc(op.reason)}</div>` : '';
  P.innerHTML = `<div class="panel-head">OPERATION · ${esc(def.group)}</div>
    <div class="props-title">${icon(def.icon, 20)}<input id="opName" value="${esc(op.name)}" /></div>
    <div class="tabs">${tabs.map(t => `<div class="tab ${t === tab ? 'on' : ''}" data-t="${t}">${t}</div>`).join('')}</div>
    <div class="props-body">${body}${reason}${info}${warns}</div>
    <div class="props-actions"><button class="primary" id="genOne">${icon('generate', 15)}Generate</button><button id="simOne" title="Simulates this operation starting from the stock left by the operations before it">${icon('simulate', 15)}Simulate this</button><button id="aiOne" title="Ask AI to review and tune this operation">${icon('ai', 15)}AI tune</button></div>`;
  binds.forEach(b => b(P));
  P.querySelectorAll('.tab').forEach(t => t.onclick = () => { propTab[op.id] = t.dataset.t; renderProps(); });
  P.querySelector('#opName').onchange = e => { op.name = e.target.value; renderTree(); persistSoon(); };
  P.querySelector('#genOne').onclick = () => generateOp(op);
  P.querySelector('#simOne').onclick = () => startSim([op]);
  P.querySelector('#aiOne').onclick = () => { toggleChat(true); sendChat(`Review the operation "${op.name}" (id ${op.id}) for my machine and material and tune its parameters/feeds if it would improve it. Explain briefly.`); };
  const ft = P.querySelector('#f_tool');
  if (ft) ft.onchange = () => { op.toolId = ft.value; op.feeds = calcFeeds(op.type, toolById(op.toolId), state.material, state.machine.limits); invalidate(op); viewer.setTool(toolById(op.toolId)); renderProps(); renderTree(); };
  const cf = P.querySelector('#calcFeeds');
  if (cf) cf.onclick = () => { op.feeds = calcFeeds(op.type, tool, state.material, state.machine.limits); invalidate(op); renderProps(); };
  const pb = P.querySelector('#pickBtn');
  if (pb) pb.onclick = () => startPick(op, 'path');
  const pc = P.querySelector('#pickClr');
  if (pc) pc.onclick = () => { op.params.path = []; invalidate(op); renderProps(); renderMarkers(); };
}

function invalidate(op) {
  op.status = 'pending'; persistSoon();
  clearTimeout(op._t);
  if (op.moves) op._t = setTimeout(() => generateOp(op), 350); // live regenerate like Fusion's "OK"
}

function renderSetupProps(P) {
  const s = state.stock, b = state.part?.bounds, sb = stockBox();
  const sum = state.summary;
  P.innerHTML = `<div class="panel-head">SETUP</div><div class="props-body">
    <div class="fields" style="margin-top:6px">
      <label>Material</label><select id="sMat">${Object.keys(MATERIALS).map(m => `<option ${m === state.material ? 'selected' : ''}>${m}</option>`).join('')}</select>
      <label>Stock mode</label><select id="sMode"><option value="offset" ${s.mode === 'offset' ? 'selected' : ''}>Relative size box</option><option value="fixed" ${s.mode === 'fixed' ? 'selected' : ''}>Fixed size box</option></select>
      ${s.mode === 'offset' ? `
      <label>Side offset</label><div class="unit"><input id="sSide" value="${s.side}" /><span>mm</span></div>
      <label>Top offset</label><div class="unit"><input id="sTop" value="${s.top}" /><span>mm</span></div>
      <label>Bottom offset</label><div class="unit"><input id="sBot" value="${s.bottom}" /><span>mm</span></div>` : `
      <label>Width (X)</label><div class="unit"><input id="sW" value="${s.fixed[0]}" /><span>mm</span></div>
      <label>Depth (Y)</label><div class="unit"><input id="sL" value="${s.fixed[1]}" /><span>mm</span></div>
      <label>Height (Z)</label><div class="unit"><input id="sH" value="${s.fixed[2]}" /><span>mm</span></div>
      <label>Top offset</label><div class="unit"><input id="sTop" value="${s.top}" /><span>mm</span></div>`}
      <label>Work origin (G54)</label><select id="sWcs">${['top-front-left', 'top-center', 'bottom-front-left', 'part origin'].map(w => `<option ${w === s.wcs ? 'selected' : ''}>${w}</option>`).join('')}</select>
    </div>
    ${state.part ? `<div class="box"><h4>PART · ${esc(state.part.name)}</h4>
      <div class="stat"><span>Size</span><span>${(b.xmax - b.xmin).toFixed(2)} × ${(b.ymax - b.ymin).toFixed(2)} × ${(b.zmax - b.zmin).toFixed(2)} mm</span></div>
      <div class="stat"><span>Stock</span><span>${(sb.xmax - sb.xmin).toFixed(2)} × ${(sb.ymax - sb.ymin).toFixed(2)} × ${(sb.zmax - sb.zmin).toFixed(2)} mm</span></div>
      <div class="stat"><span>Triangles</span><span>${(state.part.geometry.attributes.position.count / 3).toLocaleString()}</span></div>
      <div class="fields" style="padding:8px 0 0">
        <label>File units</label><select id="pUnits">${Object.keys(UNIT_SCALE).map(u => `<option ${u === state.part.units ? 'selected' : ''}>${u}</option>`).join('')}</select>
        <label>File up axis</label><select id="pUp"><option ${state.part.upAxis === 'Z' ? 'selected' : ''}>Z</option><option ${state.part.upAxis === 'Y' ? 'selected' : ''}>Y</option></select>
      </div>
      <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap"><button data-r="0">Rotate X 90°</button><button data-r="1">Rotate Y 90°</button><button data-r="2">Rotate Z 90°</button></div>
    </div>
    <div class="box"><h4>FEATURE RECOGNITION</h4>${sum ? `
      <div class="stat"><span>Holes</span><span>${sum.holes.length ? sum.holes.map(h => 'Ø' + h.diameter).slice(0, 8).join(', ') + (sum.holes.length > 8 ? '…' : '') : 'none'}</span></div>
      <div class="stat"><span>Flat levels (Z)</span><span>${sum.flatLevels.map(f => f.z).slice(0, 6).join(', ') || 'none'}</span></div>
      <div class="stat"><span>Enclosed pockets</span><span>${sum.enclosedPockets.length}</span></div>
      <div class="stat"><span>Steep / freeform area</span><span>${sum.steepAreaPercent}% / ${sum.freeformAreaPercent}%</span></div>
      <div class="stat"><span>Material to remove</span><span>${(sum.approxRemovalVolume_mm3 / 1000).toFixed(1)} cm³</span></div>` : '<div style="color:var(--muted)">Analysing…</div>'}
    </div>` : `<div class="box">No part loaded. <button id="impBtn" class="primary" style="margin-top:8px">${icon('upload', 15)}Import part</button></div>`}
  </div>
  ${(() => { const t = totalTime(); return t.ops ? `<div class="box" style="margin:0 14px 10px"><h4>PROGRAM</h4><div class="stat"><span>Total cycle time</span><b class="ct">${fmtTime(t.seconds)}</b></div><div class="stat"><span>Operations</span><span>${t.ops}</span></div><div class="stat"><span>Tool changes</span><span>${t.toolChanges}</span></div><button id="simAllBtn" style="margin-top:8px;width:100%;justify-content:center">${icon('simulate', 15)}Simulate all</button></div>` : ''; })()}
  <div class="props-actions"><button class="primary" id="planBtn">${icon('ai', 15)}Generate AI toolpaths</button>${state.part ? `<button class="danger-ghost" id="clearBtn" title="Delete this setup">${icon('trash', 15)}</button>` : ''}</div>`;
  const on = (id, fn) => { const el = P.querySelector(id); if (el) el.onchange = () => { fn(el.value); setupChanged(); }; };
  on('#sMat', v => { state.material = v; });
  on('#sMode', v => { s.mode = v; });
  on('#sSide', v => { s.side = Number(v) || 0; }); on('#sTop', v => { s.top = Number(v) || 0; }); on('#sBot', v => { s.bottom = Number(v) || 0; });
  on('#sW', v => { s.fixed[0] = Number(v); }); on('#sL', v => { s.fixed[1] = Number(v); }); on('#sH', v => { s.fixed[2] = Number(v); });
  on('#sWcs', v => { s.wcs = v; });
  const pu = P.querySelector('#pUnits'); if (pu) pu.onchange = () => reorientPart({ units: pu.value });
  const pup = P.querySelector('#pUp'); if (pup) pup.onchange = () => reorientPart({ upAxis: pup.value });
  P.querySelectorAll('[data-r]').forEach(b => b.onclick = () => { const r = [...state.part.rotation]; r[+b.dataset.r] = (r[+b.dataset.r] + 90) % 360; reorientPart({ rotation: r }); });
  const ib = P.querySelector('#impBtn'); if (ib) ib.onclick = importPart;
  P.querySelector('#planBtn').onclick = openPlanDialog;
  const cb = P.querySelector('#clearBtn'); if (cb) cb.onclick = clearSetup;
  const sm = P.querySelector('#simAllBtn'); if (sm) sm.onclick = () => startSim();
}

function renderMachineProps(P) {
  const m = state.machine, l = m.limits, e = m.envelope;
  P.innerHTML = `<div class="panel-head">MACHINE</div><div class="props-body">
    <div class="props-title">${icon('machine', 20)}<b>${esc(m.name)}</b></div>
    <div class="box"><h4>WORK ENVELOPE</h4>
      <div class="stat"><span>Travel X / Y / Z</span><span>${(e.max[0] - e.min[0]).toFixed(0)} / ${(e.max[1] - e.min[1]).toFixed(0)} / ${(e.max[2] - e.min[2]).toFixed(0)} mm</span></div>
      <div class="stat"><span>Model</span><span>${esc(m.modelName || 'none')}</span></div>
    </div>
    <div class="box"><h4>LIMITS USED FOR TOOLPATHS</h4>
      ${[['Max feed XY', l.maxFeedXY, 'mm/min'], ['Max feed Z', l.maxFeedZ, 'mm/min'], ['Rapid', l.rapid, 'mm/min'], ['Spindle', `${l.minRPM}–${l.maxRPM}`, 'rpm'], ['Max depth of cut', `${l.maxDOC} mm / ${l.maxDOCxD}×D`, ''], ['Max width of cut', l.maxWOC, 'mm'], ['Max slotting depth', `${l.maxSlotDepth} mm / ${l.maxSlotDepthxD}×D`, ''], ['Max tool Ø', l.maxToolDiameter, 'mm'], ['Controller', POSTS[l.controller]?.name || l.controller, '']]
        .map(([a, b, c]) => `<div class="stat"><span>${a}</span><span>${esc(b)} ${c}</span></div>`).join('')}
    </div>
    ${m.ai ? `<div class="reason"><b>AI (${esc(m.ai.provider)}):</b> ${esc(m.ai.notes || '')}</div>` : ''}
  </div><div class="props-actions"><button class="primary" id="mEdit">${icon('machine', 15)}Machine setup…</button></div>`;
  P.querySelector('#mEdit').onclick = openMachineDialog;
}

function setupChanged() {
  for (const op of state.ops) op.status = 'pending';
  state.summary = null;
  refreshScene(); renderTree(); renderProps(); persistSoon();
  analyzePart();
}

// ------------------------------------------------------------------ scene
function refreshScene() {
  const sb = stockBox();
  viewer.setStock(sb, state.view.stock);
  viewer.setWCS(wcsPoint());
  viewer.setMachineOffset(machineOffset());
  viewer.setMachineVisible(state.view.machine);
  viewer.setEnvelope(state.machine.envelope.min, state.machine.envelope.max, state.view.machine);
  viewer.setPartVisible(state.view.part);
  viewer.setAllToolpathsVisible(state.view.paths);
  renderViewToggles();
  updateTotals();
}
function renderViewToggles() {
  const v = $('#viewToggles');
  v.innerHTML = ['machine', 'part', 'stock', 'paths'].map(k => `<button data-k="${k}" class="${state.view[k] ? '' : 'off'}">${icon(state.view[k] ? 'eye' : 'eyeOff', 14)}${k[0].toUpperCase() + k.slice(1)}</button>`).join('');
  v.querySelectorAll('button').forEach(b => b.onclick = () => toggleView(b.dataset.k));
}
function toggleView(k) { state.view[k] = !state.view[k]; refreshScene(); renderTree(); persistSoon(); }

function renderMarkers() {
  markers.clear();
  const op = opById(state.selected);
  if (!op) return;
  const pts = op.params?.path || [];
  const mat = new THREE.MeshBasicMaterial({ color: 0x3d9bff, depthTest: false });
  const sb = stockBox();
  pts.forEach(p => { const m = new THREE.Mesh(new THREE.SphereGeometry(0.9, 12, 8), mat); m.position.set(p[0], p[1], p[2] ?? sb?.zmax ?? 0); m.renderOrder = 20; markers.add(m); });
  if (pts.length > 1) {
    const g = new THREE.BufferGeometry().setFromPoints(pts.map(p => new THREE.Vector3(p[0], p[1], (p[2] ?? sb?.zmax ?? 0) + 0.05)));
    const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0x3d9bff, depthTest: false })); l.renderOrder = 20; markers.add(l);
  }
}

// ------------------------------------------------------------------ picking
function startPick(op, key) {
  state.picking = { opId: op.id, key };
  $('#pickbar').classList.remove('hidden');
  $('#pickText').textContent = `Picking points for ${op.name} — click on the model`;
  viewer.enablePick(p => { op.params[key] = [...(op.params[key] || []), p]; invalidate(op); renderMarkers(); renderProps(); });
}
function stopPick() { state.picking = null; $('#pickbar').classList.add('hidden'); viewer.enablePick(null); }
$('#pickDone').onclick = () => { const op = opById(state.picking?.opId); stopPick(); if (op) generateOp(op); };
$('#pickUndo').onclick = () => { const op = opById(state.picking?.opId); if (op) { op.params.path = (op.params.path || []).slice(0, -1); renderMarkers(); renderProps(); } };
$('#pickClear').onclick = () => { const op = opById(state.picking?.opId); if (op) { op.params.path = []; renderMarkers(); renderProps(); } };

// ------------------------------------------------------------------ part import
function importPart() {
  const fi = $('#fileInput'); fi.accept = ACCEPT; fi.value = '';
  fi.onchange = () => fi.files[0] && loadPartFile(fi.files[0]);
  fi.click();
}
async function loadPartFile(file, opts = {}) {
  busy(`Loading ${file.name}`);
  try {
    const obj = await loadModelFile(file);
    const raw = flatten(obj);
    const units = opts.units || guessUnits(raw);
    state.part = { name: file.name, raw, units, upAxis: opts.upAxis || 'Z', rotation: opts.rotation || [0, 0, 0] };
    applyPartTransform();
    if (!opts.silent) { await store.put(partKey(projects.active), { name: file.name, blob: file }); persistSoon(); }
    if (!opts.silent) toast(`Loaded ${file.name}`, 'ok');
    select('setup');
    viewer.fit(new THREE.Vector3(1, -1.2, 0.9));
  } catch (e) { toast(`Could not load part: ${e.message}`, 'err'); console.error(e); }
  busy(null);
}
function guessUnits(geo) {
  geo.computeBoundingBox();
  const s = geo.boundingBox.getSize(new THREE.Vector3());
  const m = Math.max(s.x, s.y, s.z);
  return m < 0.5 ? 'm' : 'mm'; // tiny models are almost always metres; inch must be chosen by the user
}
function applyPartTransform() {
  const p = state.part;
  p.geometry = prepareGeometry(p.raw, { units: p.units, upAxis: p.upAxis, rotation: p.rotation });
  const st = geometryStats(p.geometry);
  p.bounds = { xmin: st.min[0], ymin: st.min[1], zmin: st.min[2], xmax: st.max[0], ymax: st.max[1], zmax: st.max[2] };
  viewer.setPart(p.geometry);
  modelVersion++;
  for (const op of state.ops) { op.status = 'pending'; op.moves = null; viewer.removeToolpath(op.id); }
  state.summary = null;
  refreshScene(); renderTree(); renderProps();
  analyzePart();
}
async function reorientPart(changes) {
  Object.assign(state.part, changes);
  applyPartTransform();
  persistSoon();
  viewer.fit();
}
async function analyzePart() {
  if (!state.part) return null;
  try {
    await ensureWorkerModel();
    const r = await work('analyze', { stock: stockBox() });
    state.summary = r.summary;
    if (state.selected === 'setup') renderProps();
    return r.summary;
  } catch (e) { console.warn(e); return null; }
}

// ------------------------------------------------------------------ operations
function bestTool(type) {
  const kinds = OPS[type].tools;
  for (const k of kinds) {
    const c = state.tools.filter(t => t.type === k && (!state.machine.limits.maxToolDiameter || t.diameter <= state.machine.limits.maxToolDiameter));
    if (c.length) {
      if (type === 'face') return c.sort((a, b) => b.diameter - a.diameter)[0];
      if (['drill', 'bore', 'circular', 'thread'].includes(type) && state.summary?.holes?.length) {
        const h = Math.min(...state.summary.holes.map(x => x.diameter));
        const fit = c.filter(t => t.diameter <= h + 0.01).sort((a, b) => b.diameter - a.diameter);
        if (fit.length) return fit[0];
      }
      return c.find(t => Math.abs(t.diameter - 6) < 0.6) || c[0];
    }
  }
  return state.tools[0];
}
function addOp(type, init = {}) {
  if (!state.part) { toast('Import a part first', 'warn'); importPart(); return null; }
  const tool = (init.toolId && toolById(init.toolId)) || bestTool(type);
  const count = state.ops.filter(o => o.type === type).length + 1;
  const op = {
    id: uid(), type, name: init.name || `${OPS[type].name}${count > 1 ? ' ' + count : ''}`, toolId: tool.id,
    params: { ...opDefaults(type), ...(init.params || {}) },
    feeds: { ...calcFeeds(type, tool, state.material, state.machine.limits), ...(init.feeds || {}) },
    reason: init.reason || '', status: 'pending', visible: true, moves: null, warnings: [],
  };
  const idx = init.after ? state.ops.findIndex(o => o.id === init.after) + 1 : state.ops.length;
  state.ops.splice(idx || state.ops.length, 0, op);
  if (!init.noSelect) { propTab[op.id] = 'Tool'; select(op.id); }
  persistSoon();
  if (!init.noGenerate) generateOp(op);
  return op;
}
function deleteOp(id) {
  state.ops = state.ops.filter(o => o.id !== id);
  viewer.removeToolpath(id);
  if (state.selected === id) select('setup'); else renderTree();
  persistSoon(); updateTotals();
}

let genChain = Promise.resolve();
function generateOp(op, opts) {
  genChain = genChain.then(() => doGenerate(op, opts)).catch(() => {});
  return genChain;
}
const failed = op => op.status === 'error' || (op.status === 'ok' && !op.moves?.length);
async function doGenerate(op, { noFix = false } = {}) {
  if (!state.ops.includes(op)) return;
  const tool = toolById(op.toolId);
  if (!tool) { op.status = 'error'; op.error = 'Tool not found in library'; renderTree(); return; }
  op.status = 'running'; renderTree(); if (state.selected === op.id) renderProps();
  status(`Generating ${op.name}…`);
  try {
    await ensureWorkerModel();
    const { feeds, warn: fw } = clampFeeds(op.feeds, state.machine.limits);
    op.feeds = feeds;
    const r = await work('generate', { op: { type: op.type, params: op.params }, tool, machine: state.machine.limits, stock: stockBox() });
    op.moves = r.moves;
    const current = state.ops.includes(op); // the user may have switched project meanwhile
    const est = estimateTime(r.moves, op.feeds, state.machine.limits.rapid);
    op.stats = { moves: r.moves.length / 4, ...est, resolved: r.resolved, ms: r.ms, bounds: moveBounds(r.moves) };
    op.warnings = [...fw, ...r.warnings];
    if (!r.moves.length) op.warnings.push('No toolpath was produced — check heights, tool size and geometry');
    op.status = 'ok';
    if (current) viewer.setToolpath(op.id, r.moves, { visible: op.visible !== false, selected: state.selected === op.id });
    status(`${op.name}: ${op.stats.moves.toLocaleString()} moves, ${fmtTime(est.seconds)}`);
  } catch (e) {
    if (e.cancelled) { op.status = 'pending'; renderTree(); return; }
    op.status = 'error'; op.error = e.message; console.error(e);
    status(`${op.name} failed`);
  }
  renderTree(); if (state.selected === op.id) renderProps();
  updateTotals(); persistSoon();
  if (!noFix && failed(op)) scheduleFix([op]);
}
// Generate every operation with a progress bar; failed ones are handed to the AI to fix.
async function generateAll(panel) {
  if (!state.part) return toast('Import a part first', 'warn');
  if (!state.ops.length) return toast('No operations yet — add some or use AI Plan', 'warn');
  const own = !panel;
  panel = panel || new TaskPanel('Generating toolpaths', { cancel: true });
  const ops = state.ops.slice();
  const t0 = performance.now();
  panel.phase('Calculating toolpaths', { from: panel.pos, to: own ? 0.9 : 0.92, expectedMs: ops.length * 1500 });
  for (const [i, op] of ops.entries()) {
    if (panel.cancelled) break;
    panel.status(`Calculating ${op.name} (${i + 1}/${ops.length})`);
    panel.setFraction(i / ops.length, ((performance.now() - t0) / Math.max(1, i)) * (ops.length - i));
    await generateOp(op, { noFix: true });
    if (op.status === 'ok' && op.stats) panel.status(`✓ ${op.name} — ${fmtTime(op.stats.seconds)}`, 'ok');
    else if (failed(op)) panel.status(`✗ ${op.name} failed`, 'bad');
  }
  if (!panel.cancelled) {
    const bad = state.ops.filter(failed);
    if (bad.length && state.autoFix !== false) await runFixQueue(bad, panel);
  }
  const total = totalTime();
  if (own) {
    if (panel.cancelled) { panel.close(); toast('Stopped — some toolpaths were not generated', 'warn'); }
    else panel.finish(`All toolpaths ready · total cycle time ${fmtTime(total.seconds)}`);
  }
  return total;
}

function totalTime() {
  const done = state.ops.filter(o => o.status === 'ok' && o.stats);
  let changes = 0, last = null;
  for (const o of done) { if (last !== null && o.toolId !== last) changes++; last = o.toolId; }
  return { seconds: done.reduce((a, o) => a + o.stats.seconds, 0), ops: done.length, toolChanges: changes, tools: new Set(done.map(o => o.toolId)).size };
}

// ---------------------------------------------------------------- AI auto-fix of failed operations
const fixQueue = new Set(); let fixing = false;
function scheduleFix(ops) {
  if (state.autoFix === false) return;
  ops.forEach(o => { if ((o._fixTries || 0) < 2) fixQueue.add(o); });
  if (!fixing && fixQueue.size) runFixQueue([], null);
}
async function runFixQueue(ops, panel) {
  ops.forEach(o => { if ((o._fixTries || 0) < 2) fixQueue.add(o); });
  if (!fixQueue.size) return;
  fixing = true;
  const own = !panel;
  panel = panel || new TaskPanel('Datum CAM is fixing a failed toolpath', { cancel: true });
  while (fixQueue.size && !panel.cancelled) {
    const op = fixQueue.values().next().value; fixQueue.delete(op);
    if (!state.ops.includes(op) || !failed(op)) continue;
    while ((op._fixTries || 0) < 2 && failed(op) && !panel.cancelled && state.ops.includes(op)) {
      op._fixTries = (op._fixTries || 0) + 1;
      const problem = op.status === 'error' ? (op.error || 'error') : `Generated 0 moves. Warnings: ${(op.warnings || []).join('; ') || 'none'}`;
      op.status = 'fixing'; renderTree();
      panel.status(`AI is fixing “${op.name}” (attempt ${op._fixTries})`);
      try {
        const r = await runAI(panel, { kind: 'fix', title: `Fixing ${op.name}`, prompt: fixPrompt({ op: { id: op.id, type: op.type, name: op.name, toolId: op.toolId, tool: toolById(op.toolId), params: op.params, feeds: op.feeds }, problem, context: chatContext() }) });
        const j = r.json;
        if (!j) throw new Error('AI did not return JSON');
        const { done, touched } = applyActions(j.actions || [], { generate: false });
        panel.status(j.reply || done.join(', '), 'ai');
        for (const t of touched) await generateOp(t, { noFix: true });
        if (!state.ops.includes(op)) { panel.status(`Removed “${op.name}” (not needed)`, 'ok'); break; }
        if (!failed(op)) { op.reason = `Auto-fixed by AI: ${j.reply || ''}`; panel.status(`✓ ${op.name} fixed`, 'ok'); }
        else op.status = op.moves ? 'ok' : 'error';
      } catch (e) {
        if (e.cancelled || panel.cancelled) break;
        op.status = 'error'; panel.status(`Could not fix ${op.name}: ${e.message}`, 'bad');
      }
      renderTree(); if (state.selected === op.id) renderProps();
    }
    if (failed(op) && state.ops.includes(op)) { op.status = op.moves ? 'ok' : 'error'; renderTree(); }
  }
  fixing = false;
  if (own) {
    const still = state.ops.filter(failed);
    if (panel.cancelled) panel.close();
    else panel.finish(still.length ? `${still.length} operation(s) still need attention` : 'Fixed · total cycle time ' + fmtTime(totalTime().seconds));
  }
}

function updateTotals() {
  const done = state.ops.filter(o => o.status === 'ok' && o.stats);
  const total = done.reduce((a, o) => a + o.stats.seconds, 0);
  $('#cycleTime').innerHTML = done.length ? `<b class="ct">Total cycle time ${fmtTime(total)}</b> · ${done.length}/${state.ops.length} ops · ${totalTime().toolChanges} tool change(s)` : '';
  // envelope check
  const el = $('#envCheck');
  if (!done.length) { el.textContent = ''; return; }
  const off = machineOffset(), e = state.machine.envelope;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const o of done) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], o.stats.bounds.min[a]); max[a] = Math.max(max[a], o.stats.bounds.max[a]); }
  const offA = [off.x, off.y, off.z], bad = [];
  ['X', 'Y', 'Z'].forEach((ax, a) => {
    const lo = min[a] - offA[a], hi = max[a] - offA[a];
    if (lo < e.min[a] - 1e-3) bad.push(`${ax}- by ${(e.min[a] - lo).toFixed(1)}`);
    if (hi > e.max[a] + 1e-3) bad.push(`${ax}+ by ${(hi - e.max[a]).toFixed(1)}`);
  });
  el.innerHTML = bad.length ? `<span class="bad-txt">✗ Outside machine envelope: ${bad.join(', ')} mm</span>` : '<span class="ok-txt">✓ Toolpaths fit machine envelope</span>';
}

// ------------------------------------------------------------------ simulation
let sim = null;
function startSim(only) {
  const usable = o => o.status === 'ok' && o.moves?.length && o.visible !== false;
  const list = (only || state.ops).filter(usable);
  if (!list.length) return toast('Generate toolpaths first', 'warn');
  stopSim();
  const sb = stockBox();
  const entries = list.map(o => ({ op: o, tool: toolById(o.toolId), moves: o.moves, feeds: o.feeds }));
  const tl = new Timeline(entries, state.machine.limits.rapid);
  const ss = new StockSim(sb);
  // simulating a later operation: start from the stock left by all operations before it
  if (only) {
    const first = state.ops.indexOf(list[0]);
    const before = state.ops.slice(0, first).filter(usable);
    for (const o of before) {
      ss.setTool(toolById(o.toolId));
      const m = o.moves; let prev = null;
      for (let i = 0; i < m.length; i += 4) {
        if (m[i] === 4) continue;
        const p = [m[i + 1], m[i + 2], m[i + 3]];
        if (prev && m[i] !== 0) ss.segment(prev, p);
        prev = p;
      }
    }
    ss.snapshot();
    if (before.length) toast(`Starting from the stock left by ${before.length} earlier operation(s)`);
  }
  // part heights for gouge highlighting
  const Hp = buildHeightmap(state.part.geometry.attributes.position.array, { xmin: sb.xmin - 1, ymin: sb.ymin - 1, xmax: sb.xmax + 1, ymax: sb.ymax + 1 }, Math.max(0.1, ss.rx));
  const partZ = new Float32Array(ss.nx * ss.ny);
  for (let j = 0; j < ss.ny; j++) for (let i = 0; i < ss.nx; i++) {
    let m = Infinity;
    for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) { const v = sample(Hp, sb.xmin + (i + dx) * ss.rx, sb.ymin + (j + dy) * ss.ry); m = Math.min(m, v); }
    partZ[j * ss.nx + i] = m <= NEG ? -Infinity : m;
  }
  sim = { tl, ss, t: 0, idx: 0, playing: true, ei: -1, partZ, gouge: 0 };
  viewer.setSimMesh(state.view.stock ? ss.group : null);
  $('#simbar').classList.add('on');
  state._viewBefore = { part: state.view.part, stock: state.view.stock };
  state.view.part = false; refreshScene();
  viewer.setSimMesh(ss.group);
  $('#simPlay').innerHTML = icon('pause');
  status(`Simulating ${list.length} operation(s) · ${fmtTime(tl.total)}`);
  $('#simTitle').textContent = only ? `Simulating: ${list.map(o => o.name).join(', ')}` : `Simulating all ${list.length} operations`;
  let last = performance.now();
  const tick = now => {
    if (!sim) return;
    const dt = (now - last) / 1000; last = now;
    if (sim.playing) {
      sim.t = Math.min(tl.total, sim.t + dt * Number($('#simSpeed').value));
      advanceSim(sim.t);
      if (sim.t >= tl.total) { sim.playing = false; $('#simPlay').innerHTML = icon('simulate'); finishSimReport(); }
    }
    sim.raf = requestAnimationFrame(tick);
  };
  sim.raf = requestAnimationFrame(tick);
}
function advanceSim(t) {
  const { tl, ss } = sim;
  if (t < sim.tDone) { ss.reset(); sim.idx = 0; sim.ei = -1; }
  const end = tl.indexAt(t);
  let budget = 400000;
  while (sim.idx <= end && sim.idx < tl.segs.length && budget-- > 0) {
    const s = tl.segs[sim.idx];
    if (s.ei !== sim.ei) { sim.ei = s.ei; ss.setTool(tl.entries[s.ei].tool); viewer.setTool(tl.entries[s.ei].tool); }
    if (s.dwell) { sim.idx++; continue; }
    if (sim.idx === end && t < s.t1) {
      const f = (t - s.t0) / Math.max(1e-9, s.t1 - s.t0);
      const p = [s.a[0] + (s.b[0] - s.a[0]) * f, s.a[1] + (s.b[1] - s.a[1]) * f, s.a[2] + (s.b[2] - s.a[2]) * f];
      if (s.cut) ss.segment(s.a, p);
      viewer.moveTool(...p);
      break;
    }
    if (s.cut) ss.segment(s.a, s.b);
    viewer.moveTool(...s.b);
    sim.idx++;
  }
  sim.tDone = t;
  ss.sync(k => sim.partZ[k]);
  $('#simSlider').value = Math.round(1000 * t / Math.max(1e-9, tl.total));
  $('#simTime').textContent = `${fmtTime(t)} / ${fmtTime(tl.total)}`;
  const e = tl.entries[sim.ei];
  if (e) status(`Simulating: ${e.op.name} · T${e.tool.number}`);
}
function finishSimReport() {
  const { ss, partZ } = sim;
  let g = 0, worst = 0;
  for (let k = 0; k < ss.h.length; k++) { const d = partZ[k] - ss.h[k]; if (d > 0.05) { g++; worst = Math.max(worst, d); } }
  if (g) toast(`Possible gouges in ${g} cells (max ${worst.toFixed(2)} mm) — shown in red. Small values near sharp edges can be grid artefacts.`, 'warn');
  else toast('Simulation complete — no gouges detected', 'ok');
}
function stopSim() {
  if (!sim) return;
  cancelAnimationFrame(sim.raf);
  viewer.setSimMesh(null); viewer.hideTool();
  sim = null;
  $('#simbar').classList.remove('on');
  if (state._viewBefore) { Object.assign(state.view, state._viewBefore); state._viewBefore = null; refreshScene(); }
}
$('#simPlay').onclick = () => { if (!sim) return startSim(); sim.playing = !sim.playing; if (sim.playing && sim.t >= sim.tl.total) sim.t = 0; $('#simPlay').innerHTML = icon(sim.playing ? 'pause' : 'simulate'); };
$('#simSlider').oninput = e => { if (!sim) return; sim.playing = false; $('#simPlay').innerHTML = icon('simulate'); sim.t = sim.tl.total * e.target.value / 1000; advanceSim(sim.t); };
$('#simClose').onclick = stopSim;
$('#simStock').onchange = e => { if (sim) viewer.setSimMesh(e.target.checked ? sim.ss.group : null); };
$('#simPaths').onchange = e => { state.view.paths = e.target.checked; viewer.setAllToolpathsVisible(e.target.checked); };

// ------------------------------------------------------------------ modal helper
function modal({ title, iconName = 'cube', body, foot = '', narrow = false }) {
  const m = $('#modal');
  m.className = 'modal' + (narrow ? ' narrow' : '');
  m.innerHTML = `<div class="modal-head">${icon(iconName, 20)}<h3>${title}</h3><button class="ghost x" id="mClose">${icon('close')}</button></div><div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}`;
  $('#modalBack').classList.remove('hidden');
  m.querySelector('#mClose').onclick = closeModal;
  return m;
}
function closeModal() { $('#modalBack').classList.add('hidden'); $('#modal').innerHTML = ''; }
$('#modalBack').addEventListener('mousedown', e => { if (e.target.id === 'modalBack') closeModal(); });

// ------------------------------------------------------------------ machine dialog
async function loadMachineFile(file, { keepSettings = false, silent = false } = {}) {
  busy(`Loading machine model ${file.name}`);
  try {
    const obj = await loadModelFile(file);
    machineRaw = obj;
    state.machine.modelName = file.name;
    buildMachineObject();
    if (!silent) await store.put('machineFile', { name: file.name, blob: file });
    if (!keepSettings && machineStats) {
      state.machine.envelope = { min: [0, 0, 0], max: machineStats.size.map(v => +v.toFixed(1)) };
      state.machine.name = file.name.replace(/\.[^.]+$/, '');
    }
    refreshScene();
  } catch (e) { toast(`Could not load machine model: ${e.message}`, 'err'); console.error(e); }
  busy(null);
}
function buildMachineObject() {
  if (!machineRaw) { viewer.setMachine(null); machineStats = null; return; }
  const inner = new THREE.Group();
  if (machineRaw.parent) machineRaw.parent.remove(machineRaw);
  inner.add(machineRaw);
  const s = UNIT_SCALE[state.machine.units] || 1;
  inner.scale.setScalar(s);
  if (state.machine.upAxis === 'Y') inner.rotation.x = Math.PI / 2;
  const outer = new THREE.Group(); outer.add(inner);
  outer.updateMatrixWorld(true);
  const b = new THREE.Box3().setFromObject(inner);
  inner.position.sub(b.min);
  outer.updateMatrixWorld(true);
  const b2 = new THREE.Box3().setFromObject(inner);
  let tris = 0; machineRaw.traverse(o => { if (o.isMesh) { tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3; o.material.transparent = true; o.material.opacity = 0.9; } });
  machineStats = { min: b2.min.toArray(), max: b2.max.toArray(), size: b2.getSize(new THREE.Vector3()).toArray(), triangles: Math.round(tris), surfaces: horizontalSurfaces(outer) };
  viewer.setMachine(outer);
}

// Large upward-facing flat surfaces (bed, spoilboard, rails, beam tops) with exact heights:
// gives the AI hard numbers to anchor what it sees in the renders.
function horizontalSurfaces(obj) {
  let geo;
  try { geo = flatten(obj); } catch { return []; }
  const p = geo.attributes.position.array, bins = new Map();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  for (let i = 0; i < p.length; i += 9) {
    a.set(p[i], p[i + 1], p[i + 2]); b.set(p[i + 3], p[i + 4], p[i + 5]); c.set(p[i + 6], p[i + 7], p[i + 8]);
    n.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a));
    const area = n.length() / 2;
    if (area < 1e-6 || n.z / (2 * area) < 0.97) continue;
    const z = Math.round((a.z + b.z + c.z) / 3);
    const s = bins.get(z) || { z, area: 0, xmin: Infinity, ymin: Infinity, xmax: -Infinity, ymax: -Infinity };
    s.area += area;
    for (const v of [a, b, c]) { s.xmin = Math.min(s.xmin, v.x); s.xmax = Math.max(s.xmax, v.x); s.ymin = Math.min(s.ymin, v.y); s.ymax = Math.max(s.ymax, v.y); }
    bins.set(z, s);
  }
  geo.dispose();
  return [...bins.values()].sort((x, y) => y.area - x.area).slice(0, 10)
    .map(s => ({ z: s.z, area_mm2: Math.round(s.area), x: [Math.round(s.xmin), Math.round(s.xmax)], y: [Math.round(s.ymin), Math.round(s.ymax)] }));
}

function openMachineDialog() {
  const m = state.machine, l = m.limits;
  const fieldsHtml = (rows) => rows.map(([k, label, unit, val]) => `<label>${label}</label><div class="unit"><input data-k="${k}" value="${val ?? ''}" />${unit ? `<span>${unit}</span>` : ''}</div>`).join('');
  const ai = m.ai;
  const dlg = modal({
    title: 'Machine setup', iconName: 'machine',
    body: `<div class="cols"><div>
      <div class="ai-card"><b>${icon('ai', 15)} Tell Datum CAM what your machine is</b>
        <textarea id="mDesc" rows="3" style="width:100%;margin:8px 0" placeholder="e.g. my machine is a PrintNC with 330x330mm and 150mm Z and I use grblHAL">${esc(m.description || '')}</textarea>
        <button class="primary" id="mDescribe">${icon('spark', 15)}Set up my machine</button>
        <p style="margin-top:8px">${aiName()} fills in the travel, controller and safe cutting limits. You can change anything on the right.</p></div>
      ${ai ? `<div class="ai-card"><p><b>${esc(ai.name || m.name)}</b> · ${esc(ai.machineType || '')} · confidence ${Math.round((ai.confidence || 0) * 100)}%</p>${ai.travel ? `<p>Travel ${ai.travel.x} × ${ai.travel.y} × ${ai.travel.z} mm</p>` : ''}${ai.toolChange ? `<p><b>Tool changes:</b> ${esc(ai.toolChange)}</p>` : ''}<p>${esc(ai.notes || '')}</p>
        ${ai.scaleLooksWrong ? `<p class="warn-txt">The AI thinks the model scale is wrong — try units: ${esc(ai.suggestedUnits)}</p>` : ''}${ai.upAxisLooksWrong ? '<p class="warn-txt">The AI thinks the up-axis is wrong — try switching Y/Z.</p>' : ''}</div>` : ''}
      <h5>OPTIONAL: 3D MODEL OF YOUR MACHINE</h5>
      <div class="drop-zone" id="mDrop">${icon('upload', 22)}<div style="margin-top:4px"><b>${m.modelName ? esc(m.modelName) : 'Drop a machine model here (optional)'}</b></div><small>STL · STEP · OBJ · GLB · 3MF · IGES</small></div>
      <div class="fields" style="margin-top:10px">
        <label>Model units</label><select id="mUnits">${Object.keys(UNIT_SCALE).map(u => `<option ${u === m.units ? 'selected' : ''}>${u}</option>`).join('')}</select>
        <label>Model up axis</label><select id="mUp"><option ${m.upAxis === 'Z' ? 'selected' : ''}>Z</option><option ${m.upAxis === 'Y' ? 'selected' : ''}>Y</option></select>
      </div>
      <div style="display:flex;gap:8px;margin-top:8px"><button id="mAnalyze" ${machineRaw ? '' : 'disabled'}>${icon('spark', 15)}Read the 3D model with AI</button>${machineRaw ? `<button id="mRemove">${icon('trash', 15)}Remove model</button>` : ''}</div>
    </div><div>
      <div class="fields"><label>Machine name</label><input data-k="name" value="${esc(m.name)}" /></div>
      <h5>WORK ENVELOPE (MM)</h5>
      <div class="fields">${fieldsHtml([['env.min.0', 'Min X', 'mm', m.envelope.min[0]], ['env.max.0', 'Max X', 'mm', m.envelope.max[0]], ['env.min.1', 'Min Y', 'mm', m.envelope.min[1]], ['env.max.1', 'Max Y', 'mm', m.envelope.max[1]], ['env.min.2', 'Min Z (lowest tool tip)', 'mm', m.envelope.min[2]], ['env.max.2', 'Max Z', 'mm', m.envelope.max[2]], ['tableZ', 'Table / spoilboard Z', 'mm', m.tableZ], ['place.0', 'Stock position X from min', 'mm', m.placement[0]], ['place.1', 'Stock position Y from min', 'mm', m.placement[1]]])}</div>
      <h5>CUTTING LIMITS — TOOLPATHS NEVER EXCEED THESE</h5>
      <div class="fields">${fieldsHtml([['maxFeedXY', 'Max feed XY', 'mm/min', l.maxFeedXY], ['maxFeedZ', 'Max feed Z', 'mm/min', l.maxFeedZ], ['rapid', 'Rapid rate', 'mm/min', l.rapid], ['minRPM', 'Min spindle', 'rpm', l.minRPM], ['maxRPM', 'Max spindle', 'rpm', l.maxRPM], ['maxDOC', 'Max depth of cut', 'mm', l.maxDOC], ['maxDOCxD', 'Max depth of cut', '×D', l.maxDOCxD], ['maxWOC', 'Max width of cut', 'mm', l.maxWOC], ['maxSlotDepth', 'Max full-width slot depth', 'mm', l.maxSlotDepth], ['maxSlotDepthxD', 'Max slot depth', '×D', l.maxSlotDepthxD], ['maxToolDiameter', 'Max tool diameter', 'mm', l.maxToolDiameter]])}
        <label>Controller</label><select data-k="controller">${Object.entries(POSTS).map(([k, p]) => `<option value="${k}" ${k === l.controller ? 'selected' : ''}>${p.name}</option>`).join('')}</select></div>
    </div></div>`,
    foot: `<button id="mFit">${icon('fit', 15)}View machine</button><span style="flex:1"></span><button id="mCancel">Cancel</button><button class="primary" id="mSave">Save machine</button>`,
  });
  const drop = dlg.querySelector('#mDrop');
  const pickFile = async f => { readForm(); await loadMachineFile(f, { keepSettings: !!m.ai }); closeModal(); openMachineDialog(); viewer.fitMachine(); };
  drop.onclick = () => { const fi = $('#fileInput'); fi.accept = ACCEPT; fi.value = ''; fi.onchange = () => fi.files[0] && pickFile(fi.files[0]); fi.click(); };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) pickFile(e.dataTransfer.files[0]); };
  dlg.querySelector('#mUnits').onchange = e => { m.units = e.target.value; buildMachineObject(); refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mUp').onchange = e => { m.upAxis = e.target.value; buildMachineObject(); refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mFit').onclick = () => { state.view.machine = true; refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mCancel').onclick = closeModal;
  const rm = dlg.querySelector('#mRemove');
  if (rm) rm.onclick = async () => { readForm(); machineRaw = null; m.modelName = null; buildMachineObject(); await store.del('machineFile'); refreshScene(); closeModal(); openMachineDialog(); };
  const readForm = () => {
    m.description = dlg.querySelector('#mDesc').value;
    dlg.querySelectorAll('[data-k]').forEach(el => {
      const k = el.dataset.k, v = el.value;
      if (k === 'name') m.name = v;
      else if (k === 'controller') { l.controller = v; state.post.post = v; }
      else if (k.startsWith('env.')) { const [, mm, a] = k.split('.'); m.envelope[mm][+a] = Number(v); }
      else if (k.startsWith('place.')) m.placement[+k.split('.')[1]] = Number(v);
      else if (k === 'tableZ') m.tableZ = Number(v);
      else l[k] = num(v) ?? l[k];
    });
  };
  const applyLimits = j => {
    if (j.suggestedLimits) for (const [k, v] of Object.entries(j.suggestedLimits)) if (k in l && v != null) l[k] = k === 'controller' ? (POSTS[v] ? v : (String(v).toLowerCase().includes('hal') ? 'grblHAL' : l[k])) : Number(v);
    state.post.post = l.controller;
  };
  const afterAI = () => { persist(); refreshScene(); renderTree(); renderProps(); for (const op of state.ops) if (op.moves) op.status = 'pending'; openMachineDialog(); };
  dlg.querySelector('#mSave').onclick = () => {
    readForm(); closeModal(); refreshScene(); renderTree(); renderProps(); persist();
    for (const op of state.ops) if (op.moves) op.status = 'pending';
    toast('Machine saved — regenerate toolpaths to apply the new limits', 'ok');
  };
  dlg.querySelector('#mDescribe').onclick = async () => {
    readForm();
    if (!m.description.trim()) return toast('Type what your machine is first', 'warn');
    closeModal();
    const panel = new TaskPanel('Datum CAM is setting up your machine');
    try {
      const r = await runAI(panel, { kind: 'describe', label: `${aiName()} is looking up your machine`, prompt: machineDescribePrompt({ description: m.description }) });
      const j = r.json;
      if (!j) throw new Error('The AI did not return machine settings. Try again.');
      if (j.machineName) m.name = j.machineName;
      if (j.travel) {
        const o = machineRaw ? m.envelope.min : [0, 0, 0];
        m.envelope = { min: [...o], max: [o[0] + +j.travel.x, o[1] + +j.travel.y, o[2] + +j.travel.z] };
        if (!machineRaw) { m.tableZ = 0; m.placement = [10, 10]; }
      }
      applyLimits(j);
      m.ai = { provider: aiName(), name: j.machineName, machineType: j.machineType, confidence: j.confidence, travel: j.travel, toolChange: j.toolChange, notes: j.notes };
      panel.finish(`Machine set up: ${m.name}`, []);
      setTimeout(() => panel.close(), 1500);
      afterAI();
    } catch (e) { panel.close(); if (!e.cancelled) toast('Machine setup failed: ' + e.message, 'err'); openMachineDialog(); }
  };
  dlg.querySelector('#mAnalyze').onclick = async () => {
    readForm();
    closeModal();
    const panel = new TaskPanel('Datum CAM is reading your machine model');
    try {
      panel.phase('Rendering 4 views of the machine', { from: 0, to: 0.05, expectedMs: 800 });
      const prevView = { ...state.view };
      state.view = { machine: true, part: false, stock: false, paths: false }; refreshScene();
      viewer.setEnvelope(null, null, false);
      const shots = viewer.screenshots(['iso', 'front', 'right', 'top'], viewer.machineGroup);
      state.view = prevView; refreshScene();
      panel.status(`Measured ${machineStats.surfaces?.length || 0} flat surfaces (bed, rails…)`);
      const r = await runAI(panel, { kind: 'machine', images: shots, label: `${aiName()} is reading your machine`, prompt: machinePrompt({ stats: machineStats, units: m.units, upAxis: m.upAxis, notes: m.description }) });
      const j = r.json;
      if (!j) throw new Error('The AI did not return machine settings. Try again.');
      if (j.workEnvelope?.min && j.workEnvelope?.max) m.envelope = { min: j.workEnvelope.min.map(Number), max: j.workEnvelope.max.map(Number) };
      if (j.tableTopZ != null) m.tableZ = Number(j.tableTopZ);
      if (j.machineName) m.name = j.machineName;
      applyLimits(j);
      m.ai = { provider: aiName(), name: j.machineName, machineType: j.machineType, confidence: j.confidence, travel: j.travel, notes: j.notes, scaleLooksWrong: j.scaleLooksWrong, suggestedUnits: j.suggestedUnits, upAxisLooksWrong: j.upAxisLooksWrong };
      panel.close();
      afterAI();
      viewer.fitMachine();
    } catch (e) { panel.close(); if (!e.cancelled) toast('Machine analysis failed: ' + e.message, 'err'); openMachineDialog(); }
  };
}

// ------------------------------------------------------------------ tool library
function openToolDialog() {
  const cols = [['number', 'T#', 50], ['name', 'Name', 170], ['type', 'Type', 120], ['diameter', 'Ø mm', 70], ['flutes', 'Flutes', 55], ['fluteLength', 'Flute len', 70], ['cornerRadius', 'Corner R', 70], ['angle', 'Angle°', 60], ['shankDiameter', 'Shank Ø', 65], ['material', 'Material', 85]];
  const draw = () => {
    const dlg = modal({
      title: 'Tool library', iconName: 'tools',
      body: `<table class="grid"><tr>${cols.map(c => `<th style="width:${c[2]}px">${c[1]}</th>`).join('')}<th></th></tr>
        ${state.tools.map((t, i) => `<tr>${cols.map(([k]) => `<td>${k === 'type' ? `<select data-i="${i}" data-k="${k}">${Object.entries(TOOL_TYPES).map(([v, n]) => `<option value="${v}" ${v === t.type ? 'selected' : ''}>${n}</option>`).join('')}</select>` : `<input data-i="${i}" data-k="${k}" value="${esc(t[k] ?? '')}" />`}</td>`).join('')}<td><button class="ghost" data-del="${i}">${icon('trash', 15)}</button></td></tr>`).join('')}
      </table>`,
      foot: `<button id="tAdd">${icon('plus', 15)}Add tool</button><button id="tReset">Reset to defaults</button><span style="flex:1"></span><button class="primary" id="tDone">Done</button>`,
    });
    dlg.querySelectorAll('[data-k]').forEach(el => el.onchange = () => {
      const t = state.tools[+el.dataset.i], k = el.dataset.k;
      t[k] = ['name', 'type', 'material'].includes(k) ? el.value : num(el.value);
      if (k === 'number') t.id = t.id || 'T' + t.number;
      persistSoon();
    });
    dlg.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
      const t = state.tools[+b.dataset.del];
      if (state.ops.some(o => o.toolId === t.id)) return toast('Tool is used by an operation', 'warn');
      state.tools.splice(+b.dataset.del, 1); persistSoon(); draw();
    });
    dlg.querySelector('#tAdd').onclick = () => { const n = Math.max(0, ...state.tools.map(t => t.number || 0)) + 1; state.tools.push({ id: 'T' + uid(), number: n, type: 'flat', diameter: 6, flutes: 2, fluteLength: 15, shankDiameter: 6, material: 'carbide', name: `New tool ${n}` }); persistSoon(); draw(); };
    dlg.querySelector('#tReset').onclick = () => { state.tools = structuredClone(DEFAULT_TOOLS); persistSoon(); draw(); };
    dlg.querySelector('#tDone').onclick = () => { closeModal(); renderProps(); renderTree(); };
  };
  draw();
}

// ------------------------------------------------------------------ AI task panel (progress bar, live status, cancel)
const DEFAULT_MS = { plan: 120000, machine: 50000, describe: 35000, chat: 35000, fix: 45000 };
const EXPECTED_CHARS = { plan: 7000, machine: 1600, describe: 1600, chat: 900, fix: 700 };
function expectedMs(kind) {
  const d = JSON.parse(localStorage.getItem('vanguard.durations') || '{}');
  return d[`${kind}:${state.provider}`] || DEFAULT_MS[kind] || 60000;
}
function recordMs(kind, ms) {
  const d = JSON.parse(localStorage.getItem('vanguard.durations') || '{}');
  const k = `${kind}:${state.provider}`;
  d[k] = d[k] ? Math.round(d[k] * 0.6 + ms * 0.4) : ms;
  localStorage.setItem('vanguard.durations', JSON.stringify(d));
}
const aiName = () => state.provider === 'codex' ? 'ChatGPT' : 'Claude';
const fmtLeft = ms => { const s = Math.ceil(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`; };

class TaskPanel {
  constructor(title, { cancel = true } = {}) {
    TaskPanel.current?.close();
    TaskPanel.current = this;
    this.ac = new AbortController(); this.cancelled = false; this.pos = 0; this.t0 = performance.now();
    const el = document.createElement('div'); el.className = 'aitask';
    el.innerHTML = `<div class="aitask-card">
      <div class="aitask-head">${icon('ai', 20)}<div><b>${esc(title)}</b><small>Using your ${aiName()} subscription · no API costs</small></div></div>
      <div class="aitask-phase">Starting…</div>
      <div class="bar"><div class="bar-fill"></div></div>
      <div class="aitask-time"><span class="tk-pct">0%</span><span class="tk-left">estimating time…</span></div>
      <div class="aitask-log"></div>
      <div class="aitask-foot">${cancel ? `<button class="tk-cancel">${icon('close', 15)}Cancel</button>` : ''}</div></div>`;
    document.body.appendChild(el); this.el = el;
    el.querySelector('.tk-cancel')?.addEventListener('click', () => this.cancel());
    this.timer = setInterval(() => this.tick(), 250);
    this.phase('Starting', { from: 0, to: 0.02, expectedMs: 1000 });
  }
  phase(label, { from = this.pos, to = 1, expectedMs = 10000, chars = 0 } = {}) {
    this.ph = { label, from, to, expectedMs, t0: performance.now(), chars, got: 0, tFirst: 0, frac: 0, left: null };
    this.el.querySelector('.aitask-phase').textContent = label;
    this.tick();
  }
  setFraction(f, leftMs) { this.ph.frac = Math.max(this.ph.frac, Math.min(1, f)); if (leftMs != null) this.ph.left = leftMs; this.tick(); }
  chars(n) { if (!this.ph.got) this.ph.tFirst = performance.now(); this.ph.got = n; }
  tick() {
    const p = this.ph; if (!p || this.done) return;
    const now = performance.now(), el = now - p.t0;
    let f = Math.max(p.frac, Math.min(0.92, (el / p.expectedMs) * 0.92));
    let left = p.left != null ? p.left : p.expectedMs - el;
    if (p.chars && p.got > 50) {
      const fc = Math.min(0.97, p.got / p.chars);
      f = Math.max(f, 0.35 + 0.62 * fc);
      const rate = p.got / Math.max(1, now - p.tFirst);
      left = Math.max(0, (p.chars - p.got) / Math.max(rate, 1e-3));
    }
    this.pos = Math.max(this.pos, p.from + (p.to - p.from) * f);
    this.el.querySelector('.bar-fill').style.width = `${(this.pos * 100).toFixed(1)}%`;
    this.el.querySelector('.tk-pct').textContent = `${Math.round(this.pos * 100)}%`;
    this.el.querySelector('.tk-left').textContent = left > 1500 ? `About ${fmtLeft(left)} left` : 'Almost done…';
  }
  status(text, kind = '') {
    if (!text) return;
    const log = this.el.querySelector('.aitask-log');
    const d = document.createElement('div'); d.className = `tk-line ${kind}`;
    const t = Math.round((performance.now() - this.t0) / 1000);
    d.innerHTML = `<span class="tk-t">${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}</span><span>${esc(text)}</span>`;
    log.prepend(d);
    while (log.children.length > 40) log.lastChild.remove();
  }
  cancel() {
    if (this.cancelled || this.done) return;
    this.cancelled = true;
    this.ac.abort();
    cancelWork();
    this.status('Cancelled', 'bad');
    setTimeout(() => this.close(), 500);
  }
  finish(msg, actions = []) {
    this.done = true;
    this.pos = 1;
    this.el.querySelector('.bar-fill').style.width = '100%';
    this.el.querySelector('.bar').classList.add('complete');
    this.el.querySelector('.tk-pct').textContent = '100%';
    this.el.querySelector('.tk-left').textContent = `Done in ${fmtLeft(performance.now() - this.t0)}`;
    this.el.querySelector('.aitask-phase').textContent = msg;
    const foot = this.el.querySelector('.aitask-foot');
    foot.innerHTML = '';
    for (const [label, fn, primary] of [...actions, ['Close', () => {}]]) {
      const b = document.createElement('button'); if (primary) b.className = 'primary';
      b.textContent = label; b.onclick = () => { this.close(); fn(); }; foot.appendChild(b);
    }
  }
  close() { clearInterval(this.timer); this.el.remove(); if (TaskPanel.current === this) TaskPanel.current = null; }
}

async function runAI(panel, { kind, prompt, images = [], label }) {
  panel.phase(label || `${aiName()} is thinking`, { from: panel.pos, to: kind === 'plan' ? 0.78 : 0.96, expectedMs: expectedMs(kind), chars: EXPECTED_CHARS[kind] });
  const t0 = Date.now();
  try {
    const r = await streamAI({
      provider: state.provider, model: state.models[state.provider] || undefined, prompt, images, signal: panel.ac.signal,
      onEvent: ev => { if (ev.type === 'status') panel.status(ev.text, 'ai'); else if (ev.type === 'progress') panel.chars(ev.chars); else if (ev.type === 'usage') renderUsage(ev.usage); },
    });
    recordMs(kind, Date.now() - t0);
    if (state.provider === 'codex') refreshUsage();
    return r;
  } catch (e) {
    if (e.name === 'AbortError' || panel.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    throw e;
  }
}

// How tool changes work on the selected controller (shown in plan results and post dialog).
function toolChangeInfo(post = state.post.post) {
  const P = POSTS[post] || POSTS.grbl;
  if (post === 'grblHAL') return 'grblHAL: the program sends "T# M6". Your controller handles it based on its tool-change setting ($341): it stops the spindle, moves to a safe spot and waits for you to swap the tool, and (with a tool setter / touch plate) re-measures the tool length automatically before continuing.';
  if (P.toolChange === 'pause') return `${P.name.split(' (')[0]}: this controller has no automatic tool changer, so the program stops the spindle and pauses (M0) at each tool change with a message saying which tool to load. Swap the tool, re-zero Z (touch plate/probe), then press Resume / Cycle Start.`;
  return `${P.name}: the program sends "T# M6" at each tool change. With an automatic tool changer it swaps the tool itself; otherwise the controller pauses for a manual swap. Tool length offsets come from the controller's tool table.`;
}

// ------------------------------------------------------------------ AI plan
function openPlanDialog() {
  if (!state.part) { toast('Import a part first', 'warn'); return importPart(); }
  const dlg = modal({
    title: 'AI toolpaths', iconName: 'ai', narrow: true,
    body: `<div class="fields">
        <label>Material</label><select id="aMat">${Object.keys(MATERIALS).map(m => `<option ${m === state.material ? 'selected' : ''}>${m}</option>`).join('')}</select>
        <label>Goal</label><select id="aQ"><option>Standard (rough + finish)</option><option>Fine finish (extra finishing passes)</option><option>Fast / roughing only</option><option>Production (cycle time first)</option></select>
        <label>Existing operations</label><select id="aRep"><option value="replace">Replace them</option><option value="append">Keep and append</option></select>
        <label class="wide">Anything the AI should know</label><textarea id="aNotes" class="wide" rows="3" placeholder="e.g. held in a vise, no tabs needed, cosmetic top surface"></textarea>
      </div>
      <div class="ai-card"><p>${icon('ai', 15)} ${aiName()} looks at your part, its holes/pockets/flat areas, your tools and your machine's limits, then picks the operations. Datum CAM computes the exact toolpaths, keeps every cut inside your machine's limits, and lets the AI fix anything that fails.</p></div>`,
    foot: `<button id="aCancel">Cancel</button><button class="primary" id="aRun">${icon('spark', 15)}Generate AI toolpaths</button>`,
  });
  dlg.querySelector('#aCancel').onclick = closeModal;
  dlg.querySelector('#aRun').onclick = () => {
    state.material = dlg.querySelector('#aMat').value;
    const opts = { quality: dlg.querySelector('#aQ').value, notes: dlg.querySelector('#aNotes').value, mode: dlg.querySelector('#aRep').value };
    closeModal();
    runPlan(opts);
  };
}

async function runPlan({ quality, notes, mode }) {
  const panel = new TaskPanel('Datum CAM is generating your toolpaths');
  try {
    panel.phase('Analysing the part', { from: 0, to: 0.04, expectedMs: 2500 });
    const summary = state.summary || await analyzePart();
    panel.status(`Part analysed: ${summary?.holes?.length || 0} holes, ${summary?.enclosedPockets?.length || 0} pockets, ${summary?.flatLevels?.length || 0} flat levels`);
    panel.phase('Rendering views for the AI', { from: panel.pos, to: 0.06, expectedMs: 800 });
    const prev = { ...state.view };
    state.view = { machine: false, part: true, stock: true, paths: false }; refreshScene();
    const shots = viewer.screenshots(['iso', 'top', 'front', 'right'], viewer.partMesh);
    state.view = prev; refreshScene();
    panel.status('Sent 4 views + feature analysis + your tools and machine limits');
    const r = await runAI(panel, {
      kind: 'plan', images: shots, label: `${aiName()} is planning the toolpaths`,
      prompt: planPrompt({ summary, material: state.material, machine: state.machine.limits, tools: state.tools, quality, notes, stock: stockBox() }),
    });
    const plan = r.json;
    console.log('AI plan', r);
    if (!plan?.operations) throw new Error('The AI did not return a usable plan. Try again or switch AI.');
    panel.status(`Plan received: ${plan.operations.length} operations`, 'ok');
    if (panel.cancelled) return;
    applyPlanOps(plan, mode);
    const total = await generateAll(panel);
    if (panel.cancelled) { toast('Stopped — some toolpaths were not generated', 'warn'); return; }
    panel.close();
    showPlanResult(plan, total, r);
  } catch (e) {
    if (e.cancelled || panel.cancelled) { toast('Stopped', 'warn'); return; }
    panel.close();
    modal({ title: 'AI toolpaths failed', iconName: 'warn', narrow: true, body: `<div class="err-line">${esc(e.message)}</div>`, foot: '<button onclick="document.getElementById(\'mClose\').click()">Close</button>' });
  }
}

function applyPlanOps(plan, mode) {
  state.lastPlan = plan;
  const idMap = addToolsFrom(plan.newTools);
  if (mode === 'replace') { for (const op of state.ops) viewer.removeToolpath(op.id); state.ops = []; }
  for (const o of plan.operations) {
    if (!OPS[o.type]) continue;
    const toolId = idMap[o.toolId] || (toolById(o.toolId) ? o.toolId : null) || state.tools.find(t => t.number === Number(String(o.toolId).replace(/\D/g, '')))?.id;
    addOp(o.type, { name: o.name, toolId, params: cleanParams(o.type, o.params), feeds: o.feeds, reason: o.reason, noSelect: true, noGenerate: true });
  }
  renderTree(); persist();
  if (state.ops[0]) select(state.ops[0].id);
}

function showPlanResult(plan, total, r) {
  const ok = state.ops.filter(o => o.status === 'ok' && o.stats);
  const bad = state.ops.filter(failed);
  const dlg = modal({
    title: 'Toolpaths ready', iconName: 'check', narrow: true,
    body: `<div class="kpis">
        <div><span>Total cycle time</span><b>${fmtTime(total.seconds)}</b></div>
        <div><span>Operations</span><b>${ok.length}${bad.length ? ` <small class="bad-txt">(${bad.length} failed)</small>` : ''}</b></div>
        <div><span>Tool changes</span><b>${total.toolChanges}</b></div>
      </div>
      <div class="ai-card"><p><b>Plan (${r.provider === 'codex' ? 'ChatGPT' : 'Claude'}):</b> ${esc(plan.summary || '')}</p>${plan.setupNotes ? `<p><b>Setup:</b> ${esc(plan.setupNotes)}</p>` : ''}</div>
      <h5>OPERATIONS</h5>${state.ops.map((o, i) => `<div class="plan-op">${icon(OPS[o.type]?.icon || 'cube', 18)}<div style="flex:1"><b>${i + 1}. ${esc(o.name)}</b><small>${esc(toolLabel(toolById(o.toolId)))}</small></div><span class="${failed(o) ? 'bad-txt' : ''}">${o.stats && !failed(o) ? fmtTime(o.stats.seconds) : 'failed'}</span></div>`).join('')}
      <h5>TOOL CHANGES</h5><p class="muted-p">${esc(toolChangeInfo())}</p>
      ${(plan.warnings || []).map(w => `<div class="warn-line">${icon('warn', 14)}${esc(w)}</div>`).join('')}`,
    foot: `<button id="rClose">Close</button><button class="primary" id="rSim">${icon('simulate', 15)}Simulate all</button>`,
  });
  dlg.querySelector('#rClose').onclick = closeModal;
  dlg.querySelector('#rSim').onclick = () => { closeModal(); startSim(); };
  if (plan.setupNotes) addChat('ai', `Plan applied. Setup notes: ${plan.setupNotes}`);
}

function addToolsFrom(list) {
  const map = {};
  for (const t of list || []) {
    if (!t || !t.type || !t.diameter) continue;
    const existing = state.tools.find(x => x.type === t.type && Math.abs(x.diameter - t.diameter) < 1e-3 && (x.cornerRadius || 0) === (t.cornerRadius || 0) && (x.angle || 0) === (t.angle || 0));
    if (existing) { map[t.id] = existing.id; continue; }
    const number = Math.max(0, ...state.tools.map(x => x.number || 0)) + 1;
    const nt = { flutes: 2, fluteLength: t.diameter * 3, shankDiameter: t.diameter, material: 'carbide', ...t, id: 'T' + uid(), number: t.number && !state.tools.some(x => x.number === t.number) ? t.number : number };
    state.tools.push(nt); map[t.id] = nt.id;
  }
  return map;
}
function cleanParams(type, params) {
  const allowed = new Set(OPS[type].params.map(p => p.key));
  const o = {};
  for (const [k, v] of Object.entries(params || {})) if (allowed.has(k)) o[k] = v;
  return o;
}

// ------------------------------------------------------------------ chat
function toggleChat(force) {
  const p = $('#chatPanel');
  const show = force ?? p.classList.contains('hidden');
  p.classList.toggle('hidden', !show);
  $('#chatProvider').textContent = aiName();
  if (show && !state.chat.length) addChat('sys', 'Ask anything about this setup — or tell me what to change ("use a 3 mm ball for finishing", "make roughing faster", "add tabs to the cut-out").');
  if (show) $('#chatText').focus();
}
$('#chatClose').onclick = () => toggleChat(false);
function addChat(role, text, extra = '') {
  state.chat.push({ role, text });
  const d = document.createElement('div'); d.className = `msg ${role}`;
  d.textContent = text;
  if (extra) d.insertAdjacentHTML('beforeend', `<div class="acts-applied">${extra}</div>`);
  $('#chatLog').appendChild(d); $('#chatLog').scrollTop = 1e9;
}
$('#chatForm').onsubmit = e => { e.preventDefault(); const t = $('#chatText').value.trim(); if (t) { $('#chatText').value = ''; sendChat(t); } };
$('#chatText').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chatForm').requestSubmit(); } };
function chatContext() {
  return {
    material: state.material, machine: { name: state.machine.name, limits: state.machine.limits }, stock: stockBox(), partSummary: state.summary,
    tools: state.tools.map(t => ({ id: t.id, number: t.number, type: t.type, diameter: t.diameter, flutes: t.flutes, fluteLength: t.fluteLength, cornerRadius: t.cornerRadius, angle: t.angle, name: t.name })),
    operations: state.ops.map(o => ({ id: o.id, type: o.type, name: o.name, toolId: o.toolId, params: o.params, feeds: o.feeds, status: o.status, warnings: o.warnings, estSeconds: o.stats?.seconds })),
    selectedOperation: opById(state.selected)?.id || null,
  };
}
async function sendChat(text) {
  addChat('user', text);
  const history = state.chat.filter(c => c.role !== 'sys').slice(-8, -1);
  const panel = new TaskPanel('Datum CAM is thinking');
  try {
    const r = await runAI(panel, { kind: 'chat', prompt: chatPrompt({ message: text, context: chatContext(), history }) });
    panel.close();
    const j = r.json;
    if (!j) { addChat('ai', r.text); return; }
    const { done } = applyActions(j.actions || []);
    addChat('ai', j.reply || '(no reply)', done.length ? '✓ ' + done.join(' · ') : '');
  } catch (e) {
    panel.close();
    addChat('sys', e.cancelled ? 'Stopped.' : 'Error: ' + e.message);
  }
}
function applyActions(actions, { generate = true } = {}) {
  const done = [];
  const touched = new Set();
  const idMap = {};
  const tid = id => idMap[id] || id;
  for (const a of actions) {
    try {
      if (a.action === 'addTool') { Object.assign(idMap, addToolsFrom([a.tool])); done.push(`added tool ${a.tool?.name || ''}`); }
      else if (a.action === 'update') {
        const op = opById(a.id); if (!op) continue;
        if (a.name) op.name = a.name;
        if (a.toolId && toolById(tid(a.toolId))) op.toolId = tid(a.toolId);
        if (a.params) op.params = { ...op.params, ...cleanParams(op.type, a.params) };
        if (a.feeds) op.feeds = { ...op.feeds, ...a.feeds };
        touched.add(op); done.push(`updated ${op.name}`);
      } else if (a.action === 'add' && a.op && OPS[a.op.type]) {
        const op = addOp(a.op.type, { ...a.op, toolId: tid(a.op.toolId), params: cleanParams(a.op.type, a.op.params), after: a.after, noSelect: true, noGenerate: true });
        if (op) { touched.add(op); done.push(`added ${op.name}`); }
      } else if (a.action === 'delete') { const op = opById(a.id); if (op) { deleteOp(op.id); touched.delete(op); done.push(`deleted ${op.name}`); } }
      else if (a.action === 'reorder' && Array.isArray(a.ids)) {
        const order = a.ids.map(opById).filter(Boolean);
        state.ops = [...order, ...state.ops.filter(o => !order.includes(o))]; done.push('reordered');
      } else if (a.action === 'machine' && a.limits) {
        for (const [k, v] of Object.entries(a.limits)) if (k in state.machine.limits) state.machine.limits[k] = k === 'controller' ? v : Number(v);
        done.push('updated machine limits');
      }
    } catch (e) { console.warn('action failed', a, e); }
  }
  renderTree(); renderProps(); persistSoon();
  if (generate) for (const op of touched) generateOp(op);
  return { done, touched: [...touched].filter(o => state.ops.includes(o)) };
}

// ------------------------------------------------------------------ post processor
function openPostDialog() {
  const ready = state.ops.filter(o => o.visible !== false);
  if (!ready.length) return toast('No operations to post', 'warn');
  const p = state.post;
  const dlg = modal({
    title: 'Post process', iconName: 'post',
    body: `<div class="cols"><div><div class="fields">
        <label>Post processor</label><select id="pPost">${Object.entries(POSTS).map(([k, v]) => `<option value="${k}" ${k === p.post ? 'selected' : ''}>${v.name}</option>`).join('')}</select>
        <label>Output units</label><select id="pUnits"><option ${p.units === 'mm' ? 'selected' : ''}>mm</option><option ${p.units === 'inch' ? 'selected' : ''}>inch</option></select>
        <label>Program name</label><input id="pName" value="${esc(p.programName)}" />
        <label>Program number</label><input id="pNum" value="${esc(p.programNumber)}" />
        <label>Spindle spin-up dwell (s)</label><input id="pDelay" value="${esc(p.spindleDelay ?? 3)}" />
      </div>
      <h5>OPERATIONS</h5>${ready.map(o => `<label class="chk" style="padding:3px 0"><input type="checkbox" data-op="${o.id}" checked /> ${esc(o.name)} <span style="color:var(--dim)">(${esc(toolLabel(toolById(o.toolId)))}${o.status !== 'ok' ? ', will be generated' : ''})</span></label>`).join('')}
      </div><div><h5>PREVIEW</h5><pre class="code" id="pPrev">Click "Preview" to post…</pre></div></div>`,
    foot: `<button id="pCancel">Close</button><button id="pPreview">${icon('post', 15)}Preview</button><button class="primary" id="pSave">${icon('download', 15)}Post &amp; save</button>`,
  });
  const read = () => {
    p.post = dlg.querySelector('#pPost').value; p.units = dlg.querySelector('#pUnits').value;
    p.programName = dlg.querySelector('#pName').value; p.programNumber = Number(dlg.querySelector('#pNum').value) || 1001;
    p.spindleDelay = Number(dlg.querySelector('#pDelay').value) || 0;
    persistSoon();
    return [...dlg.querySelectorAll('[data-op]')].filter(c => c.checked).map(c => opById(c.dataset.op));
  };
  const build = async () => {
    const ops = read();
    for (const o of ops) if (o.status !== 'ok') await generateOp(o);
    const sb = stockBox();
    const entries = ops.filter(o => o.status === 'ok').map(o => ({ op: o, tool: toolById(o.toolId), moves: o.moves }));
    return postProcess(entries, { ...p, wcs: wcsPoint(), safeZ: sb.zmax + 10 });
  };
  dlg.querySelector('#pCancel').onclick = closeModal;
  dlg.querySelector('#pPreview').onclick = async () => { const code = await build(); const lines = code.split('\n'); dlg.querySelector('#pPrev').textContent = lines.slice(0, 400).join('\n') + (lines.length > 400 ? `\n… (${lines.length.toLocaleString()} lines total)` : ''); };
  dlg.querySelector('#pSave').onclick = async () => {
    const code = await build();
    const ext = { fanuc: 'nc', haas: 'nc', mach: 'tap', linuxcnc: 'ngc', grbl: 'nc', grblHAL: 'nc', uccnc: 'tap', marlin: 'gcode' }[p.post] || 'nc';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([code], { type: 'text/plain' }));
    a.download = `${(p.programName || 'program').replace(/[^\w.-]+/g, '_')}.${ext}`;
    a.click(); URL.revokeObjectURL(a.href);
    toast(`Saved ${a.download} (${code.split('\n').length.toLocaleString()} lines)`, 'ok');
  };
}

// ------------------------------------------------------------------ project file save / open
$('#btnSaveProject').onclick = async () => {
  persist();
  const p = activeProject();
  const o = { format: 'datum-cam-project', version: 1, name: p.name, project: serializeProject() };
  const pf = await store.get(partKey(projects.active));
  if (pf) o.partData = await blobToB64(pf.blob);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(o)], { type: 'application/json' }));
  a.download = `${(p.name || 'project').replace(/[^\w.-]+/g, '_')}.datum.json`; a.click();
  toast(`Saved ${a.download}`, 'ok');
};
$('#btnOpenProject').onclick = () => {
  const fi = $('#fileInput'); fi.accept = '.json'; fi.value = '';
  fi.onchange = async () => {
    try {
      const o = JSON.parse(await fi.files[0].text());
      const id = uid();
      const name = o.name || fi.files[0].name.replace(/\.datum\.json$|\.json$/i, '');
      // also accepts files saved by older versions (one setup per file)
      const proj = o.project || { stock: o.stock, material: o.material, ops: o.ops || [], chat: [], part: o.partFile ? { name: o.partFile.name, units: o.partFile.units, upAxis: o.partFile.upAxis, rotation: o.partFile.rotation } : null };
      const data = o.partData || o.partFile?.data;
      if (data && proj.part) await store.put(partKey(id), { name: proj.part.name, blob: await (await fetch(data)).blob() });
      localStorage.setItem('datum.project.' + id, JSON.stringify(proj));
      projects.list.push({ id, name });
      await switchProject(id);
      toast(`Opened ${name}`, 'ok');
    } catch (e) { toast('Could not open project: ' + e.message, 'err'); }
  };
  fi.click();
};
const blobToB64 = b => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });

// ------------------------------------------------------------------ AI provider, model, usage
let modelLists = { claude: [], codex: [] };
function setProvider(p) {
  state.provider = p;
  document.querySelectorAll('#providerSwitch button').forEach(b => b.classList.toggle('on', b.dataset.p === p));
  $('#chatProvider').textContent = p === 'codex' ? 'ChatGPT' : 'Claude';
  renderModelSelect();
  refreshUsage();
  persistSoon();
}
document.querySelectorAll('#providerSwitch button').forEach(b => b.onclick = () => setProvider(b.dataset.p));

function renderModelSelect() {
  const sel = $('#modelSelect');
  const cur = state.models[state.provider] || '';
  const list = [...(modelLists[state.provider] || [{ id: '', name: 'Default' }])];
  if (cur && !list.some(m => m.id === cur)) list.push({ id: cur, name: cur });
  sel.innerHTML = list.map(m => `<option value="${esc(m.id)}" ${m.id === cur ? 'selected' : ''}>${esc(m.name)}</option>`).join('') + '<option value="__custom">Other model…</option>';
}
$('#modelSelect').onchange = async e => {
  let v = e.target.value;
  if (v === '__custom') {
    v = await promptDialog('Use a different model', `Type the exact model name for ${aiName()} (for example ${state.provider === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5'}).`, state.models[state.provider] || '');
    if (v == null) { renderModelSelect(); return; }
  }
  state.models[state.provider] = v.trim();
  renderModelSelect(); persistSoon();
  toast(`${aiName()} will use ${v ? v : 'its default model'}`, 'ok');
};
function promptDialog(title, text, value = '') {
  return new Promise(resolve => {
    const dlg = modal({ title, iconName: 'edit', narrow: true, body: `<p class="muted-p">${esc(text)}</p><input id="pIn" style="width:100%" value="${esc(value)}" />`, foot: '<button id="pNo">Cancel</button><button class="primary" id="pYes">Use model</button>' });
    const inp = dlg.querySelector('#pIn'); inp.focus(); inp.select();
    const ok = () => { closeModal(); resolve(inp.value); };
    dlg.querySelector('#pYes').onclick = ok;
    inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
    dlg.querySelector('#pNo').onclick = () => { closeModal(); resolve(null); };
    dlg.querySelector('#mClose').onclick = () => { closeModal(); resolve(null); };
  });
}
async function loadModels() {
  try { modelLists = await (await fetch('/api/ai/models')).json(); } catch { /* offline */ }
  renderModelSelect();
}

// Usage meters for the selected subscription (5-hour window + weekly).
let usageT = null;
function renderUsage(u) {
  const el = $('#usage');
  if (!u || u.error) { el.innerHTML = `<span class="u-empty" title="${esc(u?.error || '')}">Usage —</span>`; return; }
  const when = t => t ? new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '?';
  const meter = (label, w) => {
    if (!w) return '';
    const p = Math.max(0, Math.min(100, w.percent));
    const cls = p >= 85 ? 'hi' : p >= 60 ? 'mid' : '';
    return `<div class="u-meter" title="${label} limit: ${p}% used — resets ${when(w.resetsAt)}"><span>${label}</span><div class="u-bar"><i class="${cls}" style="width:${p}%"></i></div><b>${p}%</b></div>`;
  };
  el.innerHTML = meter('5 h', u.session) + meter('Week', u.week);
  el.title = `${aiName()} subscription usage — click to refresh`;
}
async function refreshUsage(force = false) {
  clearTimeout(usageT);
  const p = state.provider;
  try {
    const r = await fetch(`/api/ai/usage?provider=${p}${force ? '&refresh=1' : ''}`);
    const u = await r.json();
    if (p === state.provider) renderUsage(r.ok ? u : { error: u.error });
  } catch (e) { renderUsage({ error: e.message }); }
  usageT = setTimeout(refreshUsage, 5 * 60 * 1000);
}
$('#usage').onclick = () => refreshUsage(true);

async function checkAI() {
  try {
    const s = await aiStatus();
    for (const [k, el] of [['claude', '#dotClaude'], ['codex', '#dotCodex']]) {
      const d = $(el), v = s[k];
      d.className = 'dot ' + (v?.installed && !v.error ? 'ok' : 'bad');
      d.parentElement.title = v?.installed ? `${v.version || ''} — uses your ${k === 'claude' ? 'Claude' : 'ChatGPT'} subscription login` : `${k} CLI not found — install it and sign in`;
    }
  } catch { /* server offline */ }
}

// ------------------------------------------------------------------ appearance (light / dark)
const mqDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = state.theme === 'dark' || (state.theme !== 'light' && mqDark.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  viewer.setTheme(dark);
  $('#btnTheme').innerHTML = icon(dark ? 'moon' : 'sun');
}
mqDark.addEventListener('change', applyTheme);
$('#btnTheme').onclick = () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  state.theme = dark ? 'light' : 'dark';
  applyTheme(); persistSoon();
};

// ------------------------------------------------------------------ view cube, keys, drag & drop
document.querySelectorAll('#viewcube button').forEach(b => b.onclick = () => {
  const v = b.dataset.v;
  if (v === 'fit') viewer.fit();
  else if (v === 'machine') { if (!state.view.machine) toggleView('machine'); viewer.fitMachine(); }
  else viewer.view(v);
});
document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  if (e.key === 'Delete' && opById(state.selected)) deleteOp(state.selected);
  if (e.key === 'Escape') { stopPick(); closeMenus(); }
  if (e.key === 'f') viewer.fit();
  if (e.key === ' ' && sim) { e.preventDefault(); $('#simPlay').click(); }
});
const vw = $('.viewport-wrap');
vw.addEventListener('dragover', e => e.preventDefault());
vw.addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) loadPartFile(f); });

// ------------------------------------------------------------------ boot
buildRibbon();
applyTheme();
renderTree(); renderProps(); refreshScene();
await restore();
applyTheme();
setProvider(state.provider);
loadModels();
checkAI();
