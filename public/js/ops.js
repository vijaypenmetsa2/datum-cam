// Operation catalogue shared by the UI and the toolpath worker.
// Every parameter is a plain value so the AI can read and write the same structure.

const H = 'Heights', P = 'Passes', L = 'Linking', G = 'Geometry';

const heights = [
  { key: 'clearance', label: 'Clearance height', unit: 'mm', tab: H, def: 10, help: 'Above stock top; used for safe rapids between operations' },
  { key: 'retract', label: 'Retract height', unit: 'mm', tab: H, def: 4, help: 'Above stock top; max lift between passes' },
  { key: 'top', label: 'Top height', unit: 'mm', tab: H, def: null, help: 'Absolute Z (WCS). Blank = automatic' },
  { key: 'bottom', label: 'Bottom height', unit: 'mm', tab: H, def: null, help: 'Absolute Z (WCS). Blank = automatic' },
];
const leaves = [
  { key: 'radialLeave', label: 'Radial stock to leave', unit: 'mm', tab: P, def: 0 },
  { key: 'axialLeave', label: 'Axial stock to leave', unit: 'mm', tab: P, def: 0 },
];
const tol = { key: 'tolerance', label: 'Tolerance', unit: 'mm', tab: P, def: 0.02 };
const res = { key: 'resolution', label: 'Grid resolution', unit: 'mm', tab: P, def: 0, help: '0 = automatic (finer = slower, more accurate)' };
const dir = { key: 'direction', label: 'Direction', tab: P, type: 'select', options: ['climb', 'conventional'], def: 'climb' };
const stepover = (def = 'auto') => ({ key: 'stepover', label: 'Stepover', unit: 'mm', tab: P, def, help: 'Capped by machine max width of cut' });
const stepdown = (def = 'auto') => ({ key: 'stepdown', label: 'Max stepdown', unit: 'mm', tab: P, def, help: 'Capped by machine max depth of cut' });
const ramp = [
  { key: 'rampAngle', label: 'Ramp angle', unit: '°', tab: L, def: 3 },
  { key: 'stayDown', label: 'Keep tool down within', unit: 'mm', tab: L, def: 'auto' },
];
const points = { key: 'path', label: 'Path points (pick in viewport)', tab: G, type: 'points', def: [] };
const holeSel = [
  { key: 'holeSelect', label: 'Holes', tab: G, type: 'select', options: ['all detected', 'diameter range', 'picked points'], def: 'all detected' },
  { key: 'minDia', label: 'Min hole diameter', unit: 'mm', tab: G, def: 0 },
  { key: 'maxDia', label: 'Max hole diameter', unit: 'mm', tab: G, def: 1000 },
  { key: 'path', label: 'Picked hole centres', tab: G, type: 'points', def: [] },
];
const slopeRange = [
  { key: 'minSlope', label: 'Min contact angle', unit: '°', tab: G, def: 0 },
  { key: 'maxSlope', label: 'Max contact angle', unit: '°', tab: G, def: 90 },
];

export const OPS = {
  // ---------------- 2D ----------------
  face: { name: 'Face', group: '2D', icon: 'face', desc: 'Flatten the top of the stock', tools: ['flat', 'face'],
    params: [...heights, stepover('auto'), stepdown('auto'), { key: 'passExtension', label: 'Pass extension', unit: 'mm', tab: P, def: 2 }, ...leaves.slice(1), { key: 'angle', label: 'Pass direction', unit: '°', tab: P, def: 0 }, ...ramp] },
  adaptive2d: { name: '2D Adaptive', group: '2D', icon: 'adaptive', desc: 'Constant-engagement clearing to a single floor', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), ...leaves, dir, { key: 'flatDetect', label: 'Flat area detection', tab: P, type: 'bool', def: true }, res, ...ramp] },
  pocket2d: { name: '2D Pocket', group: '2D', icon: 'pocket', desc: 'Clear enclosed pockets', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), ...leaves, dir, { key: 'finishPass', label: 'Finishing wall pass', tab: P, type: 'bool', def: true }, res, ...ramp] },
  contour2d: { name: '2D Contour', group: '2D', icon: 'contour2d', desc: 'Profile around part edges (cut-out)', tools: ['flat', 'bull', 'ball'],
    params: [...heights, stepdown('auto'), { key: 'side', label: 'Edges', tab: G, type: 'select', options: ['outer only', 'all edges'], def: 'outer only' },
      { key: 'finishPasses', label: 'Finishing passes', tab: P, def: 1 }, stepover('auto'), ...leaves, dir,
      { key: 'tabs', label: 'Holding tabs', tab: G, type: 'bool', def: false }, { key: 'tabCount', label: 'Tab count', tab: G, def: 4 },
      { key: 'tabWidth', label: 'Tab width', unit: 'mm', tab: G, def: 6 }, { key: 'tabHeight', label: 'Tab height', unit: 'mm', tab: G, def: 2 }, res, ...ramp] },
  slot: { name: 'Slot', group: '2D', icon: 'slot', desc: 'Cut a slot along picked centre-line points', tools: ['flat', 'ball'],
    params: [...heights, points, { key: 'depth', label: 'Slot depth', unit: 'mm', tab: G, def: 3 }, stepdown('auto'), ...ramp] },
  trace: { name: 'Trace', group: '2D', icon: 'trace', desc: 'Follow picked curve with tool centre', tools: ['flat', 'ball', 'vbit', 'chamfer'],
    params: [...heights, points, { key: 'depth', label: 'Depth below top', unit: 'mm', tab: G, def: 0.5 }, stepdown('auto'), ...ramp] },
  thread: { name: 'Thread', group: '2D', icon: 'thread', desc: 'Helical thread milling', tools: ['thread', 'flat'],
    params: [...heights, ...holeSel, { key: 'threadDia', label: 'Thread major diameter', unit: 'mm', tab: G, def: 0, help: '0 = use hole diameter' },
      { key: 'pitch', label: 'Pitch', unit: 'mm', tab: G, def: 1.0 }, { key: 'internal', label: 'Internal thread', tab: G, type: 'bool', def: true },
      { key: 'rightHand', label: 'Right-hand', tab: G, type: 'bool', def: true }, { key: 'threadDepth', label: 'Thread length', unit: 'mm', tab: G, def: 0, help: '0 = full hole depth' }] },
  bore: { name: 'Bore', group: '2D', icon: 'bore', desc: 'Helical boring of holes', tools: ['flat', 'bull'],
    params: [...heights, ...holeSel, { key: 'pitch', label: 'Helix pitch', unit: 'mm', tab: P, def: 'auto' }, ...leaves.slice(0, 1), { key: 'finishPass', label: 'Finishing circle', tab: P, type: 'bool', def: true }] },
  circular: { name: 'Circular', group: '2D', icon: 'circular', desc: 'Circular pocket clearing of round holes', tools: ['flat', 'bull'],
    params: [...heights, ...holeSel, stepover('auto'), stepdown('auto'), ...leaves.slice(0, 1)] },
  engrave: { name: 'Engrave', group: '2D', icon: 'engrave', desc: 'V-bit engraving along picked path or top edges', tools: ['vbit', 'chamfer', 'ball'],
    params: [...heights, points, { key: 'depth', label: 'Engrave depth', unit: 'mm', tab: G, def: 0.4 }, { key: 'edgeZ', label: 'Edge height (blank = part top)', unit: 'mm', tab: G, def: null }, res] },
  chamfer2d: { name: '2D Chamfer', group: '2D', icon: 'chamfer', desc: 'Chamfer / deburr part edges with a V tool', tools: ['vbit', 'chamfer'],
    params: [...heights, { key: 'width', label: 'Chamfer width', unit: 'mm', tab: G, def: 0.5 }, { key: 'tipOffset', label: 'Tip offset', unit: 'mm', tab: G, def: 0.3 },
      { key: 'edgeZ', label: 'Edge height (blank = part top)', unit: 'mm', tab: G, def: null }, { key: 'side', label: 'Edges', tab: G, type: 'select', options: ['all edges', 'outer only'], def: 'all edges' }, dir, res] },
  // ---------------- Drilling ----------------
  drill: { name: 'Drill', group: 'Drilling', icon: 'drill', desc: 'Drill / peck / chip-break cycles on holes', tools: ['drill', 'spot', 'flat'],
    params: [...heights, ...holeSel, { key: 'cycle', label: 'Cycle', tab: G, type: 'select', options: ['drill', 'peck', 'chip break', 'dwell'], def: 'peck' },
      { key: 'peck', label: 'Peck depth', unit: 'mm', tab: G, def: 'auto' }, { key: 'dwell', label: 'Dwell', unit: 's', tab: G, def: 0.3 },
      { key: 'tipThrough', label: 'Drill tip through bottom', tab: G, type: 'bool', def: true }, { key: 'breakthrough', label: 'Break-through depth', unit: 'mm', tab: G, def: 0.5 },
      { key: 'spotOnly', label: 'Spot only (depth)', unit: 'mm', tab: G, def: 0, help: '>0 = only spot this deep' }] },
  // ---------------- 3D ----------------
  adaptive: { name: 'Adaptive Clearing', group: '3D', icon: 'adaptive3d', desc: 'Constant-engagement 3D roughing', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), { key: 'radialLeave', label: 'Radial stock to leave', unit: 'mm', tab: P, def: 0.3 }, { key: 'axialLeave', label: 'Axial stock to leave', unit: 'mm', tab: P, def: 0.3 },
      dir, { key: 'flatDetect', label: 'Flat area detection', tab: P, type: 'bool', def: true }, res, ...ramp] },
  pocket: { name: 'Pocket Clearing', group: '3D', icon: 'pocket3d', desc: 'Offset-pattern 3D roughing', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), { key: 'radialLeave', label: 'Radial stock to leave', unit: 'mm', tab: P, def: 0.3 }, { key: 'axialLeave', label: 'Axial stock to leave', unit: 'mm', tab: P, def: 0.3 }, dir, res, ...ramp] },
  steepShallow: { name: 'Steep and Shallow', group: '3D', icon: 'steep', desc: 'Waterline on steep walls, scallop/parallel on shallow areas', tools: ['ball', 'bull'],
    params: [...heights, { key: 'threshold', label: 'Threshold angle', unit: '°', tab: G, def: 40 }, stepover('auto'), stepdown('auto'),
      { key: 'shallowMode', label: 'Shallow pattern', tab: P, type: 'select', options: ['scallop', 'parallel'], def: 'scallop' }, ...leaves, dir, tol, res, ...ramp] },
  parallel: { name: 'Parallel', group: '3D', icon: 'parallel', desc: 'Raster finishing', tools: ['ball', 'bull', 'flat'],
    params: [...heights, stepover('auto'), { key: 'angle', label: 'Pass direction', unit: '°', tab: P, def: 45 }, { key: 'zigzag', label: 'Both ways (zig-zag)', tab: P, type: 'bool', def: true }, ...slopeRange, ...leaves, tol, res, ...ramp] },
  contour: { name: 'Contour', group: '3D', icon: 'waterline', desc: 'Waterline finishing of steep walls', tools: ['ball', 'bull', 'flat'],
    params: [...heights, stepdown('auto'), { key: 'minSlope', label: 'Min contact angle', unit: '°', tab: G, def: 30 }, { key: 'maxSlope', label: 'Max contact angle', unit: '°', tab: G, def: 90 }, ...leaves, dir, tol, res, ...ramp] },
  scallop: { name: 'Scallop', group: '3D', icon: 'scallop', desc: 'Constant 3D stepover finishing', tools: ['ball', 'bull'],
    params: [...heights, stepover('auto'), ...slopeRange, ...leaves, dir, tol, res, ...ramp] },
  pencil: { name: 'Pencil', group: '3D', icon: 'pencil', desc: 'Clean up concave corners and fillets', tools: ['ball'],
    params: [...heights, { key: 'passes', label: 'Number of passes per side', tab: P, def: 1 }, stepover('auto'), { key: 'threshold', label: 'Corner sensitivity', unit: 'mm', tab: P, def: 'auto' }, ...leaves, tol, res, ...ramp] },
  horizontal: { name: 'Horizontal', group: '3D', icon: 'horizontal', desc: 'Profile passes around detected flat areas', tools: ['flat', 'bull'],
    params: [...heights, { key: 'passes', label: 'Number of passes', tab: P, def: 1 }, stepover('auto'), ...leaves, dir, res, ...ramp] },
  flat: { name: 'Flat', group: '3D', icon: 'flat', desc: 'Clear all detected flat floors', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), ...leaves, dir, res, ...ramp] },
  ramp: { name: 'Ramp', group: '3D', icon: 'ramp', desc: 'Continuous ramping waterline for steep walls', tools: ['ball', 'bull', 'flat'],
    params: [...heights, stepdown('auto'), { key: 'minSlope', label: 'Min contact angle', unit: '°', tab: G, def: 30 }, ...leaves, dir, tol, res, ...ramp] },
  spiral: { name: 'Spiral', group: '3D', icon: 'spiral', desc: 'Spiral finishing from a centre point', tools: ['ball', 'bull'],
    params: [...heights, stepover('auto'), { key: 'centerX', label: 'Centre X (blank = auto)', unit: 'mm', tab: G, def: null }, { key: 'centerY', label: 'Centre Y (blank = auto)', unit: 'mm', tab: G, def: null }, ...slopeRange, ...leaves, tol, res, ...ramp] },
  radial: { name: 'Radial', group: '3D', icon: 'radial', desc: 'Spoke-pattern finishing', tools: ['ball', 'bull'],
    params: [...heights, { key: 'angleStep', label: 'Angular step', unit: '°', tab: P, def: 2 }, { key: 'innerRadius', label: 'Inner radius', unit: 'mm', tab: P, def: 2 },
      { key: 'centerX', label: 'Centre X (blank = auto)', unit: 'mm', tab: G, def: null }, { key: 'centerY', label: 'Centre Y (blank = auto)', unit: 'mm', tab: G, def: null }, ...leaves, tol, res, ...ramp] },
  morphedSpiral: { name: 'Morphed Spiral', group: '3D', icon: 'morph', desc: 'Spiral that morphs to the machining boundary', tools: ['ball', 'bull'],
    params: [...heights, stepover('auto'), ...slopeRange, ...leaves, tol, res, ...ramp] },
  project: { name: 'Project', group: '3D', icon: 'project', desc: 'Project picked curve onto the surface', tools: ['ball', 'vbit', 'flat'],
    params: [...heights, points, { key: 'depth', label: 'Depth below surface', unit: 'mm', tab: G, def: 0.3 }, tol, res, ...ramp] },
};

export const GROUPS = ['2D', 'Drilling', '3D'];

export function opDefaults(type) {
  const o = {};
  for (const p of OPS[type].params) o[p.key] = Array.isArray(p.def) ? [] : p.def;
  return o;
}
