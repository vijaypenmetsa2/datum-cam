// Client for the local AI bridge + prompt builders. All calls go through the user's own
// Claude (claude -p) or ChatGPT (codex exec) subscription CLIs on this computer.
import { OPS } from './ops.js';
import { MATERIALS } from './tools.js';

export async function aiStatus() {
  const r = await fetch('/api/ai/status');
  return r.json();
}

export async function askAI({ provider, prompt, images = [], json = true, model }) {
  const r = await fetch('/api/ai/ask', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, prompt, images, json, model }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || `AI request failed (${r.status})`);
  return data;
}

// Live AI call: onEvent gets {type:'status'|'progress', ...}; abort with signal.
export async function streamAI({ provider, prompt, images = [], model, onEvent = () => {}, signal }) {
  const r = await fetch('/api/ai/stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, prompt, images, model }), signal,
  });
  if (!r.ok || !r.body) throw new Error(`AI request failed (${r.status})`);
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '', final = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === 'done' || ev.type === 'error') final = ev; else onEvent(ev);
    }
  }
  if (!final) throw Object.assign(new Error('Cancelled'), { cancelled: true });
  if (final.type === 'error') throw Object.assign(new Error(final.error), { cancelled: final.cancelled });
  return final;
}

// Asks the model to narrate its progress so the app can show live status updates.
export const STATUS_RULE = `Before the JSON, write 3-8 short progress lines (no braces), each on its own line starting with "STATUS: " describing what you are checking or deciding, e.g. "STATUS: Found 4 through holes, planning drilling". Then output the JSON object.`;

const opCatalog = () => Object.entries(OPS).map(([k, o]) =>
  `- ${k} (${o.name}, ${o.group}): ${o.desc}. Tool types: ${o.tools.join('/')}. Params: ${o.params.filter(p => p.type !== 'points').map(p => p.key + (p.options ? `[${p.options.join('|')}]` : '')).join(', ')}`).join('\n');

export function machinePrompt({ stats, units, upAxis, notes }) {
  return `You are a CNC machine expert helping configure CAM software.
Attached are rendered views of a 3D model of the user's CNC machine. Coordinate frame of the model as displayed:
+X red arrow, +Y green arrow, +Z blue arrow is UP. Units: millimetres (the file was imported as "${units}", up axis "${upAxis}").
Model bounding box: min ${JSON.stringify(stats.min.map(v => +v.toFixed(1)))}, max ${JSON.stringify(stats.max.map(v => +v.toFixed(1)))}, size ${JSON.stringify(stats.size.map(v => +v.toFixed(1)))} mm. ${stats.triangles} triangles.
Measured upward-facing flat surfaces (largest first; z height, total area, XY extent) — use these exact numbers for the table/spoilboard height and bed extents instead of estimating from the images:
${JSON.stringify(stats.surfaces || [])}
User notes: ${notes || '(none)'}

Identify the machine and work out where the cutting tool can reach. ${STATUS_RULE}
JSON format:
{
  "machineName": string, "machineType": "router" | "mill" | "desktop mill" | "other",
  "confidence": number (0-1),
  "scaleLooksWrong": boolean, "suggestedUnits": "mm"|"cm"|"m"|"inch", "upAxisLooksWrong": boolean,
  "travel": {"x": mm, "y": mm, "z": mm},
  "workEnvelope": {"min": [x,y,z], "max": [x,y,z]},   // region the tool tip can reach, in the model frame above (mm)
  "tableTopZ": number,                               // Z of the bed / spoilboard surface in the model frame
  "suggestedLimits": {"maxFeedXY": mm/min, "maxFeedZ": mm/min, "rapid": mm/min, "minRPM": number, "maxRPM": number,
     "maxDOC": mm, "maxWOC": mm, "maxSlotDepth": mm, "maxToolDiameter": mm, "controller": "grbl"|"grblHAL"|"linuxcnc"|"mach"|"uccnc"|"fanuc"|"haas"|"marlin"},
  "notes": string   // short explanation, assumptions, anything the user should verify
}
The work envelope must lie inside the model bounding box and sit on/above the table. Be conservative with limits for hobby machines.`;
}

export function planPrompt({ summary, material, machine, tools, quality, notes, stock, deburr, setup }) {
  return `You are an expert CNC machinist and CAM programmer. Plan a complete 3-axis machining strategy for this part.
Attached: rendered views of the part (grey) inside the stock (orange box). +X red, +Y green, +Z up. Units mm. WCS coordinates below are the internal frame: part bounding box starts at (0,0,0); stock box = ${JSON.stringify(stock)}.${setup ? ` This is setup "${setup.name}" (work offset ${setup.workOffset}${setup.flipped ? ', part flipped for the second side' : ''}); plan only the operations for this setup.` : ''}

AUTOMATIC FEATURE ANALYSIS (from the mesh):
${JSON.stringify(summary)}

MATERIAL: ${material}
QUALITY GOAL: ${quality}
DEBURR / CHAMFER EDGES REQUESTED: ${deburr ? 'true' : 'false'}
USER NOTES: ${notes || '(none)'}

MACHINE LIMITS (hard limits - never exceed): ${JSON.stringify(machine)}

TOOL LIBRARY (use these ids; you may propose new tools in "newTools" with id "N1", "N2"...):
${JSON.stringify(tools.map(t => ({ id: t.id, number: t.number, type: t.type, diameter: t.diameter, flutes: t.flutes, fluteLength: t.fluteLength, cornerRadius: t.cornerRadius, angle: t.angle, name: t.name })))}

AVAILABLE OPERATIONS (Fusion 360-style). Params are optional; omit to use automatic values. Heights "top"/"bottom" are absolute Z in the frame above. stepover/stepdown in mm.
${opCatalog()}

Rules: order operations as they should run (facing, roughing, rest/semi-finish, finishing, drilling/holes${deburr ? ', chamfer' : ''}). Only add chamfer/deburr operations (chamfer2d) when deburr is requested (deburr: ${deburr ? 'true' : 'false'}). When roughing leaves axial stock, finish flat areas with a Flat pass. Choose tools that physically fit the features (tool radius vs. internal corners & hole sizes; flute length vs. depth). Respect machine limits (stepdown <= maxDOC, stepover <= maxWOC, slotting depth <= maxSlotDepth, rpm/feeds in range). Leave stock on roughing when finishing follows. When roughing leaves radial stock, always follow it with a wall-finishing pass (2D Contour for prismatic walls, Contour/waterline for 3D walls) using a tool that fits the smallest internal corner. Finishing passes include one spring pass by default (springPasses: 1); increase it for long tools or tight tolerances; set 0 to save time when accuracy doesn't matter. Rough everything first (largest tool first), then rest-rough, then finish walls, then floors, then holes, then chamfer/deburr last. Group operations by tool. Thin walls: finish them level by level right after roughing them. The app also re-orders operations automatically. Keep it practical for the machine type.
Finishing is mandatory: if any roughing operation leaves stock (radial or axial stock-to-leave > 0), the plan MUST also include finishing passes - a waterline (contour) pass for the walls and a Flat pass for the floors, both with radialLeave 0 and axialLeave 0 - unless the user asked for roughing only.

${STATUS_RULE}
JSON format:
{"summary": string, "setupNotes": string (workholding, zeroing, warnings),
 "newTools": [ {"id":"N1","number":int,"type":..., "diameter":mm, "flutes":int, "fluteLength":mm, "cornerRadius"?:mm, "angle"?:deg, "name":string} ],
 "operations": [ {"type": one of [${Object.keys(OPS).join(', ')}], "name": string, "toolId": string, "params": {...}, "feeds": {"rpm":int,"feed":mm/min,"plunge":mm/min,"ramp":mm/min,"coolant":"off"|"mist"|"flood"|"air"}, "reason": string } ],
 "warnings": [string]}`;
}

export function chatPrompt({ message, context, history }) {
  return `You are the AI assistant inside a CAM application (Fusion 360-style, 3-axis). Help the user and, when they ask for changes, edit the setup.
CURRENT SETUP (JSON):
${JSON.stringify(context)}

AVAILABLE OPERATION TYPES:
${opCatalog()}

RECENT CONVERSATION:
${history.map(h => `${h.role.toUpperCase()}: ${h.text}`).join('\n') || '(none)'}

USER: ${message}

${STATUS_RULE}
JSON format:
{"reply": string (concise, practical machinist advice),
 "actions": [ // optional, only if the user asked for changes
   {"action":"update","id":opId,"name"?:string,"toolId"?:string,"params"?:{...},"feeds"?:{...}},
   {"action":"add","op":{"type":...,"name":...,"toolId":...,"params":{...},"feeds":{...}},"after"?:opId},
   {"action":"delete","id":opId},
   {"action":"reorder","ids":[opId,...]},
   {"action":"addTool","tool":{"id":"N1","number":int,"type":...,"diameter":...,"flutes":...,"name":...}},
   {"action":"machine","limits":{...}}
 ]}
Never exceed machine limits. Material options: ${Object.keys(MATERIALS).join(', ')}.`;
}

export function machinePhotoPrompt({ travel, clearance, notes }) {
  const t = travel || {};
  return `You are a CNC machine expert. The attached picture is a CAD image or screenshot of the user's CNC machine (it may be rough or at an angle). Build a SIMPLE blocky model of it: a base frame, a bed, two uprights with an X beam, a Z carriage and a spindle.
KNOWN FACTS (exact, do not change): X travel ${t.x} mm, Y travel ${t.y} mm, Z travel ${t.z} mm, and the clearance from the bed top up to the bottom of the X gantry beam is ${clearance} mm.${notes ? `\nUSER NOTES: "${notes}"` : ''}

Decide the type: "gantry" if the gantry (uprights + beam) moves in Y over a fixed bed, or "moving-table" if the bed moves in Y under a fixed gantry. Then estimate the proportions in mm relative to the known travel and clearance: frame footprint, bed size and height above the floor, upright size, beam height and depth, carriage size, spindle diameter and length. Take colours from the picture only if they are obvious (hex like "#2f6fb0"). IGNORE linear rails, ball screws, motors, brackets, cables and covers. Units are mm, Z up. ${STATUS_RULE}
Return ONLY one JSON object in exactly this format (example numbers shown):
{
  "type": "gantry"|"moving-table",
  "travel": {"x": ${t.x}, "y": ${t.y}, "z": ${t.z}},
  "clearance": ${clearance},
  "frame": {"w": 1000, "d": 900, "h": 60},
  "bed": {"w": 880, "d": 780, "t": 30, "z": 90},
  "upright": {"w": 70, "d": 100},
  "beam": {"h": 90, "d": 80},
  "carriage": {"w": 130, "h": 230, "d": 60},
  "spindle": {"dia": 80, "len": 200},
  "toolStickout": 30,
  "colors": {"frame": "#4a4f57", "bed": "#b08850", "gantry": "#2f6fb0", "carriage": "#8a8f98", "spindle": "#c0392b"},
  "notes": string (one short sentence about what you saw and any guesses)
}`;
}

export function machineDescribePrompt({ description }) {
  return `You are a CNC machine expert configuring CAM software from the user's description of their machine.
USER'S DESCRIPTION: "${description}"

Work out the machine (e.g. PrintNC, Shapeoko, Onefinity, X-Carve, LowRider, Avid, Tormach, Sherline, Langmuir...), its usable travel, frame rigidity, typical spindle, controller, and sensible safe cutting limits. If the user gave travel or controller, use their numbers exactly. ${STATUS_RULE}
JSON format:
{
  "machineName": string, "machineType": "router"|"mill"|"desktop mill"|"other", "confidence": number (0-1),
  "travel": {"x": mm, "y": mm, "z": mm},
  "suggestedLimits": {"maxFeedXY": mm/min, "maxFeedZ": mm/min, "rapid": mm/min, "minRPM": number, "maxRPM": number,
     "maxDOC": mm, "maxDOCxD": number, "maxWOC": mm, "maxSlotDepth": mm, "maxSlotDepthxD": number, "maxToolDiameter": mm,
     "controller": "grbl"|"grblHAL"|"linuxcnc"|"mach"|"uccnc"|"fanuc"|"haas"|"marlin"},
  "toolChange": string,   // one or two sentences: how tool changes work on this machine/controller
  "notes": string         // assumptions and what the user should double-check
}
Limits are for typical aluminium/wood work with carbide tools on this machine; be realistic about rigidity.`;
}

export function fixPrompt({ op, problem, context }) {
  return `You are the CAM expert inside a 3-axis CAM app. One toolpath operation FAILED to generate a usable toolpath. Fix it.
FAILED OPERATION: ${JSON.stringify(op)}
PROBLEM: ${problem}
SETUP CONTEXT (part features, stock, tools, machine limits, other operations): ${JSON.stringify(context)}

AVAILABLE OPERATION TYPES:
${opCatalog()}

Typical fixes: pick a tool that fits (smaller than the holes/pockets it must enter), change heights so the region exists, switch hole selection, change the operation type, add a suitable tool, or delete the operation if it is not needed. Heights are absolute Z in the part frame. ${STATUS_RULE}
JSON format:
{"reply": string (one or two plain-English sentences on what was wrong and what you changed),
 "actions": [ {"action":"update","id":"${op.id}","toolId"?:string,"params"?:{...},"feeds"?:{...},"name"?:string},
              {"action":"addTool","tool":{"id":"N1","number":int,"type":...,"diameter":...,"flutes":...,"name":...}},
              {"action":"add","op":{"type":...,"name":...,"toolId":...,"params":{...}},"after":"${op.id}"},
              {"action":"delete","id":"${op.id}"} ]}
If you add a tool and want the operation to use it, set "toolId" to the new tool's id (e.g. "N1").`;
}

// ---- installing / signing in to the AI command-line tools ----
const postJSON = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};
export const installCli = provider => postJSON('/api/ai/install', { provider });
export async function installState(provider) {
  const r = await fetch('/api/ai/install/state?provider=' + encodeURIComponent(provider));
  return r.json();
}
export const signinCli = provider => postJSON('/api/ai/signin', { provider });
