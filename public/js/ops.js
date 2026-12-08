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
const stepUps = { key: 'stepUps', label: 'Step-up passes', tab: P, def: 'auto', help: 'Extra upward passes between deep levels to remove the stair-steps on slopes' };
const ramp = [
  { key: 'rampAngle', label: 'Ramp angle', unit: '°', tab: L, def: 3 },
  { key: 'stayDown', label: 'Keep tool down within', unit: 'mm', tab: L, def: 'auto' },
];
const rest = { key: 'restOnly', label: 'Only cut leftover material', tab: P, type: 'bool', def: false, help: 'Rest machining: skips areas earlier operations already cleared' };
const points = { key: 'path', label: 'Path points (pick in viewport)', tab: G, type: 'points', def: [] };
const holeSel = [
  { key: 'holeSelect', label: 'Holes', tab: G, type: 'select', options: ['all detected', 'diameter range', 'picked points'], def: 'all detected' },
  { key: 'minDia', label: 'Min hole diameter', unit: 'mm', tab: G, def: 0 },
  { key: 'maxDia', label: 'Max hole diameter', unit: 'mm', tab: G, def: 1000 },
  { key: 'path', label: 'Picked hole centres', tab: G, type: 'points', def: [] },
];
const spring = (def = 1) => ({ key: 'springPasses', label: 'Spring passes', tab: P, def, help: 'Repeat the final pass to remove material left by tool flex — keeps sizes accurate' });
// Pattern: repeat the whole operation (grid / around a circle / mirrored). The copying itself is done by the worker.
const PT = 'Pattern';
const pattern = [
  { key: 'patternType', label: 'Repeat as pattern', tab: PT, type: 'select', options: ['none', 'grid', 'circular', 'mirror'], def: 'none', help: 'none = cut once. grid = rows and columns. circular = copies around a centre. mirror = flipped copy.' },
  { key: 'patternCountX', label: 'Grid copies in X', tab: PT, def: 2 },
  { key: 'patternCountY', label: 'Grid copies in Y', tab: PT, def: 1 },
  { key: 'patternDX', label: 'Grid spacing X', unit: 'mm', tab: PT, def: 50 },
  { key: 'patternDY', label: 'Grid spacing Y', unit: 'mm', tab: PT, def: 50 },
  { key: 'patternCount', label: 'Circular copies', tab: PT, def: 4, help: 'Total number of copies, including the original' },
  { key: 'patternAngle', label: 'Circular total angle', unit: '°', tab: PT, def: 360, help: '360 = copies spread evenly all the way round' },
  { key: 'patternCX', label: 'Centre X', unit: 'mm', tab: PT, def: null, help: 'Circle centre / mirror line position. Blank = stock centre' },
  { key: 'patternCY', label: 'Centre Y', unit: 'mm', tab: PT, def: null, help: 'Circle centre / mirror line position. Blank = stock centre' },
  { key: 'mirrorAxis', label: 'Mirror', tab: PT, type: 'select', options: ['X', 'Y'], def: 'X', help: 'X = flip left-right: X coordinates are mirrored about the line X = Centre X. Y = flip front-back about the line Y = Centre Y' },
  { key: 'mirrorKeepOriginal', label: 'Keep the original too', tab: PT, type: 'bool', def: true },
];
const cornerRelief = { key: 'cornerRelief', label: 'Corner relief', tab: G, type: 'select', options: ['none', 'dogbone', 't-bone'], def: 'none', help: 'Cuts a little extra into inside corners so square parts can fit in. Dogbone dips diagonally into the corner; T-bone runs along one wall.' };
const slopeRange = [
  { key: 'minSlope', label: 'Min contact angle', unit: '°', tab: G, def: 0 },
  { key: 'maxSlope', label: 'Max contact angle', unit: '°', tab: G, def: 90 },
];

export const OPS = {
  // ---------------- 2D ----------------
  face: { name: 'Face', group: '2D', icon: 'face', desc: 'Flatten the top of the stock', tools: ['flat', 'face'],
    params: [...heights, stepover('auto'), stepdown('auto'), { key: 'passExtension', label: 'Pass extension', unit: 'mm', tab: P, def: 2 }, ...leaves.slice(1), { key: 'angle', label: 'Pass direction', unit: '°', tab: P, def: 0 }, ...ramp] },
  adaptive2d: { name: '2D Adaptive', group: '2D', icon: 'adaptive', desc: 'Constant-engagement clearing to a single floor', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), stepUps, ...leaves, dir, { key: 'flatDetect', label: 'Flat area detection', tab: P, type: 'bool', def: true }, rest, res, ...ramp] },
  pocket2d: { name: '2D Pocket', group: '2D', icon: 'pocket', desc: 'Clear enclosed pockets', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), ...leaves, dir, { key: 'finishPass', label: 'Finishing wall pass', tab: P, type: 'bool', def: true }, cornerRelief, spring(1), rest, res, ...ramp] },
  contour2d: { name: '2D Contour', group: '2D', icon: 'contour2d', desc: 'Profile around part edges (cut-out)', tools: ['flat', 'bull', 'ball'],
    params: [...heights, stepdown('auto'), { key: 'side', label: 'Edges', tab: G, type: 'select', options: ['outer only', 'all edges'], def: 'outer only' },
      { key: 'walls', label: 'Walls', tab: G, type: 'select', options: ['Outer profile only', 'Every level (stepped parts)'], def: 'Outer profile only', help: 'Every level also profiles each step of a stepped part down to its own floor' },
      { key: 'finishPasses', label: 'Finishing passes', tab: P, def: 1 }, cornerRelief, spring(1), stepover('auto'), ...leaves, dir,
      { key: 'tabs', label: 'Holding tabs', tab: G, type: 'bool', def: false }, { key: 'tabCount', label: 'Tab count', tab: G, def: 4 },
      { key: 'tabWidth', label: 'Tab width', unit: 'mm', tab: G, def: 6 }, { key: 'tabHeight', label: 'Tab height', unit: 'mm', tab: G, def: 2 },
      { key: 'tabMode', label: 'Tab placement', tab: G, type: 'select', options: ['auto (avoids clamps)', 'picked'], def: 'auto (avoids clamps)' },
      { key: 'tabPoints', label: 'Tab positions (pick on the outline)', tab: G, type: 'points', def: [] },
      { key: 'onionSkin', label: 'Onion skin', unit: 'mm', tab: G, def: 0, help: 'Leave a thin layer at the bottom so parts stay put' },
      { key: 'finalThrough', label: 'Final pass cuts through the skin', tab: G, type: 'bool', def: false }, res, ...ramp] },
  slot: { name: 'Slot', group: '2D', icon: 'slot', desc: 'Cut a slot along picked centre-line points', tools: ['flat', 'ball'],
    params: [...heights, points, { key: 'depth', label: 'Slot depth', unit: 'mm', tab: G, def: 3 }, stepdown('auto'), ...ramp] },
  trace: { name: 'Trace', group: '2D', icon: 'trace', desc: 'Follow picked curve with tool centre', tools: ['flat', 'ball', 'vbit', 'chamfer'],
    params: [...heights, points, { key: 'depth', label: 'Depth below top', unit: 'mm', tab: G, def: 0.5 }, stepdown('auto'), ...ramp] },
  thread: { name: 'Thread', group: '2D', icon: 'thread', desc: 'Helical thread milling', tools: ['thread', 'flat'],
    params: [...heights, ...holeSel, { key: 'threadDia', label: 'Thread major diameter', unit: 'mm', tab: G, def: 0, help: '0 = use hole diameter' },
      { key: 'pitch', label: 'Pitch', unit: 'mm', tab: G, def: 1.0 }, { key: 'internal', label: 'Internal thread', tab: G, type: 'bool', def: true },
      { key: 'rightHand', label: 'Right-hand', tab: G, type: 'bool', def: true }, { key: 'threadDepth', label: 'Thread length', unit: 'mm', tab: G, def: 0, help: '0 = full hole depth' }] },
  bore: { name: 'Bore', group: '2D', icon: 'bore', desc: 'Helical boring of holes', tools: ['flat', 'bull'],
    params: [...heights, ...holeSel, { key: 'pitch', label: 'Helix pitch', unit: 'mm', tab: P, def: 'auto' }, ...leaves.slice(0, 1), { key: 'finishPass', label: 'Finishing circle', tab: P, type: 'bool', def: true }, spring(1)] },
  circular: { name: 'Circular', group: '2D', icon: 'circular', desc: 'Circular pocket clearing of round holes', tools: ['flat', 'bull'],
    params: [...heights, ...holeSel, stepover('auto'), stepdown('auto'), ...leaves.slice(0, 1)] },
  engrave: { name: 'Engrave', group: '2D', icon: 'engrave', desc: 'V-bit engraving along picked path or top edges', tools: ['vbit', 'chamfer', 'ball'],
    params: [...heights, points, { key: 'depth', label: 'Engrave depth', unit: 'mm', tab: G, def: 0.4 }, { key: 'edgeZ', label: 'Edge height (blank = part top)', unit: 'mm', tab: G, def: null }, res] },
  chamfer2d: { name: '2D Chamfer', group: '2D', icon: 'chamfer', desc: 'Chamfer / deburr part edges with a V tool', tools: ['vbit', 'chamfer'],
    params: [...heights, { key: 'width', label: 'Chamfer width', unit: 'mm', tab: G, def: 0.5 }, { key: 'tipOffset', label: 'Tip offset', unit: 'mm', tab: G, def: 0.3 },
      { key: 'edgeZ', label: 'Edge height (blank = part top)', unit: 'mm', tab: G, def: null }, { key: 'side', label: 'Edges', tab: G, type: 'select', options: ['all edges', 'outer only'], def: 'all edges' }, dir, res] },
  vcarve: { name: 'V-Carve', group: '2D', icon: 'engrave', desc: 'V-bit carving of recessed shapes (signs, inlays)', tools: ['vbit', 'chamfer'],
    params: [...heights, { key: 'region', label: 'Carve', tab: G, type: 'select', options: ['recessed shapes', 'around raised shapes (plug)'], def: 'recessed shapes' },
      { key: 'flatDepth', label: 'Max (flat) depth', unit: 'mm', tab: G, def: 0, help: '0 = unlimited (pure V)' }, { key: 'startDepth', label: 'Start depth', unit: 'mm', tab: G, def: 0, help: 'For inlay plugs' },
      { key: 'margin', label: 'Plug margin', unit: 'mm', tab: G, def: 3 }, stepover('auto'), tol, res] },
  // ---------------- Drilling ----------------
  drill: { name: 'Drill', group: 'Drilling', icon: 'drill', desc: 'Drill / peck / chip-break cycles on holes', tools: ['drill', 'spot', 'flat'],
    params: [...heights, ...holeSel, { key: 'cycle', label: 'Cycle', tab: G, type: 'select', options: ['drill', 'peck', 'chip break', 'dwell'], def: 'peck' },
      { key: 'peck', label: 'Peck depth', unit: 'mm', tab: G, def: 'auto' }, { key: 'dwell', label: 'Dwell', unit: 's', tab: G, def: 0.3 },
      { key: 'tipThrough', label: 'Drill tip through bottom', tab: G, type: 'bool', def: true }, { key: 'breakthrough', label: 'Break-through depth', unit: 'mm', tab: G, def: 0.5 },
      { key: 'spotOnly', label: 'Spot only (depth)', unit: 'mm', tab: G, def: 0, help: '>0 = only spot this deep' }] },
  tap: { name: 'Tap', group: 'Drilling', icon: 'drill', desc: 'Tap threads in pre-drilled holes (floating or rigid tapping)', tools: ['tap'],
    params: [...heights, ...holeSel, { key: 'threadDepth', label: 'Thread depth', unit: 'mm', tab: G, def: 0, help: '0 = full hole depth (from the top height down to the bottom height)' },
      { key: 'tapMode', label: 'Tapping mode', tab: G, type: 'select', options: ['Floating holder', 'Rigid'], def: 'Floating holder', help: 'Floating = tension/compression tap holder. Rigid = machine with synchronized spindle (not grbl)' },
      { key: 'dwell', label: 'Dwell at bottom', unit: 's', tab: G, def: 0.3, help: 'Pause before the tap reverses out' }] },
  // ---------------- Program ----------------
  manual: { name: 'G-code / Pause', group: 'Program', icon: 'drill', desc: 'Insert a pause, message or your own G-code between operations', tools: [],
    params: [{ key: 'manualKind', label: 'Kind', tab: 'Program', type: 'select', options: ['pause', 'optional stop', 'message', 'custom code'], def: 'pause' },
      { key: 'manualText', label: 'Message / code', tab: 'Program', type: 'text', def: '' }] },
  // ---------------- 3D ----------------
  adaptive: { name: 'Adaptive Clearing', group: '3D', icon: 'adaptive3d', desc: 'Constant-engagement 3D roughing', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), stepUps, { key: 'radialLeave', label: 'Radial stock to leave', unit: 'mm', tab: P, def: 0.2 }, { key: 'axialLeave', label: 'Axial stock to leave', unit: 'mm', tab: P, def: 0.3 },
      dir, { key: 'flatDetect', label: 'Flat area detection', tab: P, type: 'bool', def: true }, rest, res, ...ramp] },
  pocket: { name: 'Pocket Clearing', group: '3D', icon: 'pocket3d', desc: 'Offset-pattern 3D roughing', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), stepdown('auto'), { key: 'radialLeave', label: 'Radial stock to leave', unit: 'mm', tab: P, def: 0.2 }, { key: 'axialLeave', label: 'Axial stock to leave', unit: 'mm', tab: P, def: 0.3 }, dir, rest, res, ...ramp] },
  steepShallow: { name: 'Steep and Shallow', group: '3D', icon: 'steep', desc: 'Waterline on steep walls, scallop/parallel on shallow areas', tools: ['ball', 'bull'],
    params: [...heights, { key: 'threshold', label: 'Threshold angle', unit: '°', tab: G, def: 40 }, stepover('auto'), stepdown('auto'),
      { key: 'shallowMode', label: 'Shallow pattern', tab: P, type: 'select', options: ['scallop', 'parallel'], def: 'scallop' }, ...leaves, dir, tol, res, ...ramp] },
  parallel: { name: 'Parallel', group: '3D', icon: 'parallel', desc: 'Raster finishing', tools: ['ball', 'bull', 'flat'],
    params: [...heights, stepover('auto'), { key: 'angle', label: 'Pass direction', unit: '°', tab: P, def: 45 }, { key: 'zigzag', label: 'Both ways (zig-zag)', tab: P, type: 'bool', def: true }, ...slopeRange, ...leaves, tol, res, ...ramp] },
  contour: { name: 'Contour', group: '3D', icon: 'waterline', desc: 'Waterline finishing of steep walls', tools: ['ball', 'bull', 'flat'],
    params: [...heights, stepdown('auto'), { key: 'minSlope', label: 'Min contact angle', unit: '°', tab: G, def: 30 }, { key: 'maxSlope', label: 'Max contact angle', unit: '°', tab: G, def: 90 }, ...leaves, dir, spring(1), tol, res, ...ramp] },
  scallop: { name: 'Scallop', group: '3D', icon: 'scallop', desc: 'Constant 3D stepover finishing', tools: ['ball', 'bull'],
    params: [...heights, stepover('auto'), ...slopeRange, ...leaves, dir, tol, res, ...ramp] },
  pencil: { name: 'Pencil', group: '3D', icon: 'pencil', desc: 'Clean up concave corners and fillets', tools: ['ball'],
    params: [...heights, { key: 'passes', label: 'Number of passes per side', tab: P, def: 1 }, stepover('auto'), { key: 'threshold', label: 'Corner sensitivity', unit: 'mm', tab: P, def: 'auto' }, ...leaves, tol, res, ...ramp] },
  horizontal: { name: 'Horizontal', group: '3D', icon: 'horizontal', desc: 'Profile passes around detected flat areas', tools: ['flat', 'bull'],
    params: [...heights, { key: 'passes', label: 'Number of passes', tab: P, def: 1 }, stepover('auto'), ...leaves, dir, res, ...ramp] },
  flat: { name: 'Flat', group: '3D', icon: 'flat', desc: 'Clear all detected flat floors', tools: ['flat', 'bull'],
    params: [...heights, stepover('auto'), ...leaves, dir, spring(0), res, ...ramp] },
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

// every machining operation can be repeated as a pattern (the Program ops cut nothing)
for (const [t, o] of Object.entries(OPS)) if (t !== 'manual') o.params.push(...pattern);

export const GROUPS = ['2D', 'Drilling', '3D', 'Program'];

export function opDefaults(type) {
  const o = {};
  for (const p of OPS[type].params) o[p.key] = Array.isArray(p.def) ? [] : p.def;
  return o;
}

// Plain-English explanations shown in the inspector ("What is this?").
export const HELP = {
  tap: 'Cuts an internal screw thread in a hole you drilled first (use the tap drill size from a chart, e.g. 5 mm for M6). Floating holder: the tap goes down at exactly one thread pitch per turn and a spring-loaded holder absorbs small errors — works on any machine. Rigid: the machine keeps the spindle and Z in lock-step. NOTE: grbl and grblHAL cannot do synchronized (rigid) tapping — use a floating / tension-compression tap holder, or a Thread mill instead. Go slow and use cutting oil in steel.',
  manual: 'Adds a stop, a message or your own G-code at this point in the program — for example to flip the part, change a clamp or run a probe routine. It cuts nothing.',
  face: 'Skims the top of your stock flat so everything after it starts from a clean, known height. Use a big flat bit and a shallow cut.',
  adaptive2d: 'Modern roughing for 2D shapes: the bit takes a thin, constant bite but cuts deep. Gentle on the machine and bits, fast overall. Best first step for most pockets.',
  pocket2d: 'Clears closed pockets by stepping out from the middle in rings. Simple and predictable; adaptive is usually gentler for deep pockets.',
  contour2d: 'Cuts around the outside (or inside) of your part — used to cut parts free. Add tabs or an onion skin so the part doesn’t break loose at the end. Walls: “Every level” also cleans each step of a stepped part (a boss on a plate) down to its own floor, not just the outer outline.',
  slot: 'Cuts a slot the width of your bit along a line you click.',
  trace: 'Runs the tip of the bit exactly along the line you click — handy for grooves and decorative lines.',
  thread: 'Cuts screw threads inside holes with a thread mill, spiralling up one thread pitch per turn.',
  bore: 'Makes accurate round holes larger than the bit by spiralling down (helix), then a clean-up circle at the bottom.',
  circular: 'Clears round pockets with rings that grow outward from the centre.',
  engrave: 'Engraves along lines or the top edges with a V-bit at a set depth.',
  chamfer2d: 'Puts a small bevel (chamfer) on the top edges with a V-bit — removes sharp burrs and looks finished.',
  vcarve: 'V-carving: a pointed V-bit goes deeper where shapes are wider and shallower in tight corners, giving crisp sharp corners. Used for signs and inlays.',
  drill: 'Drills holes. Peck drilling pulls the drill out now and then to clear chips — safer for deep holes.',
  adaptive: 'Modern 3D roughing: removes most of the material in deep, thin, constant-load cuts while leaving a little extra for finishing. The best first step for 3D parts.',
  pocket: 'Older-style 3D roughing using rings of offsets. Simpler than adaptive but loads the bit more in corners.',
  steepShallow: 'One finishing pass that is smart about slopes: horizontal rings on steep walls and an even pattern on gentle areas.',
  parallel: 'Finishes surfaces with straight back-and-forth lines — great for gentle curves, weaker on steep walls.',
  contour: 'Finishes steep walls with horizontal rings at many heights (waterline). Pair it with parallel or scallop for flat areas.',
  scallop: 'Finishing with an even spacing measured along the surface, so curved areas get the same smooth finish as flat ones.',
  pencil: 'Cleans out inside corners and fillets that a bigger tool couldn’t reach, running a ball-nose along the creases.',
  horizontal: 'Runs a clean-up pass around every flat floor it finds.',
  flat: 'Finishes all flat floors with a flat-bottom bit, leaving them smooth.',
  ramp: 'Like contour (waterline) but spirals down continuously instead of stepping, so there are no marks where each ring starts.',
  spiral: 'Finishes rounded areas with one spiral from the centre outwards.',
  radial: 'Finishes round shapes with lines spreading out from a centre point, like spokes.',
  morphedSpiral: 'A spiral that follows the shape of the area, for smooth finishes on odd-shaped regions.',
  project: 'Takes a path you click and follows it over the 3D surface at a set depth.',
};
