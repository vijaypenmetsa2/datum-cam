# Vanguard AI

AI-assisted CAM for 3-axis CNC machines (formerly AI CAM), with a Fusion 360-style interface.
Load your machine model and the AI reads its work envelope. Then load a part and the AI plans the toolpaths.
A real toolpath engine computes every path and keeps each cut within your machine's limits. You can edit everything.

**No API costs.** The AI runs through the official command-line tools of the subscriptions you already have:

| Provider | CLI used | Signs in with |
|---|---|---|
| Claude | [Claude Code](https://claude.com/claude-code) (`claude -p`) | Claude Pro / Max subscription |
| ChatGPT | [Codex CLI](https://github.com/openai/codex) (`codex exec`) | ChatGPT Plus / Pro subscription |

The server removes `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from the CLIs' environment.
They therefore always use your subscription login and never pay-per-token API billing.

## Quick start

```bash
# 1. one-time: sign in to the CLIs you want to use
claude          # log in with your Claude account, then exit
codex           # log in with your ChatGPT account, then exit

# 2. install and run
npm install     # also generates the demo part + demo machine in samples/
npm start       # → http://localhost:5173
```

### Desktop app (.exe)

```bash
npm run dist    # → dist/Vanguard-AI-1.0.0-portable.exe (single file, no install)
npm run app     # run the desktop window without packaging
```

The portable .exe unpacks itself on launch, so the first start takes a few seconds. It is unsigned, so Windows SmartScreen may ask you to confirm with *More info → Run anyway*.
Claude Code and/or Codex must still be installed and signed in on the PC.

Requires Node.js 20+. The server listens on `127.0.0.1` only. It rejects requests from other websites, so no one else can use your AI login through it.

## Workflow

1. **Machine.** Ribbon → *Machine*. Drop in your CNC machine model (STL, STEP, OBJ, GLB, 3MF or IGES) and click **Analyze with AI**.
   The model is rendered from 4 views, its flat surfaces (bed, rails) are measured, and the AI returns the machine type, the work envelope, the table height and suggested limits.
   Review the values, then save. You can also skip the model and type in your travels.
2. **Cutting limits.** In the same dialog, set the maximum feed for XY and Z, the rapid rate, the spindle RPM range, and the maximum depth of cut (in mm and as a multiple of tool diameter).
   Also set the maximum width of cut, the maximum full-width slotting depth and the maximum tool diameter.
   **Every toolpath is clamped to these limits**, and each clamp is reported as a warning on the operation.
3. **Part.** Import a part (STL, STEP, OBJ…) or click *Try the demo part*. Then set the stock, the material and the work origin (G54).
   Feature recognition runs automatically and finds holes, flat levels, enclosed pockets and steep or freeform areas.
4. **AI Plan.** The AI receives the renders, the feature analysis, your tool library and your machine limits. It returns an ordered operation list with tools, parameters, feeds and its reasoning.
   Apply the plan and the toolpaths are generated.
5. **Customize.** Every operation has Fusion-style tabs: Tool/Feeds, Geometry, Heights, Passes and Linking.
   Edits regenerate the path live. The **AI Assistant** chat can also make changes, for example "use a 3 mm ball for the dome" or "add tabs to the cut-out".
6. **Simulate.** Material-removal simulation with a timeline. Gouges are highlighted in red.
   The status bar checks the cycle time and whether the toolpaths fit the machine envelope.
7. **Post.** GRBL, grblHAL/FluidNC, LinuxCNC, Mach3/4, UCCNC, Fanuc, Haas or Marlin, in mm or inch.

## Toolpath strategies

| 2D | Drilling | 3D |
|---|---|---|
| Face, 2D Adaptive, 2D Pocket, 2D Contour (with tabs), Slot, Trace, Thread, Bore, Circular, Engrave, 2D Chamfer | Drill, peck, chip-break, dwell | Adaptive Clearing, Pocket Clearing, Steep and Shallow, Parallel, Contour (waterline), Scallop, Pencil, Horizontal, Flat, Ramp, Spiral, Radial, Morphed Spiral, Project |

Supporting features:
- Climb or conventional milling, and radial and axial stock to leave.
- Ramp and helix entries, and keep-tool-down linking with minimal-lift retracts.
- Flat-area detection and contact-angle limits.
- A tool library and a feeds and speeds calculator for 16 materials.

## How it works

- **The AI decides *what* to do; the engine decides *where the tool goes*.** Language models are not reliable at producing coordinates.
  The AI therefore chooses strategies, tools and parameters. A deterministic geometry engine (`public/js/cam/`) computes the paths:
  - a heightmap of the part and a tool-compensated (cutter-location) surface
  - exact Euclidean distance fields and marching-squares offsets
  - constant-engagement wavefronts for adaptive clearing, and geodesic distance for constant 3D-stepover scallop
- The engine runs in a Web Worker. Footprints are padded by the grid's positional uncertainty, and an independent test checks every strategy for gouges (`npm test`).

## Limitations — read before cutting

- **3-axis only.** Multi-axis, turning, and Fusion's Blend, Morph and Geodesic strategies are not implemented. Undercuts are invisible to a top-down heightmap.
- Accuracy depends on the grid resolution (shown per operation). It is set automatically, or with *Grid resolution* on the Passes tab.
- AI machine analysis is an *estimate* from renders and measured surfaces. Always check travels against your controller settings, for example GRBL `$130–$132`.
- Feeds and speeds are starting points. **Always simulate and dry-run above the stock before cutting.** You are responsible for what your machine does.

## Development

```bash
npm test        # engine smoke test, post-processor tests, gouge test on the demo part
```

| Path | What |
|---|---|
| `server/ai.js` | Bridge to the `claude` / `codex` CLIs (subscription auth, images, JSON extraction) |
| `public/js/cam/` | Toolpath engine: `field.js` geometry kernel, `strategies.js`, `link.js`, `features.js`, `worker.js` |
| `public/js/app.js` | UI: browser tree, properties, dialogs, AI flows, simulation |
| `public/js/post.js` | G-code post processors |
