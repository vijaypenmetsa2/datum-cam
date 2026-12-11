# Datum CAM

AI-assisted CAM for 3-axis CNC machines, with a Fusion 360-style interface.
Tell it what your machine is (or load a 3D model of it) and the AI sets up its size and safe limits. Then load a part and the AI plans the toolpaths.
A real toolpath engine computes every path and keeps each cut within your machine's limits. You can edit everything.

**No API costs.** The AI runs through the official command-line tools of the subscriptions you already have:

| Provider | CLI used | Signs in with |
|---|---|---|
| Claude | [Claude Code](https://claude.com/claude-code) (`claude -p`) | Claude Pro / Max subscription |
| ChatGPT | [Codex CLI](https://github.com/openai/codex) (`codex exec`) | ChatGPT Plus / Pro subscription |

The server removes `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from the CLIs' environment.
They therefore always use your subscription login and never pay-per-token API billing.

## Download (Windows)

Download **Datum-CAM-Setup-<version>.exe** from the [latest release](../../releases/latest) and double-click it. Setup installs Datum CAM for your Windows account, adds Start menu and desktop shortcuts, and opens the app. To uninstall it, open **Settings → Apps → Installed apps → Datum CAM → Uninstall**. Your saved projects and settings are kept.

- **Coming from the portable app:** close Datum CAM, then run Setup using the same Windows account. Your projects, tools and settings carry over. The portable executable is also available for users who prefer it.
- **SmartScreen:** the app is unsigned, so Windows may warn you. Click *More info → Run anyway*.
- **Updates:** click the update button when a newer release is available. Installed copies download and run the new installer. Portable copies from v2.1.0 can also choose **Install as an app** when the matching installer is available.
- **AI:** you need [Claude Code](https://claude.com/claude-code) and/or the [Codex CLI](https://github.com/openai/codex) installed and signed in once with your subscription.

## Quick start (from source)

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
npm run dist    # builds the Windows x64 installer and portable executable in dist/
npm run app     # run the desktop window without packaging
```

The portable .exe unpacks itself on launch, so the first start takes a few seconds. It is unsigned, so Windows SmartScreen may ask you to confirm with *More info → Run anyway*.
Claude Code and/or Codex must still be installed and signed in on the PC.

Requires Node.js 20+. The server listens on `127.0.0.1` only. It rejects requests from other websites, so no one else can use your AI login through it.

## Workflow

**Projects.** Each project is a tab across the top. Click **+** to add one, double-click a tab to rename it, and use the **×** to delete it.
Every project has its own part, stock and toolpaths, so you can work on several at once. Your machine and tool library are shared by all projects.

**AI controls.** At the top right you can:
- switch between **Claude** and **ChatGPT**
- pick the **AI model** (e.g. Opus or Sonnet, or any ChatGPT model your account offers)
- watch the **usage bar**, which shows how much of your 5-hour and weekly subscription limits you have used (click it to refresh)

The sun/moon button switches between light and dark appearance.


1. **Machine.** Ribbon → *Machine*. Type what your machine is, e.g. "PrintNC 330x330mm, 150mm Z, grblHAL", and click **Set up my machine**.
   The AI fills in the travel, the controller and safe cutting limits.
   **Simple model from a picture:** drop or paste a picture of your machine (a rough CAD screenshot is fine) and type the X/Y/Z travel and the gap from the bed to the bottom of the gantry. The AI builds a simple blocky machine that moves with the tool in the simulation. It warns you if the part is too tall to fit under the gantry. Without a picture, it builds a default shape from your numbers.
   As an option, you can also drop in a 3D model of the machine (STL, STEP, OBJ, GLB, 3MF or IGES). The AI then reads its work envelope and table height from 4 rendered views and the measured flat surfaces.
2. **Cutting limits.** In the same dialog, set the maximum feed for XY and Z, the rapid rate, the spindle RPM range, and the maximum depth of cut (in mm and as a multiple of tool diameter).
   Also set the maximum width of cut, the maximum full-width slotting depth and the maximum tool diameter.
   **Every toolpath is clamped to these limits**, and each clamp is reported as a warning on the operation.
3. **Part.** Import a part (STL, STEP, OBJ…) or click *Try the demo part*. Then set the stock, the material and the work origin (G54).
   Feature recognition runs automatically and finds holes, flat levels, enclosed pockets and steep or freeform areas.
4. **AI Toolpaths.** The AI receives the renders, the feature analysis, your tool library and your machine limits. It returns an ordered operation list with tools, parameters, feeds and its reasoning.
   While it works you see a progress bar with the time left, live status updates from the AI and a **Cancel** button.
   Any operation that fails is sent back to the AI to fix automatically. When generation finishes you see the total cycle time and the number of tool changes.
   Apply the plan and the toolpaths are generated.
5. **Customize.** Every operation has Fusion-style tabs: Tool/Feeds, Geometry, Heights, Passes and Linking.
   Edits regenerate the path live. The **AI Assistant** chat can also make changes, for example "use a 3 mm ball for the dome" or "add tabs to the cut-out".
6. **Simulate.** Material-removal simulation with a timeline. Gouges are highlighted in red.
   The status bar checks the cycle time and whether the toolpaths fit the machine envelope.
7. **Post.** GRBL, grblHAL/FluidNC, LinuxCNC, Mach3/4, UCCNC, Fanuc, Haas or Marlin, in mm or inch.

## Pro features (v2.0)

- **Multiple setups in one project:** each setup has its own stock, zero, clamps, operations and work offset (G54–G59).
  - **Add flipped setup** turns the part over for side 2 and adds alignment pins.
  - **Post → All setups** writes one file per setup, or a single file that pauses between setups.
- **Operation templates:** save a set of operations and apply it to a new part. Part-specific picks are reset to automatic. Templates can be exported and imported.
- **Pattern / mirror:** every operation has a Pattern tab for a grid, a circle or a mirror. Mirrored copies keep climb milling.
- **G-code / Pause:** inserts a pause (M0), an optional stop (M1), a message or your own G-code between operations. Smart order keeps it in place.
- **Tapping:** a Tap operation with a tap tool library.
  - Controllers that support it get a `G84` cycle.
  - grbl, grblHAL and Marlin get a floating-holder block instead.
  - Note: most router spindles can't turn slowly enough to tap. Use Thread mill on a router.
- **Tool holders:** each tool has a stickout and a holder size.
  - The app warns when the holder would hit the part, stock or clamps, and offers a one-click **Set stickout**.
- **Stock comparison:** after a simulation, **Compare** colours the stock by how much material is left or over-cut. It comes with a colour legend and an **Add finishing passes** button.
- **Corner reliefs:** 2D Contour and 2D Pocket can add dogbone or T-bone cuts, so square parts fit into milled pockets.

## CAD-style display (v2.2)

- Parts are shown like in a CAD program: smooth round walls, sharp flat faces, and crisp black edges where faces meet. Outlines follow curved sides, and hidden edges stay hidden.
- STEP and IGES parts use their real CAD face edges.
- The simulation shows the stock in light satin grey, with clean lines along cut walls, holes and stock edges.

## Shop-floor helpers

- **Real stock thickness:** type the measured board thickness and every operation updates.
- **Zero-point wizard:** pick where you touch off. It shows the spot in 3D and tells you how to zero.
- **Clamps & keep-out zones:** toolpaths hop over them, and the simulation flags any hit.
- **Flip jobs:** adds alignment-pin holes and creates a "side 2" project with the part flipped.
- **Nesting:** packs copies of a part onto a sheet.
- **SVG / DXF import with a check-up:** detects units, closes small gaps and shows open lines. It can make cut-outs, pockets or raised shapes.
- **V-carve and inlay wizard:** a matched pocket and mirrored plug with a glue gap.
- **Feeds & speeds:** adjusted for your machine's stiffness. "Safe first cut" mode and **Rate this cut** learn from real results.
- **Rest machining and air-cut trimming:** uses the material left by earlier operations. Generation runs in parallel workers.
- **Run times use real acceleration** (GRBL $120–$122) and can be calibrated from an actual job.
- **G-code check before saving**, plus tool-change modes:
  - pause
  - touch-plate probe (G38.2 + G10 L20)
  - one file per tool

  A printable tool-change checklist is included.
- **Simulation report:** lists gouges, clamp hits and holder rubbing, with "Ask AI to fix". **Resume from here** writes a restart file.
- **Settings page** (gear icon), keyboard shortcuts (press <kbd>?</kbd>), and export/import of all projects.

## Toolpath strategies

| 2D | Drilling | 3D |
|---|---|---|
| Face, 2D Adaptive, V-Carve, 2D Pocket, 2D Contour (with tabs), Slot, Trace, Thread, Bore, Circular, Engrave, 2D Chamfer | Drill, peck, chip-break, dwell | Adaptive Clearing, Pocket Clearing, Steep and Shallow, Parallel, Contour (waterline), Scallop, Pencil, Horizontal, Flat, Ramp, Spiral, Radial, Morphed Spiral, Project |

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

## Credits

- **Demo part:** "Circle Diamond Square Test" by cyberreefguru ([Printables](https://www.printables.com/model/50282-circle-diamond-square-test)), licensed CC BY-NC-SA 4.0. See `assets/demo/CREDITS.md`.
- **Look and feel:** the colours are based on the "Graphite" and "Cupertino" theme tokens from [SolidCraft](https://github.com/tangency-labs/solidcraft) (MIT OR Apache-2.0). No SolidCraft icons, names or logos are used.
- **Fonts:** IBM Plex Sans / Mono (SIL Open Font License 1.1) via @fontsource.
