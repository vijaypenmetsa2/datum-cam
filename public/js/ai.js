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

Identify the machine and work out where the cutting tool can reach. Return ONLY a JSON object:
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

export function planPrompt({ summary, material, machine, tools, quality, notes, stock }) {
  return `You are an expert CNC machinist and CAM programmer. Plan a complete 3-axis machining strategy for this part.
Attached: rendered views of the part (grey) inside the stock (orange box). +X red, +Y green, +Z up. Units mm. WCS coordinates below are the internal frame: part bounding box starts at (0,0,0); stock box = ${JSON.stringify(stock)}.

AUTOMATIC FEATURE ANALYSIS (from the mesh):
${JSON.stringify(summary)}

MATERIAL: ${material}
QUALITY GOAL: ${quality}
USER NOTES: ${notes || '(none)'}

MACHINE LIMITS (hard limits - never exceed): ${JSON.stringify(machine)}

TOOL LIBRARY (use these ids; you may propose new tools in "newTools" with id "N1", "N2"...):
${JSON.stringify(tools.map(t => ({ id: t.id, number: t.number, type: t.type, diameter: t.diameter, flutes: t.flutes, fluteLength: t.fluteLength, cornerRadius: t.cornerRadius, angle: t.angle, name: t.name })))}

AVAILABLE OPERATIONS (Fusion 360-style). Params are optional; omit to use automatic values. Heights "top"/"bottom" are absolute Z in the frame above. stepover/stepdown in mm.
${opCatalog()}

Rules: order operations as they should run (facing, roughing, rest/semi-finish, finishing, drilling/holes, chamfer). Choose tools that physically fit the features (tool radius vs. internal corners & hole sizes; flute length vs. depth). Respect machine limits (stepdown <= maxDOC, stepover <= maxWOC, slotting depth <= maxSlotDepth, rpm/feeds in range). Leave stock on roughing when finishing follows. Keep it practical for the machine type.

Return ONLY JSON:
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

Reply with ONLY JSON:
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
