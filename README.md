<h1 align="center">Datum CAM</h1>

<p align="center">
  <strong>AI-assisted CAM for 3-axis CNC machines.</strong><br>
  The AI plans the job. A deterministic toolpath engine computes every move and keeps each cut inside your machine's limits.
</p>

<p align="center">
  <a href="../../releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/vijaypenmetsa2/datum-cam?label=release"></a>
  <a href="../../actions/workflows/test.yml"><img alt="Tests" src="https://github.com/vijaypenmetsa2/datum-cam/actions/workflows/test.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue.svg"></a>
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078d4.svg">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-20%2B-339933.svg">
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="Datum CAM showing a 2D Adaptive toolpath on the demo part, with the operation browser on the left and tool, feeds and toolpath statistics on the right" width="900">
</p>

---

## Highlights

- **Describe your machine, get safe limits.** Type "PrintNC 330×330 mm, 150 mm Z, grblHAL" or drop in a photo or 3D model, and the AI sets up travel, controller and cutting limits.
- **AI toolpath planning.** The AI looks at renders and a feature analysis of your part, then proposes an ordered list of operations with tools, feeds and its reasoning.
- **A real engine underneath.** Every path is computed by a deterministic geometry engine and clamped to your machine's limits. Every clamp is reported.
- **Everything stays editable.** Operations have Tool, Geometry, Heights, Passes and Linking tabs, and edits regenerate the path live.
- **Simulate before you cut.** Material-removal simulation with gouge, clamp and holder-collision checks.
- **No API costs.** The AI runs through the Claude Code, Codex and Antigravity CLIs using the subscriptions you already have.

## Contents

- [Install](#install)
- [Build from source](#build-from-source)
- [Workflow](#workflow)
- [Features](#features)
- [Toolpath strategies](#toolpath-strategies)
- [How it works](#how-it-works)
- [Safety and limitations](#safety-and-limitations)
- [Development](#development)
- [Credits](#credits)
- [License](#license)

## Install

### Windows

Download **Datum-CAM-Setup-&lt;version&gt;.exe** from the [latest release](../../releases/latest) and run it. Setup installs Datum CAM for your Windows account, adds Start menu and desktop shortcuts, and opens the app.

- **Uninstall:** Settings → Apps → Installed apps → Datum CAM → Uninstall. Your saved projects and settings are kept.
- **Portable build:** a portable `.exe` is also attached to each release. To switch from it to the installed app, close Datum CAM and run Setup with the same Windows account; projects, tools and settings carry over.
- **SmartScreen:** the app is not code-signed, so Windows may warn you. Click *More info → Run anyway*.
- **Updates:** the app tells you when a new release is available and installs it with one click.

### AI providers

Install and sign in to at least one of these CLIs. Datum CAM uses your subscription login, never pay-per-token API billing.

| Provider | CLI | Signs in with |
|---|---|---|
| Claude | [Claude Code](https://claude.com/claude-code) (`claude -p`) | Claude Pro / Max subscription |
| ChatGPT | [Codex CLI](https://github.com/openai/codex) (`codex exec`) | ChatGPT Plus / Pro subscription |
| Gemini | [Antigravity CLI](https://antigravity.google/docs/cli/install) (`agy -p`) | Google AI subscription (Google account) |

The Gemini models are the ones Antigravity offers, for example Gemini 4 Hydrogen in Low, Medium, High and XHigh.

The server removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` and similar key variables from the CLIs' environment, so they can never fall back to API billing.

If a CLI is not installed, a small card appears under the Claude, ChatGPT and Gemini buttons. It shows the official one-line install command for each tool, with a **Copy** button. Run the command in PowerShell. The card notices when the install finishes and then offers **Sign in**. It closes when you click outside it, and it comes back when you click a provider button whose tool is not installed.

```powershell
# Claude Code
irm https://claude.ai/install.ps1 | iex

# Codex
powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"

# Antigravity CLI
irm https://antigravity.google/cli/install.ps1 | iex
```

## Build from source

Requires Node.js 20 or newer.

```bash
# one-time: sign in to the CLIs you want to use
claude          # log in with your Claude account, then exit
codex           # log in with your ChatGPT account, then exit
agy             # log in with your Google account, then exit

npm install     # also generates the demo part and demo machine in samples/
npm start       # http://localhost:5173
```

Desktop app:

```bash
npm run app     # run the desktop window without packaging
npm run dist    # build the Windows x64 installer and portable .exe into dist/
```

The server listens on `127.0.0.1` only and rejects requests from other websites, so no one else can use your AI login through it.

## Workflow

1. **Machine.** Ribbon → *Machine*. Describe your machine and click **Set up my machine**. The AI fills in the travel, the controller and safe cutting limits.
   - *From a picture:* drop or paste a picture of your machine (a rough CAD screenshot is fine) and enter the X/Y/Z travel and the gantry clearance. The AI builds a simple machine model that moves with the tool in the simulation and warns you if the part won't fit under the gantry.
   - *From a 3D model:* drop in STL, STEP, OBJ, GLB, 3MF or IGES. The AI reads the work envelope and table height from four rendered views and the measured flat surfaces.
2. **Cutting limits.** Set maximum feeds (XY and Z), rapid rate, spindle RPM range, depth and width of cut, full-width slotting depth and maximum tool diameter. **Every toolpath is clamped to these limits**, and each clamp is shown as a warning on the operation.
3. **Part.** Import a part (STL, STEP, OBJ, …) or click *Try the demo part*, then set the stock, material and work origin (G54). Feature recognition finds holes, flat levels, enclosed pockets and steep or freeform areas.
4. **AI toolpaths.** The AI receives the renders, feature analysis, tool library and machine limits, and returns an ordered operation list with tools, parameters, feeds and reasoning. You see live progress and can cancel at any time. Operations that fail are sent back to the AI to fix automatically.
5. **Customize.** Edit any operation and the path regenerates live, or ask the **AI Assistant**: "use a 3 mm ball for the dome", "add tabs to the cut-out".
6. **Simulate.** Material-removal simulation with a timeline. Gouges are highlighted in red, and the status bar checks cycle time and machine envelope.
7. **Post.** GRBL, grblHAL/FluidNC, LinuxCNC, Mach3/4, UCCNC, Fanuc, Haas or Marlin, in mm or inch.

**Projects** are tabs across the top, each with its own part, stock and toolpaths. The machine and tool library are shared. At the top right you can switch between Claude, ChatGPT and Gemini and pick a model. For Claude and ChatGPT you can also see how much of your 5-hour and weekly subscription limits you have used (Antigravity does not report usage).

## Features

### Setups and programs

- **Multiple setups per project**, each with its own stock, zero, clamps, operations and work offset (G54–G59). **Add flipped setup** turns the part over for side 2 and adds alignment pins.
- **Post all setups** as one file per setup, or as a single file that pauses between them.
- **Operation templates:** save a set of operations and reuse it on a new part. Templates can be exported and imported.
- **Pattern and mirror** any operation (grid, circle or mirror). Mirrored copies keep climb milling.
- **G-code / Pause** operations: M0, M1, a message or your own G-code between operations.
- **Tapping** with a tap tool library: `G84` where the controller supports it, a floating-holder block on grbl, grblHAL and Marlin.
- **Corner reliefs:** dogbone or T-bone cuts on 2D Contour and 2D Pocket, so square parts fit milled pockets.

### Shop floor

- **Real stock thickness:** type the measured thickness and every operation updates.
- **Zero-point wizard** that shows where to touch off and how to zero.
- **Clamps and keep-out zones:** toolpaths hop over them and the simulation flags any hit.
- **Tool holders:** stickout and holder size per tool, with a warning (and a one-click fix) when the holder would hit the part, stock or clamps.
- **Nesting** of part copies onto a sheet.
- **SVG / DXF import** that detects units, closes small gaps and shows open lines.
- **V-carve and inlay wizard:** a matched pocket and mirrored plug with a glue gap.
- **Feeds and speeds** adjusted for your machine's stiffness, with a "safe first cut" mode and **Rate this cut** feedback that tunes future suggestions.
- **Rest machining and air-cut trimming**, generated in parallel workers.
- **Realistic run times** using real acceleration (GRBL `$120–$122`), calibratable from an actual job.
- **G-code check before saving**, plus tool-change modes (pause, touch-plate probe with `G38.2` + `G10 L20`, one file per tool) and a printable tool-change checklist.

### Simulation and display

- **Stock comparison:** colours the stock by material left or over-cut, with an **Add finishing passes** button.
- **Simulation report** listing gouges, clamp hits and holder rubbing, with "Ask AI to fix" and **Resume from here** restart files.
- **CAD-style display:** smooth curved walls, sharp flat faces and crisp feature edges. STEP and IGES parts use their real CAD face edges.
- Light and dark themes, keyboard shortcuts (press <kbd>?</kbd>), and export/import of all projects.
- **Version number** shown at the bottom of Settings.

## Toolpath strategies

| 2D | Drilling | 3D |
|---|---|---|
| Face, 2D Adaptive, V-Carve, 2D Pocket, 2D Contour (with tabs), Slot, Trace, Thread, Bore, Circular, Engrave, 2D Chamfer | Drill, peck, chip-break, dwell | Adaptive Clearing, Pocket Clearing, Steep and Shallow, Parallel, Contour (waterline), Scallop, Pencil, Horizontal, Flat, Ramp, Spiral, Radial, Morphed Spiral, Project |

All strategies support climb or conventional milling, radial and axial stock to leave, ramp and helix entries, and keep-tool-down linking with minimal-lift retracts. A tool library and feeds-and-speeds calculator cover 16 materials.

## How it works

**The AI decides *what* to do; the engine decides *where the tool goes*.** Language models are not reliable at producing coordinates, so the AI only chooses strategies, tools and parameters. A deterministic geometry engine ([`public/js/cam/`](public/js/cam/)) computes the paths using:

- a heightmap of the part and a tool-compensated (cutter-location) surface
- exact Euclidean distance fields and marching-squares offsets
- constant-engagement wavefronts for adaptive clearing, and geodesic distance for constant 3D-stepover scallop

The engine runs in a Web Worker. Footprints are padded by the grid's positional uncertainty, and an independent test checks every strategy for gouges.

## Safety and limitations

> [!WARNING]
> Feeds and speeds are starting points. **Always simulate, and dry-run above the stock, before cutting.** You are responsible for what your machine does.

- **3-axis only.** No multi-axis or turning. Undercuts are invisible to a top-down heightmap.
- Accuracy depends on the grid resolution, shown per operation. It is set automatically or with *Grid resolution* on the Passes tab.
- AI machine analysis is an *estimate*. Always check travel against your controller settings (for example GRBL `$130–$132`).

## Development

```bash
npm test        # engine, post-processor, linking, gouge and updater tests
```

| Path | What |
|---|---|
| [`server/ai.js`](server/ai.js) | Bridge to the `claude` / `codex` / `agy` CLIs (subscription auth, images, JSON extraction) |
| [`public/js/cam/`](public/js/cam/) | Toolpath engine: `field.js` geometry kernel, `strategies.js`, `link.js`, `features.js`, `worker.js` |
| [`public/js/app.js`](public/js/app.js) | UI: browser tree, properties, dialogs, AI flows, simulation |
| [`public/js/post.js`](public/js/post.js) | G-code post processors |
| [`electron/`](electron/) | Desktop app shell |
| [`release-notes/`](release-notes/) | Notes for each release |

Bug reports and pull requests are welcome. Please run `npm test` before opening a pull request.

## Credits

- **Demo part:** "Circle Diamond Square Test" by cyberreefguru ([Printables](https://www.printables.com/model/50282-circle-diamond-square-test)), licensed CC BY-NC-SA 4.0. See [`assets/demo/CREDITS.md`](assets/demo/CREDITS.md).
- **Polygon clipping:** Clipper 6.4.2 by Angus Johnson, Boost Software License 1.0.
- **Look and feel:** colours based on the "Graphite" and "Cupertino" theme tokens from [SolidCraft](https://github.com/tangency-labs/solidcraft) (MIT OR Apache-2.0). No SolidCraft icons, names or logos are used.
- **Fonts:** IBM Plex Sans / Mono (SIL Open Font License 1.1) via @fontsource.

## License

Datum CAM is licensed under the [GNU General Public License v3.0](LICENSE). The demo part in `assets/demo/` keeps its own CC BY-NC-SA 4.0 license.
