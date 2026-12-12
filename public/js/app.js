import * as THREE from 'three';
import { Viewer } from './viewer.js';
import { loadModelFile, flatten, prepareGeometry, geometryStats, ACCEPT, UNIT_SCALE } from './loaders.js';
import { OPS, GROUPS, opDefaults, HELP } from './ops.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { DEFAULT_TOOLS, TOOL_TYPES, MATERIALS, RIGIDITY, calcFeeds, clampFeeds, toolLabel, holderGeom, DEFAULT_HOLDER } from './tools.js';
import { POSTS, postProcess, estimateTime, bounds as moveBounds } from './post.js';
import { StockSim, Timeline, COMPARE_LEGEND } from './sim.js';
import { initCliPrompt, updateCliPrompt } from './cliprompt.js';
import { aiStatus, askAI, streamAI, machinePrompt, machineDescribePrompt, machinePhotoPrompt, planPrompt, chatPrompt, fixPrompt } from './ai.js';
import { buildHeightmap, sample, NEG } from './cam/field.js';
import { icon } from './icons.js';
import * as store from './store.js';
import * as nc from './ncsender.js';
import { smartOrder, findThinWalls, toolChanges } from './order.js';
import { initUpdater } from './updater.js';
import { buildMachine, normalizeSpec, specFromNumbers, envelopeOf, gantryClearanceIssue } from './machinemodel.js';
import { leftoverReport } from './cam/leftover.js';
import * as postMod from './post.js';
import { TEMPLATE_FORMAT, findMatchingTool, resetPartParams, makeTemplate, validateTemplate } from './templates.js';
import { sliceAbove, offsetRegion, SCALE as SLICE_SCALE } from './cam/slice.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9);
const fmtTime = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`; };
let movePartOn = false;   // Setup → Position on machine: dragging the part on the bed
const num = v => (v === '' || v == null || Number.isNaN(Number(v))) ? null : Number(v);

// icon placeholders in static HTML
document.querySelectorAll('button').forEach(b => { b.innerHTML = b.innerHTML.replace(/__(\w+)__/g, (_, n) => icon(n)); });

// ------------------------------------------------------------------ state
const DEFAULT_LIMITS = { maxFeedXY: 5000, maxFeedZ: 1500, rapid: 5000, minRPM: 8000, maxRPM: 24000, maxDOC: 3, maxDOCxD: 1, maxWOC: 6, maxSlotDepth: 1.5, maxSlotDepthxD: 0.5, maxToolDiameter: 12.7, controller: 'grbl' };
const state = {
  provider: 'claude',
  machine: { name: 'Generic CNC router', units: 'mm', upAxis: 'Z', envelope: { min: [0, 0, 0], max: [800, 800, 100] }, tableZ: 0, placement: [50, 50], showModel: true, limits: { ...DEFAULT_LIMITS }, ai: null, modelName: null, simpleModel: null, modelSource: 'simple',
    rigidity: 'hobby', accel: { x: 500, y: 500, z: 200 }, junction: 0.01, timeFactor: 1 },
  settings: { smartOrder: true, trimAir: true, safeMode: false, autoFix: true, deburr: false, fixtureClearance: 3, toolChange: 'pause', probe: { x: 0, y: 0, plate: 15, feed: 100, depth: 30 }, ncsender: { enabled: false, host: 'localhost', port: 8090 } },
  cutLog: {},
  fixtures: [],
  part: null,
  stock: { mode: 'offset', side: 2, top: 1, bottom: 0, fixed: [100, 100, 25], wcs: 'top-front-left' },
  material: 'Aluminum 6061',
  tools: structuredClone(DEFAULT_TOOLS),
  ops: [],
  selected: 'setup',
  chat: [],
  post: { post: 'grbl', units: 'mm', programName: 'part', programNumber: 1001, arcs: true },
  summary: null,
  view: { machine: true, part: true, stock: true, paths: true },
  models: { claude: '', codex: '', gemini: '' },
  theme: 'auto',
};
let machineRaw = null;   // THREE.Object3D as imported
let machineStats = null; // bbox stats in display frame

const viewer = new Viewer($('#viewport'));
const markers = new THREE.Group(); viewer.setupGroup.add(markers);

// ------------------------------------------------------------------ worker pool
// Several toolpath workers run in parallel; worker 0 also keeps the "remaining stock" map.
const POOL_SIZE = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
const pool = []; let reqId = 0; const pending = new Map();
function makeWorker(i) {
  const w = new Worker('/js/cam/worker.js', { type: 'module' });
  w.onmessage = e => { const p = pending.get(e.data.id); if (!p) return; pending.delete(e.data.id); pool[i].busy--; e.data.ok ? p.resolve(e.data) : p.reject(new Error(e.data.error)); };
  pool[i] = { w, version: -1, busy: 0 };
}
for (let i = 0; i < POOL_SIZE; i++) makeWorker(i);
// Stop whatever toolpaths are being computed right now (used by Cancel).
function cancelWork() {
  for (const p of pool) p.w.terminate();
  for (const p of pending.values()) p.reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
  pending.clear();
  for (let i = 0; i < POOL_SIZE; i++) makeWorker(i);
}
const workOn = (wi, cmd, data, transfer) => new Promise((resolve, reject) => {
  const id = ++reqId; pending.set(id, { resolve, reject }); pool[wi].busy++;
  pool[wi].w.postMessage({ id, cmd, ...data }, transfer || []);
});
const work = (cmd, data, transfer) => workOn(0, cmd, data, transfer);
const pickWorker = () => { let b = 0; pool.forEach((p, i) => { if (p.busy < pool[b].busy) b = i; }); return b; };
let modelVersion = 0;
async function ensureModel(wi) {
  if (!state.part) throw new Error('Import a part first');
  if (pool[wi].version === modelVersion) return;
  const tris = new Float32Array(state.part.geometry.attributes.position.array);
  await workOn(wi, 'setModel', { tris, bounds: state.part.bounds }, [tris.buffer]);
  pool[wi].version = modelVersion;
}
const ensureWorkerModel = () => ensureModel(0);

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
const AI_NAMES = { claude: 'Claude', codex: 'ChatGPT', gemini: 'Gemini' };
const CLI_NAMES = { claude: 'Claude Code CLI', codex: 'Codex CLI', gemini: 'Antigravity CLI' };
const MODEL_EXAMPLES = { claude: 'claude-opus-5-5', codex: 'gpt-6.2-sol', gemini: 'gemini-3-pro' };
const providerName = () => `${AI_NAMES[state.provider] || 'Claude'} (${CLI_NAMES[state.provider] || 'Claude Code CLI'})`;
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
    case 'top-front-right': return [s.xmax, s.ymin, s.zmax];
    case 'top-back-left': return [s.xmin, s.ymax, s.zmax];
    case 'top-back-right': return [s.xmax, s.ymax, s.zmax];
    case 'bottom-center': return [(s.xmin + s.xmax) / 2, (s.ymin + s.ymax) / 2, s.zmin];
    case 'bottom-front-left': return [s.xmin, s.ymin, s.zmin];
    case 'part origin': return [0, 0, 0];
    default: return [s.xmin, s.ymin, s.zmax];
  }
}
// Stock position on the bed (mm from the front-left corner of travel). Per project; centred when never set.
function placementOf() {
  if (!Array.isArray(state.placement)) {
    const s = stockBox(), e = state.machine.envelope;
    if (!s) return [0, 0]; // no part yet: don't lock in a position, centre it once the part is loaded
    state.placement = [Math.max(0, ((e.max[0] - e.min[0]) - (s.xmax - s.xmin)) / 2), Math.max(0, ((e.max[1] - e.min[1]) - (s.ymax - s.ymin)) / 2)];
  }
  return state.placement;
}
function machineOffset() {
  const s = stockBox() || { xmin: 0, ymin: 0, zmin: 0 };
  const e = state.machine.envelope, p = placementOf();
  return new THREE.Vector3(s.xmin - (e.min[0] + +p[0]), s.ymin - (e.min[1] + +p[1]), s.zmin - +state.machine.tableZ);
}

// ------------------------------------------------------------------ persistence + projects
// Global (shared by every project): machine, tools, AI choice, post, view, theme.
// Per project: part, stock, material, operations, chat. Each project keeps its part file in IndexedDB.
const GLOBAL_KEYS = ['provider', 'machine', 'tools', 'post', 'view', 'models', 'theme', 'settings', 'cutLog'];
const PER_PROJECT = ['part', 'stock', 'material', 'ops', 'selected', 'chat', 'summary', 'lastPlan', 'fixtures', 'placement', 'setups', 'activeSetup'];
const DEFAULT_STOCK = () => ({ mode: 'offset', side: 2, top: 1, bottom: 0, fixed: [100, 100, 25], wcs: 'top-front-left' });
const projects = { list: [], active: null };
const runtime = new Map();            // live state of projects opened this session → instant switching
const partKey = id => `part:${id}`;
const activeProject = () => projects.list.find(p => p.id === projects.active);
const freshProject = () => ({ part: null, stock: DEFAULT_STOCK(), material: state.material || 'Aluminum 6061', ops: [], selected: 'setup', chat: [], summary: null, lastPlan: null, fixtures: [], placement: null, setups: [], activeSetup: null });

const serializeOp = op => ({ id: op.id, type: op.type, name: op.name, toolId: op.toolId, params: op.params, feeds: op.feeds, feedsAuto: op.feedsAuto, visible: op.visible, reason: op.reason });
function serializeProject() {
  snapshotActive();
  return {
    stock: state.stock, material: state.material, chat: state.chat.slice(-60), fixtures: state.fixtures, placement: state.placement,
    ops: state.ops.map(serializeOp),
    part: state.part ? { name: state.part.name, units: state.part.units, upAxis: state.part.upAxis, rotation: state.part.rotation } : null,
    // top-level stock/fixtures/placement/ops/part.rotation above always mirror the active setup (older versions read those)
    activeSetup: state.activeSetup,
    setups: state.setups.map(su => ({ id: su.id, name: su.name, workOffset: su.workOffset, flipped: !!su.flipped, rotation: su.rotation, stock: su.stock, fixtures: su.fixtures, placement: su.placement, selected: su.selected, ops: (su.liveOps || su.ops || []).map(serializeOp) })),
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
    if (g) for (const k of GLOBAL_KEYS) if (g[k] !== undefined) state[k] = k === 'machine' ? { ...state.machine, ...g[k], limits: { ...DEFAULT_LIMITS, ...g[k].limits }, accel: { ...state.machine.accel, ...(g[k].accel || {}) } }
      : (k === 'models' || k === 'settings') ? { ...state[k], ...g[k], ...(k === 'settings' ? { probe: { ...state.settings.probe, ...(g[k].probe || {}) }, ncsender: { ...state.settings.ncsender, ...(g[k].ncsender || {}) } } : {}) } : g[k];
    const mf = await store.get('machineFile');
    if (mf) await loadMachineFile(new File([mf.blob], mf.name), { keepSettings: true, silent: true });
    else if (useSimpleModel()) buildMachineObject();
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
  stopSim(); stopPick(); closeMenus(); if (movePartOn) setMovePart(false);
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
      state.fixtures = saved.fixtures || [];
      state.placement = Array.isArray(saved.placement) ? saved.placement : (Array.isArray(state.machine.placement) ? [...state.machine.placement] : null); // older projects: the old global stock position
      state.ops = (saved.ops || []).map(op => ({ ...op, moves: null, status: 'pending', warnings: [] }));
      if (Array.isArray(saved.setups) && saved.setups.length) {
        state.setups = saved.setups.map(su => ({ ...su, ops: su.ops || [], liveOps: null }));
        const act = state.setups.find(su => su.id === saved.activeSetup) || state.setups[0];
        state.activeSetup = act.id;
        state.stock = { ...DEFAULT_STOCK(), ...(act.stock || {}) }; act.stock = state.stock;
        state.fixtures = act.fixtures || []; state.placement = Array.isArray(act.placement) ? act.placement : state.placement;
        state.ops = act.ops.map(op => ({ ...op, moves: null, status: 'pending', warnings: [] })); act.liveOps = state.ops;
        if (saved.part) saved.part = { ...saved.part, rotation: act.rotation || saved.part.rotation };
        state.selected = 'setup';
      }
      if (saved.part) {
        const pf = await store.get(partKey(id));
        if (pf) { await loadPartFile(new File([pf.blob], pf.name), { ...saved.part, silent: true }); regenerate = true; }
      }
    }
  }
  initSetups();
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
  Object.assign(state, freshProject()); initSetups();
  viewer.setPart(null);
  await store.del(partKey(projects.active));
  modelVersion++;
  refreshScene(); select('setup'); persist();
  toast('Setup deleted', 'ok');
}

// ------------------------------------------------------------------ setups (several work offsets / orientations in one project)
// The live fields (state.stock / fixtures / placement / ops / part.rotation / selected) always belong to the ACTIVE setup.
// Inactive setups keep their data in their entry: liveOps = cached operations incl. toolpaths, so switching back is instant.
const WORK_OFFSETS = ['G54', 'G55', 'G56', 'G57', 'G58', 'G59'];
const activeSetup = () => state.setups?.find(s => s.id === state.activeSetup);
function initSetups() {
  if (!Array.isArray(state.setups)) state.setups = [];
  if (!state.setups.length) {
    const su = { id: uid(), name: 'Setup 1', workOffset: 'G54', flipped: false, rotation: [...(state.part?.rotation || [0, 0, 0])], stock: state.stock, fixtures: state.fixtures, placement: state.placement, selected: 'setup', ops: [], liveOps: state.ops };
    state.setups.push(su); state.activeSetup = su.id;
  }
  if (!state.setups.some(s => s.id === state.activeSetup)) state.activeSetup = state.setups[0].id;
}
function snapshotActive() {
  const su = activeSetup(); if (!su) return;
  su.stock = state.stock; su.fixtures = state.fixtures; su.placement = state.placement; su.liveOps = state.ops; su.selected = state.selected;
  if (state.part) su.rotation = [...state.part.rotation];
}
const setupLabel = su => `${su.name} · ${su.workOffset || 'G54'}${su.flipped ? ' (flipped)' : ''}`;
function nextWorkOffset() { return WORK_OFFSETS.find(w => !state.setups.some(s => s.workOffset === w)) || WORK_OFFSETS[WORK_OFFSETS.length - 1]; }
function nextSetupName() { let n = state.setups.length + 1; while (state.setups.some(s => s.name === `Setup ${n}`)) n++; return `Setup ${n}`; }

// Rebuilds the part for the target orientation and swaps in the target setup's operations and toolpaths.
async function switchSetup(id, { regen = true } = {}) {
  const target = state.setups.find(s => s.id === id);
  if (!target || id === state.activeSetup) return;
  stopSim(); stopPick(); closeMenus(); if (movePartOn) setMovePart(false);
  snapshotActive();
  for (const op of state.ops) viewer.removeToolpath(op.id);
  state.activeSetup = id;
  state.stock = target.stock = { ...DEFAULT_STOCK(), ...(target.stock || {}) };
  state.fixtures = target.fixtures = target.fixtures || [];
  state.placement = Array.isArray(target.placement) ? target.placement : null;
  if (!target.liveOps) target.liveOps = (target.ops || []).map(op => ({ ...op, moves: null, status: 'pending', warnings: [] }));
  state.ops = target.liveOps;
  state.selected = opById(target.selected) ? target.selected : 'setup';
  const rot = target.rotation || [0, 0, 0];
  if (state.part && JSON.stringify(rot) !== JSON.stringify(state.part.rotation)) { state.part.rotation = [...rot]; applyPartTransform({ keepOps: true }); }
  else if (state.part) state.summary = null, analyzePart();
  refreshScene();
  for (const op of state.ops) if (op.moves) viewer.setToolpath(op.id, op.moves, { visible: op.visible !== false });
  select(state.selected);
  persistSoon();
  if (regen) for (const op of state.ops) if (op.status === 'pending' && !op.moves) generateOp(op, { noFix: true });
}
function addSetup({ flipped = false, rotation, stock, fixtures, name } = {}) {
  snapshotActive();
  const cur = activeSetup();
  const su = { id: uid(), name: name || nextSetupName(), workOffset: nextWorkOffset(), flipped, rotation: rotation || [...(state.part?.rotation || cur?.rotation || [0, 0, 0])],
    stock: stock || structuredClone(state.stock), fixtures: fixtures || structuredClone(state.fixtures || []), placement: Array.isArray(state.placement) ? [...state.placement] : null, selected: 'setup', ops: [], liveOps: [] };
  state.setups.push(su);
  return su;
}
async function deleteSetup(id) {
  if (state.setups.length < 2) return toast('A project needs at least one setup', 'warn');
  const su = state.setups.find(s => s.id === id); if (!su) return;
  if (!(await confirmDialog(`Delete “${su.name}”?`, `This removes the setup and its ${(su.liveOps || su.ops || []).length} operation(s). This can’t be undone.`, 'Delete setup'))) return;
  if (id === state.activeSetup) await switchSetup((state.setups[state.setups.indexOf(su) + 1] || state.setups[state.setups.indexOf(su) - 1]).id);
  state.setups.splice(state.setups.indexOf(su), 1);
  renderTree(); renderProps(); persist();
  toast(`Deleted ${su.name}`, 'ok');
}
function renameSetup(span, su) {
  span.contentEditable = 'true'; span.focus(); document.getSelection().selectAllChildren(span);
  let done = false;
  const fin = keep => { if (done) return; done = true; span.contentEditable = 'false'; if (keep) su.name = span.textContent.trim() || su.name; renderTree(); persist(); };
  span.onblur = () => fin(true); span.onclick = e => e.stopPropagation();
  span.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); fin(true); } if (e.key === 'Escape') fin(false); };
}
// Cycle time per setup from the cached toolpaths ("—" when a setup has nothing generated).
function allSetupsTime() {
  snapshotActive();
  const per = state.setups.map(su => {
    const done = (su.liveOps || []).filter(o => o.status === 'ok' && o.stats);
    return { su, seconds: done.length ? done.reduce((a, o) => a + o.stats.seconds, 0) : null };
  });
  return { per, seconds: per.reduce((a, x) => a + (x.seconds || 0), 0), any: per.some(x => x.seconds != null) };
}
// Switches through every setup (generating whatever is pending) and collects what the post processor needs; then returns to the original setup.
async function gatherSetups() {
  const origin = state.activeSetup, out = [];
  try {
    for (const [i, su] of state.setups.entries()) {
      busy(`Preparing ${su.name}… (${i + 1}/${state.setups.length})`);
      await switchSetup(su.id, { regen: false });
      const ops = state.ops.filter(o => o.visible !== false && (toolless(o) || toolById(o.toolId)));
      for (const o of ops) if (o.status !== 'ok') await generateOp(o, { noFix: true });
      const sb = stockBox();
      out.push({ name: su.name, workOffset: su.workOffset || 'G54', wcs: wcsPoint(), safeZ: sb ? sb.zmax + 10 : 10,
        entries: ops.filter(postable).map(toEntry) });
    }
  } finally { busy(null); await switchSetup(origin, { regen: false }); }
  return out;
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
    { label: 'Setup', items: [{ icon: 'machine', text: 'Machine', act: () => openMachineDialog() }, { icon: 'part', text: 'Part', act: () => importPart() }, { icon: 'setup', text: 'Stock', act: () => select('setup') }, { icon: 'ruler', text: 'Thickness', act: () => openThicknessDialog() }, { icon: 'pick', text: 'Zero', act: () => openZeroWizard() }, { icon: 'clamp', text: 'Clamps', act: () => addFixture() }] },
    { label: '2D', ops: ['face', 'adaptive2d', 'pocket2d', 'contour2d'], more: '2D' },
    { label: 'Drilling', ops: ['drill', 'bore', 'thread', 'tap'], more: 'Drilling' },
    { label: 'Program', ops: ['manual'] },
    { label: '3D', ops: ['adaptive', 'steepShallow', 'parallel', 'scallop', 'contour'], more: '3D' },
    { label: 'AI', items: [{ icon: 'ai', text: 'AI Toolpaths', ai: true, act: () => openPlanDialog() }, { icon: 'chat', text: 'Assistant', ai: true, act: () => toggleChat() }] },
    { label: 'Templates', items: [{ icon: 'save', text: 'Save as template…', act: () => openSaveTemplate() }, { icon: 'copy', text: 'Apply template…', act: e => templateMenu(e.currentTarget) }, { icon: 'gear', text: 'Manage templates…', act: () => openManageTemplates() }] },
    { label: 'Actions', items: [{ icon: 'generate', text: 'Generate', act: () => generateAll() }, { icon: 'spark', text: 'Smart order', act: () => smartOrderNow() }, { icon: 'simulate', text: 'Simulate All', act: () => startSim() }, { icon: 'post', text: 'Post', act: () => openPostDialog() }] },
  ],
  Jobs: [
    { label: 'Setup', items: [{ icon: 'flip', text: 'Flipped setup', act: () => openFlipJob() }, { icon: 'nest', text: 'Nest', act: () => openNesting() }, { icon: 'clamp', text: 'Clamp / keep-out', act: () => addFixture() }] },
    { label: 'Drawings', items: [{ icon: 'upload', text: 'Import SVG/DXF', act: () => pickFile('.svg,.dxf', f => openImport2D(f)) }, { icon: 'engrave', text: 'Inlay wizard', act: () => openInlayWizard() }, { icon: 'engrave', text: 'V-Carve', act: () => addOp('vcarve') }] },
  ],
  AI: [
    { label: 'Plan', items: [{ icon: 'ai', text: 'AI Toolpaths', ai: true, act: () => openPlanDialog() }, { icon: 'chat', text: 'Assistant', ai: true, act: () => toggleChat() }] },
    { label: 'Machine', items: [{ icon: 'machine', text: 'Set up machine', ai: true, act: () => openMachineDialog() }] },
  ],
  Manage: [
    { label: 'Library', items: [{ icon: 'tools', text: 'Tools', act: () => openToolDialog() }, { icon: 'machine', text: 'Machine', act: () => openMachineDialog() }] },
    { label: 'Output', items: [{ icon: 'simulate', text: 'Simulate All', act: () => startSim() }, { icon: 'post', text: 'Post', act: () => openPostDialog() }] },
    { label: 'Templates', items: [{ icon: 'save', text: 'Save as template…', act: () => openSaveTemplate() }, { icon: 'copy', text: 'Apply template…', act: e => templateMenu(e.currentTarget) }, { icon: 'gear', text: 'Manage templates…', act: () => openManageTemplates() }] },
    { label: 'Project', items: [{ icon: 'save', text: 'Save file', act: () => $('#btnSaveProject').click() }, { icon: 'folder', text: 'Open file', act: () => $('#btnOpenProject').click() }, { icon: 'download', text: 'Export all', act: () => exportAllProjects() }] },
    { label: 'App', items: [{ icon: 'gear', text: 'Settings', act: () => openSettings() }, { icon: 'chat', text: 'Shortcuts', act: () => showShortcuts() }] },
  ],
};
let ribbonTab = 'Milling';
function setupRibbonScroll() {
  const r = $('#ribbon'), L = $('#ribL'), R = $('#ribR'); if (!r || !L || !R) return;
  const upd = () => {
    const max = r.scrollWidth - r.clientWidth;
    L.classList.toggle('hidden', r.scrollLeft <= 1);
    R.classList.toggle('hidden', max <= 1 || r.scrollLeft >= max - 1);
  };
  r.addEventListener('scroll', upd, { passive: true });
  r.addEventListener('wheel', e => {
    if (r.scrollWidth <= r.clientWidth || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
    e.preventDefault(); r.scrollLeft += e.deltaY;
  }, { passive: false });
  L.onclick = () => r.scrollBy({ left: -r.clientWidth * 0.6, behavior: 'smooth' });
  R.onclick = () => r.scrollBy({ left: r.clientWidth * 0.6, behavior: 'smooth' });
  new ResizeObserver(upd).observe(r);
  new MutationObserver(upd).observe(r, { childList: true, subtree: true });
  window.addEventListener('resize', upd);
  upd();
}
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

// Feeds & speeds: material + machine stiffness + "safe first cut" + what the user reported from real cuts.
const cutKey = (tool, material = state.material) => `${tool.type}|${(+tool.diameter).toFixed(2)}|${material}`;
function feedsFor(type, tool, ae) {
  return calcFeeds(type, tool, state.material, state.machine.limits, { rigidity: state.machine.rigidity, safe: state.settings.safeMode, log: state.cutLog[cutKey(tool)], ...(ae > 0 ? { ae } : {}) });
}

// ------------------------------------------------------------------ operations timeline (bottom bar)
function renderTimeline() {
  const el = $('#timeline'); if (!el) return;
  el.innerHTML = state.ops.map((o, i) => `<div class="tl-chip ${state.selected === o.id ? 'sel' : ''} ${failed(o) ? 'err' : ''} ${o.visible === false ? 'off' : ''}" data-id="${o.id}" title="${esc(o.name)}${o.stats ? ' · ' + fmtTime(o.stats.seconds) : ''} — click to select, double-click to simulate">${icon(OPS[o.type]?.icon, 13)}<span class="tl-n">${i + 1}</span><span>${esc(o.name)}</span></div>`).join('');
  el.querySelectorAll('.tl-chip').forEach(c => { c.onclick = () => select(c.dataset.id); c.ondblclick = () => { const op = opById(c.dataset.id); if (op) startSim([op]); }; });
  el.querySelector('.tl-chip.sel')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const cnt = $('#browserCount'); if (cnt) cnt.textContent = state.ops.length ? `${state.ops.length} ops` : '';
}
$('#browserHead').onclick = () => $('#browserPanel').classList.toggle('collapsed');
$('#tlPlay').onclick = () => startSim();
// mouse wheel scrolls the timeline sideways; arrows page through it
$('#timeline').addEventListener('wheel', e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); $('#timeline').scrollLeft += e.deltaY; } }, { passive: false });
$('#tlLeft').onclick = () => { $('#timeline').scrollLeft -= 300; };
$('#tlRight').onclick = () => { $('#timeline').scrollLeft += 300; };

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
  t.insertAdjacentHTML('beforeend', `<div class="section">${state.setups?.length > 1 ? 'SETUPS' : 'SETUP'}</div>`);
  const multi = (state.setups?.length || 0) > 1;
  for (const su of state.setups || []) {
    const act = su.id === state.activeSetup;
    const sn = node(`${icon('setup')}<span class="nm" title="Double-click to rename">${esc(su.name)}</span><span class="meta">${esc(su.workOffset || 'G54')}${su.flipped ? ' · flipped' : ''}${multi ? '' : ' · ' + esc(state.material)}</span><span class="acts"><button class="ghost" data-a="clear" title="${multi ? 'Delete this setup' : 'Clear this setup (part + operations)'}">${icon('trash', 15)}</button></span>`, 0, act && state.selected === 'setup', () => act ? select('setup') : switchSetup(su.id), act ? 'active-setup' : 'inactive-setup');
    sn.querySelector('[data-a=clear]').onclick = e => { e.stopPropagation(); multi ? deleteSetup(su.id) : clearSetup(); };
    sn.querySelector('.nm').ondblclick = e => { e.stopPropagation(); renameSetup(e.currentTarget, su); };
    if (!act) continue;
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
  }
  if (state.part) {
    const row = document.createElement('div'); row.className = 'setup-btns';
    row.innerHTML = `<button data-a="add" title="New setup with the same stock and zero, no operations">${icon('plus', 14)}Add setup</button><button data-a="flip" title="Second side: part flipped over, with alignment pins">${icon('flip', 14)}Add flipped setup</button>`;
    row.querySelector('[data-a=add]').onclick = () => { const su = addSetup(); switchSetup(su.id); };
    row.querySelector('[data-a=flip]').onclick = () => openFlipJob();
    t.appendChild(row);
  }
  const tot = totalTime();
  t.insertAdjacentHTML('beforeend', `<div class="section ops-head"><span>OPERATIONS${multi ? ' · ' + esc(activeSetup()?.name || '') : ''} (${state.ops.length})</span>${tot.ops ? `<span class="ct" title="Total machining time for all operations">⏱ ${fmtTime(tot.seconds)}</span>` : ''}</div>`);
  if (tot.ops) { const b = document.createElement('button'); b.className = 'cta'; b.innerHTML = icon('simulate', 15) + 'Simulate all operations'; b.onclick = () => startSim(); t.appendChild(b); }
  if (!state.ops.length) t.insertAdjacentHTML('beforeend', '<div class="empty">Add toolpaths from the ribbon, or let AI Plan build them.</div>');
  state.ops.forEach((op, i) => {
    const tool = toolById(op.toolId);
    const st = op.status === 'ok' ? (!op.moves?.length ? 'err' : op.warnings?.length ? 'warn' : 'ok') : (op.status === 'running' || op.status === 'fixing') ? 'run' : op.status === 'error' ? 'err' : '';
    const n = node(`<i class="state ${st}"></i>${icon(OPS[op.type]?.icon, 16, 'type')}<span class="nm">${esc(op.name)}</span><span class="meta">${toolless(op) ? '' : 'T' + (tool?.number ?? '?')}</span>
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
  if (movePartOn && id !== 'setup') setMovePart(false);
  if (state.picking && state.picking.opId !== id) stopPick();
  viewer.highlight(opById(id) ? id : null);
  const op = opById(id);
  if (op) { if (!toolless(op)) viewer.setTool(toolById(op.toolId)); viewer.hideTool(); }
  renderTree(); renderProps(); renderMarkers();
}

// ------------------------------------------------------------------ properties panel
let propTab = {};
function field(p, value, onchange) {
  const id = 'f_' + p.key;
  let input;
  if (p.type === 'select') input = `<select id="${id}">${p.options.map(o => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  else if (p.type === 'text') input = `<textarea id="${id}" class="wide-text" rows="5" spellcheck="false" style="grid-column:1/-1;width:100%;box-sizing:border-box;font-family:ui-monospace,Consolas,monospace;font-size:12px">${esc(value == null ? '' : value)}</textarea>`;
  else if (p.type === 'bool') input = `<input type="checkbox" id="${id}" ${value ? 'checked' : ''} style="justify-self:start" />`;
  else input = `<div class="unit"><input id="${id}" value="${value == null ? '' : esc(value)}" placeholder="${p.def === 'auto' || p.def === null ? 'auto' : ''}" />${p.unit ? `<span>${p.unit}</span>` : ''}</div>`;
  const html = `<label for="${id}">${esc(p.label)}${p.help ? `<small>${esc(p.help)}</small>` : ''}</label>${input}`;
  return { html, bind: root => {
    const el = root.querySelector('#' + id);
    el.onchange = () => onchange(p.type === 'bool' ? el.checked : (p.type === 'select' || p.type === 'text') ? el.value : (el.value.trim() === '' ? null : (el.value.trim() === 'auto' ? 'auto' : Number(el.value))));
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
  const noTool = toolless(op);
  const tabs = [...(noTool ? [] : ['Tool']), ...new Set(def.params.map(p => p.tab))];
  const tab = (propTab[op.id] && tabs.includes(propTab[op.id])) ? propTab[op.id] : tabs[0];
  let body = '';
  const binds = [];
  if (tab === 'Tool' && !noTool) {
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
    body += `<div class="fields">${fp.map(p => { const x = field(p, f[p.key], v => { op.feeds = { ...op.feeds, [p.key]: v }; op.feedsAuto = false; invalidate(op); }); binds.push(x.bind); return x.html; }).join('')}</div>`;
    body += `<div style="padding:0 10px;display:flex;gap:6px;flex-wrap:wrap;align-items:center"><button id="calcFeeds">${icon('spark', 15)}Calculate feeds for ${esc(state.material)}</button><span class="conf">Confidence: ${esc((tool ? feedsFor(op.type, tool).confidence : '') || 'starting point')}</span></div>
      <div style="padding:8px 10px 0"><button id="rateCut">${icon('tools', 15)}Rate this cut</button> <span class="muted-p">Tell me how it went — future feeds adjust.</span></div>`;
  } else {
    const ps = def.params.filter(p => p.tab === tab);
    body += '<div class="fields">';
    for (const p of ps) {
      if (p.type === 'points') {
        const pts = op.params[p.key] || [];
        body += `<label class="wide">${esc(p.label)}<small>One point per line: X, Y (mm). Type exact values or pick them in the 3D view.</small></label><div class="wide">
          <textarea class="pts-edit" data-ptkey="${p.key}" rows="${Math.min(6, Math.max(2, pts.length + 1))}" placeholder="e.g. 10, 20">${pts.map(q => `${(+q[0]).toFixed(3)}, ${(+q[1]).toFixed(3)}`).join('\n')}</textarea>
          <div style="display:flex;gap:6px;margin-top:6px"><button data-pick="${p.key}">${icon('pick', 15)}Pick in viewport</button><button data-pickclr="${p.key}">Clear</button></div></div>`;
        continue;
      }
      const x = field(p, op.params[p.key], v => { op.params = { ...op.params, [p.key]: v }; invalidate(op); if (op.type === 'tap' && p.key === 'tapMode') renderProps(); });
      binds.push(x.bind); body += x.html;
    }
    body += '</div>';
  }
  if (noTool) body = `<div class="box" style="margin:8px 10px"><p class="muted-p" style="margin:0">Inserted into the G-code between operations. Pause = M0 (the machine stops until you press Resume), Optional stop = M1 (only stops if the controller's optional-stop switch is on), Message = shown on the controller screen, Custom code = your own lines, exactly as typed. It cuts nothing and uses no tool.</p></div>` + body;
  let tapWarn = op.type === 'tap' && op.params.tapMode === 'Rigid' && POSTS[state.post.post] && POSTS[state.post.post].cycles === false
    ? `<div class="warns"><div class="warn-line">${icon('warn', 14)}<span>Your controller can't do rigid tapping (no synchronized spindle). Switch to "Floating holder" with a tension/compression tap holder, or use a thread mill.</span></div></div>` : '';
  // Taps need a slow spindle (feed = rpm × pitch). Most router spindles can't turn slow enough.
  if (op.type === 'tap' && tool) {
    const L = state.machine.limits || {}, pitch = Number(tool.pitch) || 1, D = Number(tool.diameter) || 6;
    const ideal = Math.round((8 * 1000) / (Math.PI * D)), rpm = Number(op.feeds?.rpm) || 0, feed = rpm * pitch;
    const maxZ = Number(L.maxFeedZ) || Infinity;
    if ((L.minRPM && L.minRPM > ideal * 2) || feed > maxZ)
      tapWarn += `<div class="warns"><div class="warn-line">${icon('warn', 14)}<span>Your spindle can't turn slow enough to tap: this tap wants about ${ideal} rpm, but the slowest speed is ${L.minRPM || rpm} rpm${feed > maxZ ? `, which would need a ${Math.round(feed)} mm/min feed (machine max ${maxZ})` : ''}. Use <b>Thread mill</b> on a router, or a machine with a slow spindle.</span></div></div>`;
  }
  const needS = Number(op.stickoutNeeded) || 0, haveS = tool ? holderGeom(tool).stickout : 0;
  const stickBtn = tool && needS > haveS + 1e-6
    ? `<div class="warns"><div class="warn-line">${icon('warn', 14)}<span>This cut needs about ${Math.ceil(needS + 2)} mm of tool sticking out of the holder (now ${haveS.toFixed(0)} mm).</span></div><div style="padding:4px 0"><button class="primary" id="setStick">Set stickout to ${Math.ceil(needS + 2)} mm</button></div></div>` : '';
  const st = op.stats;
  const info = noTool ? '' : op.status === 'ok' && st ? `<div class="box"><h4>TOOLPATH</h4>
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
  const help = HELP[op.type] ? `<details class="help"><summary>${icon('chat', 13)}What is ${esc(def.name)}?</summary><p>${esc(HELP[op.type])}</p></details>` : '';
  P.innerHTML = `<div class="panel-head">OPERATION · ${esc(def.group)}</div>
    <div class="props-title">${icon(def.icon, 20)}<input id="opName" value="${esc(op.name)}" /></div>
    <div class="tabs">${tabs.map(t => `<div class="tab ${t === tab ? 'on' : ''}" data-t="${t}">${t}</div>`).join('')}</div>
    <div class="props-body">${help}${body}${reason}${info}${warns}${tapWarn}${stickBtn}</div>
    <div class="props-actions">${noTool ? '' : `<button class="primary" id="genOne">${icon('generate', 15)}Generate</button>`}${noTool ? '' : `<button id="simOne" title="Simulates this operation starting from the stock left by the operations before it">${icon('simulate', 15)}Simulate this</button><button id="aiOne" title="Ask AI to review and tune this operation">${icon('ai', 15)}AI tune</button>`}</div>`;
  binds.forEach(b => b(P));
  P.querySelectorAll('.tab').forEach(t => t.onclick = () => { propTab[op.id] = t.dataset.t; renderProps(); });
  P.querySelector('#opName').onchange = e => { op.name = e.target.value; renderTree(); persistSoon(); };
  const ss_ = P.querySelector('#setStick'); if (ss_) ss_.onclick = () => setStickout(tool, Math.ceil(needS + 2));
  if (P.querySelector('#genOne')) P.querySelector('#genOne').onclick = async () => {
    const b = P.querySelector('#genOne'); b.disabled = true; b.innerHTML = '<span class="spinner"></span>Generating…';
    stopSim();
    await generateOp(op);
    if (op.status === 'ok' && op.stats) toast(`✓ ${op.name} regenerated · ${op.stats.moves.toLocaleString()} moves · ${fmtTime(op.stats.seconds)}`, 'ok');
  };
  if (P.querySelector('#simOne')) P.querySelector('#simOne').onclick = () => startSim([op]);
  if (P.querySelector('#aiOne')) P.querySelector('#aiOne').onclick = () => { toggleChat(true); sendChat(`Review the operation "${op.name}" (id ${op.id}) for my machine and material and tune its parameters/feeds if it would improve it. Explain briefly.`); };
  const ft = P.querySelector('#f_tool');
  if (ft) ft.onchange = () => { op.toolId = ft.value; op.feeds = feedsFor(op.type, toolById(op.toolId)); op.feedsAuto = true; invalidate(op); viewer.setTool(toolById(op.toolId)); renderProps(); renderTree(); };
  const cf = P.querySelector('#calcFeeds');
  if (cf) cf.onclick = () => { op.feeds = feedsFor(op.type, tool); op.feedsAuto = true; invalidate(op); renderProps(); };
  P.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => startPick(op, b.dataset.pick));
  P.querySelectorAll('[data-pickclr]').forEach(b => b.onclick = () => { op.params[b.dataset.pickclr] = []; invalidate(op); renderProps(); renderMarkers(); });
  P.querySelectorAll('.pts-edit').forEach(ta => ta.onchange = () => {
    const sb = stockBox();
    const pts = ta.value.split(/\n+/).map(l => l.split(/[,;\s]+/).filter(Boolean).map(Number)).filter(v => v.length >= 2 && v.every(isFinite)).map(v => [v[0], v[1], v[2] ?? sb?.zmax ?? 0]);
    op.params[ta.dataset.ptkey] = pts; invalidate(op); renderMarkers();
  });
  const rc = P.querySelector('#rateCut'); if (rc) rc.onclick = () => openRateCut(op);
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
      <label>Work offset<small>Which G54–G59 this setup uses</small></label><select id="sOffset">${WORK_OFFSETS.map(w => `<option ${w === (activeSetup()?.workOffset || 'G54') ? 'selected' : ''}>${w}</option>`).join('')}</select>
      <label>Work origin</label><div style="display:flex;gap:4px"><select id="sWcs" style="flex:1;min-width:0">${Object.keys(ZERO_SPOTS).map(w => `<option value="${w}" ${w === s.wcs ? 'selected' : ''}>${ZERO_SPOTS[w].label}</option>`).join('')}</select><button id="zeroBtn" title="Zero-point wizard">${icon('pick', 14)}</button></div>
      ${state.part ? `<label>Real stock thickness<small>Measured — updates every operation</small></label><div style="display:flex;gap:4px"><div class="unit" style="flex:1"><input id="sThk" value="${stockThickness().toFixed(2)}" /><span>mm</span></div><button id="sThkGo" title="Apply and regenerate">${icon('check', 14)}</button></div>` : ''}
    </div>
    ${positionBoxHtml()}
    ${state.part ? `<div class="box"><h4>CLAMPS &amp; KEEP-OUT ZONES</h4>
      ${(state.fixtures || []).map((fx, i) => `<div class="fx-row">
        <select data-fx="${i}" data-k="kind"><option value="clamp" ${fx.kind !== 'keep-out' ? 'selected' : ''}>Clamp</option><option value="keep-out" ${fx.kind === 'keep-out' ? 'selected' : ''}>Keep out</option></select>
        ${['x', 'y', 'w', 'l', 'h'].map(k => `<label class="fx-f"><span>${{ x: 'X', y: 'Y', w: 'W', l: 'L', h: 'H' }[k]}</span><input data-fx="${i}" data-k="${k}" value="${fx[k]}" ${k === 'h' && fx.kind === 'keep-out' ? 'disabled' : ''} /></label>`).join('')}
        <button class="ghost" data-fxdel="${i}" title="Remove">${icon('trash', 13)}</button></div>`).join('') || '<p class="muted-p">None. Clamps and keep-out zones are avoided by every toolpath and checked in simulation.</p>'}
      <div style="display:flex;gap:6px;margin-top:6px"><button id="fxAdd">${icon('plus', 14)}Clamp</button><button id="fxAddK">${icon('plus', 14)}Keep-out zone</button></div>
      <p class="muted-p" style="margin:6px 0 0">X/Y from the stock’s front-left corner, W/L size, H height above the stock top (mm).</p></div>` : ''}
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
  ${(() => { const t = totalTime(), all = state.setups?.length > 1 ? allSetupsTime() : null; return t.ops || all?.any ? `<div class="box" style="margin:0 14px 10px"><h4>PROGRAM</h4><div class="stat"><span>${all ? 'This setup' : 'Total cycle time'}</span><b class="ct">${t.ops ? fmtTime(t.seconds) : '—'}</b></div>${all ? `<div class="stat"><span>All setups</span><b class="ct">${Math.round(all.seconds / 60)} min</b></div>${all.per.map(x => `<div class="stat"><span>${esc(x.su.name)}</span><span>${x.seconds == null ? '—' : fmtTime(x.seconds)}</span></div>`).join('')}` : ''}<div class="stat"><span>Operations</span><span>${t.ops}</span></div><div class="stat"><span>Tool changes</span><span>${t.toolChanges}</span></div><button id="simAllBtn" style="margin-top:8px;width:100%;justify-content:center">${icon('simulate', 15)}Simulate all</button></div>` : ''; })()}
  <div class="props-actions"><button class="primary" id="planBtn">${icon('ai', 15)}Generate AI toolpaths</button>${state.part ? `<button class="danger-ghost" id="clearBtn" title="Delete this setup">${icon('trash', 15)}</button>` : ''}</div>`;
  const on = (id, fn) => { const el = P.querySelector(id); if (el) el.onchange = () => { fn(el.value); setupChanged(); }; };
  on('#sMat', v => { state.material = v; });
  on('#sMode', v => { s.mode = v; });
  on('#sSide', v => { s.side = Number(v) || 0; }); on('#sTop', v => { s.top = Number(v) || 0; }); on('#sBot', v => { s.bottom = Number(v) || 0; });
  on('#sW', v => { s.fixed[0] = Number(v); }); on('#sL', v => { s.fixed[1] = Number(v); }); on('#sH', v => { s.fixed[2] = Number(v); });
  on('#sWcs', v => { s.wcs = v; });
  { const so = P.querySelector('#sOffset'); if (so) so.onchange = () => {
    const su = activeSetup(); if (!su) return;
    const clash = state.setups.find(x => x !== su && x.workOffset === so.value);
    su.workOffset = so.value; persistSoon(); renderTree();
    if (clash) toast(`${clash.name} also uses ${so.value} — give each setup its own work offset`, 'warn');
  }; }
  const zb = P.querySelector('#zeroBtn'); if (zb) zb.onclick = openZeroWizard;
  const tg = P.querySelector('#sThkGo'); if (tg) tg.onclick = async () => {
    const t = Number(P.querySelector('#sThk').value), partH = state.part.bounds.zmax - state.part.bounds.zmin;
    if (!(t >= partH - 1e-6)) return toast(`Stock must be at least the part height (${partH.toFixed(2)} mm)`, 'warn');
    applyThickness(t); await generateAll();
  };
  P.querySelectorAll('[data-fx]').forEach(el => el.onchange = () => {
    const fx = state.fixtures[+el.dataset.fx]; const k = el.dataset.k;
    fx[k] = k === 'kind' ? el.value : Number(el.value);
    fixturesChanged(k === 'kind');
  });
  P.querySelectorAll('[data-fxdel]').forEach(b => b.onclick = () => { state.fixtures.splice(+b.dataset.fxdel, 1); fixturesChanged(true); });
  const fa = P.querySelector('#fxAdd'); if (fa) fa.onclick = () => addFixture('clamp');
  const fk = P.querySelector('#fxAddK'); if (fk) fk.onclick = () => addFixture('keep-out');
  const pu = P.querySelector('#pUnits'); if (pu) pu.onchange = () => reorientPart({ units: pu.value });
  const pup = P.querySelector('#pUp'); if (pup) pup.onchange = () => reorientPart({ upAxis: pup.value });
  P.querySelectorAll('[data-r]').forEach(b => b.onclick = () => { const r = [...state.part.rotation]; r[+b.dataset.r] = (r[+b.dataset.r] + 90) % 360; reorientPart({ rotation: r }); });
  const ib = P.querySelector('#impBtn'); if (ib) ib.onclick = importPart;
  P.querySelector('#planBtn').onclick = openPlanDialog;
  const cb = P.querySelector('#clearBtn'); if (cb) cb.onclick = clearSetup;
  const sm = P.querySelector('#simAllBtn'); if (sm) sm.onclick = () => startSim();
  bindPositionBox(P);
}

// ---- position of the stock on the machine bed (per project)
const posFmt = v => String(Math.round(v * 100) / 100);
function positionBoxHtml() {
  if (!state.part) return '';
  const p = placementOf();
  return `<div class="box"><h4>POSITION ON MACHINE</h4>
    <div class="fields" style="padding:0">
      <label>X from front-left</label><div class="unit"><input id="posX" value="${posFmt(p[0])}" /><span>mm</span></div>
      <label>Y from front-left</label><div class="unit"><input id="posY" value="${posFmt(p[1])}" /><span>mm</span></div>
    </div>
    <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap"><button id="posCenter">Center on bed</button><button id="posCorner">Front-left corner</button><button id="posMove" class="${movePartOn ? 'primary' : ''}" title="Drag the part on the bed in the 3D view">${icon('pick', 14)}Move part</button></div>
    <p class="bad-txt" id="posWarn" style="margin:6px 0 0;font-size:12px">${esc(positionWarning())}</p>
    <p class="muted-p" style="margin:6px 0 0">Distance from the front-left corner of the machine’s travel to the stock’s front-left corner. “Move part” lets you drag it in the 3D view (Shift = fine).</p></div>`;
}
function positionWarning() {
  const s = stockBox(); if (!s) return '';
  const e = state.machine.envelope, p = placementOf(), out = [];
  const w = s.xmax - s.xmin, l = s.ymax - s.ymin, tx = e.max[0] - e.min[0], ty = e.max[1] - e.min[1];
  if (p[0] < -1e-6 || p[0] + w > tx + 1e-6) out.push(`X (stock ${w.toFixed(0)} mm, travel ${tx.toFixed(0)} mm)`);
  if (p[1] < -1e-6 || p[1] + l > ty + 1e-6) out.push(`Y (stock ${l.toFixed(0)} mm, travel ${ty.toFixed(0)} mm)`);
  return out.length ? `The stock goes outside the machine’s travel in ${out.join(' and ')}.` : '';
}
function clampPlacement(x, y) {
  const s = stockBox(), e = state.machine.envelope; if (!s) return [x, y];
  const mx = Math.max(0, (e.max[0] - e.min[0]) - (s.xmax - s.xmin)), my = Math.max(0, (e.max[1] - e.min[1]) - (s.ymax - s.ymin));
  return [Math.min(Math.max(0, x), mx), Math.min(Math.max(0, y), my)];
}
function posUiRefresh() {
  const p = placementOf(), X = $('#posX'), Y = $('#posY'), W = $('#posWarn');
  if (X && document.activeElement !== X) X.value = posFmt(p[0]);
  if (Y && document.activeElement !== Y) Y.value = posFmt(p[1]);
  if (W) W.textContent = positionWarning();
}
function placementChanged() { posUiRefresh(); refreshScene(); persistSoon(); } // toolpaths are in part coordinates: only the machine moves, nothing to regenerate
function bindPositionBox(P) {
  const X = P.querySelector('#posX'), Y = P.querySelector('#posY'); if (!X) return;
  const apply = () => { const p = placementOf(); p[0] = Number(X.value) || 0; p[1] = Number(Y.value) || 0; placementChanged(); };
  X.onchange = Y.onchange = apply;
  P.querySelector('#posCenter').onclick = () => {
    const s = stockBox(), e = state.machine.envelope;
    state.placement = [Math.max(0, ((e.max[0] - e.min[0]) - (s.xmax - s.xmin)) / 2), Math.max(0, ((e.max[1] - e.min[1]) - (s.ymax - s.ymin)) / 2)];
    placementChanged();
  };
  P.querySelector('#posCorner').onclick = () => { state.placement = [0, 0]; placementChanged(); };
  P.querySelector('#posMove').onclick = () => { setMovePart(!movePartOn); renderProps(); };
}
function setMovePart(on) {
  movePartOn = !!(on && state.part);
  viewer.disableDrag();
  if (!movePartOn) return;
  if (!state.view.machine) { state.view.machine = true; refreshScene(); }
  const sb = stockBox();
  let p0 = null, start = null, raf = 0;
  viewer.enableDrag({
    planeZ: sb.zmin,
    hitTest(ray) {
      const b = stockBox(); if (!b) return false;
      viewer.setupGroup.updateWorldMatrix(true, false);
      const r = ray.ray.clone().applyMatrix4(viewer.setupGroup.matrixWorld.clone().invert());
      return !!r.intersectBox(new THREE.Box3(new THREE.Vector3(b.xmin, b.ymin, b.zmin), new THREE.Vector3(b.xmax, b.ymax, b.zmax)), new THREE.Vector3());
    },
    // The part stays put in the scene and the machine moves under it. To make it feel like the part is being
    // dragged across the bed, the camera moves with the machine: the bed looks still and the part follows the
    // mouse. The cursor is tracked in machine coordinates (scene point minus the machine's offset).
    onStart(p) { const o = machineOffset(); start = { x: p.x - o.x, y: p.y - o.y }; p0 = [...placementOf()]; },
    onMove(p, ev) {
      if (!start) return;
      const o1 = machineOffset(), mx = p.x - o1.x, my = p.y - o1.y;
      const q = ev.shiftKey ? 10 : 1;
      const [x, y] = clampPlacement(Math.round((p0[0] + (mx - start.x)) * q) / q, Math.round((p0[1] + (my - start.y)) * q) / q);
      state.placement = [x, y];
      const o2 = machineOffset(), dx = o2.x - o1.x, dy = o2.y - o1.y;
      viewer.camera.position.x += dx; viewer.camera.position.y += dy;
      viewer.controls.target.x += dx; viewer.controls.target.y += dy;
      viewer.setMachineOffset(o2);
      posUiRefresh();
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; refreshScene(); });
    },
    onEnd() { start = null; persist(); },
  });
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

// ------------------------------------------------------------------ clamps & keep-out zones
function addFixture(kind = 'clamp') {
  if (!state.part) return toast('Import a part first', 'warn');
  const sb = stockBox(), W = sb.xmax - sb.xmin;
  const n = (state.fixtures || []).length + 1;
  state.fixtures = state.fixtures || [];
  state.fixtures.push(kind === 'clamp'
    ? { kind, name: `Clamp ${n}`, x: -10, y: +((sb.ymax - sb.ymin) / 2 - 8).toFixed(1), w: 12, l: 16, h: 12 }
    : { kind, name: `Keep-out ${n}`, x: 0, y: 0, w: 20, l: 20, h: 0 });
  select('setup');
  fixturesChanged(true);
  toast(kind === 'clamp' ? 'Clamp added — set its position in the Setup panel' : 'Keep-out zone added', 'ok');
}
let fxT = null;
function fixturesChanged(rerender) {
  refreshScene(); persistSoon();
  if (rerender) renderProps();
  for (const op of state.ops) if (op.moves) op.status = 'ok';
  clearTimeout(fxT);
  if (state.ops.some(o => o.moves)) fxT = setTimeout(() => generateAll(), 700);
}

function setupChanged() {
  if (movePartOn) setMovePart(false);
  for (const op of state.ops) op.status = 'pending';
  state.summary = null;
  refreshScene(); renderTree(); renderProps(); persistSoon();
  analyzePart();
}

// ------------------------------------------------------------------ scene
function refreshScene() {
  const sb = stockBox();
  viewer.setStock(sb, state.view.stock && !sim); // the sim mesh replaces the stock box while simulating (no coplanar see-through fill)
  viewer.setWCS(wcsPoint());
  viewer.setFixtures(fixtureBoxes());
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
  const pts = [...(op.params?.path || []), ...(op.params?.tabPoints || [])];
  const mat = new THREE.MeshBasicMaterial({ color: 0x3d9bff, depthTest: false });
  const sb = stockBox();
  pts.forEach(p => { const m = new THREE.Mesh(new THREE.SphereGeometry(0.9, 12, 8), mat); m.position.set(p[0], p[1], p[2] ?? sb?.zmax ?? 0); m.renderOrder = 20; markers.add(m); });
  if (pts.length > 1) {
    const g = new THREE.BufferGeometry().setFromPoints(pts.map(p => new THREE.Vector3(p[0], p[1], (p[2] ?? sb?.zmax ?? 0) + 0.05)));
    const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0x3d9bff, depthTest: false })); l.renderOrder = 20; markers.add(l);
  }
}

// ------------------------------------------------------------------ picking
function startPick(op, key = 'path') {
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
  const fi = $('#fileInput'); fi.accept = ACCEPT + ',.svg,.dxf'; fi.value = '';
  fi.onchange = () => fi.files[0] && loadPartFile(fi.files[0]);
  fi.click();
}
async function loadPartFile(file, opts = {}) {
  if (/.(svg|dxf)$/i.test(file.name) && !opts.silent) return openImport2D(file);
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
function applyPartTransform({ keepOps = false } = {}) {
  const p = state.part;
  p.geometry = prepareGeometry(p.raw, { units: p.units, upAxis: p.upAxis, rotation: p.rotation });
  const st = geometryStats(p.geometry);
  p.bounds = { xmin: st.min[0], ymin: st.min[1], zmin: st.min[2], xmax: st.max[0], ymax: st.max[1], zmax: st.max[2] };
  viewer.setPart(p.geometry);
  modelVersion++;
  if (!keepOps) for (const op of state.ops) { op.status = 'pending'; op.moves = null; viewer.removeToolpath(op.id); }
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
      if (type === 'tap' && state.summary?.holes?.length) {
        const h = Math.min(...state.summary.holes.map(x => x.diameter));
        const fit = c.filter(t => t.diameter <= h + 1.5).sort((a, b) => b.diameter - a.diameter);
        if (fit.length) return fit[0];
        return c[0];
      }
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
// Sets a tool's stickout and regenerates every operation that uses it.
function setStickout(tool, mm) {
  if (!tool) return;
  tool.stickout = mm;
  for (const o of state.ops) if (o.toolId === tool.id && !toolless(o)) { o.status = 'pending'; generateOp(o); }
  persistSoon(); renderProps(); renderTree();
  toast(`Stickout of ${toolLabel(tool)} set to ${mm} mm — regenerating`, 'ok');
}
function addOp(type, init = {}) {
  if (!state.part) { toast('Import a part first', 'warn'); importPart(); return null; }
  const noTool = !OPS[type].tools.length;
  const tool = noTool ? null : (init.toolId && toolById(init.toolId)) || bestTool(type);
  const count = state.ops.filter(o => o.type === type).length + 1;
  const op = {
    id: uid(), type, name: init.name || `${OPS[type].name}${count > 1 ? ' ' + count : ''}`, toolId: tool ? tool.id : null,
    params: { ...opDefaults(type), ...(init.params || {}) },
    feeds: tool ? { ...feedsFor(type, tool), ...(init.feeds || {}) } : {}, feedsAuto: !init.feeds || !Object.keys(init.feeds).length,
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
// operations that need no tool (G-code / Pause): they cut nothing and always count as generated
const toolless = op => !(OPS[op?.type]?.tools?.length);
const failed = op => !toolless(op) && (op.status === 'error' || (op.status === 'ok' && !op.moves?.length));
// what the post processor gets: generated cutting ops plus tool-less program ops, in order
const postable = o => o.status === 'ok' && (toolless(o) || o.moves?.length);
const toEntry = o => ({ op: o, tool: toolless(o) ? null : toolById(o.toolId), moves: o.moves || new Float32Array(0) });
const DRILLY = new Set(['drill', 'bore', 'thread', 'circular']);
// only roughing-style operations are trimmed; finishing passes are never removed
const TRIMMABLE = new Set(['face', 'adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'contour2d', 'contour', 'flat', 'bore', 'slot', 'circular']);
const trimFor = op => state.settings.trimAir !== false && TRIMMABLE.has(op.type);
const needsStock = op => trimFor(op) || !!op.params?.restOnly;

// Clamps / keep-out zones as boxes in part coordinates (positions are entered from the stock's front-left corner).
function fixtureBoxes() {
  const sb = stockBox(); if (!sb) return [];
  return (state.fixtures || []).filter(f => f.enabled !== false).map(f => ({
    xmin: sb.xmin + +f.x, ymin: sb.ymin + +f.y, xmax: sb.xmin + +f.x + +f.w, ymax: sb.ymin + +f.y + +f.l,
    ztop: f.kind === 'keep-out' ? sb.zmax + 0.5 : sb.zmax + +f.h, zbot: f.kind === 'keep-out' ? sb.zmin : sb.zmax, kind: f.kind, name: f.name,
  }));
}
function genRequest(op, tool) {
  return {
    op: { type: op.type, params: op.params }, tool, stock: stockBox(), fixtures: fixtureBoxes(),
    machine: { ...state.machine.limits, rigidity: state.machine.rigidity, safeMode: state.settings.safeMode, fixtureClearance: state.settings.fixtureClearance },
  };
}
function dynamics() {
  const m = state.machine;
  return { accel: m.accel, junction: m.junction, factor: m.timeFactor || 1 };
}
function applyToolless(op) {
  op.moves = new Float32Array(0); op.warnings = []; op.error = null;
  op.stats = { moves: 0, seconds: 0, cutLength: 0, bounds: null, ms: 0 };
  op.status = 'ok';
}
function applyResult(op, r, fw) {
  op.moves = r.moves;
  op.cycle = r.cycle || null; op.stickoutNeeded = r.stickoutNeeded || 0;
  // chip thinning: once the real radial engagement is known, refresh automatic feeds for roughing
  const so = Number(r.resolved?.stepover), tl = toolById(op.toolId);
  if (op.feedsAuto && so > 0 && tl && ROUGH_TYPES.has(op.type)) {
    try {
      const nf = feedsFor(op.type, tl, so);
      const { feeds } = clampFeeds({ ...op.feeds, ...nf, coolant: op.feeds?.coolant ?? nf.coolant }, state.machine.limits);
      op.feeds = feeds;
    } catch (e) { console.warn('feed refresh failed', e); }
  }
  const current = state.ops.includes(op); // the user may have switched project meanwhile
  const est = estimateTime(r.moves, op.feeds, state.machine.limits.rapid, dynamics());
  op.stats = { moves: r.moves.length / 4, ...est, resolved: r.resolved, ms: r.ms, bounds: moveBounds(r.moves), trim: r.trim, travelSaved: r.travelSaved };
  op.warnings = [...fw, ...(r.warnings || [])];
  if (r.trim?.runs) op.warnings.push(`Skipped ${r.trim.runs} air-cut section(s) — saves about ${fmtTime(r.trim.saved / Math.max(1, op.feeds.feed) * 60)}`);
  if (!r.moves.length) op.warnings.push('No toolpath was produced — check heights, tool size and geometry');
  op.status = 'ok';
  if (current) viewer.setToolpath(op.id, r.moves, { visible: op.visible !== false, selected: state.selected === op.id });
}
const ROUGH_TYPES = new Set(['adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'slot']);
// Replays the operations before `op` into the remaining-stock map on worker 0.
async function prepareStock(op) {
  await ensureModel(0);
  await workOn(0, 'stockReset', { stock: stockBox() });
  for (const p of state.ops) {
    if (p === op) break;
    if (p.status === 'ok' && p.moves?.length && p.visible !== false) await workOn(0, 'stockApply', { moves: p.moves, tool: toolById(p.toolId), trim: false });
  }
}
async function finishWithStock(op, tool, req, raw) {
  let r = raw;
  if (op.params?.restOnly) r = await workOn(0, 'generate', { ...req, useRemain: true });
  const t = await workOn(0, 'stockApply', { moves: r.moves, tool, trim: trimFor(op) });
  if (trimFor(op)) r = { ...r, moves: t.moves, trim: { saved: t.saved, runs: t.removedRuns } };
  return r;
}

async function doGenerate(op, { noFix = false } = {}) {
  if (!state.ops.includes(op)) return;
  if (toolless(op)) { applyToolless(op); renderTree(); if (state.selected === op.id) renderProps(); updateTotals(); persistSoon(); return; }
  const tool = toolById(op.toolId);
  if (!tool) { op.status = 'error'; op.error = 'Tool not found in library'; renderTree(); return; }
  op.status = 'running'; renderTree(); if (state.selected === op.id) renderProps();
  status(`Generating ${op.name}…`);
  try {
    const { feeds, warn: fw } = clampFeeds(op.feeds, state.machine.limits);
    op.feeds = feeds;
    const req = genRequest(op, tool);
    let r = null;
    if (!op.params?.restOnly) { const wi = pickWorker(); await ensureModel(wi); r = await workOn(wi, 'generate', req); }
    if (needsStock(op)) { await prepareStock(op); r = await finishWithStock(op, tool, req, r); }
    applyResult(op, r, fw);
    status(`${op.name}: ${op.stats.moves.toLocaleString()} moves, ${fmtTime(op.stats.seconds)}`);
  } catch (e) {
    if (e.cancelled) { op.status = 'pending'; renderTree(); return; }
    op.status = 'error'; op.error = e.message; console.error(e);
    status(`${op.name} failed`);
  }
  renderTree(); if (state.selected === op.id) renderProps();
  updateTotals(); persistSoon();
  if (!noFix && failed(op)) scheduleFix([op]);
}

// Generate every operation with a progress bar. Independent work runs in parallel on all
// workers; then one pass in order trims air cuts / rest-machines against the remaining stock.
async function generateAll(panel) {
  if (!state.part) return toast('Import a part first', 'warn');
  if (!state.ops.length) return toast('No operations yet — add some or use AI Plan', 'warn');
  stopSim();
  const own = !panel;
  panel = panel || new TaskPanel('Generating toolpaths', { cancel: true });
  const ops = state.ops.slice();
  const t0 = performance.now();
  panel.phase(`Calculating toolpaths on ${pool.length} worker${pool.length > 1 ? 's' : ''}`, { from: panel.pos, to: own ? 0.75 : 0.85, expectedMs: ops.length * 1200 });
  const raw = new Map(), errs = new Map(), fws = new Map();
  for (const op of ops) { if (toolless(op)) { applyToolless(op); continue; } op.status = 'running'; const { feeds, warn } = clampFeeds(op.feeds, state.machine.limits); op.feeds = feeds; fws.set(op, warn); }
  renderTree();
  let done = 0;
  const queue = ops.filter(o => !toolless(o) && !o.params?.restOnly && toolById(o.toolId));
  const runOne = async () => {
    while (queue.length && !panel.cancelled) {
      const op = queue.shift();
      const wi = pickWorker();
      try { await ensureModel(wi); raw.set(op, await workOn(wi, 'generate', genRequest(op, toolById(op.toolId)))); }
      catch (e) { if (!e.cancelled) errs.set(op, e); }
      done++;
      panel.setFraction(done / ops.length, ((performance.now() - t0) / done) * (ops.length - done) / pool.length);
      panel.status(`${errs.has(op) ? '✗' : '✓'} calculated ${op.name}`, errs.has(op) ? 'bad' : '');
    }
  };
  await Promise.all(pool.map(() => runOne()));
  if (!panel.cancelled) {
    const anyStock = ops.some(needsStock);
    panel.phase(anyStock ? 'Trimming air cuts & tracking leftover stock' : 'Finishing up', { from: panel.pos, to: own ? 0.9 : 0.92, expectedMs: ops.length * 400 });
    if (anyStock) { await ensureModel(0); await workOn(0, 'stockReset', { stock: stockBox() }); }
    for (const [i, op] of ops.entries()) {
      if (panel.cancelled) break;
      if (toolless(op)) { panel.setFraction((i + 1) / ops.length); continue; }
      const tool = toolById(op.toolId);
      try {
        if (!tool) throw new Error('Tool not found in library');
        if (errs.has(op)) throw errs.get(op);
        let r = raw.get(op);
        if (anyStock) r = await finishWithStock(op, tool, genRequest(op, tool), r);
        applyResult(op, r, fws.get(op) || []);
        panel.status(`✓ ${op.name} — ${fmtTime(op.stats.seconds)}${op.stats.trim?.runs ? ` (skipped ${op.stats.trim.runs} air cuts)` : ''}`, 'ok');
      } catch (e) {
        if (e.cancelled) { op.status = 'pending'; continue; }
        op.status = 'error'; op.error = e.message; panel.status(`✗ ${op.name} failed`, 'bad');
      }
      panel.setFraction((i + 1) / ops.length);
      renderTree();
    }
  }
  for (const op of ops) if (op.status === 'running') op.status = 'pending';
  renderTree(); if (opById(state.selected)) renderProps(); updateTotals(); persistSoon();
  if (!panel.cancelled) {
    const bad = state.ops.filter(failed);
    if (bad.length && state.autoFix !== false && state.settings.autoFix !== false) await runFixQueue(bad, panel);
  }
  const total = totalTime();
  if (own) {
    if (panel.cancelled) { panel.close(); toast('Stopped — some toolpaths were not generated', 'warn'); }
    else panel.finish(`All toolpaths ready · total cycle time ${fmtTime(total.seconds)}`, [['Simulate all', () => startSim(), true]]);
  }
  return total;
}

function totalTime() {
  const done = state.ops.filter(o => o.status === 'ok' && o.stats && !toolless(o));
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
  const pid = projects.active; // stop if the user switches to another project meanwhile
  const own = !panel;
  panel = panel || new TaskPanel('Datum CAM is fixing a failed toolpath', { cancel: true });
  while (fixQueue.size && !panel.cancelled && projects.active === pid) {
    const op = fixQueue.values().next().value; fixQueue.delete(op);
    if (!state.ops.includes(op) || !failed(op)) continue;
    while ((op._fixTries || 0) < 2 && failed(op) && !panel.cancelled && state.ops.includes(op) && projects.active === pid) {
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
        if (projects.active !== pid) { panel.status('Stopped — you switched project', 'bad'); break; }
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
  if (projects.active !== pid) fixQueue.clear();
  if (own) {
    const still = state.ops.filter(failed);
    if (panel.cancelled) panel.close();
    else panel.finish(still.length ? `${still.length} operation(s) still need attention` : 'Fixed · total cycle time ' + fmtTime(totalTime().seconds));
  }
}

function updateTotals() {
  const done = state.ops.filter(o => o.status === 'ok' && o.stats && !toolless(o));
  const total = done.reduce((a, o) => a + o.stats.seconds, 0);
  $('#cycleTime').innerHTML = done.length ? `<b class="ct">Total cycle time ${fmtTime(total)}</b> · ${done.length}/${state.ops.filter(o => !toolless(o)).length} ops · ${totalTime().toolChanges} tool change(s)` : '';
  // envelope check
  const el = $('#envCheck');
  const gc = clearanceIssue(), gcHtml = gc ? `<span class="bad-txt">✗ Part is too tall to fit under the gantry by ${gc.overBy.toFixed(1)} mm</span>` : '';
  if (!done.length) { el.innerHTML = gcHtml; return; }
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
  if (gcHtml) el.innerHTML += '<br>' + gcHtml;
}
// Highest point of stock/clamps in machine coords vs. the bottom of the gantry beam (simple model only).
function clearanceIssue() {
  const spec = state.machine.simpleModel, sb = stockBox();
  if (!spec || !sb) return null;
  let top = sb.zmax;
  for (const f of fixtureBoxes()) top = Math.max(top, f.ztop);
  return gantryClearanceIssue(spec, top - machineOffset().z);
}

// ------------------------------------------------------------------ simulation
let sim = null;
function startSim(only) {
  const usable = o => o.status === 'ok' && o.moves?.length && o.visible !== false;
  const list = (only || state.ops).filter(usable);
  if (!list.length) return toast('Generate toolpaths first', 'warn');
  stopSim(); if (movePartOn) setMovePart(false);
  const sb = stockBox();
  const entries = list.map(o => ({ op: o, tool: toolById(o.toolId), moves: o.moves, feeds: o.feeds, seconds: o.stats?.seconds }));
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
  // part height under each simulation cell, as the minimum within ~0.4 mm: small sideways
  // differences at vertical walls (mesh facets, grid steps) are not reported as gouges
  const raw = new Float32Array(ss.nx * ss.ny);
  for (let j = 0; j < ss.ny; j++) for (let i = 0; i < ss.nx; i++) { const v = sample(Hp, sb.xmin + i * ss.rx, sb.ymin + j * ss.ry); raw[j * ss.nx + i] = v <= NEG ? -Infinity : v; }
  const rad = Math.max(2, Math.ceil(0.4 / Math.min(ss.rx, ss.ry)));
  const tmp = new Float32Array(raw.length), partZ = new Float32Array(raw.length);
  for (let j = 0; j < ss.ny; j++) for (let i = 0; i < ss.nx; i++) { let m = Infinity; for (let d = -rad; d <= rad; d++) { const ii = i + d; if (ii >= 0 && ii < ss.nx) m = Math.min(m, raw[j * ss.nx + ii]); } tmp[j * ss.nx + i] = m; }
  for (let j = 0; j < ss.ny; j++) for (let i = 0; i < ss.nx; i++) { let m = Infinity; for (let d = -rad; d <= rad; d++) { const jj = j + d; if (jj >= 0 && jj < ss.ny) m = Math.min(m, tmp[jj * ss.nx + i]); } partZ[j * ss.nx + i] = m; }
  setCompareUi(false);
  sim = { tl, ss, t: 0, idx: 0, playing: true, ei: -1, partZ, partRaw: raw, partRes: Hp.res, gouge: 0, fx: fixtureBoxes(), clamps: [], holder: [], shank: [], seen: new Set() };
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
// Tool tip in setup coords -> tool + (if there is a simple machine model) the moving machine axes.
function simMove(p) {
  viewer.moveTool(p[0], p[1], p[2]);
  if (useSimpleModel()) { const o = machineOffset(); viewer.poseMachine(p[0] - o.x, p[1] - o.y, p[2] - o.z); }
}
function advanceSim(t) {
  const { tl, ss } = sim;
  if (t < sim.tDone) { ss.reset(); sim.idx = 0; sim.ei = -1; }
  const end = tl.indexAt(t);
  let budget = 400000;
  while (sim.idx <= end && sim.idx < tl.segs.length && budget-- > 0) {
    const s = tl.segs[sim.idx];
    if (s.ei !== sim.ei) { sim.ei = s.ei; ss.cur = s.ei; ss.setTool(tl.entries[s.ei].tool); viewer.setTool(tl.entries[s.ei].tool); }
    if (s.dwell) { sim.idx++; continue; }
    if (sim.idx === end && t < s.t1) {
      const f = (t - s.t0) / Math.max(1e-9, s.t1 - s.t0);
      const p = [s.a[0] + (s.b[0] - s.a[0]) * f, s.a[1] + (s.b[1] - s.a[1]) * f, s.a[2] + (s.b[2] - s.a[2]) * f];
      if (s.cut) ss.segment(s.a, p);
      simMove(p);
      break;
    }
    if (s.cut) { ss.segment(s.a, s.b); simChecks(s, tl.entries[s.ei]); }
    simMove(s.b);
    sim.idx++;
  }
  sim.tDone = t;
  ss.sync(simPartZ);
  $('#simSlider').value = Math.round(1000 * t / Math.max(1e-9, tl.total));
  $('#simTime').textContent = `${fmtTime(t)} / ${fmtTime(tl.total)}`;
  const e = tl.entries[sim.ei];
  if (e) status(`Simulating: ${e.op.name} · T${e.tool.number}`);
}
// Collision checks while simulating: clamps / keep-out zones, and the holder / shank against the live stock and clamps.
function simChecks(s, e) {
  const tool = e.tool; if (!tool) return;
  const R = tool.diameter / 2, [x, y, z] = s.b;
  for (const f of sim.fx) {
    if (x > f.xmin - R && x < f.xmax + R && y > f.ymin - R && y < f.ymax + R && z < f.ztop) {
      const key = `c${e.op.id}${f.name}`;
      if (!sim.seen.has(key)) { sim.seen.add(key); sim.clamps.push({ opId: e.op.id, name: f.name, t: s.t1, x, y, z }); }
    }
  }
  const g = holderGeom(tool);
  const topFlutes = z + g.stickout - 0.5; // the holder's face
  const ring = (r, f) => {
    let m = f(x, y);
    for (let k = 0; k < 8; k++) m = Math.max(m, f(x + r * Math.cos(k * Math.PI / 4), y + r * Math.sin(k * Math.PI / 4)));
    return m;
  };
  const hAt = (px, py) => { const v = sim.ss.heightAt(px, py); return Number.isFinite(v) ? v : -Infinity; };
  let hit = null;
  const stockMax = ring(g.holderD / 2, hAt);
  if (stockMax > topFlutes) hit = { what: 'holder', max: stockMax };
  if (!hit) for (const f of sim.fx) {
    const r = g.holderD / 2;
    if (x > f.xmin - r && x < f.xmax + r && y > f.ymin - r && y < f.ymax + r && f.ztop > topFlutes && f.zbot < z + g.stickout + g.holderL) { hit = { what: 'holder', max: f.ztop, clamp: f.name }; break; }
  }
  if (hit) {
    const key = `h${e.op.id}`;
    if (!sim.seen.has(key)) { sim.seen.add(key); sim.holder.push({ opId: e.op.id, t: s.t1, x, y, needed: Math.ceil(hit.max - z + 2), clamp: hit.clamp, tool }); }
    return;
  }
  // shank band (above the flutes, below the holder): only matters when the shank is fatter than the cutter
  if (g.shankD > tool.diameter + 0.01 && g.shankLength > 0.5) {
    const m = ring(g.shankD / 2, hAt);
    if (m > z + g.fluteLength + 0.5 && m - z > g.fluteLength + 0.5) {
      const key = `s${e.op.id}`;
      if (!sim.seen.has(key)) { sim.seen.add(key); sim.shank.push({ opId: e.op.id, t: s.t1, depth: m - z, flute: g.fluteLength }); }
    }
  }
}
const INTENDED_CUT = new Set(['chamfer2d', 'engrave', 'vcarve', 'trace', 'slot', 'project', 'thread', 'drill', 'spot', 'bore', 'circular']);
const intendedCell = k => { const ei = sim.ss.owner[k]; return ei >= 0 && INTENDED_CUT.has(sim.tl.entries[ei]?.op.type); };
function finishSimReport() {
  const { ss, partZ, tl } = sim;
  const gouges = new Map();
  for (let k = 0; k < ss.h.length; k++) {
    const d = partZ[k] - ss.h[k];
    if (d <= 0.08) continue;
    const ei = ss.owner[k]; if (ei < 0) continue;
    const op = tl.entries[ei].op;
    if (INTENDED_CUT.has(op.type)) continue; // chamfers, engraving, V-carving, threads cut into the part on purpose
    const g = gouges.get(op.id) || { cells: 0, depth: 0, x: 0, y: 0, t: tl.segs.find(sg => sg.ei === ei)?.t0 ?? 0 };
    g.cells++;
    if (d > g.depth) { g.depth = d; g.x = ss.stock.xmin + (k % ss.nx) * ss.rx; g.y = ss.stock.ymin + Math.floor(k / ss.nx) * ss.ry; }
    gouges.set(op.id, g);
  }
  // ignore single-cell specks (grid noise along sharp edges)
  for (const [id, g] of gouges) if (g.cells < 3 && g.depth < 0.3) gouges.delete(id);
  // material still standing above the finished part (walls / floors), shown amber on the stock
  // true part heights here (partZ is shrunk 0.4 mm for gouge tolerance and would read wall tops as leftover)
  const left = leftoverReport({ h: ss.h, partZ: sim.partRaw, nx: ss.nx, ny: ss.ny, res: ss.res, edge: Math.max(ss.rx, sim.partRes || 0), intended: intendedCell });
  sim.leftover = left;
  const bad = left.walls.maxMm > 0.05 || left.floors.maxMm > 0.05;
  ss.leftMask = left.mask;
  if (bad || gouges.size) setCompareUi(true);
  showSimReport({ gouges, clamps: sim.clamps, holder: sim.holder, shank: sim.shank, leftover: left });
}
const simPartZ = k => intendedCell(k) ? -Infinity : sim.partZ[k];
function stopSim() {
  if (!sim) return;
  cancelAnimationFrame(sim.raf);
  viewer.setSimMesh(null); viewer.hideTool(); viewer.parkMachine();
  sim = null;
  $('#simbar').classList.remove('on');
  if (state._viewBefore) { Object.assign(state.view, state._viewBefore); state._viewBefore = null; refreshScene(); }
}
$('#simPlay').onclick = () => { if (!sim) return startSim(); sim.playing = !sim.playing; if (sim.playing && sim.t >= sim.tl.total) sim.t = 0; $('#simPlay').innerHTML = icon(sim.playing ? 'pause' : 'simulate'); };
$('#simSlider').oninput = e => { if (!sim) return; sim.playing = false; $('#simPlay').innerHTML = icon('simulate'); sim.t = sim.tl.total * e.target.value / 1000; advanceSim(sim.t); };
$('#simClose').onclick = stopSim;
$('#simResume').onclick = () => { if (sim) { sim.playing = false; $('#simPlay').innerHTML = icon('simulate'); resumeFromSim(); } };
$('#simStock').onchange = e => { if (sim) viewer.setSimMesh(e.target.checked ? sim.ss.group : null); };
$('#simPaths').onchange = e => { state.view.paths = e.target.checked; viewer.setAllToolpathsVisible(e.target.checked); };
{ // "Compare" checkbox: colour the stock by how far it is from the finished part, with a legend
  const lab = document.createElement('label'); lab.className = 'chk'; lab.title = 'Colour the stock by how much material is left (or over-cut) compared to the part';
  lab.innerHTML = '<input type="checkbox" id="simCmp" /> Compare';
  $('#simPaths').closest('label').after(lab);
  const lg = document.createElement('div'); lg.id = 'cmpLegend'; lg.className = 'cmp-legend hidden';
  lg.innerHTML = '<b>Stock vs part</b>' + COMPARE_LEGEND.map(l => `<span><i style="background:${l.color}"></i>${esc(l.label)}</span>`).join('');
  $('#simbar').appendChild(lg);
  $('#simCmp').onchange = e => setCompareUi(e.target.checked);
}
function setCompareUi(on) {
  const cb = $('#simCmp'); if (cb) cb.checked = on;
  $('#cmpLegend')?.classList.toggle('hidden', !on);
  if (sim) { sim.ss.setCompare(on, sim.leftover?.excess); sim.ss.sync(simPartZ); }
}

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
// Any picture -> JPEG/PNG data URL, long side <= 1600 px.
async function imageToDataUrl(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('unsupported image')); i.src = url; });
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.9);
  } finally { URL.revokeObjectURL(url); }
}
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
const useSimpleModel = () => !!state.machine.simpleModel && (state.machine.modelSource === 'simple' || !state.machine.modelName);
// Shows either the simple moving machine or the loaded 3D model file (static).
function showMachineObject(outer) {
  if (useSimpleModel()) viewer.setMachineRig(buildMachine(THREE, state.machine.simpleModel));
  else viewer.setMachine(outer);
}
function buildMachineObject() {
  if (!machineRaw) { showMachineObject(null); machineStats = null; return; }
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
  showMachineObject(outer);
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
  const sm = m.simpleModel;
  const simpleDef = sm ? { x: sm.travel.x, y: sm.travel.y, z: sm.travel.z, c: sm.clearance }
    : { x: +(m.envelope.max[0] - m.envelope.min[0]).toFixed(1), y: +(m.envelope.max[1] - m.envelope.min[1]).toFixed(1), z: +(m.envelope.max[2] - m.envelope.min[2]).toFixed(1), c: 150 };
  const dlg = modal({
    title: 'Machine setup', iconName: 'machine',
    body: `<div class="cols"><div>
      <div class="ai-card"><b>${icon('ai', 15)} Tell Datum CAM what your machine is</b>
        <textarea id="mDesc" rows="3" style="width:100%;margin:8px 0" placeholder="e.g. my machine is a PrintNC with 330x330mm and 150mm Z and I use grblHAL">${esc(m.description || '')}</textarea>
        <button class="primary" id="mDescribe">${icon('spark', 15)}Set up my machine</button>
        <p style="margin-top:8px">${aiName()} fills in the travel, controller and safe cutting limits. You can change anything on the right.</p></div>
      ${ai ? `<div class="ai-card"><p><b>${esc(ai.name || m.name)}</b> · ${esc(ai.machineType || '')} · confidence ${Math.round((ai.confidence || 0) * 100)}%</p>${ai.travel ? `<p>Travel ${ai.travel.x} × ${ai.travel.y} × ${ai.travel.z} mm</p>` : ''}${ai.toolChange ? `<p><b>Tool changes:</b> ${esc(ai.toolChange)}</p>` : ''}<p>${esc(ai.notes || '')}</p>
        ${ai.scaleLooksWrong ? `<p class="warn-txt">The AI thinks the model scale is wrong — try units: ${esc(ai.suggestedUnits)}</p>` : ''}${ai.upAxisLooksWrong ? '<p class="warn-txt">The AI thinks the up-axis is wrong — try switching Y/Z.</p>' : ''}</div>` : ''}
      <h5>SIMPLE MODEL FROM A PICTURE</h5>
      <div class="ai-card" id="mSimple">
        <div class="drop-zone" id="mPicDrop">${icon('upload', 22)}<div style="margin-top:4px"><b>Drop, paste (Ctrl+V) or click to add a picture of your machine</b></div><small>A screenshot of your CAD is fine · optional</small></div>
        <div id="mPicPrev" style="display:none;align-items:center;gap:8px;margin-top:8px"><img id="mPicImg" style="max-height:90px;max-width:160px;border-radius:6px" /><button id="mPicRemove">${icon('trash', 15)}Remove picture</button></div>
        <div class="fields" style="margin-top:10px">${fieldsHtml([['sm.x', 'X travel', 'mm', simpleDef.x], ['sm.y', 'Y travel', 'mm', simpleDef.y], ['sm.z', 'Z travel', 'mm', simpleDef.z], ['sm.c', 'Bed to bottom of gantry', 'mm', simpleDef.c]])}</div>
        <button class="primary" id="mBuildSimple" style="margin-top:8px">${icon('spark', 15)}Build model</button>
        ${m.simpleModel ? `<p class="ok-txt" style="margin-top:6px">A simple ${esc(m.simpleModel.type)} model is set up.${m.simpleModel.notes ? ' ' + esc(m.simpleModel.notes) : ''}</p>` : '<p style="margin-top:6px">Without a picture a default blocky machine is built from your numbers. The model moves with the tool in the simulation and warns if the part is too tall to fit under the gantry.</p>'}
        ${m.simpleModel && m.modelName ? `<div class="fields" style="margin-top:6px"><label>Show</label><select id="mSource"><option value="simple" ${m.modelSource !== 'file' ? 'selected' : ''}>Simple model</option><option value="file" ${m.modelSource === 'file' ? 'selected' : ''}>Loaded 3D model</option></select></div>` : ''}
      </div>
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
      <div class="fields">${fieldsHtml([['env.min.0', 'Min X', 'mm', m.envelope.min[0]], ['env.max.0', 'Max X', 'mm', m.envelope.max[0]], ['env.min.1', 'Min Y', 'mm', m.envelope.min[1]], ['env.max.1', 'Max Y', 'mm', m.envelope.max[1]], ['env.min.2', 'Min Z (lowest tool tip)', 'mm', m.envelope.min[2]], ['env.max.2', 'Max Z', 'mm', m.envelope.max[2]], ['tableZ', 'Table / spoilboard Z', 'mm', m.tableZ]])}</div><p class="muted-p" style="margin:6px 0 0">Move the part on the bed in Setup → Position on machine.</p>
      <h5>CUTTING LIMITS — TOOLPATHS NEVER EXCEED THESE</h5>
      <div class="fields">${fieldsHtml([['maxFeedXY', 'Max feed XY', 'mm/min', l.maxFeedXY], ['maxFeedZ', 'Max feed Z', 'mm/min', l.maxFeedZ], ['rapid', 'Rapid rate', 'mm/min', l.rapid], ['minRPM', 'Min spindle', 'rpm', l.minRPM], ['maxRPM', 'Max spindle', 'rpm', l.maxRPM], ['maxDOC', 'Max depth of cut', 'mm', l.maxDOC], ['maxDOCxD', 'Max depth of cut', '×D', l.maxDOCxD], ['maxWOC', 'Max width of cut', 'mm', l.maxWOC], ['maxSlotDepth', 'Max full-width slot depth', 'mm', l.maxSlotDepth], ['maxSlotDepthxD', 'Max slot depth', '×D', l.maxSlotDepthxD], ['maxToolDiameter', 'Max tool diameter', 'mm', l.maxToolDiameter]])}
        <label>Controller</label><select data-k="controller">${Object.entries(POSTS).map(([k, p]) => `<option value="${k}" ${k === l.controller ? 'selected' : ''}>${p.name}</option>`).join('')}</select></div>
    </div></div>`,
    foot: `<button id="mFit">${icon('fit', 15)}View machine</button><button id="mFromMachine" title="Read the limits and travel straight from your controller through ncSender">${icon('machine', 15)}Get settings from machine</button><span style="flex:1"></span><button id="mCancel">Cancel</button><button class="primary" id="mSave">Save machine</button>`,
  });
  const drop = dlg.querySelector('#mDrop');
  const pickFile = async f => { readForm(); await loadMachineFile(f, { keepSettings: !!m.ai || !!m.simpleModel }); if (m.simpleModel) m.modelSource = 'file'; buildMachineObject(); refreshScene(); persist(); closeModal(); openMachineDialog(); viewer.fitMachine(); };
  drop.onclick = () => { const fi = $('#fileInput'); fi.accept = ACCEPT; fi.value = ''; fi.onchange = () => fi.files[0] && pickFile(fi.files[0]); fi.click(); };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) pickFile(e.dataTransfer.files[0]); };
  dlg.querySelector('#mUnits').onchange = e => { m.units = e.target.value; buildMachineObject(); refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mUp').onchange = e => { m.upAxis = e.target.value; buildMachineObject(); refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mFit').onclick = () => { state.view.machine = true; refreshScene(); viewer.fitMachine(); };
  dlg.querySelector('#mCancel').onclick = closeModal;
  dlg.querySelector('#mFromMachine').onclick = () => { readForm(); ncGetMachineSettings(() => openMachineDialog()); };
  const rm = dlg.querySelector('#mRemove');
  if (rm) rm.onclick = async () => { readForm(); machineRaw = null; m.modelName = null; buildMachineObject(); await store.del('machineFile'); refreshScene(); closeModal(); openMachineDialog(); };
  // ---- simple model from a picture
  let pic = null;
  const picDrop = dlg.querySelector('#mPicDrop'), picPrev = dlg.querySelector('#mPicPrev');
  const setPic = async f => {
    if (!f || !(f.type || '').startsWith('image/')) return toast('That is not a picture file', 'warn');
    try {
      pic = await imageToDataUrl(f);
      dlg.querySelector('#mPicImg').src = pic; picPrev.style.display = 'flex'; picDrop.style.display = 'none';
    } catch (e) { toast('Could not read that picture: ' + e.message, 'err'); }
  };
  picDrop.onclick = () => { const fi = $('#fileInput'); fi.accept = 'image/*'; fi.value = ''; fi.onchange = () => { setPic(fi.files[0]); fi.accept = ACCEPT; }; fi.click(); };
  picDrop.ondragover = e => { e.preventDefault(); picDrop.classList.add('over'); };
  picDrop.ondragleave = () => picDrop.classList.remove('over');
  picDrop.ondrop = e => { e.preventDefault(); picDrop.classList.remove('over'); setPic(e.dataTransfer.files[0]); };
  dlg.querySelector('#mPicRemove').onclick = () => { pic = null; picPrev.style.display = 'none'; picDrop.style.display = ''; };
  const onPaste = e => {
    if (!dlg.isConnected || !dlg.querySelector('#mPicDrop')) return document.removeEventListener('paste', onPaste);
    const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/'));
    if (f) { e.preventDefault(); setPic(f); }
  };
  document.addEventListener('paste', onPaste);
  const src = dlg.querySelector('#mSource');
  if (src) src.onchange = () => { m.modelSource = src.value; buildMachineObject(); refreshScene(); persist(); };
  dlg.querySelector('#mBuildSimple').onclick = async () => {
    const val = k => Number(dlg.querySelector(`[data-k="sm.${k}"]`).value);
    const travel = { x: val('x'), y: val('y'), z: val('z') }, clearance = val('c');
    if (![travel.x, travel.y, travel.z, clearance].every(v => Number.isFinite(v) && v > 0)) return toast('Fill in X, Y, Z travel and the bed-to-gantry clearance (mm)', 'warn');
    readForm();
    const finish = (spec, msg, kind) => {
      const env = envelopeOf(spec);
      m.simpleModel = spec; m.modelSource = 'simple';
      m.envelope = { min: [...env.min], max: [...env.max] }; m.tableZ = env.tableZ;
      buildMachineObject(); persist(); refreshScene(); renderTree(); renderProps();
      for (const op of state.ops) if (op.moves) op.status = 'pending';
      state.view.machine = true; refreshScene(); viewer.fitMachine();
      toast(msg, kind);
    };
    if (!pic) { closeModal(); finish(specFromNumbers({ travel, clearance }), 'Simple machine model built from your numbers', 'ok'); openMachineDialog(); return; }
    closeModal();
    const panel = new TaskPanel('Datum CAM is reading your machine picture');
    try {
      const r = await runAI(panel, { kind: 'machinePhoto', images: [{ name: 'machine', data: pic }], label: `${aiName()} is looking at your machine`, prompt: machinePhotoPrompt({ travel, clearance, notes: m.description }) });
      const j = r.json;
      panel.close();
      if (j && typeof j === 'object' && (j.bed || j.beam || j.spindle || j.frame)) finish(normalizeSpec(j, { travel, clearance }), 'Simple machine model built from your picture', 'ok');
      else finish(specFromNumbers({ travel, clearance }), 'The AI did not return usable proportions — a default shape was used', 'warn');
    } catch (e) {
      panel.close();
      if (e.cancelled) { openMachineDialog(); return; }
      finish(specFromNumbers({ travel, clearance }), 'The AI could not read the picture (' + e.message + ') — a default shape was used', 'warn');
    }
    openMachineDialog();
  };
  const readForm = () => {
    m.description = dlg.querySelector('#mDesc').value;
    dlg.querySelectorAll('[data-k]').forEach(el => {
      const k = el.dataset.k, v = el.value;
      if (k.startsWith('sm.')) return;
      if (k === 'name') m.name = v;
      else if (k === 'controller') { l.controller = v; state.post.post = v; }
      else if (k.startsWith('env.')) { const [, mm, a] = k.split('.'); m.envelope[mm][+a] = Number(v); }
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
        if (!machineRaw) m.tableZ = 0;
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
// Tool table cells for the holder columns: empty = default, shown as a placeholder.
const toolCell = (t, k) => k === 'holderD' ? (t.holder?.diameter ?? '') : k === 'holderL' ? (t.holder?.length ?? '') : (t[k] ?? '');
const toolPlaceholder = (t, k) => { const g = holderGeom(t); return k === 'stickout' ? String(g.stickout) : k === 'holderD' ? String(DEFAULT_HOLDER.diameter) : k === 'holderL' ? String(DEFAULT_HOLDER.length) : ''; };
function openToolDialog() {
  const cols = [['number', 'T#', 50], ['name', 'Name', 170], ['type', 'Type', 120], ['diameter', 'Ø mm', 70], ['flutes', 'Flutes', 55], ['fluteLength', 'Flute len', 70], ['cornerRadius', 'Corner R', 70], ['angle', 'Angle°', 60], ['shankDiameter', 'Shank Ø', 65], ['pitch', 'Pitch', 55], ['stickout', 'Stickout', 65], ['holderD', 'Holder Ø', 65], ['holderL', 'Holder len', 70], ['material', 'Material', 85]];
  const draw = () => {
    const dlg = modal({
      title: 'Tool library', iconName: 'tools',
      body: `<table class="grid"><tr>${cols.map(c => `<th style="width:${c[2]}px">${c[1]}</th>`).join('')}<th></th></tr>
        ${state.tools.map((t, i) => `<tr>${cols.map(([k]) => `<td>${k === 'type' ? `<select data-i="${i}" data-k="${k}">${Object.entries(TOOL_TYPES).map(([v, n]) => `<option value="${v}" ${v === t.type ? 'selected' : ''}>${n}</option>`).join('')}</select>` : `<input data-i="${i}" data-k="${k}" value="${esc(toolCell(t, k))}" placeholder="${esc(toolPlaceholder(t, k))}" />`}</td>`).join('')}<td><button class="ghost" data-del="${i}">${icon('trash', 15)}</button></td></tr>`).join('')}
      </table>`,
      foot: `<button id="tAdd">${icon('plus', 15)}Add tool</button><button id="tReset">Reset to defaults</button><span style="flex:1"></span><button class="primary" id="tDone">Done</button>`,
    });
    dlg.querySelectorAll('[data-k]').forEach(el => el.onchange = () => {
      const t = state.tools[+el.dataset.i], k = el.dataset.k;
      if (k === 'holderD' || k === 'holderL') { const v = el.value.trim() === '' ? null : num(el.value); t.holder = { ...(t.holder || {}), [k === 'holderD' ? 'diameter' : 'length']: v }; if (t.holder.diameter == null && t.holder.length == null) delete t.holder; persistSoon(); return; }
      if (k === 'stickout' && el.value.trim() === '') { delete t.stickout; persistSoon(); return; }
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
const DEFAULT_MS = { plan: 120000, machine: 50000, machinePhoto: 60000, describe: 35000, chat: 35000, fix: 45000 };
const EXPECTED_CHARS = { plan: 7000, machine: 1600, machinePhoto: 900, describe: 1600, chat: 900, fix: 700 };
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
const aiName = () => AI_NAMES[state.provider] || 'Claude';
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
    if (state.provider === 'codex') refreshUsage();  // Claude's meter refreshes on its own timer; Gemini has none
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
        <label>Deburr / chamfer edges</label><label class="chk"><input type="checkbox" id="aDeburr" ${state.settings.deburr ? 'checked' : ''} /> Add chamfer passes on edges</label>
        <label class="wide">Anything the AI should know</label><textarea id="aNotes" class="wide" rows="3" placeholder="e.g. held in a vise, no tabs needed, cosmetic top surface"></textarea>
      </div>
      <div class="ai-card"><p>${icon('ai', 15)} ${aiName()} looks at your part, its holes/pockets/flat areas, your tools and your machine's limits, then picks the operations. Datum CAM computes the exact toolpaths, keeps every cut inside your machine's limits, and lets the AI fix anything that fails.</p></div>`,
    foot: `<button id="aCancel">Cancel</button><button class="primary" id="aRun">${icon('spark', 15)}Generate AI toolpaths</button>`,
  });
  dlg.querySelector('#aCancel').onclick = closeModal;
  dlg.querySelector('#aRun').onclick = () => {
    state.material = dlg.querySelector('#aMat').value;
    const opts = { quality: dlg.querySelector('#aQ').value, notes: dlg.querySelector('#aNotes').value, mode: dlg.querySelector('#aRep').value, deburr: dlg.querySelector('#aDeburr').checked };
    state.settings.deburr = opts.deburr; persistSoon();
    closeModal();
    runPlan(opts);
  };
}

async function runPlan({ quality, notes, mode, deburr = !!state.settings.deburr }) {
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
      prompt: planPrompt({ summary, material: state.material, setup: state.setups.length > 1 ? { name: activeSetup()?.name, workOffset: activeSetup()?.workOffset, flipped: !!activeSetup()?.flipped } : null, machine: { ...state.machine.limits, stiffness: RIGIDITY[state.machine.rigidity]?.name, safeFirstCut: !!state.settings.safeMode }, tools: state.tools, quality, deburr, stock: stockBox(),
        notes: [notes, fixtureBoxes().length ? `Clamps / keep-out zones (part coordinates, toolpaths must stay clear): ${JSON.stringify(fixtureBoxes().map(f => ({ kind: f.kind, x: [+f.xmin.toFixed(1), +f.xmax.toFixed(1)], y: [+f.ymin.toFixed(1), +f.ymax.toFixed(1)], top: +f.ztop.toFixed(1) })))}` : ''].filter(Boolean).join(String.fromCharCode(10)) }),
    });
    const plan = r.json;
    console.log('AI plan', r);
    if (!plan?.operations) throw new Error('The AI did not return a usable plan. Try again or switch AI.');
    panel.status(`Plan received: ${plan.operations.length} operations`, 'ok');
    if (panel.cancelled) return;
    applyPlanOps(plan, mode, { deburr });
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

function applyPlanOps(plan, mode, { deburr = !!state.settings.deburr } = {}) {
  state.lastPlan = plan;
  const idMap = addToolsFrom(plan.newTools);
  if (mode === 'replace') { for (const op of state.ops) viewer.removeToolpath(op.id); state.ops = []; }
  const added = [];
  for (const o of plan.operations) {
    if (!OPS[o.type]) continue;
    if (o.type === 'chamfer2d' && !deburr) continue;
    const toolId = idMap[o.toolId] || (toolById(o.toolId) ? o.toolId : null) || state.tools.find(t => t.number === Number(String(o.toolId).replace(/\D/g, '')))?.id;
    const op = addOp(o.type, { name: o.name, toolId, params: cleanParams(o.type, o.params), feeds: o.feeds, reason: o.reason, noSelect: true, noGenerate: true });
    if (op) added.push(op);
  }
  // safety net: roughing that leaves radial stock must be followed by a wall finisher
  const ROUGH = new Set(['adaptive', 'adaptive2d', 'pocket', 'pocket2d']);
  const FINISH = new Set(['contour2d', 'contour', 'steepShallow', 'scallop', 'pencil']);
  let lastRough = -1;
  added.forEach((op, i) => { if (ROUGH.has(op.type) && Number(op.params.radialLeave) > 0) lastRough = i; });
  // ...and roughing that leaves axial stock must be followed by a flat-top finisher (flat levels above the part bottom)
  let lastAx = -1;
  added.forEach((op, i) => { if (ROUGH.has(op.type) && Number(op.params.axialLeave) > 0) lastAx = i; });
  const pb = state.part?.bounds;
  const hasFlats = (state.summary?.flatLevels || []).some(f => !pb || f.z > pb.zmin + 0.05);
  let addedWalls = false, addedTops = false;
  if (lastAx >= 0 && hasFlats && !added.slice(lastAx + 1).some(op => op.type === 'flat' || op.type === 'face')) {
    addedTops = !!addOp('flat', { toolId: added[lastAx].toolId, params: { axialLeave: 0, radialLeave: 0 }, reason: 'Finishing pass for the flat tops left with stock by roughing', noSelect: true, noGenerate: true });
  }
  if (lastRough >= 0 && !added.slice(lastRough + 1).some(op => FINISH.has(op.type))) {
    addedWalls = !!addOp('contour', { toolId: added[lastRough].toolId, params: { radialLeave: 0, axialLeave: 0 }, reason: 'Finishing pass for the walls left with stock by roughing', noSelect: true, noGenerate: true });
  }
  if (addedWalls || addedTops) toast(addedWalls && addedTops ? 'Added finishing passes so walls and flat tops come out to size.' : addedWalls ? 'Added a finishing pass so walls come out to size.' : 'Added a finishing pass so flat tops come out to size.');
  state.orderReasons = [];
  if (state.settings.smartOrder !== false) { try { state.orderReasons = applySmartOrder(); } catch (e) { console.warn('smart order failed', e); } }
  renderTree(); persist();
  if (state.ops[0]) select(state.ops[0].id);
}

// ---- smart order: rough first, then finish (see order.js)
function detectThinWalls() {
  try {
    if (!state.part?.geometry) return [];
    const wall = state.ops.filter(o => !['adaptive', 'adaptive2d', 'pocket', 'pocket2d', 'slot', 'drill', 'face'].includes(o.type)).map(o => toolById(o.toolId)?.diameter).filter(d => d > 0);
    const d = wall.length ? Math.min(...wall) : 6;
    return findThinWalls(state.part.geometry.attributes.position.array, state.part.bounds, d, { sliceAbove, offsetRegion, scale: SLICE_SCALE });
  } catch { return []; }
}
// Reorders state.ops in place. Returns the plain-English reasons.
function applySmartOrder() {
  const thinWalls = detectThinWalls();
  const res = smartOrder(state.ops, { tools: state.tools, summary: state.summary, thinWalls, toolById });
  const byId = new Map(state.ops.map(o => [o.id, o]));
  const next = res.order.map(id => byId.get(id));
  const changed = next.some((o, i) => o !== state.ops[i]);
  if (changed) {
    // ops whose "stock before me" changed need regenerating (rest machining / air-cut trimming)
    const was = new Map(state.ops.map((o, i) => [o.id, state.ops.slice(0, i).map(p => p.id).sort().join()]));
    next.forEach((o, i) => { if (needsStock(o) && was.get(o.id) !== next.slice(0, i).map(p => p.id).sort().join()) o.status = 'pending'; });
    for (const o of res.levelOrder) { const x = byId.get(o); if (x && x.status === 'ok') x.status = 'pending'; }
    state.ops = next;
  }
  return res.reasons;
}
function reasonsHtml(reasons) {
  return reasons.length ? `<ul class="muted-p" style="padding-left:18px;margin:6px 0">${reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : '<p class="muted-p">The operations are already in a good order.</p>';
}
async function smartOrderNow() {
  if (!state.ops.length) return toast('No operations yet', 'warn');
  const before = toolChanges(state.ops);
  const reasons = applySmartOrder();
  renderTree(); persist();
  const dlg = modal({
    title: 'Smart order', iconName: 'spark', narrow: true,
    body: `<p class="muted-p">Roughing first, then finishing, then holes, with deburring last. Tool changes: ${before} before, ${toolChanges(state.ops)} now.</p>${reasonsHtml(reasons)}`,
    foot: `<button class="primary" id="soOk">OK</button>`,
  });
  dlg.querySelector('#soOk').onclick = closeModal;
  if (state.ops.some(o => o.status === 'pending' || !o.moves)) generateAll();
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
      <div class="ai-card"><p><b>Plan (${AI_NAMES[r.provider] || 'Claude'}):</b> ${esc(plan.summary || '')}</p>${plan.setupNotes ? `<p><b>Setup:</b> ${esc(plan.setupNotes)}</p>` : ''}</div>
      ${state.orderReasons?.length ? `<h5>ORDER</h5>${reasonsHtml(state.orderReasons)}` : ''}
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

// ------------------------------------------------------------------ operation templates
// Saved sets of operations (with their tools and feeds) to reuse on other parts. Stored in localStorage 'datum.templates'.
const TPL_KEY = 'datum.templates';
function loadTemplates() { try { const l = JSON.parse(localStorage.getItem(TPL_KEY) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } }
function storeTemplates(list) { localStorage.setItem(TPL_KEY, JSON.stringify(list)); }

function openSaveTemplate() {
  if (!state.ops.length) return toast('Add some operations to this setup first', 'warn');
  const dlg = modal({
    title: 'Save as template', iconName: 'save', narrow: true,
    body: `<div class="fields"><label>Template name</label><input id="tName" value="${esc((activeProject()?.name || 'My') + ' operations')}" /></div>
      <h5>OPERATIONS TO INCLUDE (${esc(activeSetup()?.name || 'this setup')})</h5>
      ${state.ops.map(o => `<label class="chk" style="padding:3px 0"><input type="checkbox" data-op="${o.id}" checked /> ${esc(o.name)} <span style="color:var(--dim)">(${esc(OPS[o.type]?.name || o.type)}${o.toolId ? ', ' + esc(toolLabel(toolById(o.toolId))) : ''})</span></label>`).join('')}
      <p class="muted-p" style="margin-top:8px">Picked points (paths, holes, tabs) and fixed heights are not kept — they belong to this part.</p>`,
    foot: '<button id="tNo">Cancel</button><button class="primary" id="tYes">Save template</button>',
  });
  dlg.querySelector('#tNo').onclick = closeModal;
  dlg.querySelector('#tYes').onclick = () => {
    const ops = [...dlg.querySelectorAll('[data-op]')].filter(c => c.checked).map(c => opById(c.dataset.op)).filter(Boolean);
    if (!ops.length) return toast('Tick at least one operation', 'warn');
    const name = dlg.querySelector('#tName').value.trim() || 'Template';
    const list = loadTemplates();
    const tpl = makeTemplate(name, ops, state.tools);
    const i = list.findIndex(t => t.name === name);
    if (i >= 0) list[i] = tpl; else list.push(tpl);
    storeTemplates(list); closeModal();
    toast(`Saved template “${name}” (${ops.length} operation${ops.length > 1 ? 's' : ''})`, 'ok');
  };
}

function templateMenu(anchor) {
  closeMenus();
  const list = loadTemplates();
  const m = document.createElement('div'); m.className = 'menu';
  m.insertAdjacentHTML('beforeend', '<div class="sep">TEMPLATES</div>');
  if (!list.length) m.insertAdjacentHTML('beforeend', '<div class="mi"><div><b>No templates yet</b><small>Use “Save as template…” first</small></div></div>');
  for (const t of list) {
    const it = document.createElement('div'); it.className = 'mi';
    it.innerHTML = `${icon('copy', 20)}<div><b>${esc(t.name)}</b><small>${t.ops.length} operation${t.ops.length === 1 ? '' : 's'}</small></div>`;
    it.onclick = () => { closeMenus(); askApplyTemplate(t); }; m.appendChild(it);
  }
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 320) + 'px'; m.style.top = r.bottom + 4 + 'px';
  setTimeout(() => document.addEventListener('click', closeMenus, { once: true }), 0);
}
function askApplyTemplate(tpl) {
  if (!state.part) return toast('Load a part first', 'warn');
  if (!state.ops.length) return applyTemplate(tpl, 'append');
  const dlg = modal({ title: `Apply “${esc(tpl.name)}”`, iconName: 'copy', narrow: true,
    body: `<p class="muted-p" style="font-size:13.5px">This setup already has ${state.ops.length} operation(s). Add the template’s ${tpl.ops.length} after them, or replace them?</p>`,
    foot: '<button id="aNo">Cancel</button><button id="aRep" class="danger">Replace</button><button id="aApp" class="primary">Add after</button>' });
  dlg.querySelector('#aNo').onclick = closeModal;
  dlg.querySelector('#aApp').onclick = () => { closeModal(); applyTemplate(tpl, 'append'); };
  dlg.querySelector('#aRep').onclick = () => { closeModal(); applyTemplate(tpl, 'replace'); };
}
async function applyTemplate(tpl, mode = 'append') {
  if (!state.part) return toast('Load a part first', 'warn');
  const { template, warnings } = validateTemplate(tpl, OPS);
  if (mode === 'replace') { for (const op of state.ops) viewer.removeToolpath(op.id); state.ops = []; }
  const resets = [], newTools = [];
  const added = [];
  for (const o of template.ops) {
    let toolId = null;
    if (o.tool) {
      let t = findMatchingTool(state.tools, o.tool);
      if (!t) {
        const d = Number(o.tool.diameter);
        t = { flutes: 2, fluteLength: d * 3, shankDiameter: d, material: 'carbide', ...o.tool, id: 'T' + uid(), number: Math.max(0, ...state.tools.map(x => x.number || 0)) + 1 };
        state.tools.push(t); newTools.push(t);
      }
      toolId = t.id;
    }
    const { params, reset } = resetPartParams(o.type, o.params, OPS, opDefaults);
    const op = addOp(o.type, { name: o.name, toolId, params: cleanParams(o.type, params), feeds: o.feedsAuto ? undefined : o.feeds, reason: o.reason, noSelect: true, noGenerate: true });
    if (!op) continue;
    added.push(op);
    if (reset.length) resets.push(`${op.name} ${reset.join(' & ')}`);
  }
  if (state.settings.smartOrder !== false) { try { state.orderReasons = applySmartOrder(); } catch (e) { console.warn('smart order failed', e); } }
  renderTree(); persist();
  if (added[0]) select(added[0].id);
  const bits = [`Applied “${template.name}”: ${added.length} operation${added.length === 1 ? '' : 's'}`];
  if (newTools.length) bits.push(`${newTools.length} new tool${newTools.length === 1 ? '' : 's'} added to the library`);
  toast(bits.join(' · '), 'ok');
  if (resets.length) toast('Reset to automatic: ' + resets.join(', '), 'warn');
  for (const w of warnings) toast(w, 'warn');
  if (added.length) await generateAll();
}

function openManageTemplates() {
  const draw = () => {
    const list = loadTemplates();
    const dlg = modal({
      title: 'Manage templates', iconName: 'save', narrow: true,
      body: list.length ? list.map((t, i) => `<div class="fx-row" style="align-items:center;gap:6px;padding:4px 0"><span style="flex:1;min-width:0"><b>${esc(t.name)}</b><br><small class="muted-p">${t.ops.map(o => esc(o.name)).join(' · ')}</small></span>
          <button data-ren="${i}" title="Rename">${icon('edit', 14)}</button><button data-exp="${i}" title="Export">${icon('download', 14)}</button><button class="ghost" data-del="${i}" title="Delete">${icon('trash', 14)}</button></div>`).join('')
        : '<p class="muted-p">No templates yet. Use “Save as template…” on a setup that has operations, or import a template file.</p>',
      foot: `<button id="tImp">${icon('upload', 14)}Import…</button><button class="primary" id="tDone">Done</button>`,
    });
    dlg.querySelector('#tDone').onclick = closeModal;
    dlg.querySelector('#tImp').onclick = () => pickFile('.json', async f => {
      const { template, warnings } = validateTemplate(JSON.parse(await f.text()), OPS);
      const l = loadTemplates();
      let name = template.name; while (l.some(t => t.name === name)) name += ' (2)';
      l.push({ ...template, name }); storeTemplates(l);
      toast(`Imported template “${name}”${warnings.length ? ' — ' + warnings.join('; ') : ''}`, warnings.length ? 'warn' : 'ok');
      draw();
    });
    dlg.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      const l = loadTemplates(), t = l[+b.dataset.del];
      if (!(await confirmDialog(`Delete template “${t.name}”?`, 'This can’t be undone.', 'Delete'))) return draw();
      l.splice(+b.dataset.del, 1); storeTemplates(l); draw();
    });
    dlg.querySelectorAll('[data-exp]').forEach(b => b.onclick = () => { const t = list[+b.dataset.exp]; downloadBlob(new Blob([JSON.stringify(t, null, 2)], { type: 'application/json' }), `${t.name.replace(/[^\w.-]+/g, '_')}.datum-template.json`); });
    dlg.querySelectorAll('[data-ren]').forEach(b => b.onclick = async () => {
      const l = loadTemplates(), t = l[+b.dataset.ren];
      const v = await promptDialog('Rename template', 'New name', t.name);
      if (v && v.trim()) { t.name = v.trim(); storeTemplates(l); }
      draw();
    });
  };
  draw();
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
    const { done } = applyActions(j.actions || [], { allowChamfer: /chamfer|deburr|bevel/i.test(text) });
    addChat('ai', j.reply || '(no reply)', done.length ? '✓ ' + done.join(' · ') : '');
  } catch (e) {
    panel.close();
    addChat('sys', e.cancelled ? 'Stopped.' : 'Error: ' + e.message);
  }
}
function applyActions(actions, { generate = true, allowChamfer = false } = {}) {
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
        if (a.op.type === 'chamfer2d' && !state.settings.deburr && !allowChamfer) continue;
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
  if (!ready.length && !(state.setups.length > 1 && state.setups.some(x => x.id !== state.activeSetup && (x.liveOps || x.ops || []).length))) return toast('No operations to post', 'warn');
  const p = state.post, st = state.settings;
  const tcOpt = (v, label) => `<option value="${v}" ${st.toolChange === v ? 'selected' : ''}>${label}</option>`;
  const dlg = modal({
    title: 'Post process — save G-code', iconName: 'post',
    body: `<div class="cols"><div><div class="fields">
        ${state.setups.length > 1 ? `<label>Setups</label><select id="pScope"><option value="this">This setup (${esc(setupLabel(activeSetup()))})</option><option value="all">All setups (${state.setups.length})</option></select>
        <label id="pOutL" class="hidden">Output</label><select id="pOut" class="hidden"><option value="files">One file per setup</option><option value="one">One file, pause between setups</option></select>` : ''}
        <label>Post processor</label><select id="pPost">${Object.entries(POSTS).map(([k, v]) => `<option value="${k}" ${k === p.post ? 'selected' : ''}>${v.name}</option>`).join('')}</select>
        <label>Output units</label><select id="pUnits"><option ${p.units === 'mm' ? 'selected' : ''}>mm</option><option ${p.units === 'inch' ? 'selected' : ''}>inch</option></select>
        <label>Program name</label><input id="pName" value="${esc(p.programName)}" />
        <label>Program number</label><input id="pNum" value="${esc(p.programNumber)}" />
        <label>Spindle spin-up dwell (s)</label><input id="pDelay" value="${esc(p.spindleDelay ?? 3)}" />
        <label>Tool changes</label><select id="pTc">${tcOpt('pause', 'Pause, I re-zero Z')}${tcOpt('probe', 'Pause + touch-plate probe')}${tcOpt('split', 'One file per tool')}${tcOpt('m6', 'M6 (controller handles it)')}</select>
      </div>
      <label class="chk" style="padding:6px 0 0"><input type="checkbox" id="pArcs" ${p.arcs !== false ? 'checked' : ''} /> Use arcs (G2/G3) — smoother motion, smaller files</label>
      <p class="muted-p" style="margin-top:6px">Touch-plate position and thickness are in Settings → G-code &amp; tool changes.</p>
      <div id="pOpsBox"><h5>OPERATIONS</h5>${ready.map(o => `<label class="chk" style="padding:3px 0"><input type="checkbox" data-op="${o.id}" checked /> ${esc(o.name)} <span style="color:var(--dim)">(${toolless(o) ? 'program step' : esc(toolLabel(toolById(o.toolId)))}${o.status !== 'ok' ? ', will be generated' : ''})</span></label>`).join('')}</div>
      <h5>CHECK BEFORE SAVING</h5><div id="pCheck" class="box"><span class="muted-p">Runs when you preview or save.</span></div>
      </div><div><h5>PREVIEW</h5><pre class="code" id="pPrev">Click "Preview" to post…</pre></div></div>`,
    foot: `<button id="pCancel">Close</button><button id="pList">${icon('tools', 15)}Tool-change checklist</button><button id="pPreview">${icon('post', 15)}Preview</button><button class="primary" id="pSave">${icon('download', 15)}Post &amp; save</button><button id="pSend" ${st.ncsender?.enabled ? '' : 'disabled'} title="${st.ncsender?.enabled ? 'Load this program into ncSender (it will not start)' : 'Turn on ncSender in Settings first'}">${icon('machine', 15)}Send to ncSender</button>`,
  });
  const read = () => {
    p.post = dlg.querySelector('#pPost').value; p.units = dlg.querySelector('#pUnits').value;
    p.programName = dlg.querySelector('#pName').value; p.programNumber = Number(dlg.querySelector('#pNum').value) || 1001;
    p.spindleDelay = Number(dlg.querySelector('#pDelay').value) || 0;
    st.toolChange = dlg.querySelector('#pTc').value;
    p.arcs = dlg.querySelector('#pArcs').checked;
    persistSoon();
    return [...dlg.querySelectorAll('[data-op]')].filter(c => c.checked).map(c => opById(c.dataset.op));
  };
  const entriesFor = async () => {
    const ops = read();
    for (const o of ops) if (o.status !== 'ok') await generateOp(o);
    return ops.filter(postable).map(toEntry);
  };
  const opts = () => ({ ...p, arcs: p.arcs !== false, arcTol: 0.005, wcs: wcsPoint(), safeZ: stockBox().zmax + 10, workOffset: activeSetup()?.workOffset || 'G54', toolChange: st.toolChange === 'split' ? 'pause' : st.toolChange, probe: st.probe });
  const allMode = () => dlg.querySelector('#pScope')?.value === 'all';
  const syncScope = () => { const a = allMode(); dlg.querySelector('#pOpsBox').classList.toggle('hidden', a); dlg.querySelector('#pOut')?.classList.toggle('hidden', !a); dlg.querySelector('#pOutL')?.classList.toggle('hidden', !a); };
  dlg.querySelector('#pScope')?.addEventListener('change', syncScope);
  const showCheck = code => {
    const issues = checkGcode(code, p.post);
    dlg.querySelector('#pCheck').innerHTML = issues.map(([k, t]) => `<div class="chk-line ${k}">${k === 'ok' ? '✓' : k === 'warn' ? '⚠' : '✗'} ${esc(t)}</div>`).join('');
    return issues;
  };
  dlg.querySelector('#pCancel').onclick = closeModal;
  dlg.querySelector('#pList').onclick = async () => showToolChecklist(await entriesFor());
  const postError = e => {
    console.warn(e);
    dlg.querySelector('#pCheck').innerHTML = `<div class="chk-line bad">✗ ${esc(e.message || String(e))}</div>`;
    dlg.querySelector('#pPrev').textContent = 'Could not post this program — see the message under "Check before saving".';
    return null;
  };
  dlg.querySelector('#pPreview').onclick = async () => { try {
    let code;
    if (allMode()) { read(); const r = await buildAllSetups(); if (!r) return; code = r.files.map(f => (r.files.length > 1 ? `; ===== ${f.name} =====\n` : '') + f.code).join('\n'); showChecks(r.files); }
    else code = postProcess(await entriesFor(), opts());
    const lines = code.split('\n');
    dlg.querySelector('#pPrev').textContent = lines.slice(0, 400).join('\n') + (lines.length > 400 ? `\n… (${lines.length.toLocaleString()} lines total)` : '');
    if (!allMode()) showCheck(code);
  } catch (e) { postError(e); } };
  const ext = () => ({ fanuc: 'nc', haas: 'nc', mach: 'tap', linuxcnc: 'ngc', grbl: 'nc', grblHAL: 'nc', uccnc: 'tap', marlin: 'gcode' }[p.post] || 'nc');
  // The files to write: one, or one per tool in "one file per tool" mode.
  const buildOutput = entries => {
    const e = ext();
    const base = (p.programName || 'program').replace(/[^\w.-]+/g, '_');
    if (st.toolChange !== 'split') return [{ name: `${base}.${e}`, code: postProcess(entries, opts()) }];
    // one file per tool, numbered in the order to run them
    const groups = [];
    let pend = [];
    for (const en of entries) {
      if (!en.tool) { if (groups.length) groups[groups.length - 1].list.push(en); else pend.push(en); continue; } // program steps stay with the op before them
      const g = groups[groups.length - 1];
      if (g && g.tool.number === en.tool.number) g.list.push(en); else groups.push({ tool: en.tool, list: [...pend, en] });
      pend = [];
    }
    if (!groups.length) return [{ name: `${base}.${e}`, code: postProcess(entries, opts()) }];
    return groups.map((g, i) => ({ name: `${base}_${String(i + 1).padStart(2, '0')}_T${g.tool.number}_${(g.tool.name || g.tool.type).replace(/[^\w.-]+/g, '_')}.${e}`, code: postProcess(g.list, opts()) }));
  };
  const showChecks = files => {
    const all = files.flatMap(f => checkGcode(f.code, p.post).map(([k, t]) => [k, files.length > 1 ? `${f.name}: ${t}` : t]));
    dlg.querySelector('#pCheck').innerHTML = all.map(([k, t]) => `<div class="chk-line ${k}">${k === 'ok' ? '✓' : k === 'warn' ? '⚠' : '✗'} ${esc(t)}</div>`).join('');
    return all;
  };
  // All setups: switch through each one, generate what's pending, then post one file per setup or one file with a pause between setups.
  const buildAllSetups = async () => {
    const groups = await gatherSetups();
    const e = ext(), safe = s => String(s).replace(/[\\\\/:*?"<>|]+/g, '_').trim();
    const proj = safe(activeProject()?.name || p.programName || 'program');
    if (!groups.some(g => g.entries.length)) { toast('Nothing to save', 'warn'); return null; }
    const base = { ...opts(), toolChange: st.toolChange === 'split' ? 'pause' : st.toolChange };
    const mode = dlg.querySelector('#pOut')?.value || 'files';
    let files; const entries = groups.flatMap(g => g.entries);
    if (mode === 'one' && typeof postMod.postSetups === 'function') {
      const code = postMod.postSetups(groups.map(g => ({ name: g.name, workOffset: g.workOffset, wcs: g.wcs, entries: g.entries })), { ...base, safeZ: Math.max(...groups.map(g => g.safeZ)) });
      files = [{ name: `${proj}.${e}`, code }];
    } else {
      if (mode === 'one') toast('This build’s post processor can’t join setups into one file — saving one file per setup instead', 'warn');
      files = groups.filter(g => g.entries.length).map(g => ({ name: `${proj} - ${safe(g.name)}.${e}`, code: postProcess(g.entries, { ...base, wcs: g.wcs, safeZ: g.safeZ, workOffset: g.workOffset }) }));
    }
    return { entries, files, groups };
  };
  // Shared by Save and Send: build, check, and ask before going ahead if the check found problems.
  const prepare = async (okLabel) => { try {
    if (allMode()) {
      read();
      const r = await buildAllSetups(); if (!r) return null;
      const issues = showChecks(r.files);
      if (issues.some(i => i[0] === 'bad') && !(await confirmDialog('The G-code check found problems', issues.filter(i => i[0] === 'bad').map(i => '• ' + i[1]).join('\n') + `\n\n${okLabel}?`, okLabel))) return null;
      return r;
    }
    const entries = await entriesFor();
    if (!entries.length) { toast('Nothing to save', 'warn'); return null; }
    const issues = showCheck(postProcess(entries, opts()));
    if (issues.some(i => i[0] === 'bad') && !(await confirmDialog('The G-code check found problems', issues.filter(i => i[0] === 'bad').map(i => '• ' + i[1]).join('\n') + `\n\n${okLabel}?`, okLabel))) return null;
    return { entries, files: buildOutput(entries) };
  } catch (e) { return postError(e); } };
  dlg.querySelector('#pSave').onclick = async () => {
    const r = await prepare('Save anyway');
    if (!r) return;
    if (r.files.length > 1) {
      r.files.forEach((f, i) => setTimeout(() => downloadBlob(new Blob([f.code], { type: 'text/plain' }), f.name), i * 400));
      if (allMode()) toast(`Saving ${r.files.length} files — one per setup`, 'ok');
      else { toast(`Saving ${r.files.length} files — one per tool change, numbered in run order`, 'ok'); showToolChecklist(r.entries); }
    } else {
      downloadBlob(new Blob([r.files[0].code], { type: 'text/plain' }), r.files[0].name);
      toast(`Saved ${r.files[0].name} (${r.files[0].code.split('\n').length.toLocaleString()} lines)`, 'ok');
    }
  };
  dlg.querySelector('#pSend').onclick = async () => {
    const r = await prepare('Send anyway');
    if (!r) return;
    if (r.files.length === 1) await ncSendFile(r.files[0]);
    else ncSendPicker(r.files, () => openPostDialog());
  };
}

// Printable list of every tool change, in order, with what to do at each one.
function showToolChecklist(entries) {
  const groups = [];
  for (const e of entries.filter(x => x.tool)) { const g = groups[groups.length - 1]; if (g && g.tool.number === e.tool.number) g.list.push(e); else groups.push({ tool: e.tool, list: [e] }); }
  const mode = state.settings.toolChange;
  const step = (g, i) => i === 0
    ? 'Load this bit, zero X, Y and Z (see the zero-point wizard), start the program.'
    : mode === 'probe' ? 'The machine stops and moves to the touch plate spot. Swap the bit, put the plate under it, press Resume — it measures Z — remove the plate, press Resume.'
      : mode === 'split' ? `Open file ${String(i + 1).padStart(2, '0')}. Swap the bit, re-zero Z only (don’t touch X/Y), start the file.`
        : mode === 'm6' ? 'The controller stops for the tool change (or swaps automatically if you have a tool changer).'
          : 'The program pauses. Swap the bit, re-zero Z only (don’t touch X/Y), press Resume.';
  const secs = g => g.list.reduce((a, e) => a + (e.op.stats?.seconds || 0), 0);
  const html = `<h2 style="margin:0 0 4px">${esc(activeProject()?.name || 'Job')} — tool changes</h2><p class="muted-p">${groups.length} tool(s), ${groups.length - 1} change(s). Total ≈ ${fmtTime(groups.reduce((a, g) => a + secs(g), 0))}</p>
    ${groups.map((g, i) => `<div class="tc-step"><div class="tc-n">${i + 1}</div><div><b>T${g.tool.number} · ${esc(toolLabel(g.tool))} ${esc(g.tool.name || '')}</b><p>${esc(step(g, i))}</p><small>${g.list.map(e => esc(e.op.name)).join(' · ')} — about ${fmtTime(secs(g))}</small></div><input type="checkbox" title="done" /></div>`).join('')}`;
  const dlg = modal({ title: 'Tool-change checklist', iconName: 'tools', narrow: true, body: `<div id="tcList">${html}</div>`, foot: `<button id="tcPrint">${icon('post', 14)}Print</button><button class="primary" id="tcOk">Done</button>` });
  dlg.querySelector('#tcOk').onclick = closeModal;
  dlg.querySelector('#tcPrint').onclick = () => {
    const w = window.open('', '_blank', 'width=700,height=900');
    if (!w) return toast('Allow pop-ups to print', 'warn');
    w.document.write(`<html><head><title>Tool changes</title><style>body{font:14px system-ui;padding:24px}.tc-step{display:flex;gap:12px;border-bottom:1px solid #ccc;padding:10px 0}.tc-n{font-size:22px;font-weight:700;width:30px}small{color:#555}</style></head><body>${html}</body></html>`);
    w.document.close(); w.print();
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
let modelLists = { claude: [], codex: [], gemini: [] };
function setProvider(p) {
  state.provider = p;
  document.querySelectorAll('#providerSwitch button').forEach(b => b.classList.toggle('on', b.dataset.p === p));
  $('#chatProvider').textContent = AI_NAMES[p] || 'Claude';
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
    v = await promptDialog('Use a different model', `Type the exact model name for ${aiName()} (for example ${MODEL_EXAMPLES[state.provider] || 'claude-opus-5-5'}).`, state.models[state.provider] || '');
    if (v == null) { renderModelSelect(); return; }
  }
  state.models[state.provider] = v.trim();
  renderModelSelect(); persistSoon();
  toast(`${aiName()} will use ${v ? v : 'its default model'}`, 'ok');
};
function promptDialog(title, text, value = '') {
  return new Promise(resolve => {
    const dlg = modal({ title, iconName: 'edit', narrow: true, body: `<p class="muted-p">${esc(text)}</p><input id="pIn" style="width:100%" value="${esc(value)}" />`, foot: '<button id="pNo">Cancel</button><button class="primary" id="pYes">OK</button>' });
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
  if (u?.unsupported) { el.innerHTML = ''; el.title = ''; el.style.display = 'none'; return; }
  el.style.display = '';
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
  if (p === 'gemini') { renderUsage({ unsupported: true }); return; }
  try {
    const r = await fetch(`/api/ai/usage?provider=${p}${force ? '&refresh=1' : ''}`);
    const u = await r.json();
    if (p === state.provider) renderUsage(u?.unsupported ? u : r.ok ? u : { error: u.error });
  } catch (e) { renderUsage({ error: e.message }); }
  usageT = setTimeout(refreshUsage, 60 * 1000);
}
$('#usage').onclick = () => refreshUsage(true);

async function checkAI() {
  try {
    const s = await aiStatus();
    for (const [k, el] of [['claude', '#dotClaude'], ['codex', '#dotCodex'], ['gemini', '#dotGemini']]) {
      const d = $(el), v = s[k];
      d.className = 'dot ' + (v?.installed && !v.error ? 'ok' : 'bad');
      d.parentElement.title = v?.installed ? `${v.version || ''} — uses your ${AI_NAMES[k]} subscription login` : `${CLI_NAMES[k]} not found — install it and sign in`;
    }
    updateCliPrompt(s);
  } catch { /* server offline */ }
}

$('#btnSettings').onclick = () => openSettings();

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
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (e.key === 'Delete' && opById(state.selected)) deleteOp(state.selected);
  if (e.key === 'Escape') { stopPick(); closeMenus(); }
  if (e.key === 'f') viewer.fit();
  if (e.key === ' ' && sim) { e.preventDefault(); $('#simPlay').click(); }
});
const vw = $('.viewport-wrap');
vw.addEventListener('dragover', e => e.preventDefault());
vw.addEventListener('drop', e => {
  e.preventDefault(); const f = e.dataTransfer.files[0];
  if (f && (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name))) return toast('Open Machine settings to use a picture of your machine');
  if (f) loadPartFile(f);
});

// =================================================================== feature pack
// Settings, zero wizard, stock thickness, flip jobs, nesting, 2D import + inlays, cut log,
// tool backups, simulation report, resume-from-here, shortcuts, export/import of all projects.

// ------------------------------------------------------------------ small helpers
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function parseTime(s) {
  const p = String(s).trim().split(':').map(Number);
  if (p.some(isNaN)) return null;
  return p.reduce((a, v) => a * 60 + v, 0);
}
// Binary STL from a BufferGeometry (used to store generated parts like nests and 2D imports)
function geometryToSTL(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.attributes.position.array, n = p.length / 9;
  const buf = new ArrayBuffer(84 + n * 50), dv = new DataView(buf);
  dv.setUint32(80, n, true);
  let o = 84;
  for (let t = 0; t < n; t++) {
    o += 12;
    for (let k = 0; k < 9; k++) { dv.setFloat32(o, p[t * 9 + k], true); o += 4; }
    o += 2;
  }
  return new Blob([buf], { type: 'model/stl' });
}
// Make a new project tab from a geometry (+ optional operations and stock settings).
async function createProjectFromGeometry(name, geometry, { ops = [], stock = null, material = null, fixtures = [] } = {}) {
  const id = uid();
  await store.put(partKey(id), { name: `${name}.stl`, blob: geometryToSTL(geometry) });
  localStorage.setItem('datum.project.' + id, JSON.stringify({
    stock: stock || DEFAULT_STOCK(), material: material || state.material, chat: [], fixtures,
    ops: ops.map(o => ({ id: uid(), visible: true, reason: '', ...o })),
    part: { name: `${name}.stl`, units: 'mm', upAxis: 'Z', rotation: [0, 0, 0] },
  }));
  projects.list.push({ id, name });
  await switchProject(id);
  return id;
}
function opInit(type, toolId, params = {}, name) {
  const tool = toolById(toolId);
  return { type, name: name || OPS[type].name, toolId, params: { ...opDefaults(type), ...params }, feeds: feedsFor(type, tool) };
}
function ensureTool(spec) {
  const found = state.tools.find(t => t.type === spec.type && Math.abs(t.diameter - spec.diameter) < 1e-3 && (spec.angle == null || t.angle === spec.angle));
  if (found) return found;
  const nt = { flutes: 2, fluteLength: spec.diameter * 2, shankDiameter: Math.min(spec.diameter, 6.35), material: 'carbide', ...spec, id: 'T' + uid(), number: Math.max(0, ...state.tools.map(t => t.number || 0)) + 1 };
  state.tools.push(nt); persistSoon();
  return nt;
}

// ------------------------------------------------------------------ ncSender integration
const ncCfg = () => state.settings.ncsender;
async function ncCall(path, { params = {}, body = null, host = true } = {}) {
  const c = ncCfg();
  try {
    let r;
    if (body) r = await fetch(`/api/ncsender/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: c.host, port: c.port, ...body }) });
    else r = await fetch(`/api/ncsender/${path}?${new URLSearchParams({ ...(host ? { host: c.host, port: c.port } : {}), ...params })}`);
    return await r.json();
  } catch { return { ok: false, error: 'Datum CAM could not reach ncSender. Check that it is running and the address is right.' }; }
}
const ncDescribe = r => {
  if (!r.ok) return { cls: 'bad', dot: 'bad', text: r.error || 'Could not reach ncSender.' };
  const st = r.status || {};
  if (st.connected) return { cls: 'ok', dot: 'ok', text: `Connected — machine is ${st.status || 'ready'}` };
  return { cls: 'warn', dot: 'warn', text: 'ncSender is running, but it is not connected to your machine.' };
};
let ncTimer = null;
async function ncPoll() {
  clearTimeout(ncTimer);
  const c = ncCfg(), pill = $('#ncPill');
  pill.classList.toggle('hidden', !c.enabled);
  if (!c.enabled) return;
  const d = ncDescribe(await ncCall('status'));
  if (!ncCfg().enabled) return;
  $('#dotNc').className = 'dot ' + d.dot;
  pill.title = `ncSender (${c.host}:${c.port}): ${d.text} — click for settings`;
  ncTimer = setTimeout(ncPoll, 10000);
}
$('#ncPill').onclick = () => openSettings('ncSender');

// Send one finished program to ncSender (loads it only; never starts it).
async function ncSendFile(f) {
  const r = await ncCall('load', { body: { content: f.code, filename: f.name } });
  if (r.ok) toast('Loaded in ncSender — not started. Check it there and press Start when ready.', 'ok');
  else toast('Could not send to ncSender: ' + (r.error || 'unknown problem'), 'err');
  return !!r.ok;
}
function ncSendPicker(files, back) {
  const dlg = modal({
    title: 'Send to ncSender', iconName: 'machine', narrow: true,
    body: `<p class="muted-p">Each tool has its own file. ncSender holds one program at a time, so send them one at a time, in this order.</p>${files.map((f, i) => `<div class="plan-op"><div style="flex:1">${i + 1}. ${esc(f.name)}<small>${f.code.split('\n').length.toLocaleString()} lines</small></div><button data-send="${i}">Send</button></div>`).join('')}`,
    foot: '<button id="nsBack">Back</button><button class="primary" id="nsDone">Done</button>',
  });
  dlg.querySelectorAll('[data-send]').forEach(b => b.onclick = async () => {
    b.disabled = true; b.innerHTML = '<span class="spinner"></span>Sending…';
    const ok = await ncSendFile(files[+b.dataset.send]);
    b.disabled = false; b.textContent = ok ? 'Sent ✓ (send again)' : 'Try again';
  });
  dlg.querySelector('#nsBack').onclick = back;
  dlg.querySelector('#nsDone').onclick = closeModal;
}

// Read settings from the controller and let the user pick which ones to take.
async function ncGetMachineSettings(back) {
  busy('Reading settings from your machine through ncSender');
  let r;
  try { r = await ncCall('firmware', { params: { refresh: 1 } }); } finally { busy(null); }
  if (!r.ok) return toast('Could not read the machine: ' + (r.error || 'ncSender did not answer'), 'err');
  let fw, proposed, diff;
  try {
    fw = nc.parseFirmware(r.firmware);
    proposed = nc.mapToMachine(fw, state.machine);
    diff = nc.diffMachine(state.machine, proposed);
  } catch (e) { return toast('ncSender sent settings Datum CAM could not understand: ' + e.message, 'err'); }
  const info = proposed.info || {};
  const fmt = (v, u) => v == null ? '—' : `${v}${u ? ' ' + u : ''}`;
  const lines = [
    fw.board ? `Controller board: ${fw.board}${fw.version ? ' (' + fw.version + ')' : ''}` : '',
    info.homing != null ? `Homing is ${info.homing ? 'on' : 'off'} on the machine.` : '',
    info.inchReports != null ? `The machine reports positions in ${info.inchReports ? 'inches' : 'millimetres'}.` : '',
    info.toolChange?.description ? `Tool changes: ${info.toolChange.description}` : '',
  ].filter(Boolean);
  const dlg = modal({
    title: 'Settings from your machine', iconName: 'machine',
    body: `${lines.map(l => `<p class="muted-p" style="margin:2px 0">${esc(l)}</p>`).join('')}
      ${diff.length ? `<table class="grid nc-diff" style="margin-top:8px"><tr><th></th><th>Setting</th><th>Now in Datum CAM</th><th>From machine</th></tr>${diff.map((d, i) => `<tr><td><input type="checkbox" data-nck="${i}" checked /></td><td>${esc(d.label)}</td><td>${esc(fmt(d.from, d.unit))}</td><td><b>${esc(fmt(d.to, d.unit))}</b></td></tr>`).join('')}</table>`
        : '<p class="ok-txt" style="margin-top:10px">Your settings already match the machine.</p>'}`,
    foot: `<button id="ncCancel">${diff.length ? 'Cancel' : 'Back'}</button>${diff.length ? '<button class="primary" id="ncApply">Apply selected</button>' : ''}`,
  });
  dlg.querySelector('#ncCancel').onclick = back;
  dlg.querySelector('#mClose').onclick = back;
  const ap = dlg.querySelector('#ncApply');
  if (ap) ap.onclick = () => {
    const keys = [...dlg.querySelectorAll('[data-nck]')].filter(c => c.checked).map(c => diff[+c.dataset.nck].key);
    if (!keys.length) return toast('Tick at least one setting to apply', 'warn');
    const before = state.machine.limits.controller;
    state.machine = nc.applyMachine(state.machine, proposed, keys);
    const c = state.machine.limits?.controller;
    if (c && c !== before) state.post.post = c;
    for (const op of state.ops) if (op.moves) op.status = 'pending';
    persistSoon(); refreshScene(); renderTree(); renderProps(); updateTotals();
    toast('Machine settings updated from your controller.', 'ok');
    back();
  };
}

// Compare ncSender's tool table with Datum CAM's tool library (read-only).
async function ncCompareTools(out) {
  out.innerHTML = '<span class="spinner"></span> Asking ncSender for its tool list…';
  const r = await ncCall('tools');
  if (!r.ok) { out.innerHTML = `<div class="nc-msg bad-txt">${esc(r.error || 'Could not reach ncSender.')}</div>`; return; }
  const raw = r.tools;
  const list = (Array.isArray(raw) ? raw : Array.isArray(raw?.tools) ? raw.tools : []).filter(t => t && typeof t === 'object');
  if (!list.length) { out.innerHTML = '<div class="nc-msg warn-txt">ncSender didn’t return a tool list.</div>'; return; }
  const rows = list.map(t => {
    const num = t.number ?? t.id ?? t.toolNumber, dia = Number(t.diameter ?? t.dia);
    const mine = state.tools.find(x => Number(x.number) === Number(num));
    const hasDia = Number.isFinite(dia) && dia > 0;
    const amber = !mine || (hasDia && Math.abs(mine.diameter - dia) > 0.01);
    return `<tr class="${amber ? 'amber' : ''}"><td>T${esc(num ?? '?')}</td><td>${esc(t.name || '')}</td><td>${hasDia ? dia + ' mm' : '—'}</td><td>${mine ? esc(mine.diameter + ' mm') : 'Not in Datum CAM'}</td></tr>`;
  }).join('');
  out.innerHTML = `<table class="grid nc-diff"><tr><th>Tool</th><th>Name in ncSender</th><th>ncSender diameter</th><th>Datum CAM diameter</th></tr>${rows}</table><p class="muted-p">Highlighted rows differ or are missing. This is just a check — nothing is changed.</p>`;
}

// ------------------------------------------------------------------ settings page
function openSettings(section) {
  const s = state.settings, m = state.machine, p = state.post;
  const opt = (v, cur, label = v) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  const log = Object.entries(state.cutLog);
  const backups = JSON.parse(localStorage.getItem('datum.toolBackups') || '[]');
  const est = totalTime();
  const dlg = modal({
    title: 'Settings', iconName: 'gear',
    body: `<div class="settings">
      <nav class="set-nav">${['General', 'Machine & run time', 'ncSender', 'Feeds & speeds', 'G-code & tool changes', 'Tools & data', 'Keyboard'].map(x => `<a data-sec="${x}">${x}</a>`).join('')}</nav>
      <div class="set-body">
      <section id="sec-General"><h5>GENERAL</h5><div class="fields">
        <label>Appearance</label><select data-s="theme">${opt('auto', state.theme, 'Follow Windows')}${opt('light', state.theme, 'Light')}${opt('dark', state.theme, 'Dark')}</select>
        <label>AI provider</label><select data-s="provider">${opt('claude', state.provider, 'Claude')}${opt('codex', state.provider, 'ChatGPT')}${opt('gemini', state.provider, 'Gemini')}</select>
        <label>AI fixes failed operations automatically</label><input type="checkbox" data-s="autoFix" ${s.autoFix !== false ? 'checked' : ''} />
        <label>Deburr / chamfer edges<small>Let the AI add chamfer passes (off: only when you ask)</small></label><input type="checkbox" data-s="deburr" ${s.deburr ? 'checked' : ''} />
        <label>Skip cuts in the air<small>Removes passes that never touch material (uses the stock left by earlier operations)</small></label><input type="checkbox" data-s="trimAir" ${s.trimAir !== false ? 'checked' : ''} />
        <label>Clamp clearance<small>Extra distance kept from clamps and keep-out zones</small></label><div class="unit"><input data-s="fixtureClearance" value="${s.fixtureClearance}" /><span>mm</span></div>
      </div><p class="muted-p">🔒 Everything — projects, parts, tools — is stored on this computer and works offline. Only the AI features use the internet, through your own Claude / ChatGPT / Gemini login.</p></section>

      <section id="sec-Machine & run time"><h5>MACHINE &amp; RUN TIME</h5><div class="fields">
        <label>Machine</label><button id="setMachine">${icon('machine', 14)}${esc(m.name)}…</button>
        <label>Machine stiffness<small>Scales automatic depths of cut and feeds</small></label><select data-m="rigidity">${Object.entries(RIGIDITY).map(([k, v]) => opt(k, m.rigidity, v.name)).join('')}</select>
        <label>Acceleration X<small>GRBL $120</small></label><div class="unit"><input data-acc="x" value="${m.accel.x}" /><span>mm/s²</span></div>
        <label>Acceleration Y<small>GRBL $121</small></label><div class="unit"><input data-acc="y" value="${m.accel.y}" /><span>mm/s²</span></div>
        <label>Acceleration Z<small>GRBL $122</small></label><div class="unit"><input data-acc="z" value="${m.accel.z}" /><span>mm/s²</span></div>
        <label>Junction deviation<small>GRBL $11</small></label><div class="unit"><input data-m="junction" value="${m.junction}" /><span>mm</span></div>
      </div>
      <div class="box"><h4>CALIBRATE RUN TIMES FROM A REAL JOB</h4>
        <p class="muted-p">This project is estimated at <b>${fmtTime(est.seconds)}</b>${m.timeFactor && m.timeFactor !== 1 ? ` (calibration ×${m.timeFactor.toFixed(2)})` : ''}. If you ran it, type how long it really took:</p>
        <div style="display:flex;gap:6px"><input id="realTime" placeholder="mm:ss" style="width:110px" /><button id="calib">Calibrate</button><button id="calibReset">Reset</button></div></div></section>

      <section id="sec-ncSender"><h5>NCSENDER</h5><div class="fields">
        <label>Connect to ncSender<small>Lets you send programs straight to your machine</small></label><input type="checkbox" id="ncOn" ${s.ncsender.enabled ? 'checked' : ''} />
        <label>Find ncSender</label><button id="ncFind">Find ncSender</button>
        <label>Address of the computer<small>Use localhost if ncSender runs on this computer</small></label><input id="ncHost" value="${esc(s.ncsender.host)}" />
        <label>Port</label><input id="ncPort" value="${esc(s.ncsender.port)}" style="width:100px" />
      </div><div id="ncFound" class="nc-found"></div>
      <div class="btn-row" style="margin-top:8px"><button id="ncTest">Test connection</button><button id="ncGet">Get settings from machine</button><button id="ncTools">Compare tool table</button></div>
      <div id="ncOut" class="nc-msg"></div>
      <p class="muted-p">ncSender must be running. If it’s on another computer, both must be on the same network.</p></section>

      <section id="sec-Feeds & speeds"><h5>FEEDS &amp; SPEEDS</h5><div class="fields">
        <label>Smart operation order<small>Rough everything first, then finish</small></label><input type="checkbox" data-s="smartOrder" ${s.smartOrder !== false ? 'checked' : ''} />
        <label>Safe first cut<small>Gentler feeds and depths — use for a new material, machine or bit</small></label><input type="checkbox" data-s="safeMode" ${s.safeMode ? 'checked' : ''} />
      </div>
      <h5>WHAT YOU TOLD ME ABOUT REAL CUTS</h5>
      ${log.length ? `<table class="grid"><tr><th>Bit / material</th><th>Feed</th><th>Speed</th><th>Ratings</th><th></th></tr>${log.map(([k, v]) => `<tr><td>${esc(k.replace(/\|/g, ' · '))}</td><td>×${v.feed.toFixed(2)}</td><td>×${v.rpm.toFixed(2)}</td><td>${v.n}</td><td><button class="ghost" data-dellog="${esc(k)}">${icon('trash', 13)}</button></td></tr>`).join('')}</table>` : '<p class="muted-p">Nothing yet. After a job, open an operation and click <b>Rate this cut</b>.</p>'}</section>

      <section id="sec-G-code & tool changes"><h5>G-CODE</h5><div class="fields">
        <label>Post processor</label><select data-p="post">${Object.entries(POSTS).map(([k, v]) => opt(k, p.post, v.name)).join('')}</select>
        <label>Units</label><select data-p="units">${opt('mm', p.units)}${opt('inch', p.units)}</select>
        <label>Spindle spin-up wait</label><div class="unit"><input data-p="spindleDelay" value="${p.spindleDelay ?? 3}" /><span>s</span></div>
      </div>
      <h5>TOOL CHANGES</h5><div class="fields">
        <label>How tool changes work</label><select data-s="toolChange">${opt('pause', s.toolChange, 'Pause and wait (re-zero Z yourself)')}${opt('probe', s.toolChange, 'Pause, then probe Z with a touch plate')}${opt('split', s.toolChange, 'One file per tool')}${opt('m6', s.toolChange, 'Send M6 (automatic / controller-managed)')}</select>
        <label>Probe position X / Y<small>In work coordinates, where the touch plate sits</small></label><div style="display:flex;gap:4px"><input data-probe="x" value="${s.probe.x}" style="width:50%" /><input data-probe="y" value="${s.probe.y}" style="width:50%" /></div>
        <label>Touch plate thickness</label><div class="unit"><input data-probe="plate" value="${s.probe.plate}" /><span>mm</span></div>
        <label>Probe speed</label><div class="unit"><input data-probe="feed" value="${s.probe.feed}" /><span>mm/min</span></div>
        <label>Max probe travel</label><div class="unit"><input data-probe="depth" value="${s.probe.depth}" /><span>mm</span></div>
      </div><p class="muted-p">${esc(toolChangeInfo())}</p></section>

      <section id="sec-Tools & data"><h5>TOOLS</h5>
        <div class="btn-row"><button id="setTools">${icon('tools', 14)}Tool library…</button><button id="tExport">${icon('download', 14)}Export tools</button><button id="tImport">${icon('upload', 14)}Import tools</button></div>
        ${backups.length ? `<p class="muted-p" style="margin-top:8px">Automatic backups:</p>${backups.map((b, i) => `<div class="plan-op"><div style="flex:1">${new Date(b.at).toLocaleString()}<small>${b.tools.length} tools</small></div><button data-restore="${i}">Restore</button></div>`).join('')}` : ''}
        <h5>PROJECTS</h5>
        <div class="btn-row"><button id="allExport">${icon('download', 14)}Export all projects</button><button id="allImport">${icon('upload', 14)}Import projects</button></div>
        <p class="muted-p" style="margin-top:8px">One file with every project and part — use it as a backup or to move to another PC.</p></section>

      <section id="sec-Keyboard"><h5>KEYBOARD SHORTCUTS</h5>${SHORTCUTS.map(([k, d]) => `<div class="stat"><span>${esc(d)}</span><kbd>${esc(k)}</kbd></div>`).join('')}</section>
      <p class="set-version" id="setVersion">Datum CAM</p>
      </div></div>`,
    foot: '<button class="primary" id="setDone">Done</button>',
  });
  fetch('/api/version').then(r => r.json()).then(v => { const el = dlg.querySelector('#setVersion'); if (el && v.version) el.textContent = 'Datum CAM ' + v.version; }).catch(() => {});
  const save = () => { persistSoon(); updateTotals(); renderTree(); };
  dlg.querySelectorAll('[data-sec]').forEach(a => a.onclick = () => dlg.querySelector(`[id="sec-${a.dataset.sec}"]`).scrollIntoView({ behavior: 'smooth' }));
  dlg.querySelectorAll('[data-s]').forEach(el => el.onchange = () => {
    const k = el.dataset.s, v = el.type === 'checkbox' ? el.checked : el.value;
    if (k === 'theme') { state.theme = v; applyTheme(); }
    else if (k === 'provider') setProvider(v);
    else s[k] = k === 'fixtureClearance' ? Number(v) || 0 : v;
    save();
  });
  dlg.querySelectorAll('[data-m]').forEach(el => el.onchange = () => { m[el.dataset.m] = el.dataset.m === 'junction' ? Number(el.value) : el.value; save(); });
  dlg.querySelectorAll('[data-acc]').forEach(el => el.onchange = () => { m.accel[el.dataset.acc] = Number(el.value) || m.accel[el.dataset.acc]; save(); });
  dlg.querySelectorAll('[data-p]').forEach(el => el.onchange = () => { p[el.dataset.p] = el.dataset.p === 'spindleDelay' ? Number(el.value) : el.value; save(); });
  dlg.querySelectorAll('[data-probe]').forEach(el => el.onchange = () => { s.probe[el.dataset.probe] = Number(el.value); save(); });
  dlg.querySelectorAll('[data-dellog]').forEach(b => b.onclick = () => { delete state.cutLog[b.dataset.dellog]; save(); openSettings('Feeds & speeds'); });
  const ncApplyCfg = () => {
    const c = s.ncsender;
    c.enabled = dlg.querySelector('#ncOn').checked;
    c.host = dlg.querySelector('#ncHost').value.trim() || 'localhost';
    c.port = Number(dlg.querySelector('#ncPort').value) || 8090;
    persistSoon(); ncPoll();
  };
  ['#ncOn', '#ncHost', '#ncPort'].forEach(id => dlg.querySelector(id).onchange = ncApplyCfg);
  dlg.querySelector('#ncFind').onclick = async () => {
    const box = dlg.querySelector('#ncFound'), btn = dlg.querySelector('#ncFind');
    btn.disabled = true; box.innerHTML = '<p class="muted-p"><span class="spinner"></span> Looking for ncSender… this can take about 10 seconds.</p>';
    const r = await ncCall('discover', { host: false });
    btn.disabled = false;
    const found = r.ok ? (r.found || []) : [];
    if (!found.length) { box.innerHTML = '<p class="warn-txt">Couldn’t find ncSender on this computer or your network. Make sure it’s running, or type the address of the computer it runs on below.</p>'; return; }
    box.innerHTML = '<p class="muted-p">Found — click one to use it:</p>' + found.map((f, i) => `<button data-nf="${i}">${esc(f.label || f.host)} — ${esc(f.host)}:${esc(f.port)}</button>`).join('');
    box.querySelectorAll('[data-nf]').forEach(b => b.onclick = () => {
      const f = found[+b.dataset.nf];
      dlg.querySelector('#ncHost').value = f.host; dlg.querySelector('#ncPort').value = f.port; dlg.querySelector('#ncOn').checked = true;
      ncApplyCfg(); box.innerHTML = `<p class="ok-txt">Using ${esc(f.host)}:${esc(f.port)}.</p>`;
    });
  };
  dlg.querySelector('#ncTest').onclick = async () => {
    ncApplyCfg();
    const out = dlg.querySelector('#ncOut');
    out.innerHTML = '<span class="spinner"></span> Testing…';
    const d = ncDescribe(await ncCall('status'));
    out.innerHTML = `<span class="${d.cls}-txt">${d.cls === 'ok' ? '● ' : ''}${esc(d.text)}</span>`;
  };
  dlg.querySelector('#ncGet').onclick = () => { ncApplyCfg(); ncGetMachineSettings(() => openSettings('ncSender')); };
  dlg.querySelector('#ncTools').onclick = () => { ncApplyCfg(); ncCompareTools(dlg.querySelector('#ncOut')); };
  dlg.querySelector('#setMachine').onclick = () => { closeModal(); openMachineDialog(); };
  dlg.querySelector('#setTools').onclick = () => { closeModal(); openToolDialog(); };
  dlg.querySelector('#calib').onclick = () => {
    const real = parseTime(dlg.querySelector('#realTime').value);
    if (!real || !est.seconds) return toast('Type the real time as mm:ss (or h:mm:ss)', 'warn');
    const base = est.seconds / (m.timeFactor || 1);
    m.timeFactor = Math.min(5, Math.max(0.2, real / base));
    regenStats(); save(); toast(`Run times calibrated (×${m.timeFactor.toFixed(2)})`, 'ok'); openSettings('Machine & run time');
  };
  dlg.querySelector('#calibReset').onclick = () => { m.timeFactor = 1; regenStats(); save(); openSettings('Machine & run time'); };
  dlg.querySelector('#tExport').onclick = () => downloadBlob(new Blob([JSON.stringify({ format: 'datum-cam-tools', tools: state.tools }, null, 2)], { type: 'application/json' }), 'datum-cam-tools.json');
  dlg.querySelector('#tImport').onclick = () => pickFile('.json', async f => {
    const o = JSON.parse(await f.text());
    const list = o.tools || o;
    if (!Array.isArray(list)) throw new Error('Not a tool library file');
    backupTools();
    state.tools = list; persist(); toast(`Imported ${list.length} tools`, 'ok'); openSettings('Tools & data');
  });
  dlg.querySelectorAll('[data-restore]').forEach(b => b.onclick = () => { backupTools(); state.tools = structuredClone(backups[+b.dataset.restore].tools); persist(); toast('Tool library restored', 'ok'); openSettings('Tools & data'); });
  dlg.querySelector('#allExport').onclick = exportAllProjects;
  dlg.querySelector('#allImport').onclick = () => pickFile('.json', importProjectsBundle);
  dlg.querySelector('#setDone').onclick = closeModal;
  if (section) setTimeout(() => dlg.querySelector(`[id="sec-${section}"]`)?.scrollIntoView(), 30);
}
function regenStats() {
  for (const op of state.ops) if (op.status === 'ok' && op.moves) op.stats = { ...op.stats, ...estimateTime(op.moves, op.feeds, state.machine.limits.rapid, dynamics()) };
  updateTotals(); renderTree(); renderProps();
}
function pickFile(accept, fn) {
  const fi = $('#fileInput'); fi.accept = accept; fi.value = '';
  fi.onchange = async () => { if (!fi.files[0]) return; try { await fn(fi.files[0]); } catch (e) { toast(e.message, 'err'); } };
  fi.click();
}
function backupTools() {
  const b = JSON.parse(localStorage.getItem('datum.toolBackups') || '[]');
  const last = b[0];
  if (last && JSON.stringify(last.tools) === JSON.stringify(state.tools)) return;
  b.unshift({ at: Date.now(), tools: structuredClone(state.tools) });
  localStorage.setItem('datum.toolBackups', JSON.stringify(b.slice(0, 10)));
}
async function exportAllProjects() {
  persist();
  const out = { format: 'datum-cam-bundle', version: 1, global: JSON.parse(localStorage.getItem('datum.global') || '{}'), projects: [] };
  for (const p of projects.list) {
    const proj = JSON.parse(localStorage.getItem('datum.project.' + p.id) || '{}');
    const pf = await store.get(partKey(p.id));
    out.projects.push({ name: p.name, project: proj, partData: pf ? await blobToB64(pf.blob) : null });
  }
  downloadBlob(new Blob([JSON.stringify(out)], { type: 'application/json' }), `datum-cam-all-projects-${new Date().toISOString().slice(0, 10)}.json`);
  toast(`Exported ${out.projects.length} projects`, 'ok');
}
async function importProjectsBundle(f) {
  const o = JSON.parse(await f.text());
  if (o.format !== 'datum-cam-bundle') throw new Error('Not a Datum CAM projects file');
  let last = null;
  for (const p of o.projects) {
    const id = uid();
    if (p.partData && p.project.part) await store.put(partKey(id), { name: p.project.part.name, blob: await (await fetch(p.partData)).blob() });
    localStorage.setItem('datum.project.' + id, JSON.stringify(p.project));
    projects.list.push({ id, name: p.name }); last = id;
  }
  if (last) await switchProject(last);
  toast(`Imported ${o.projects.length} projects`, 'ok');
}

// ------------------------------------------------------------------ zero point wizard
const ZERO_SPOTS = {
  'top-front-left': { label: 'Top, front-left corner', at: [0, 0, 1], how: 'Jog to the front-left corner of the stock’s top face. Touch off X and Y on the left and front edges (edge finder or probe), and Z on the top surface.' },
  'top-front-right': { label: 'Top, front-right corner', at: [1, 0, 1], how: 'Touch off X on the right edge, Y on the front edge, Z on top.' },
  'top-back-left': { label: 'Top, back-left corner', at: [0, 1, 1], how: 'Touch off X on the left edge, Y on the back edge, Z on top.' },
  'top-back-right': { label: 'Top, back-right corner', at: [1, 1, 1], how: 'Touch off X on the right edge, Y on the back edge, Z on top.' },
  'top-center': { label: 'Top, centre', at: [0.5, 0.5, 1], how: 'Find the centre of the stock (probe both X edges and both Y edges, or measure), Z on the top surface.' },
  'bottom-front-left': { label: 'Bottom, front-left (spoilboard)', at: [0, 0, 0], how: 'X/Y at the front-left corner, Z zeroed on the spoilboard/table — handy when stock thickness varies.' },
  'bottom-center': { label: 'Bottom, centre', at: [0.5, 0.5, 0], how: 'X/Y at the stock centre, Z on the spoilboard/table.' },
  'part origin': { label: 'Part’s own origin', at: null, how: 'Uses the origin of the imported model (its 0,0,0). Only pick this if you know where that is on your stock.' },
};
function zeroSVG(at, on) {
  // little isometric block with the chosen corner marked
  const P = (x, y, z) => [60 + (x - y) * 48, 70 + (x + y) * 22 - z * 38];
  const pts = (a) => a.map(p => P(...p).join(',')).join(' ');
  const top = pts([[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]), front = pts([[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]]), side = pts([[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]]);
  // view from the front-left: y goes "into" the screen
  const dot = at ? P(at[0], at[1], at[2]) : null;
  return `<svg viewBox="0 0 130 120" width="130" height="110"><polygon points="${front}" fill="var(--panel3)" stroke="var(--line2)"/><polygon points="${side}" fill="var(--panel2)" stroke="var(--line2)"/><polygon points="${top}" fill="var(--field)" stroke="var(--line2)"/>
    ${dot ? `<circle cx="${dot[0]}" cy="${dot[1]}" r="6" fill="${on ? 'var(--accent)' : '#ffd60a'}" stroke="#000" stroke-width="1"/>` : '<text x="65" y="115" text-anchor="middle" font-size="10" fill="var(--muted)">model origin</text>'}</svg>`;
}
function openZeroWizard() {
  if (!state.part) return toast('Import a part first', 'warn');
  const cur = state.stock.wcs;
  const dlg = modal({
    title: 'Where will you zero the machine?', iconName: 'pick',
    body: `<p class="muted-p">Pick the spot you’ll touch off on. Datum CAM writes the G-code so that spot is X0 Y0 Z0 (G54). The yellow dot in the 3D view shows it.</p>
      <div class="zero-grid">${Object.entries(ZERO_SPOTS).map(([k, z]) => `<div class="zero-card ${k === cur ? 'on' : ''}" data-z="${k}">${zeroSVG(z.at, k === cur)}<b>${esc(z.label)}</b></div>`).join('')}</div>
      <div class="ai-card" id="zeroHow"><b>How to zero:</b> ${esc(ZERO_SPOTS[cur]?.how || '')}</div>`,
    foot: '<button class="primary" id="zDone">Use this zero point</button>',
  });
  dlg.querySelectorAll('[data-z]').forEach(c => c.onclick = () => {
    state.stock.wcs = c.dataset.z;
    refreshScene(); renderTree(); persistSoon();
    closeModal(); openZeroWizard();
  });
  dlg.querySelector('#zDone').onclick = () => { closeModal(); for (const op of state.ops) if (op.moves) op.status = 'ok'; toast(`Zero point: ${ZERO_SPOTS[state.stock.wcs].label}`, 'ok'); };
}

// ------------------------------------------------------------------ stock thickness
function stockThickness() { const s = stockBox(); return s ? s.zmax - s.zmin : 0; }
function openThicknessDialog() {
  if (!state.part) return toast('Import a part first', 'warn');
  const b = state.part.bounds, partH = b.zmax - b.zmin;
  const dlg = modal({
    title: 'Real stock thickness', iconName: 'cube', narrow: true,
    body: `<p class="muted-p">Measured your board and it’s not what the design says? Type the real thickness — every operation updates, including ones that cut to the bottom of the stock.</p>
      <div class="fields"><label>Current stock thickness</label><b>${stockThickness().toFixed(2)} mm</b>
      <label>Part height</label><span>${partH.toFixed(2)} mm</span>
      <label>Measured thickness</label><div class="unit"><input id="thk" value="${stockThickness().toFixed(2)}" /><span>mm</span></div>
      <label>Extra material goes</label><select id="thkWhere"><option value="top">On top (face it off)</option><option value="bottom">Underneath (part sits higher)</option></select></div>`,
    foot: '<button id="thkNo">Cancel</button><button class="primary" id="thkOk">Update all operations</button>',
  });
  dlg.querySelector('#thkNo').onclick = closeModal;
  dlg.querySelector('#thkOk').onclick = async () => {
    const t = Number(dlg.querySelector('#thk').value);
    if (!(t > 0)) return toast('Type a thickness in mm', 'warn');
    if (t < partH - 1e-6) return toast(`The part is ${partH.toFixed(2)} mm tall — the stock can’t be thinner`, 'err');
    applyThickness(t, dlg.querySelector('#thkWhere').value);
    closeModal();
    await generateAll();
  };
}
function applyThickness(t, where = 'top') {
  const s = state.stock, partH = state.part.bounds.zmax - state.part.bounds.zmin;
  if (s.mode === 'fixed') { s.fixed[2] = t; }
  const extra = t - partH;
  if (where === 'bottom') { s.top = Math.min(Number(s.top) || 0, extra); s.bottom = extra - s.top; }
  else { s.bottom = Math.min(Number(s.bottom) || 0, extra); s.top = extra - s.bottom; }
  if (s.mode === 'fixed') s.top = Math.max(0, t - partH - (Number(s.bottom) || 0));
  setupChanged();
}

// ------------------------------------------------------------------ flip job (two-sided parts)
function openFlipJob() {
  if (!state.part) return toast('Import a part first', 'warn');
  const sb = stockBox(), pb = state.part.bounds;
  const dlg = modal({
    title: 'Add flipped setup — machine both sides', iconName: 'setup', narrow: true,
    body: `<p class="muted-p">Adds two alignment-pin holes to this side, then adds a new setup (next work offset) with the part flipped over. Drop dowel pins into the holes and the second side lines up exactly.</p>
      <div class="fields">
        <label>Flip the part</label><select id="fAxis"><option value="y">Left ↔ right (around the Y axis)</option><option value="x">Front ↔ back (around the X axis)</option></select>
        <label>Pin diameter</label><div class="unit"><input id="fDia" value="6" /><span>mm</span></div>
        <label>Pin holes go into the spoilboard</label><div class="unit"><input id="fDepth" value="6" /><span>mm</span></div>
      </div><div id="fMsg"></div>`,
    foot: '<button id="fNo">Cancel</button><button class="primary" id="fOk">Add flipped setup</button>',
  });
  dlg.querySelector('#fNo').onclick = closeModal;
  dlg.querySelector('#fOk').onclick = async () => {
    const axis = dlg.querySelector('#fAxis').value, dia = Number(dlg.querySelector('#fDia').value) || 6, depth = Number(dlg.querySelector('#fDepth').value) || 6;
    // pins sit on the flip axis, in the margin between the part and the stock edge
    const cx = (sb.xmin + sb.xmax) / 2, cy = (sb.ymin + sb.ymax) / 2;
    const marginA = axis === 'y' ? pb.ymin - sb.ymin : pb.xmin - sb.xmin, marginB = axis === 'y' ? sb.ymax - pb.ymax : sb.xmax - pb.xmax;
    const need = dia + 2;
    if (marginA < need || marginB < need) {
      dlg.querySelector('#fMsg').innerHTML = `<div class="err-line">There isn’t room for the pins: the stock needs at least ${need} mm of extra material ${axis === 'y' ? 'in front of and behind' : 'left and right of'} the part. Increase the stock’s side offset (Setup) and try again.</div>`;
      return;
    }
    const pins = axis === 'y'
      ? [[cx, sb.ymin + marginA / 2], [cx, sb.ymax - marginB / 2]]
      : [[sb.xmin + marginA / 2, cy], [sb.xmax - marginB / 2, cy]];
    const pinTool = state.tools.filter(t => ['drill', 'flat'].includes(t.type) && t.diameter <= dia + 1e-6).sort((a, b) => b.diameter - a.diameter)[0];
    if (!pinTool) return toast(`Add a drill or end mill of Ø${dia} mm or smaller to the tool library first`, 'warn');
    // a bit the same size as the pin just drills (pecks) straight down; a smaller end mill spirals the hole out
    const pinType = Math.abs(pinTool.diameter - dia) < 0.05 ? 'drill' : 'bore';
    const pinOp = addOp(pinType, { name: `Alignment pin holes Ø${dia}`, toolId: pinTool.id, noSelect: true, noGenerate: true,
      params: { holeSelect: 'picked points', path: pins.map(p => [+p[0].toFixed(3), +p[1].toFixed(3), sb.zmax]), top: sb.zmax, bottom: sb.zmin - depth, ...(pinType === 'drill' ? { cycle: 'peck' } : {}) } });
    if (pinType === 'bore') pinOp.params.holeSelect = 'picked points';
    state.ops.splice(state.ops.indexOf(pinOp), 1); state.ops.unshift(pinOp);   // pins first, while the stock is solid
    renderTree(); persist();
    await generateOp(pinOp);
    // side 2: a new setup in this project - same part rotated 180° around the flip axis; stock top/bottom swap
    const side1 = activeSetup();
    const rot = [...state.part.rotation]; rot[axis === 'y' ? 1 : 0] = (rot[axis === 'y' ? 1 : 0] + 180) % 360;
    const su = addSetup({ flipped: true, rotation: rot, stock: { ...structuredClone(state.stock), top: state.stock.bottom, bottom: state.stock.top }, fixtures: [], name: `${side1.name} – side 2` });
    persist();
    closeModal();
    await switchSetup(su.id);
    modal({
      title: 'Flipped setup ready', iconName: 'check', narrow: true,
      body: `<ol class="steps">
        <li>Run <b>${esc(side1.name)}</b> (${esc(side1.workOffset)}) as usual. The first operation drills two pin holes (Ø${dia}) through the stock and ${depth} mm into the spoilboard.</li>
        <li>When side 1 is done, <b>don’t touch the X/Y zero</b>. Unclamp, flip the stock ${axis === 'y' ? 'left-to-right' : 'front-to-back'} and drop dowel pins through the holes into the spoilboard.</li>
        <li>Clamp it down. Re-zero <b>Z only</b> on the new top surface.</li>
        <li><b>${esc(su.name)}</b> (${esc(su.workOffset)}) is now open — add toolpaths (or use AI Toolpaths) and run it.</li></ol>`,
      foot: `<button class="primary" id="flClose">OK</button>`,
    });
    $('#flClose').onclick = closeModal;
  };
}

// ------------------------------------------------------------------ nesting (sheet goods)
function openNesting() {
  if (!state.part) return toast('Import a part first', 'warn');
  const pb = state.part.bounds, w = pb.xmax - pb.xmin, l = pb.ymax - pb.ymin;
  const dlg = modal({
    title: 'Nest copies on a sheet', iconName: 'cube', narrow: true,
    body: `<p class="muted-p">Packs copies of this part onto a sheet in rows (with an optional 90° turn when more fit). Makes a new project with the whole sheet as one job.</p>
      <div class="fields">
        <label>Sheet width (X)</label><div class="unit"><input id="nW" value="600" /><span>mm</span></div>
        <label>Sheet length (Y)</label><div class="unit"><input id="nL" value="400" /><span>mm</span></div>
        <label>Sheet thickness</label><div class="unit"><input id="nT" value="${(pb.zmax - pb.zmin).toFixed(1)}" /><span>mm</span></div>
        <label>Gap between parts<small>At least the bit diameter + 2 mm</small></label><div class="unit"><input id="nG" value="10" /><span>mm</span></div>
        <label>Edge margin</label><div class="unit"><input id="nM" value="10" /><span>mm</span></div>
        <label>How many</label><input id="nN" placeholder="blank = fill the sheet" />
        <label>Allow 90° rotation</label><input type="checkbox" id="nR" checked />
      </div><div id="nInfo" class="box"></div>`,
    foot: '<button id="nNo">Cancel</button><button class="primary" id="nOk">Create nested sheet</button>',
  });
  const calc = () => {
    const W = +dlg.querySelector('#nW').value, L = +dlg.querySelector('#nL').value, G = +dlg.querySelector('#nG').value, M = +dlg.querySelector('#nM').value;
    const fit = (pw, pl) => ({ nx: Math.max(0, Math.floor((W - 2 * M + G) / (pw + G))), ny: Math.max(0, Math.floor((L - 2 * M + G) / (pl + G))) });
    const a = fit(w, l), b = dlg.querySelector('#nR').checked ? fit(l, w) : { nx: 0, ny: 0 };
    const rot = b.nx * b.ny > a.nx * a.ny;
    const g = rot ? b : a;
    const want = Number(dlg.querySelector('#nN').value) || g.nx * g.ny;
    const n = Math.min(want, g.nx * g.ny);
    dlg.querySelector('#nInfo').innerHTML = g.nx * g.ny ? `Fits <b>${g.nx * g.ny}</b> parts (${g.nx} × ${g.ny}${rot ? ', turned 90°' : ''}). Placing <b>${n}</b>.${want > g.nx * g.ny ? ' <span class="warn-txt">Not all requested copies fit.</span>' : ''}` : '<span class="bad-txt">The part doesn’t fit on this sheet.</span>';
    return { ...g, rot, n, W, L, G, M };
  };
  dlg.querySelectorAll('input').forEach(i => i.oninput = calc);
  calc();
  dlg.querySelector('#nNo').onclick = closeModal;
  dlg.querySelector('#nOk').onclick = async () => {
    const c = calc();
    if (!c.n) return;
    const T = +dlg.querySelector('#nT').value;
    const base = state.part.geometry.clone();
    if (c.rot) { base.rotateZ(Math.PI / 2); base.computeBoundingBox(); base.translate(-base.boundingBox.min.x, -base.boundingBox.min.y, 0); }
    base.computeBoundingBox();
    const bw = base.boundingBox.max.x, bl = base.boundingBox.max.y;
    const parts = [];
    for (let k = 0; k < c.n; k++) {
      const i = k % c.nx, j = Math.floor(k / c.nx);
      const g = base.clone(); g.translate(c.M + i * (bw + c.G), c.M + j * (bl + c.G), 0); parts.push(g);
    }
    const merged = mergeGeometries(parts.map(g => { const n = g.index ? g.toNonIndexed() : g; for (const k of Object.keys(n.attributes)) if (k !== 'position') n.deleteAttribute(k); return n; }));
    // a tiny marker triangle at the sheet's far corner keeps the full sheet size when the part is re-normalised
    const name = `${activeProject().name} – nested ×${c.n}`;
    closeModal();
    await createProjectFromGeometry(name, merged, {
      stock: { mode: 'fixed', side: 0, top: 0, bottom: Math.max(0, T - (state.part.bounds.zmax - state.part.bounds.zmin)), fixed: [c.W, c.L, T], wcs: 'top-front-left' },
      material: state.material,
    });
    toast(`Nested ${c.n} parts on a ${c.W} × ${c.L} mm sheet`, 'ok');
  };
}

// ------------------------------------------------------------------ 2D drawing import (SVG / DXF) with check-up
function parseDXF(text) {
  const lines = text.split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) pairs.push([parseInt(lines[i].trim(), 10), lines[i + 1].trim()]);
  let units = null;
  for (let i = 0; i < pairs.length - 2; i++) if (pairs[i][0] === 9 && pairs[i][1] === '$INSUNITS') { units = { 1: 'inch', 4: 'mm', 5: 'cm', 6: 'm' }[parseInt(pairs[i + 1][1], 10)] || null; break; }
  const polys = [];
  const arcPts = (cx, cy, r, a0, a1) => {
    if (a1 <= a0) a1 += 360;
    const n = Math.max(8, Math.ceil((a1 - a0) / 5)), out = [];
    for (let k = 0; k <= n; k++) { const a = (a0 + (a1 - a0) * k / n) * Math.PI / 180; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    return out;
  };
  const bulgeArc = (p, q, b) => {
    // arc between p and q with DXF bulge b (tan(θ/4))
    const th = 4 * Math.atan(b), d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (Math.abs(b) < 1e-9 || d < 1e-9) return [q];
    const r = d / (2 * Math.sin(th / 2));
    const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2, h = Math.sqrt(Math.max(0, r * r - d * d / 4)) * Math.sign(b) * (Math.abs(th) > Math.PI ? -1 : 1);
    const ux = -(q[1] - p[1]) / d, uy = (q[0] - p[0]) / d;
    const cx = mx + ux * h, cy = my + uy * h;
    const a0 = Math.atan2(p[1] - cy, p[0] - cx); let a1 = Math.atan2(q[1] - cy, q[0] - cx);
    if (b > 0 && a1 < a0) a1 += 2 * Math.PI; if (b < 0 && a1 > a0) a1 -= 2 * Math.PI;
    const n = Math.max(4, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 36))), out = [];
    for (let k = 1; k <= n; k++) { const a = a0 + (a1 - a0) * k / n; out.push([cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a)]); }
    return out;
  };
  let i = pairs.findIndex(p => p[0] === 2 && p[1] === 'ENTITIES');
  if (i < 0) i = 0;
  while (i < pairs.length) {
    if (pairs[i][0] !== 0) { i++; continue; }
    const type = pairs[i][1]; i++;
    const ent = [];
    while (i < pairs.length && pairs[i][0] !== 0) ent.push(pairs[i++]);
    const g = c => ent.filter(e => e[0] === c).map(e => parseFloat(e[1]));
    const g1 = (c, d = 0) => { const v = g(c); return v.length ? v[0] : d; };
    if (type === 'LINE') polys.push({ pts: [[g1(10), g1(20)], [g1(11), g1(21)]], closed: false });
    else if (type === 'CIRCLE') polys.push({ pts: arcPts(g1(10), g1(20), g1(40), 0, 360).slice(0, -1), closed: true });
    else if (type === 'ARC') polys.push({ pts: arcPts(g1(10), g1(20), g1(40), g1(50), g1(51)), closed: false });
    else if (type === 'LWPOLYLINE') {
      const xs = g(10), ys = g(20), closed = (g1(70) & 1) === 1;
      // bulges follow their vertex; collect in order
      const verts = []; let cur = null;
      for (const [c, v] of ent) { if (c === 10) { cur = { x: +v, y: 0, b: 0 }; verts.push(cur); } else if (c === 20 && cur) cur.y = +v; else if (c === 42 && cur) cur.b = +v; }
      const pts = [];
      verts.forEach((v, k) => { const p = [v.x, v.y]; if (!k) pts.push(p); const nx = verts[k + 1] || (closed ? verts[0] : null); if (nx) pts.push(...bulgeArc(p, [nx.x, nx.y], v.b)); });
      if (closed && pts.length > 1) pts.pop();
      if (xs.length === ys.length && pts.length >= 2) polys.push({ pts, closed });
    } else if (type === 'POLYLINE') {
      const closed = (g1(70) & 1) === 1; const pts = [];
      while (i < pairs.length && !(pairs[i][0] === 0 && pairs[i][1] === 'SEQEND')) {
        if (pairs[i][0] === 0 && pairs[i][1] === 'VERTEX') {
          i++; let x = 0, y = 0;
          while (i < pairs.length && pairs[i][0] !== 0) { if (pairs[i][0] === 10) x = +pairs[i][1]; if (pairs[i][0] === 20) y = +pairs[i][1]; i++; }
          pts.push([x, y]);
        } else i++;
      }
      if (pts.length >= 2) polys.push({ pts, closed });
    } else if (type === 'SPLINE') {
      const xs = g(11).length ? g(11) : g(10), ys = g(21).length ? g(21) : g(20);
      const pts = xs.map((x, k) => [x, ys[k]]).filter(p => isFinite(p[1]));
      if (pts.length >= 2) polys.push({ pts, closed: (g1(70) & 1) === 1 });
    } else if (type === 'EOF') break;
  }
  return { polys, units };
}
async function parseSVG(text) {
  const { SVGLoader } = await import('three/addons/loaders/SVGLoader.js');
  const data = new SVGLoader().parse(text);
  const polys = [];
  for (const path of data.paths) for (const sp of path.subPaths) {
    const pts = sp.getPoints(24).map(v => [v.x, -v.y]); // SVG y goes down
    if (pts.length < 2) continue;
    const closed = sp.autoClose || Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-6;
    if (closed && pts.length > 2) pts.pop();
    polys.push({ pts, closed });
  }
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  const wAttr = doc.getAttribute('width') || '', vb = (doc.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  let units = null, scale = null;
  const m = /^([\d.]+)\s*(mm|cm|in|pt|px)?$/.exec(wAttr.trim());
  if (m && vb.length === 4 && vb[2] > 0) {
    const w = parseFloat(m[1]), u = m[2] || 'px';
    const mm = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, px: 25.4 / 96 }[u] * w;
    scale = mm / vb[2]; units = u === 'px' ? null : 'mm-from-svg';
  }
  return { polys, units, svgScale: scale };
}
// join open pieces whose ends touch (within tol) into longer chains; close chains that meet themselves
function joinPolys(polys, tol) {
  const closed = polys.filter(p => p.closed).map(p => ({ pts: p.pts, closed: true }));
  let open = polys.filter(p => !p.closed).map(p => p.pts.slice());
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let a = 0; a < open.length && !changed; a++) for (let b = 0; b < open.length && !changed; b++) {
      if (a === b) continue;
      const A = open[a], B = open[b];
      let joined = null;
      if (d(A[A.length - 1], B[0]) <= tol) joined = [...A, ...B.slice(1)];
      else if (d(A[A.length - 1], B[B.length - 1]) <= tol) joined = [...A, ...B.slice(0, -1).reverse()];
      else if (d(A[0], B[0]) <= tol) joined = [...A.slice().reverse(), ...B.slice(1)];
      if (joined) { open = open.filter((_, k) => k !== a && k !== b); open.push(joined); changed = true; }
    }
  }
  const stillOpen = [];
  for (const p of open) {
    if (p.length > 2 && d(p[0], p[p.length - 1]) <= tol) closed.push({ pts: p.slice(0, -1), closed: true });
    else stillOpen.push({ pts: p, closed: false });
  }
  return { closed, open: stillOpen };
}
function polyArea(pts) { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < (b[0] - a[0]) * (pt[1] - a[1]) / (b[1] - a[1] + 1e-12) + a[0]) inside = !inside;
  }
  return inside;
}
// closed loops → THREE.Shapes with holes (even nesting depth = solid, odd = hole)
function loopsToShapes(loops) {
  const L = loops.map(p => ({ pts: p.pts, area: Math.abs(polyArea(p.pts)) })).sort((a, b) => b.area - a.area);
  for (const l of L) {
    l.parent = null; l.depth = 0;
    for (const o of L) if (o !== l && o.area > l.area && pointInPoly(l.pts[0], o.pts)) { if (!l.parent || o.area < l.parent.area) l.parent = o; }
  }
  for (const l of L) { let d = 0, p = l.parent; while (p) { d++; p = p.parent; } l.depth = d; }
  const shapes = [];
  for (const l of L.filter(x => x.depth % 2 === 0)) {
    const pts = polyArea(l.pts) < 0 ? l.pts.slice().reverse() : l.pts;
    const sh = new THREE.Shape(pts.map(p => new THREE.Vector2(p[0], p[1])));
    for (const h of L.filter(x => x.parent === l)) {
      const hp = polyArea(h.pts) > 0 ? h.pts.slice().reverse() : h.pts;
      sh.holes.push(new THREE.Path(hp.map(p => new THREE.Vector2(p[0], p[1]))));
    }
    shapes.push(sh);
  }
  return shapes;
}
function extrude(shapes, z0, h) {
  const g = new THREE.ExtrudeGeometry(shapes, { depth: h, bevelEnabled: false, curveSegments: 24 });
  g.translate(0, 0, z0);
  return g;
}
// Build a part from 2D shapes. mode: 'cutout' | 'pockets' | 'raised'
function buildFrom2D(loops, { mode, thickness, depth, margin, mirror }) {
  let pts = loops.map(l => ({ pts: l.pts.map(p => [mirror ? -p[0] : p[0], p[1]]) }));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of pts) for (const p of l.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  const off = mode === 'cutout' ? 0 : margin;
  pts = pts.map(l => ({ pts: l.pts.map(p => [p[0] - x0 + off, p[1] - y0 + off]) }));
  const W = x1 - x0 + 2 * off, Lh = y1 - y0 + 2 * off;
  const shapes = loopsToShapes(pts);
  const parts = [];
  if (mode === 'cutout') parts.push(extrude(shapes, 0, thickness));
  else if (mode === 'pockets') {
    parts.push(extrude([new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(W, 0), new THREE.Vector2(W, Lh), new THREE.Vector2(0, Lh)])], 0, thickness - depth));
    const board = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(W, 0), new THREE.Vector2(W, Lh), new THREE.Vector2(0, Lh)]);
    for (const s of shapes) board.holes.push(new THREE.Path(s.getPoints().slice().reverse()));
    parts.push(extrude([board], thickness - depth, depth));
    // islands inside letters (e.g. the middle of an "O") stay at full height
    for (const s of shapes) for (const h of s.holes) parts.push(extrude([new THREE.Shape(h.getPoints())], thickness - depth, depth));
  } else {
    parts.push(extrude([new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(W, 0), new THREE.Vector2(W, Lh), new THREE.Vector2(0, Lh)])], 0, thickness - depth));
    parts.push(extrude(shapes, thickness - depth, depth));
  }
  return mergeGeometries(parts.map(g => { const n = g.index ? g.toNonIndexed() : g; for (const k of Object.keys(n.attributes)) if (k !== 'position') n.deleteAttribute(k); return n; }));
}
async function readDrawing(file) {
  const text = await file.text();
  const ext = file.name.split('.').pop().toLowerCase();
  return ext === 'svg' ? parseSVG(text) : parseDXF(text);
}
function drawPreview(canvas, closed, open) {
  const ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  const all = [...closed, ...open].flatMap(l => l.pts);
  if (!all.length) return;
  const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const s = Math.min((W - 20) / Math.max(1e-9, x1 - x0), (H - 20) / Math.max(1e-9, y1 - y0));
  const T = p => [10 + (p[0] - x0) * s, H - 10 - (p[1] - y0) * s];
  const css = getComputedStyle(document.documentElement);
  const line = (l, color, close) => { ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath(); l.pts.forEach((p, i) => { const q = T(p); i ? ctx.lineTo(...q) : ctx.moveTo(...q); }); if (close) ctx.closePath(); ctx.stroke(); };
  closed.forEach(l => line(l, css.getPropertyValue('--accent').trim() || '#4aa3d8', true));
  open.forEach(l => { line(l, '#ff453a', false); const a = T(l.pts[0]), b = T(l.pts[l.pts.length - 1]); ctx.fillStyle = '#ff453a'; for (const q of [a, b]) { ctx.beginPath(); ctx.arc(q[0], q[1], 3, 0, 7); ctx.fill(); } });
}
async function openImport2D(file, preset = {}) {
  const parsed = await readDrawing(file);
  const isSvg = file.name.toLowerCase().endsWith('.svg');
  let unit = parsed.svgScale ? 'svg' : parsed.units || (isSvg ? 'px96' : 'mm');
  const scaleOf = u => ({ mm: 1, cm: 10, m: 1000, inch: 25.4, px96: 25.4 / 96, px72: 25.4 / 72, svg: parsed.svgScale || 25.4 / 96 }[u]);
  const dlg = modal({
    title: `Import drawing — ${esc(file.name)}`, iconName: 'upload',
    body: `<div class="cols"><div>
        <canvas id="d2Prev" width="420" height="300" class="d2-canvas"></canvas>
        <div id="d2Info" class="box"></div></div><div>
      <div class="fields">
        <label>Units in the file<small>${parsed.units || parsed.svgScale ? 'Detected from the file' : 'Not stored in the file — check the size'}</small></label>
        <select id="d2U">${[['svg', 'From the SVG (width/viewBox)'], ['mm', 'Millimetres'], ['cm', 'Centimetres'], ['inch', 'Inches'], ['px96', 'Pixels at 96 dpi (Inkscape, Illustrator CC)'], ['px72', 'Pixels at 72 dpi (older Illustrator)'], ['m', 'Metres']].filter(([k]) => k !== 'svg' || parsed.svgScale).map(([k, n]) => `<option value="${k}" ${k === unit ? 'selected' : ''}>${n}</option>`).join('')}</select>
        <label>Close gaps up to<small>Joins lines whose ends almost touch</small></label><div class="unit"><input id="d2Tol" value="0.2" /><span>mm</span></div>
        <label>Scale to width (optional)</label><div class="unit"><input id="d2W" placeholder="keep" /><span>mm</span></div>
        <label>Make</label><select id="d2Mode"><option value="cutout">Cut-out parts (shapes cut from a board)</option><option value="pockets">Pockets / engraving in a board</option><option value="raised">Raised shapes on a board</option></select>
        <label>Board thickness</label><div class="unit"><input id="d2T" value="${preset.thickness ?? 12}" /><span>mm</span></div>
        <label>Pocket / raise depth</label><div class="unit"><input id="d2D" value="${preset.depth ?? 3}" /><span>mm</span></div>
        <label>Board margin around design</label><div class="unit"><input id="d2M" value="${preset.margin ?? 10}" /><span>mm</span></div>
        <label>Mirror (flip left-right)</label><input type="checkbox" id="d2Mir" ${preset.mirror ? 'checked' : ''} />
      </div></div></div>`,
    foot: '<button id="d2No">Cancel</button><button class="primary" id="d2Ok">Import</button>',
  });
  if (preset.mode) dlg.querySelector('#d2Mode').value = preset.mode;
  let cur = null;
  const update = () => {
    unit = dlg.querySelector('#d2U').value;
    let s = scaleOf(unit);
    const tol = Number(dlg.querySelector('#d2Tol').value) || 0;
    const scaled = parsed.polys.map(p => ({ ...p, pts: p.pts.map(q => [q[0] * s, q[1] * s]) }));
    let { closed, open } = joinPolys(scaled, tol);
    const xs = closed.concat(open).flatMap(l => l.pts.map(p => p[0])), ys = closed.concat(open).flatMap(l => l.pts.map(p => p[1]));
    let w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    const want = Number(dlg.querySelector('#d2W').value);
    if (want > 0 && w > 0) { const k = want / w; closed = closed.map(l => ({ ...l, pts: l.pts.map(p => [p[0] * k, p[1] * k]) })); open = open.map(l => ({ ...l, pts: l.pts.map(p => [p[0] * k, p[1] * k]) })); w *= k; h *= k; }
    drawPreview(dlg.querySelector('#d2Prev'), closed, open);
    const sane = w > 0.5 && w < 3000;
    dlg.querySelector('#d2Info').innerHTML = `<div class="stat"><span>Size</span><b>${w.toFixed(1)} × ${h.toFixed(1)} mm</b></div>
      <div class="stat"><span>Closed shapes</span><span>${closed.length}</span></div>
      <div class="stat"><span>Open lines</span><span class="${open.length ? 'bad-txt' : ''}">${open.length}${open.length ? ' (shown in red — can’t be cut as shapes)' : ''}</span></div>
      ${!sane ? '<div class="warn-line">That size looks wrong — try a different unit setting.</div>' : ''}${open.length ? '<div class="warn-line">Raise “Close gaps up to” to join nearly-touching ends, or fix the drawing.</div>' : ''}`;
    cur = { closed, open };
  };
  dlg.querySelectorAll('input, select').forEach(el => el.addEventListener('input', update));
  update();
  dlg.querySelector('#d2No').onclick = closeModal;
  return new Promise(resolve => {
    dlg.querySelector('#d2Ok').onclick = async () => {
      if (!cur.closed.length) return toast('No closed shapes to import', 'warn');
      const opts = { mode: dlg.querySelector('#d2Mode').value, thickness: +dlg.querySelector('#d2T').value, depth: +dlg.querySelector('#d2D').value, margin: +dlg.querySelector('#d2M').value, mirror: dlg.querySelector('#d2Mir').checked };
      const geo = buildFrom2D(cur.closed, opts);
      closeModal();
      if (preset.returnGeometry) return resolve({ geo, opts, loops: cur.closed });
      const name = file.name.replace(/\.[^.]+$/, '');
      await loadPartFile(new File([geometryToSTL(geo)], `${name}.stl`), { units: 'mm' });
      state.stock = { ...state.stock, mode: 'offset', side: opts.mode === 'cutout' ? 6 : 0, top: 0, bottom: 0 };
      setupChanged();
      toast(`Imported ${cur.closed.length} shapes from ${file.name}`, 'ok');
      resolve(true);
    };
  });
}

// ------------------------------------------------------------------ V-carve inlay wizard
async function openInlayWizard() {
  const dlg = modal({
    title: 'Inlay wizard', iconName: 'engrave', narrow: true,
    body: `<p class="muted-p">Makes a matched pair from one drawing: the <b>pocket</b> carved into the base board, and the <b>plug</b> carved (mirrored) from a second board. Glue the plug in upside-down and plane it flush.</p>
      <div class="fields">
        <label>V-bit</label><select id="iBit">${state.tools.filter(t => ['vbit', 'chamfer'].includes(t.type)).map(t => `<option value="${t.id}">${esc(toolLabel(t))} ${esc(t.name || '')}</option>`).join('') || '<option value="">(a 60° V-bit will be added)</option>'}</select>
        <label>Pocket depth<small>Base board</small></label><div class="unit"><input id="iPd" value="5" /><span>mm</span></div>
        <label>Plug start depth</label><div class="unit"><input id="iSd" value="2.5" /><span>mm</span></div>
        <label>Plug flat depth</label><div class="unit"><input id="iFd" value="3" /><span>mm</span></div>
        <label>Base board thickness</label><div class="unit"><input id="iBt" value="19" /><span>mm</span></div>
        <label>Plug board thickness</label><div class="unit"><input id="iPt" value="10" /><span>mm</span></div>
      </div><div id="iMsg"></div>`,
    foot: '<button id="iNo">Cancel</button><button class="primary" id="iOk">Choose drawing (SVG / DXF)…</button>',
  });
  const check = () => {
    const pd = +dlg.querySelector('#iPd').value, sd = +dlg.querySelector('#iSd').value, fd = +dlg.querySelector('#iFd').value;
    const gap = pd - fd;
    const msgs = [];
    if (gap < 0.2) msgs.push('<div class="err-line">The plug’s flat depth must be at least 0.2 mm less than the pocket depth, or the plug bottoms out with no glue gap.</div>');
    else msgs.push(`<div class="stat"><span>Glue gap at the bottom</span><b>${gap.toFixed(2)} mm</b></div>`);
    if (sd + fd > (+dlg.querySelector('#iPt').value)) msgs.push('<div class="err-line">The plug board is thinner than start depth + flat depth.</div>');
    dlg.querySelector('#iMsg').innerHTML = msgs.join('');
    return gap >= 0.2;
  };
  dlg.querySelectorAll('input').forEach(i => i.oninput = check); check();
  dlg.querySelector('#iNo').onclick = closeModal;
  dlg.querySelector('#iOk').onclick = () => {
    if (!check()) return;
    const v = { bit: dlg.querySelector('#iBit').value, pd: +dlg.querySelector('#iPd').value, sd: +dlg.querySelector('#iSd').value, fd: +dlg.querySelector('#iFd').value, bt: +dlg.querySelector('#iBt').value, pt: +dlg.querySelector('#iPt').value };
    closeModal();
    pickFile('.svg,.dxf', async f => {
      const bit = toolById(v.bit) || ensureTool({ type: 'vbit', diameter: 12.7, angle: 60, name: '60° V-bit (inlay)' });
      const base = await openImport2D(f, { mode: 'pockets', thickness: v.bt, depth: v.pd, margin: 10, returnGeometry: true });
      if (!base) return;
      const name = f.name.replace(/\.[^.]+$/, '');
      const plugGeo = buildFrom2D(base.loops, { mode: 'raised', thickness: v.pt, depth: v.sd + v.fd, margin: 10, mirror: true });
      await createProjectFromGeometry(`${name} – inlay plug`, plugGeo, {
        stock: { ...DEFAULT_STOCK(), side: 0, top: 0, bottom: 0 },
        ops: [opInit('vcarve', bit.id, { region: 'around raised shapes (plug)', startDepth: v.sd, flatDepth: v.fd, margin: 4 }, 'Inlay plug V-carve')],
      });
      await createProjectFromGeometry(`${name} – inlay pocket`, base.geo, {
        stock: { ...DEFAULT_STOCK(), side: 0, top: 0, bottom: 0 },
        ops: [opInit('vcarve', bit.id, { region: 'recessed shapes', flatDepth: v.pd }, 'Inlay pocket V-carve')],
      });
      modal({ title: 'Inlay ready', iconName: 'check', narrow: true,
        body: `<ol class="steps"><li><b>${esc(name)} – inlay pocket</b>: carve the base board (V-carve to ${v.pd} mm).</li><li><b>${esc(name)} – inlay plug</b>: carve the plug board (mirrored, start ${v.sd} mm, flat ${v.fd} mm).</li><li>Glue the plug face-down into the pocket, clamp, let it dry, then cut or plane off the plug board until it’s flush.</li></ol><p class="muted-p">Glue gap: ${(v.pd - v.fd).toFixed(2)} mm. Use the same V-bit for both.</p>`,
        foot: '<button class="primary" onclick="document.getElementById(\'mClose\').click()">OK</button>' });
    });
  };
}

// ------------------------------------------------------------------ "how did that cut go?"
function openRateCut(op) {
  const tool = toolById(op.toolId); if (!tool) return;
  const key = cutKey(tool);
  const opts = [
    ['great', '✅ Great', 'Clean cut, good sound'],
    ['chatter', '〰️ Chatter / vibration', 'Screeching or a rough, wavy finish'],
    ['burn', '🔥 Burning / melting', 'Scorch marks, melted plastic, dust instead of chips'],
    ['slow', '🐢 Too timid / slow', 'Easy cut, machine could do more'],
    ['broke', '💥 Broke the bit', 'Snapped or badly chipped'],
  ];
  const dlg = modal({
    title: `How did “${esc(op.name)}” cut?`, iconName: 'tools', narrow: true,
    body: `<p class="muted-p">${esc(toolLabel(tool))} in ${esc(state.material)}. Your answer adjusts the feeds &amp; speeds for this bit + material from now on.</p><div class="rate-grid">${opts.map(([k, t, d]) => `<button class="rate" data-r="${k}"><b>${t}</b><small>${d}</small></button>`).join('')}</div>`,
  });
  dlg.querySelectorAll('[data-r]').forEach(b => b.onclick = () => {
    const l = state.cutLog[key] || { feed: 1, rpm: 1, n: 0 };
    const adj = { great: [1, 1], chatter: [0.85, 0.9], burn: [1.15, 0.9], slow: [1.12, 1], broke: [0.7, 1] }[b.dataset.r];
    l.feed = Math.min(2, Math.max(0.3, l.feed * adj[0])); l.rpm = Math.min(1.5, Math.max(0.5, l.rpm * adj[1])); l.n++;
    state.cutLog[key] = l; persistSoon();
    closeModal();
    const same = state.ops.filter(o => { const t = toolById(o.toolId); return t && cutKey(t) === key; });
    for (const o of same) o.feeds = { ...feedsFor(o.type, toolById(o.toolId)), coolant: o.feeds?.coolant || 'off' };
    renderProps();
    toast(b.dataset.r === 'great' ? 'Noted — keeping these settings' : `Adjusted feeds for ${same.length} operation(s) using this bit`, 'ok');
    if (b.dataset.r !== 'great' && same.length) for (const o of same) invalidate(o);
  });
}

// ------------------------------------------------------------------ G-code check before saving
function checkGcode(code, postKey) {
  const lim = state.machine.limits, issues = [];
  const P = POSTS[postKey] || {};
  const grblish = ['grbl', 'grblHAL', 'marlin'].includes(postKey);
  const lines = code.split('\n');
  let spindleOn = false, units = false, absolute = false, maxF = 0, maxS = 0, cutBeforeSpindle = 0, longLines = 0;
  const unsupported = new Set();
  for (const raw of lines) {
    const ln = raw.replace(/\(.*?\)/g, '').replace(/;.*/, '').trim().toUpperCase();
    if (!ln) continue;
    if (ln.length > 80 && postKey === 'grbl') longLines++;
    if (/\bG2[01]\b/.test(ln)) units = true;
    if (/\bG90\b/.test(ln)) absolute = true;
    if (/\bM[34]\b/.test(ln)) spindleOn = true;
    if (/\bM5\b/.test(ln)) spindleOn = false;
    if (/\bG[123]\b/.test(ln) && !spindleOn) cutBeforeSpindle++;    const f = /F([\d.]+)/.exec(ln); if (f) maxF = Math.max(maxF, +f[1]);
    const s = /S([\d.]+)/.exec(ln); if (s) maxS = Math.max(maxS, +s[1]);
    if (postKey === 'grbl') { if (/\bM6\b/.test(ln)) unsupported.add('M6 (tool change)'); if (/\bG43\b/.test(ln)) unsupported.add('G43'); if (/\bG8[1-3]\b/.test(ln)) unsupported.add('drilling cycles G81–G83'); if (/^O\d/.test(ln)) unsupported.add('O program numbers'); if (/^%/.test(ln)) unsupported.add('% lines'); }
  }
  const inch = /\bG20\b/.test(code), k = inch ? 25.4 : 1;
  if (!units) issues.push(['bad', 'No units command (G20/G21) — the machine could read mm as inches.']);
  if (!absolute) issues.push(['bad', 'No G90 (absolute positioning).']);
  if (cutBeforeSpindle) issues.push(['bad', `${cutBeforeSpindle} cutting move(s) happen before the spindle is turned on.`]);
  if (unsupported.size) issues.push(['bad', `GRBL doesn’t understand: ${[...unsupported].join(', ')}. Switch the post to grblHAL or change the tool-change mode.`]);
  if (longLines) issues.push(['warn', `${longLines} line(s) are longer than GRBL’s 80-character limit.`]);
  if (lim.maxFeedXY && maxF * k > lim.maxFeedXY * 1.001) issues.push(['bad', `Feed F${maxF} is above your machine’s max ${lim.maxFeedXY} mm/min.`]);
  if (lim.maxRPM && maxS > lim.maxRPM) issues.push(['bad', `Spindle S${maxS} is above your max ${lim.maxRPM} rpm.`]);
  const env = $('#envCheck').textContent;
  if (/Outside/.test(env)) issues.push(['warn', env.replace(/^✗\s*/, '') + ' — check your zero point and stock position.']);
  if (P.toolChange === 'pause' && state.settings.toolChange === 'm6') issues.push(['warn', 'This post can’t do automatic tool changes; it will pause instead.']);
  if (!issues.length) issues.push(['ok', `Looks good for ${P.name || postKey}: units, positioning, spindle, feeds and speeds are all within your machine’s limits.`]);
  return issues;
}

// ------------------------------------------------------------------ resume from here
function resumeFromSim() {
  if (!sim) return;
  const { tl } = sim;
  const idx = Math.min(tl.indexAt(sim.t), tl.segs.length - 1);
  const s = tl.segs[idx];
  const e = tl.entries[s.ei];
  const sb = stockBox(), safe = sb.zmax + 10;
  const startPt = s.a || [e.moves[s.i + 1], e.moves[s.i + 2], e.moves[s.i + 3]];
  const rest = e.moves.slice(s.i);
  const lead = new Float32Array([0, startPt[0], startPt[1], safe, 0, startPt[0], startPt[1], Math.max(startPt[2], sb.zmax) + 2, 2, startPt[0], startPt[1], startPt[2]]);
  const first = new Float32Array(lead.length + rest.length); first.set(lead); first.set(rest, lead.length);
  const entries = [{ op: e.op, tool: e.tool, moves: first }, ...tl.entries.slice(s.ei + 1).map(x => ({ op: x.op, tool: x.tool, moves: x.moves }))];
  const dlg = modal({
    title: 'Resume from here', iconName: 'simulate', narrow: true,
    body: `<p class="muted-p">Writes a G-code file that starts at <b>${fmtTime(sim.t)}</b> into the job — in <b>${esc(e.op.name)}</b> (${esc(toolLabel(e.tool))}) at X${startPt[0].toFixed(2)} Y${startPt[1].toFixed(2)} Z${startPt[2].toFixed(2)}, then carries on with the rest of the program.</p>
      <ol class="steps"><li>Load <b>T${e.tool.number}</b> and make sure X/Y/Z zero are the same as before.</li><li>The file goes up to a safe height, moves over the restart point, turns the spindle on, then plunges slowly into the cut.</li><li>Tip: scrub the simulation back a little before the point where things went wrong.</li></ol>`,
    foot: '<button id="rsNo">Cancel</button><button class="primary" id="rsOk">Save restart file</button>',
  });
  dlg.querySelector('#rsNo').onclick = closeModal;
  dlg.querySelector('#rsOk').onclick = () => {
    const code = postProcess(entries, { ...state.post, wcs: wcsPoint(), safeZ: safe, forceFirstToolChange: false });
    downloadBlob(new Blob([code], { type: 'text/plain' }), `${(state.post.programName || 'program').replace(/[^\w.-]+/g, '_')}_resume_${fmtTime(sim.t).replace(/:/g, '-')}.nc`);
    closeModal(); toast('Restart file saved', 'ok');
  };
}

// ------------------------------------------------------------------ simulation report
function showSimReport(rep) {
  const items = [];
  for (const [opId, g] of rep.gouges) items.push({ op: opById(opId), kind: 'bad', text: `Cuts into the part in ${g.cells} spot(s), up to ${g.depth.toFixed(2)} mm deep, near X${g.x.toFixed(1)} Y${g.y.toFixed(1)}.`, fix: `The simulation shows this operation cutting up to ${g.depth.toFixed(2)} mm into the finished part near X${g.x.toFixed(1)} Y${g.y.toFixed(1)}. Change it so it leaves the part intact.`, t: g.t });
  for (const c of rep.clamps) items.push({ op: opById(c.opId), kind: 'bad', text: `Tool hits “${c.name}” at ${fmtTime(c.t)} (X${c.x.toFixed(1)} Y${c.y.toFixed(1)} Z${c.z.toFixed(1)}).`, fix: `The tool collides with the clamp/keep-out zone "${c.name}" at X${c.x.toFixed(1)} Y${c.y.toFixed(1)}. Change the operation so it stays clear.`, t: c.t });
  for (const h of rep.holder) items.push({ op: opById(h.opId), kind: 'bad', stick: h, text: `Holder hits the ${h.clamp ? `clamp “${h.clamp}”` : 'stock'} in ${opById(h.opId)?.name || 'this operation'} at X${h.x.toFixed(1)} Y${h.y.toFixed(1)} — needs ${h.needed} mm stickout.`, fix: `The tool holder would hit the ${h.clamp ? 'clamp ' + h.clamp : 'stock'} near X${h.x.toFixed(1)} Y${h.y.toFixed(1)}; about ${h.needed} mm of tool must stick out of the holder. Use a longer tool or change the operation.`, t: h.t });
  for (const h of rep.shank || []) items.push({ op: opById(h.opId), kind: 'warn', text: `Material is deeper than the cutting length (${h.depth.toFixed(1)} mm vs ${h.flute} mm flutes) at ${fmtTime(h.t)} — the shank would rub. Use a longer bit or cut less deep.`, fix: `The bit's flutes (${h.flute} mm) are shorter than the material depth (${h.depth.toFixed(1)} mm) at ${fmtTime(h.t)}; the shank would rub. Pick a longer tool or reduce the depth.`, t: h.t });
  const L = rep.leftover;
  if (L && (L.walls.maxMm > 0.05 || L.floors.maxMm > 0.05)) {
    const parts = [];
    if (L.walls.maxMm > 0.05) parts.push(`${L.walls.maxMm.toFixed(2)} mm of material is still left on the walls`);
    if (L.floors.maxMm > 0.05) parts.push(`${L.floors.maxMm.toFixed(2)} mm is still left on the floors`);
    items.push({ op: null, kind: 'warn', title: 'Material left on the part', finish: { walls: L.walls.maxMm > 0.05, floors: L.floors.maxMm > 0.05 }, text: `${parts.join(' and ')} (amber) — add a finishing pass.` });
  }
  const gc = clearanceIssue();
  if (gc) items.push({ op: null, kind: 'warn', text: `Part is too tall to fit under the gantry by ${gc.overBy.toFixed(1)} mm — the beam would hit the top of the stock or clamps.` });
  if (!items.length) { toast('Simulation complete — no problems found', 'ok'); return; }
  const dlg = modal({
    title: `Simulation found ${items.length} problem${items.length > 1 ? 's' : ''}`, iconName: 'warn', narrow: true,
    body: items.map((it, i) => `<div class="plan-op"><div style="flex:1"><b class="${it.kind === 'bad' ? 'bad-txt' : 'warn-txt'}">${esc(it.title || it.op?.name || 'Operation')}</b><small>${esc(it.text)}</small></div><div style="display:flex;flex-direction:column;gap:4px"><button data-show="${i}">Show</button>${it.op ? `<button class="primary" data-fix="${i}">${icon('ai', 13)}Ask AI to fix</button>` : ''}${it.finish ? `<button class="primary" data-finish="${i}">Add finishing passes</button>` : ''}${it.stick ? `<button class="primary" data-stick="${i}">Set stickout to ${it.stick.needed} mm</button>` : ''}</div></div>`).join('') + '<p class="muted-p">Red spots on the simulated stock mark where it cut too deep. Small marks along sharp edges can be grid noise.</p>',
  });
  dlg.querySelectorAll('[data-show]').forEach(b => b.onclick = () => { const it = items[+b.dataset.show]; closeModal(); if (sim && it.t != null) { sim.playing = false; sim.t = it.t; advanceSim(sim.t); } });
  dlg.querySelectorAll('[data-finish]').forEach(b => b.onclick = async () => { const it = items[+b.dataset.finish]; closeModal(); stopSim(); await addFinishingPasses(it.finish); });
  dlg.querySelectorAll('[data-stick]').forEach(b => b.onclick = () => { const it = items[+b.dataset.stick]; closeModal(); stopSim(); setStickout(it.stick.tool, it.stick.needed); });
  dlg.querySelectorAll('[data-fix]').forEach(b => b.onclick = async () => { const it = items[+b.dataset.fix]; closeModal(); stopSim(); await aiFixIssue(it.op, it.fix); });
}
// Adds zero-stock-to-leave finishing passes: a waterline (Contour) for walls and a Flat pass for floors.
async function addFinishingPasses({ walls = true, floors = true } = {}) {
  if (!state.part) return;
  const used = [...new Set(state.ops.map(o => toolById(o.toolId)).filter(Boolean))];
  const flats = used.filter(t => t.type === 'flat').sort((a, b) => a.diameter - b.diameter);
  const tool = flats[0] || [...used].sort((a, b) => a.diameter - b.diameter)[0];
  const hasZero = type => state.ops.some(o => o.type === type && Number(o.params.radialLeave || 0) <= 0.001 && Number(o.params.axialLeave || 0) <= 0.001);
  const base = { toolId: tool?.id, params: { radialLeave: 0, axialLeave: 0 }, noSelect: true, noGenerate: true };
  let added = 0;
  if (walls && !hasZero('contour') && addOp('contour', { ...base, name: 'Wall finish (waterline)', reason: 'Removes the material the simulation found left on the walls' })) added++;
  if (floors && !hasZero('flat') && addOp('flat', { ...base, name: 'Floor finish (flat)', reason: 'Removes the material the simulation found left on the floors' })) added++;
  if (!added) return toast('Finishing passes with zero stock-to-leave are already in the job', 'warn');
  if (state.settings.smartOrder !== false) { try { state.orderReasons = applySmartOrder(); } catch (e) { console.warn('smart order failed', e); } }
  renderTree(); persist();
  await generateAll();
  toast('Added finishing passes — simulate again to check', 'ok');
}
async function aiFixIssue(op, problem) {
  const panel = new TaskPanel(`Datum CAM is fixing “${op.name}”`);
  try {
    const r = await runAI(panel, { kind: 'fix', prompt: fixPrompt({ op: { id: op.id, type: op.type, name: op.name, toolId: op.toolId, tool: toolById(op.toolId), params: op.params, feeds: op.feeds }, problem, context: chatContext() }) });
    const j = r.json; if (!j) throw new Error('AI did not return JSON');
    const { touched } = applyActions(j.actions || [], { generate: false });
    for (const t of touched) await generateOp(t, { noFix: true });
    panel.finish(j.reply || 'Updated', [['Simulate again', () => startSim(state.ops.includes(op) ? [op] : undefined), true]]);
  } catch (e) { panel.close(); if (!e.cancelled) toast('Fix failed: ' + e.message, 'err'); }
}

// ------------------------------------------------------------------ keyboard shortcuts
const SHORTCUTS = [
  ['G', 'Generate all toolpaths'], ['S', 'Simulate all'], ['P', 'Post (save G-code)'], ['A', 'AI toolpaths'],
  ['Ctrl + S', 'Save project to a file'], ['Ctrl + N', 'New project'], ['Ctrl + Tab', 'Next project'], ['Ctrl + ,', 'Settings'],
  ['↑ / ↓', 'Previous / next operation'], ['Ctrl + D', 'Duplicate operation'], ['Delete', 'Delete operation'],
  ['1 2 3 4', 'Top / Front / Right / Iso view'], ['F', 'Fit view'], ['Space', 'Play / pause simulation'], ['Esc', 'Close / cancel'], ['?', 'Show shortcuts'],
];
function showShortcuts() {
  modal({ title: 'Keyboard shortcuts', iconName: 'gear', narrow: true, body: SHORTCUTS.map(([k, d]) => `<div class="stat"><span>${esc(d)}</span><kbd>${esc(k)}</kbd></div>`).join('') });
}
document.addEventListener('keydown', e => {
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (!$('#modalBack').classList.contains('hidden') || document.querySelector('.aitask')) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === 's') { e.preventDefault(); $('#btnSaveProject').click(); }
  else if (e.ctrlKey && k === 'n') { e.preventDefault(); newProject(); }
  else if (e.ctrlKey && k === 'tab') { e.preventDefault(); const i = projects.list.findIndex(p => p.id === projects.active); switchProject(projects.list[(i + (e.shiftKey ? -1 : 1) + projects.list.length) % projects.list.length].id); }
  else if (e.ctrlKey && k === ',') { e.preventDefault(); openSettings(); }
  else if (e.ctrlKey && k === 'd') { e.preventDefault(); const op = opById(state.selected); if (op) { const c = { ...structuredClone({ ...op, moves: null, stats: null }), id: uid(), name: op.name + ' (copy)', status: 'pending' }; state.ops.splice(state.ops.indexOf(op) + 1, 0, c); select(c.id); generateOp(c); } }
  else if (e.ctrlKey || e.altKey) return;
  else if (k === 'g') generateAll();
  else if (k === 's') startSim();
  else if (k === 'p') openPostDialog();
  else if (k === 'a') openPlanDialog();
  else if (k === '?') showShortcuts();
  else if (k === '1') viewer.view('top'); else if (k === '2') viewer.view('front'); else if (k === '3') viewer.view('right'); else if (k === '4') viewer.view('iso');
  else if (k === 'arrowdown' || k === 'arrowup') {
    e.preventDefault();
    const i = state.ops.findIndex(o => o.id === state.selected);
    const n = Math.max(0, Math.min(state.ops.length - 1, i + (k === 'arrowdown' ? 1 : -1)));
    if (state.ops[n]) select(state.ops[n].id);
  }
});

// ------------------------------------------------------------------ boot
buildRibbon(); setupRibbonScroll();
applyTheme();
renderTree(); renderProps(); refreshScene();
await restore();
// older saved tool libraries have no taps: add the default ones (new ids/numbers if the old ones are taken)
if (!state.tools.some(t => t.type === 'tap')) {
  for (const d of DEFAULT_TOOLS.filter(t => t.type === 'tap')) {
    const t = structuredClone(d);
    if (state.tools.some(x => x.id === t.id)) t.id = 'T' + uid();
    if (state.tools.some(x => x.number === t.number)) t.number = Math.max(0, ...state.tools.map(x => x.number || 0)) + 1;
    state.tools.push(t);
  }
  persistSoon();
}
applyTheme();
setProvider(state.provider);
loadModels();
initCliPrompt({ onRefresh: checkAI });
checkAI();
ncPoll();
initUpdater();
