// ncSender (grblHAL) settings -> machine mapping. Pure functions, no DOM.

const num = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v.trim()); return Number.isFinite(n) ? n : undefined; }
  return undefined;
};
const idOf = k => { const m = /^\s*\$?(\d+)\s*$/.exec(String(k ?? '')); return m ? Number(m[1]) : undefined; };

export function parseFirmware(json) {
  const settings = {};
  const put = (id, v) => {
    if (id === undefined) return;
    if (v && typeof v === 'object' && !Array.isArray(v)) v = v.value;
    const n = num(v);
    if (n !== undefined) settings[id] = n;
  };
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) {
      for (const it of node) {
        if (it && typeof it === 'object') {
          const id = idOf(it.id ?? it.key ?? it.setting);
          if (id !== undefined && 'value' in it) put(id, it.value);
          else walk(it, depth + 1);
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const id = idOf(k);
      if (id !== undefined) put(id, v);
      else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  const root = json && typeof json === 'object' ? json : {};
  walk(root.settings ?? root, 0);
  if (root.groups) walk(root.groups, 0); // settings may also be nested inside groups
  const str = v => (typeof v === 'string' ? v : v == null ? undefined : String(v));
  return { settings, board: str(root.board), version: str(root.version ?? root.firmwareVersion), protocol: str(root.protocol), raw: json };
}

const T341 = {
  0: 'Normal: tool changes are done by hand and the program stops at M6.',
  1: 'Manual touch off: you change the tool by hand, then touch it off on the work surface.',
  2: 'Manual change plus tool length probe: the tool is probed at the G59.3 position.',
  3: 'Manual change plus tool length probe at the current position.',
  4: 'M6 is ignored: the controller does nothing on a tool change.',
};

export function mapToMachine(fw, current = {}) {
  const s = fw?.settings || {};
  const has = id => s[id] !== undefined;
  const out = {};
  const limits = {};
  if (has(110) && has(111)) limits.maxFeedXY = limits.rapid = Math.min(s[110], s[111]);
  else if (has(110) || has(111)) limits.maxFeedXY = limits.rapid = has(110) ? s[110] : s[111];
  if (has(112)) limits.maxFeedZ = s[112];
  if (has(30)) limits.maxRPM = s[30];
  if (has(31)) limits.minRPM = s[31];
  const ident = `${fw?.protocol || ''} ${fw?.version || ''} ${fw?.board || ''}`;
  if (/grblhal/i.test(ident)) limits.controller = 'grblHAL';
  else if (current?.limits?.controller !== undefined) limits.controller = current.limits.controller;
  if (Object.keys(limits).length) out.limits = limits;
  const accel = {};
  if (has(120)) accel.x = s[120];
  if (has(121)) accel.y = s[121];
  if (has(122)) accel.z = s[122];
  if (Object.keys(accel).length) out.accel = accel;
  if (has(11)) out.junction = s[11];
  if (has(130) || has(131) || has(132)) {
    const cur = current?.envelope?.max || [];
    out.envelopeMax = [has(130) ? s[130] : cur[0], has(131) ? s[131] : cur[1], has(132) ? s[132] : cur[2]];
  }
  const nm = current?.name;
  if (fw?.board && (!nm || String(nm).trim() === '' || nm === 'Generic CNC router')) out.name = fw.board;
  const info = {};
  if (has(13)) info.inchReports = s[13];
  if (has(22)) info.homing = s[22];
  if (has(341)) { info.toolChange = s[341]; info.toolChangeText = T341[s[341]] || `Tool change mode ${s[341]}.`; }
  out.info = info;
  return out;
}

const ROWS = [
  ['limits.maxFeedXY', 'Max cutting feed XY', 'mm/min'],
  ['limits.maxFeedZ', 'Max cutting feed Z', 'mm/min'],
  ['limits.rapid', 'Rapid speed', 'mm/min'],
  ['limits.maxRPM', 'Max spindle speed', 'rpm'],
  ['limits.minRPM', 'Min spindle speed', 'rpm'],
  ['limits.controller', 'Controller', ''],
  ['accel.x', 'Acceleration X', 'mm/s²'],
  ['accel.y', 'Acceleration Y', 'mm/s²'],
  ['accel.z', 'Acceleration Z', 'mm/s²'],
  ['junction', 'Corner deviation (junction)', 'mm'],
  ['envelope.max.0', 'X travel', 'mm'],
  ['envelope.max.1', 'Y travel', 'mm'],
  ['envelope.max.2', 'Z travel', 'mm'],
  ['name', 'Machine name', ''],
];

const proposedValue = (p, key) => {
  switch (key) {
    case 'envelope.max.0': return p.envelopeMax?.[0];
    case 'envelope.max.1': return p.envelopeMax?.[1];
    case 'envelope.max.2': return p.envelopeMax?.[2];
    case 'junction': return p.junction;
    case 'name': return p.name;
    default: { const [a, b] = key.split('.'); return p[a]?.[b]; }
  }
};
const currentValue = (c, key) => {
  switch (key) {
    case 'envelope.max.0': return c.envelope?.max?.[0];
    case 'envelope.max.1': return c.envelope?.max?.[1];
    case 'envelope.max.2': return c.envelope?.max?.[2];
    case 'junction': return c.junction;
    case 'name': return c.name;
    default: { const [a, b] = key.split('.'); return c[a]?.[b]; }
  }
};
const differs = (a, b) => (typeof a === 'number' && typeof b === 'number') ? Math.abs(a - b) > 1e-6 : a !== b;

export function diffMachine(current = {}, proposed = {}) {
  const out = [];
  for (const [key, label, unit] of ROWS) {
    const to = proposedValue(proposed, key);
    if (to === undefined || to === null) continue;
    const from = currentValue(current, key);
    if (differs(from, to)) out.push({ key, label, from, to, unit });
  }
  return out;
}

export function applyMachine(current, proposed, keys) {
  for (const key of keys || []) {
    const v = proposedValue(proposed, key);
    if (v === undefined) continue;
    if (key.startsWith('envelope.max.')) {
      current.envelope = current.envelope || {};
      current.envelope.max = Array.isArray(current.envelope.max) ? current.envelope.max : [0, 0, 0];
      current.envelope.max[Number(key.slice(-1))] = v;
    } else if (key === 'junction' || key === 'name') current[key] = v;
    else { const [a, b] = key.split('.'); current[a] = current[a] || {}; current[a][b] = v; }
  }
  return current;
}
