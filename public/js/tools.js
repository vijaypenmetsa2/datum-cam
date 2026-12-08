// Tool library, materials and a feeds & speeds calculator (works with or without AI).

export const TOOL_TYPES = {
  flat: 'Flat end mill', ball: 'Ball end mill', bull: 'Bull nose end mill', vbit: 'V-bit / engraver', chamfer: 'Chamfer mill',
  drill: 'Drill', spot: 'Spot drill', thread: 'Thread mill', face: 'Face mill', tap: 'Tap',
};

export const DEFAULT_TOOLS = [
  { id: 'T1', number: 1, type: 'flat', diameter: 6, flutes: 2, fluteLength: 18, shankDiameter: 6, material: 'carbide', name: '6 mm flat 2FL' },
  { id: 'T2', number: 2, type: 'flat', diameter: 3.175, flutes: 2, fluteLength: 12, shankDiameter: 3.175, material: 'carbide', name: '1/8" flat 2FL' },
  { id: 'T3', number: 3, type: 'ball', diameter: 6, flutes: 2, fluteLength: 18, shankDiameter: 6, material: 'carbide', name: '6 mm ball 2FL' },
  { id: 'T4', number: 4, type: 'ball', diameter: 3, flutes: 2, fluteLength: 10, shankDiameter: 3.175, material: 'carbide', name: '3 mm ball 2FL' },
  { id: 'T5', number: 5, type: 'vbit', diameter: 12.7, angle: 90, flutes: 2, fluteLength: 8, shankDiameter: 6.35, material: 'carbide', name: '90° V-bit' },
  { id: 'T6', number: 6, type: 'drill', diameter: 5, angle: 118, flutes: 2, fluteLength: 40, shankDiameter: 5, material: 'HSS', name: 'Ø5 drill' },
  { id: 'T7', number: 7, type: 'bull', diameter: 6, cornerRadius: 1, flutes: 3, fluteLength: 15, shankDiameter: 6, material: 'carbide', name: '6 mm bull R1 3FL' },
  { id: 'T8', number: 8, type: 'flat', diameter: 25, flutes: 2, fluteLength: 6, shankDiameter: 12.7, material: 'carbide', name: '25 mm surfacing bit' },
  { id: 'T9', number: 9, type: 'thread', diameter: 4.6, flutes: 3, fluteLength: 12, pitch: 1, shankDiameter: 6, material: 'carbide', name: 'M6 thread mill' },
  { id: 'T10', number: 10, type: 'tap', diameter: 3, pitch: 0.5, flutes: 3, fluteLength: 7.5, shankDiameter: 3, material: 'HSS', name: 'M3×0.5 tap' },
  { id: 'T11', number: 11, type: 'tap', diameter: 4, pitch: 0.7, flutes: 3, fluteLength: 10, shankDiameter: 4, material: 'HSS', name: 'M4×0.7 tap' },
  { id: 'T12', number: 12, type: 'tap', diameter: 5, pitch: 0.8, flutes: 3, fluteLength: 12.5, shankDiameter: 5, material: 'HSS', name: 'M5×0.8 tap' },
  { id: 'T13', number: 13, type: 'tap', diameter: 6, pitch: 1, flutes: 3, fluteLength: 15, shankDiameter: 6, material: 'HSS', name: 'M6×1.0 tap' },
  { id: 'T14', number: 14, type: 'tap', diameter: 8, pitch: 1.25, flutes: 3, fluteLength: 20, shankDiameter: 6.3, material: 'HSS', name: 'M8×1.25 tap' },
];

// Holder / stickout geometry of a tool (all mm). stickout = holder face to tool tip; the shank runs from
// the top of the flutes up to the holder face. Defaults fit a typical ER20 collet nut.
export const DEFAULT_HOLDER = { diameter: 35, length: 45 };
export function holderGeom(t) {
  const flute = Math.max(0.1, Number(t?.fluteLength) || 10);
  const stickout = Math.max(flute, Number(t?.stickout) || flute + 10);
  const shankD = Math.max(Number(t?.shankDiameter) || 0, Number(t?.diameter) || 0, 0.1);
  const h = t?.holder || {};
  return {
    fluteLength: flute, stickout, shankLength: stickout - flute, shankD,
    holderD: Math.max(shankD, Number(h.diameter) || DEFAULT_HOLDER.diameter),
    holderL: Math.max(1, Number(h.length) || DEFAULT_HOLDER.length),
  };
}

export function toolLabel(t) {
  if (!t) return '—';
  const d = `Ø${+t.diameter.toFixed(3)}`;
  const extra = t.type === 'bull' ? ` R${t.cornerRadius}` : (t.type === 'vbit' || t.type === 'chamfer' || t.type === 'spot') ? ` ${t.angle}°` : '';
  if (t.type === 'tap') return `T${t.number} ${d}×${+Number(t.pitch || 0).toFixed(3)} tap`;
  return `T${t.number} ${d} ${t.type}${extra}`;
}

// Vc: surface speed m/min for carbide; cl: chipload per tooth as a fraction of tool diameter.
export const MATERIALS = {
  'Aluminum 6061': { Vc: 250, cl: 0.006, clMin: 0.01, clMax: 0.08 },
  'Aluminum 7075': { Vc: 230, cl: 0.0055, clMin: 0.01, clMax: 0.07 },
  'Mild steel': { Vc: 100, cl: 0.004, clMin: 0.008, clMax: 0.05 },
  'Stainless steel': { Vc: 70, cl: 0.0035, clMin: 0.006, clMax: 0.04 },
  'Brass': { Vc: 200, cl: 0.007, clMin: 0.01, clMax: 0.08 },
  'Copper': { Vc: 180, cl: 0.006, clMin: 0.01, clMax: 0.06 },
  'Titanium': { Vc: 50, cl: 0.003, clMin: 0.005, clMax: 0.03 },
  'Acrylic': { Vc: 300, cl: 0.012, clMin: 0.02, clMax: 0.15 },
  'Delrin / POM': { Vc: 350, cl: 0.015, clMin: 0.03, clMax: 0.2 },
  'HDPE / UHMW': { Vc: 400, cl: 0.018, clMin: 0.03, clMax: 0.25 },
  'Polycarbonate': { Vc: 300, cl: 0.012, clMin: 0.02, clMax: 0.15 },
  'Hardwood': { Vc: 500, cl: 0.018, clMin: 0.03, clMax: 0.3 },
  'Softwood': { Vc: 600, cl: 0.022, clMin: 0.04, clMax: 0.35 },
  'MDF / Plywood': { Vc: 550, cl: 0.02, clMin: 0.04, clMax: 0.3 },
  'Machinable wax / foam': { Vc: 600, cl: 0.03, clMin: 0.05, clMax: 0.4 },
  'Carbon fiber / G10': { Vc: 150, cl: 0.0035, clMin: 0.01, clMax: 0.05 },
};

const ADAPTIVE = new Set(['adaptive', 'adaptive2d']);
const POCKET = new Set(['pocket', 'pocket2d']);
const SLOT = new Set(['slot']);
const FINISH_AE = new Set(['contour', 'contour2d', 'flat', 'parallel', 'scallop', 'steepShallow', 'pencil', 'spiral', 'radial', 'morphedSpiral', 'ramp', 'project']);

// Radial chip thinning: below half-diameter engagement the chip is thinner than the feed per tooth, so the feed
// can rise to keep the real chip thickness. D = tool diameter, ae = radial engagement (mm). Capped at 2.5.
export function chipThinFactor(D, ae) {
  if (!(D > 0) || !(ae > 0) || ae >= D / 2) return 1;
  return Math.min(2.5, D / (2 * Math.sqrt(D * ae - ae * ae)));
}
// Typical radial engagement (mm) for an operation, or null when chip thinning does not apply.
function defaultAe(opType, D, machine) {
  if (ADAPTIVE.has(opType)) return 0.15 * D;
  if (POCKET.has(opType)) return 0.45 * D;
  if (opType === 'face') return Math.min(0.75 * D, machine.maxWOC || Infinity);
  if (SLOT.has(opType)) return D;
  if (FINISH_AE.has(opType)) return Math.min(0.1 * D, 0.5);
  return null;
}
// finishing ops: chip thinning is capped at 1.3 (surface finish matters more than cycle time)
const THIN_CAP_FINISH = new Set([...FINISH_AE, 'horizontal', 'bore']);
const FINISH = new Set(['parallel', 'scallop', 'contour', 'steepShallow', 'pencil', 'spiral', 'radial', 'morphedSpiral', 'ramp', 'project', 'chamfer2d', 'engrave', 'trace']);

export const RIGIDITY = {
  light: { name: 'Light (MPCNC, LowRider, 3018)', k: 0.5 },
  hobby: { name: 'Hobby router (Shapeoko, X-Carve, Onefinity)', k: 0.75 },
  rigid: { name: 'Rigid router (PrintNC, Avid, steel frame)', k: 1 },
  mill: { name: 'Mill (Tormach, benchtop mill)', k: 1.25 },
};
// extra = { rigidity, safe, ae (radial engagement, mm), log: { feed, rpm, n } } — log comes from the user's "how did that cut go?" ratings
export function calcFeeds(opType, tool, materialName, machine = {}, extra = {}) {
  const m = MATERIALS[materialName] || MATERIALS['Aluminum 6061'];
  const D = tool.diameter;
  let Vc = m.Vc * (tool.material === 'HSS' ? 0.4 : 1);
  let rpm = (Vc * 1000) / (Math.PI * D);
  rpm = Math.min(rpm, machine.maxRPM || 24000);
  rpm = Math.max(rpm, machine.minRPM || 0);
  const flutes = tool.flutes || 2;
  let cl = Math.min(m.clMax, Math.max(m.clMin, m.cl * D));
  if (!['vbit', 'chamfer', 'spot', 'drill', 'thread'].includes(tool.type)) {
    const ae = extra.ae > 0 ? extra.ae : defaultAe(opType, D, machine);
    if (ae != null) cl *= Math.min(chipThinFactor(D, ae), THIN_CAP_FINISH.has(opType) ? 1.3 : 2.5);   // radial chip thinning at low engagement
  }
  if (FINISH.has(opType)) cl *= 0.7;
  if (['vbit', 'chamfer', 'spot'].includes(tool.type)) cl *= 0.6;
  const stiff = RIGIDITY[extra.rigidity]?.k ?? 1;
  cl *= Math.min(1.1, 0.55 + 0.45 * stiff);           // lighter machines: smaller chips
  if (extra.safe) cl *= 0.7;                            // "safe first cut" mode
  if (extra.log) { cl *= extra.log.feed || 1; rpm *= extra.log.rpm || 1; }
  rpm = Math.min(Math.max(rpm, machine.minRPM || 0), machine.maxRPM || 24000);
  let feed, plunge;
  if (tool.type === 'tap' || opType === 'tap') {
    // tapping: feed is locked to the thread pitch (feed = rpm × pitch); slow surface speed, scaled by material
    const pitch = Number(tool.pitch) > 0 ? Number(tool.pitch) : 1;
    let r = (8 * (m.Vc / 250) * 1000) / (Math.PI * D);
    if (extra.log?.rpm) r *= extra.log.rpm;
    if (extra.safe) r *= 0.7;
    r = Math.min(r, machine.maxRPM || 24000);
    if (machine.maxFeedXY && machine.maxFeedZ) r = Math.min(r, Math.min(machine.maxFeedXY, machine.maxFeedZ) / pitch);
    r = Math.max(Math.round(r), machine.minRPM || 0, 1);
    const f = Math.round(r * pitch * 100) / 100;
    return { rpm: r, feed: f, plunge: f, ramp: f, coolant: 'off', confidence: 'starting point (feed = rpm × pitch)' };
  }
  if (opType === 'drill' || tool.type === 'drill') {
    const fr = Math.min(0.3, Math.max(0.02, 0.012 * D * (m.cl / 0.006)));
    feed = plunge = rpm * fr;
  } else {
    feed = rpm * flutes * cl;
    plunge = feed * 0.3;
  }
  const maxF = machine.maxFeedXY || Infinity, maxZ = machine.maxFeedZ || Infinity;
  feed = Math.min(feed, maxF); plunge = Math.min(plunge, maxZ, feed);
  const confidence = extra.log?.n >= 2 ? 'high (from your cuts)' : extra.log ? 'medium (adjusted from your cut)' : extra.safe ? 'cautious (safe first cut)' : 'starting point';
  return { rpm: Math.round(rpm), feed: Math.round(feed), plunge: Math.round(plunge), ramp: Math.round(Math.min(feed * 0.5, maxF)), coolant: 'off', confidence };
}

export function clampFeeds(f, machine = {}) {
  const out = { ...f };
  const warn = [];
  if (machine.maxRPM && out.rpm > machine.maxRPM) { warn.push(`Spindle ${out.rpm} → ${machine.maxRPM} rpm (machine max)`); out.rpm = machine.maxRPM; }
  if (machine.minRPM && out.rpm < machine.minRPM) { warn.push(`Spindle ${out.rpm} → ${machine.minRPM} rpm (machine min)`); out.rpm = machine.minRPM; }
  if (machine.maxFeedXY && out.feed > machine.maxFeedXY) { warn.push(`Feed ${out.feed} → ${machine.maxFeedXY} mm/min (machine max)`); out.feed = machine.maxFeedXY; }
  if (machine.maxFeedXY && out.ramp > machine.maxFeedXY) out.ramp = machine.maxFeedXY;
  if (machine.maxFeedZ && out.plunge > machine.maxFeedZ) { warn.push(`Plunge ${out.plunge} → ${machine.maxFeedZ} mm/min (machine max Z)`); out.plunge = machine.maxFeedZ; }
  return { feeds: out, warn };
}
