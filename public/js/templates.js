// Operation templates: pure helpers (no DOM) so they can be unit-tested.
export const TEMPLATE_FORMAT = 'datum-cam-template';

const TOOL_KEYS = ['type', 'diameter', 'cornerRadius', 'angle', 'pitch', 'flutes', 'fluteLength', 'name'];

export function toolSpec(tool) {
  if (!tool) return null;
  const o = {};
  for (const k of TOOL_KEYS) if (tool[k] !== undefined) o[k] = tool[k];
  return o;
}

// A library tool that matches by type + diameter (±0.01) + corner radius + angle + pitch, or null.
export function findMatchingTool(tools, spec) {
  if (!spec) return null;
  const n = v => Number(v) || 0;
  return (tools || []).find(t => t.type === spec.type && Math.abs(n(t.diameter) - n(spec.diameter)) <= 0.01
    && Math.abs(n(t.cornerRadius) - n(spec.cornerRadius)) <= 0.01 && Math.abs(n(t.angle) - n(spec.angle)) <= 0.01
    && Math.abs(n(t.pitch) - n(spec.pitch)) <= 0.01) || null;
}

// Clears everything that only makes sense for the part the template was saved from.
// Returns { params, reset: [labels of what was reset] }.
export function resetPartParams(type, params, OPS, opDefaults) {
  const def = opDefaults(type), out = { ...(params || {}) }, reset = [];
  for (const p of OPS[type].params) {
    if (!(p.key in out)) continue;
    if (p.type === 'points') {
      if (Array.isArray(out[p.key]) && out[p.key].length) reset.push(p.key === 'path' && out.holeSelect === 'picked points' ? 'picked holes' : p.label.replace(/ \(.*\)/, '').toLowerCase());
      out[p.key] = [];
    }
  }
  if (out.holeSelect === 'picked points') { out.holeSelect = 'all detected'; if (!reset.includes('picked holes')) reset.push('picked holes'); }
  const hadH = ['top', 'bottom'].some(k => k in out && out[k] != null && out[k] !== '' && out[k] !== def[k]);
  if ('top' in out) out.top = def.top;
  if ('bottom' in out) out.bottom = def.bottom;
  if (hadH) reset.unshift('heights');
  return { params: out, reset };
}

export function makeTemplate(name, ops, tools, now = new Date().toISOString()) {
  return {
    format: TEMPLATE_FORMAT, version: 1, name: String(name || 'Template').trim() || 'Template', created: now,
    ops: ops.map(op => ({
      type: op.type, name: op.name, params: structuredClone(op.params || {}), feeds: structuredClone(op.feeds || {}), feedsAuto: !!op.feedsAuto, reason: op.reason || '',
      tool: toolSpec((tools || []).find(t => t.id === op.toolId)),
    })),
  };
}

// Validates an imported / stored template. Unknown op types are skipped with a warning.
export function validateTemplate(o, OPS) {
  if (!o || o.format !== TEMPLATE_FORMAT) throw new Error('Not a Datum CAM template file');
  if (!Array.isArray(o.ops)) throw new Error('Template has no operations');
  const warnings = [], ops = [];
  for (const op of o.ops) {
    if (!op || !OPS[op.type]) { warnings.push(`Skipped unknown operation type “${op?.type}”`); continue; }
    ops.push({ type: op.type, name: String(op.name || OPS[op.type].name), params: op.params && typeof op.params === 'object' ? op.params : {}, feeds: op.feeds && typeof op.feeds === 'object' ? op.feeds : {},
      feedsAuto: !!op.feedsAuto, reason: String(op.reason || ''), tool: op.tool && op.tool.type && Number(op.tool.diameter) > 0 ? op.tool : null });
  }
  return { template: { format: TEMPLATE_FORMAT, version: 1, name: String(o.name || 'Imported template'), created: o.created || new Date().toISOString(), ops }, warnings };
}
