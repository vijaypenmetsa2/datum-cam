// Datum CAM machine model: validates AI-proposed proportions and builds a simple blocky machine
// (boxes + cylinders, no rails/screws/motors) with moving axis groups for the simulation.
//
// CONVENTIONS (units mm, Z up, machine frame origin = min corner of frame footprint, z=0 = floor)
//  - Bed is centred on the frame footprint; bed.z is the bed TOP height.
//  - clearance = bed top -> bottom of the X beam. Beam bottom z = bed.z + clearance exactly.
//  - Tool tip reachable region (see envelopeOf): X/Y are centred over the bed with the user's travel
//    extents. Z: tipZRange(spec).bottom = bed.z (tool tip touches the bed with Z fully down);
//    top = bottom + travel.z. Parts taller than the clearance are flagged by gantryClearanceIssue.
//    The spindle hangs in FRONT of the beam (lower Y); its bottom sits toolStickout above the tip.
//  - Z plate (in zGroup) is level with the X beam: Z span [beam bottom - 10, beam top + 20]. The spindle
//    hangs from it (top reaches >= 25% into the plate) and always reaches down to the tool top.
//  - HOME pose = tool tip at (envelope.min.x, envelope.min.y, envelope.max.z) = Z fully up.
//    Rig groups are positioned at 0 at home; machinePose() gives offsets relative to home.
//  - gantry: yGroup (uprights+beam) moves +dy, xGroup (carriage) +dx, zGroup (spindle) +dz.
//  - moving-table: gantry is fixed, yGroup holds the bed and moves -dy, so tool-relative-to-bed
//    motion is identical to the gantry type.

export const DEFAULT_SPEC = {
  version: 1,
  type: 'gantry',
  travel: { x: 800, y: 700, z: 100 },
  clearance: 150,
  frame: { w: 1000, d: 900, h: 60 },
  bed: { w: 880, d: 780, t: 30, z: 90 },
  upright: { w: 70, d: 100, h: 330 },
  beam: { h: 90, d: 80 },
  carriage: { w: 130, h: 230, d: 60 },
  spindle: { dia: 80, len: 200 },
  toolStickout: 30,
  colors: { frame: '#4a4f57', bed: '#b08850', gantry: '#2f6fb0', carriage: '#8a8f98', spindle: '#c0392b' },
  notes: '',
};

const TOOL_DIA = 6;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function num(v, def, lo = 5, hi = 5000) {
  let n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) n = def;
  return clamp(n, lo, hi);
}
function color(v, def) {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim().toLowerCase() : def;
}
const maybe = (v) => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : undefined; };

export function normalizeSpec(aiSpec, opts) {
  const ai = isObj(aiSpec) ? aiSpec : {};
  const o = isObj(opts) ? opts : {};
  const ut = isObj(o.travel) ? o.travel : {};
  const at = isObj(ai.travel) ? ai.travel : {};
  const D = DEFAULT_SPEC;
  const travel = {
    x: num(maybe(ut.x) ?? at.x, D.travel.x),
    y: num(maybe(ut.y) ?? at.y, D.travel.y),
    z: num(maybe(ut.z) ?? at.z, D.travel.z),
  };
  const clearance = num(maybe(o.clearance) ?? ai.clearance, D.clearance);
  const type = ai.type === 'moving-table' ? 'moving-table' : 'gantry';

  const aSp = isObj(ai.spindle) ? ai.spindle : {};
  const spindle = { dia: num(aSp.dia, 80, 20, 300), len: num(aSp.len, 200, 50, 800) };
  const toolStickout = num(ai.toolStickout, 30, 5, 150);

  const aCar = isObj(ai.carriage) ? ai.carriage : {};
  const carriage = {
    w: Math.max(num(aCar.w, 120, 40, 800), 120, spindle.dia * 1.6),
    h: num(aCar.h, Math.max(200, spindle.len * 1.15), 50, 1500),
    d: num(aCar.d, 60, 10, 300),
  };
  const aBeam = isObj(ai.beam) ? ai.beam : {};
  const beam = { h: num(aBeam.h, 90, 20, 600), d: num(aBeam.d, 80, 20, 600) };
  const aUp = isObj(ai.upright) ? ai.upright : {};
  const upright = { w: num(aUp.w, 70, 10, 500), d: num(aUp.d, 100, 10, 800), h: 0 };

  const aBed = isObj(ai.bed) ? ai.bed : {};
  const aFr = isObj(ai.frame) ? ai.frame : {};
  const bedZ = num(aBed.z, 90, 20, 2000);
  const bed = {
    w: Math.max(num(aBed.w, 0, 0, 5000), travel.x + 80),
    d: Math.max(num(aBed.d, 0, 0, 5000), travel.y + 80),
    t: num(aBed.t, 30, 5, Math.max(5, bedZ - 5)),
    z: bedZ,
  };
  bed.w = clamp(bed.w, 5, 5000); bed.d = clamp(bed.d, 5, 5000);
  const offset = beam.d / 2 + carriage.d + spindle.dia / 2; // beam centre sits this far behind the spindle axis
  const frame = {
    w: clamp(Math.max(num(aFr.w, 0, 0, 5000), bed.w + 2 * upright.w), 5, 5000),
    d: clamp(Math.max(num(aFr.d, 0, 0, 5000), bed.d + 2 * (offset + upright.d / 2)), 5, 5000),
    h: bed.z - bed.t,
  };
  upright.h = clamp(bed.z + clearance + beam.h - frame.h, 5, 5000);

  const ac = isObj(ai.colors) ? ai.colors : {};
  const colors = {};
  for (const k of Object.keys(D.colors)) colors[k] = color(ac[k], D.colors[k]);
  const notes = typeof ai.notes === 'string' ? ai.notes.slice(0, 500) : '';
  return { version: 1, type, travel, clearance, frame, bed, upright, beam, carriage, spindle, toolStickout, colors, notes };
}

export function specFromNumbers(opts) { return normalizeSpec({}, opts); }

export function tipZRange(spec) {
  // Z fully down puts the tool tip on the bed top (how routers are normally set up), so the whole
  // Z travel is usable above the bed; the gantry clearance is checked separately against the part.
  const bottom = spec.bed.z;
  return { top: bottom + spec.travel.z, bottom };
}

export function envelopeOf(spec) {
  const cx = spec.frame.w / 2, cy = spec.frame.d / 2;
  const z = tipZRange(spec);
  return {
    min: [cx - spec.travel.x / 2, cy - spec.travel.y / 2, z.bottom],
    max: [cx + spec.travel.x / 2, cy + spec.travel.y / 2, z.top],
    tableZ: spec.bed.z,
  };
}

function home(spec) {
  const e = envelopeOf(spec);
  return { x: e.min[0], y: e.min[1], z: e.max[2] };
}

export function machinePose(spec, x, y, z) {
  const h = home(spec);
  const dx = (Number(x) || 0) - h.x, dy = (Number(y) || 0) - h.y, dz = (Number(z) || 0) - h.z;
  return {
    y: [0, spec.type === 'moving-table' ? -dy : dy, 0],
    x: [dx, 0, 0],
    z: [0, 0, dz],
  };
}

export function applyPose(rig, x, y, z) {
  const p = machinePose(rig.spec, x, y, z);
  rig.yGroup.position.set(...p.y);
  rig.xGroup.position.set(...p.x);
  rig.zGroup.position.set(...p.z);
}

export function gantryClearanceIssue(spec, topZ) {
  const beamBottomZ = spec.bed.z + spec.clearance;
  const t = Number(topZ);
  if (!Number.isFinite(t) || t <= beamBottomZ) return null;
  return { overBy: t - beamBottomZ, beamBottomZ };
}

export function buildMachine(THREE, spec) {
  const mats = {};
  const mat = (k) => mats[k] || (mats[k] = new THREE.MeshStandardMaterial({ color: new THREE.Color(spec.colors[k]), metalness: 0.2, roughness: 0.6 }));
  const box = (parent, key, x0, y0, z0, x1, y1, z1, name) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat(key));
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    if (name) m.name = name;
    parent.add(m);
    return m;
  };
  const cyl = (parent, key, cx, cy, z0, z1, r, name) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, z1 - z0, 32), mat(key));
    m.rotation.x = Math.PI / 2; // cylinder axis Y -> Z
    m.position.set(cx, cy, (z0 + z1) / 2);
    if (name) m.name = name;
    parent.add(m);
    return m;
  };

  const root = new THREE.Group(); root.name = 'machine';
  const fixed = new THREE.Group(); fixed.name = 'fixed';
  const yGroup = new THREE.Group(); yGroup.name = 'yGroup';
  const xGroup = new THREE.Group(); xGroup.name = 'xGroup';
  const zGroup = new THREE.Group(); zGroup.name = 'zGroup';
  root.add(fixed, yGroup);
  xGroup.add(zGroup);

  const { frame, bed, upright, beam, carriage, spindle } = spec;
  const mt = spec.type === 'moving-table';
  const h = home(spec);
  const cx = frame.w / 2, cy = frame.d / 2;
  const tipTop = h.z;
  const beamBottom = bed.z + spec.clearance;
  const offset = beam.d / 2 + carriage.d + spindle.dia / 2;
  const beamY = h.y + offset;
  const gantryParent = mt ? fixed : yGroup;
  // gantry: xGroup rides under yGroup; moving-table: gantry+xGroup are fixed, yGroup holds only the bed.
  gantryParent.add(xGroup);

  // base frame: four rails of the footprint up to the bed underside
  const fb = 80;
  box(fixed, 'frame', 0, 0, 0, frame.w, fb, frame.h, 'frame');
  box(fixed, 'frame', 0, frame.d - fb, 0, frame.w, frame.d, frame.h, 'frame');
  box(fixed, 'frame', 0, fb, 0, fb, frame.d - fb, frame.h, 'frame');
  box(fixed, 'frame', frame.w - fb, fb, 0, frame.w, frame.d - fb, frame.h, 'frame');
  // bed (moves with yGroup for moving-table)
  box(mt ? yGroup : fixed, 'bed', cx - bed.w / 2, cy - bed.d / 2, bed.z - bed.t, cx + bed.w / 2, cy + bed.d / 2, bed.z, 'bed');

  // gantry: uprights + X beam
  const beamLen = bed.w + 2 * upright.w;
  const bx0 = cx - beamLen / 2, bx1 = cx + beamLen / 2;
  const by0 = beamY - beam.d / 2, by1 = beamY + beam.d / 2;
  const uy0 = beamY - upright.d / 2, uy1 = beamY + upright.d / 2;
  const beamTop = beamBottom + beam.h;
  box(gantryParent, 'gantry', bx0, uy0, frame.h, bx0 + upright.w, uy1, beamTop, 'upright');
  box(gantryParent, 'gantry', bx1 - upright.w, uy0, frame.h, bx1, uy1, beamTop, 'upright');
  box(gantryParent, 'gantry', bx0, by0, beamBottom, bx1, by1, beamTop, 'beam');

  // X carriage: a plate on the beam's front face, always covering the beam height
  const cz0 = Math.min(beamBottom - 20, beamTop + 20 - carriage.h), cz1 = Math.max(beamTop + 20, cz0 + carriage.h);
  box(xGroup, 'carriage', h.x - carriage.w / 2, by0 - carriage.d / 2, cz0, h.x + carriage.w / 2, by0, cz1, 'carriage');
  // Z plate (zGroup, moves in Z) level with the X beam, between the carriage and the spindle
  // (on tall-Z machines the spindle sits above the beam at Z-up, so the plate also reaches up to hold it)
  const plateBottom = beamBottom - 10, plateTop = Math.max(beamTop + 20, tipTop + spec.toolStickout + 0.2 * spindle.len);
  box(zGroup, 'carriage', h.x - carriage.w * 0.4, by0 - carriage.d, plateBottom, h.x + carriage.w * 0.4, by0 - carriage.d / 2, plateTop, 'zplate');
  // spindle + collet + tool (zGroup, moves in Z). The spindle bottom sits toolStickout above the tip;
  // its top reaches at least 25% into the plate so it visibly hangs from it.
  const sBottom = tipTop + spec.toolStickout;
  const sTop = Math.max(sBottom + spindle.len, plateBottom + 0.25 * (plateTop - plateBottom));
  cyl(zGroup, 'spindle', h.x, h.y, sBottom, sTop, spindle.dia / 2, 'spindle');
  cyl(zGroup, 'spindle', h.x, h.y, tipTop + spec.toolStickout * 0.5, sBottom, Math.min(14, spindle.dia / 3), 'collet');
  cyl(zGroup, 'carriage', h.x, h.y, tipTop, sBottom, TOOL_DIA / 2, 'tool');

  return { root, fixed, yGroup, xGroup, zGroup, spec };
}
