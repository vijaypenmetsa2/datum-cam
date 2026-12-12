# Datum CAM: handoff for the next coding session

Read this whole file first. It covers what the project is, how the owner wants you to work, where things stand, and what's next.
**This repo is public.** Keep this file free of secrets, real emails, local paths, IPs and personal info.

---

## 1. What the project is
- **Datum CAM** is an AI-assisted 3-axis CAM desktop app for CNC routers and mills. It was earlier called "AI CAM", then "Vanguard AI".
- It is an Electron app with an Express server (`server/`) and a Three.js front end (`public/js/`). Toolpath generation runs in a worker (`public/js/cam/`).
- The AI features call the Claude Code CLI and the Codex CLI with the user's subscription logins. They never use paid API keys.
- **Repo:** `github.com/vijaypenmetsa2/datum-cam` (public, so the in-app updater can read releases without a login).
- **Latest release:** v2.2.0. See §6 for its status.

### Key files
| Area | Files |
|---|---|
| Desktop shell | `electron/main.js`. It passes `mode` (installed / portable / dev) to the server. The packaged app prefers port 47831. |
| Server | `server/index.js`, `server/ai.js`, `server/ncsender.js`, `server/update.js` (updater) |
| UI / logic | `public/js/app.js`, `viewer.js`, `sim.js`, `ops.js`, `post.js`, `order.js`, `tools.js`, `templates.js`, `machinemodel.js`, `updater.js`, `ncsender.js`, `loaders.js` |
| Display (new in v2.2) | `public/js/display/cadmesh.js`, `edges.js`, `simedges.js` |
| Build / release | `package.json` (electron-builder config), `.github/workflows/release.yml`, `release-notes/vX.Y.Z.md` |
| Tests | `test/*.test.mjs`. `npm test` runs all 21. |

## 2. How the owner wants you to work (important)
- **They are not a programmer.**
  - Keep replies to a few short bullets in plain English, with no jargon and no long reports.
  - Never ask them to run terminal or npm commands. Do it all yourself.
- **Workflow:**
  - You (Opus) are the manager: plan, review and check.
  - Sonnet subagents do the actual implementation. Run several in parallel on separate files.
  - Haiku subagents get easy tasks only.
  - Get a plan approved before big work, then check the results yourself with tests and before/after screenshots before you release.
- **Quality bar:** results should look and work like Fusion 360 or Mastercam:
  - a smooth, realistic sim with crisp walls, edges and corners
  - exact circles
  - efficient toolpaths
  - roughing first, then finishing
  - The owner judges by screenshots. They hated the old washed-out "blob" look and the old blotchy outline lines.
- **Git rules (public repo):**
  - Commit as `Vijay <vijay@example.invalid>`: `git -c user.name=Vijay -c user.email=vijay@example.invalid commit ...`
  - **Never credit Claude or AI** in commits, release notes or the README. Leave out co-author lines.
  - No secrets, real emails, local `C:\Users\...` paths, IPs or personal info.
  - Scan the diff before pushing.
- **Every finished batch of work ships as a GitHub release** (see §4).
- **The owner's laptop is unreliable.** Releases are built on GitHub's own computers, so you don't need their PC.
- Mac and Linux support is **shelved**. It was discussed and then put on hold.

## 3. Cloud sessions: known limits
- The cloud container is Linux. It can't build or run the Windows .exe. The GitHub workflow does that instead.
- Pushing commits to `main` works. **Pushing tags and creating tags or releases through the GitHub API were refused (403)** from the cloud session. The owner creates the release on the website instead (see §4).
- The `claude/...` work branch can be pushed. Merge to `main` with `git push origin HEAD:main` once the owner approves a release.
- Screenshots: Chromium and Playwright are preinstalled. WebGL works with launch args `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`.
  - The app has no window hooks. Capture scripts use Playwright `page.route` on `/js/app.js` to append `window.__viewer = viewer; window.__state = state;` to the served file.
  - To make toolpaths without AI, click the "Adaptive" and "Contour" ribbon buttons, then run the sim with `#tlPlay`.

## 4. Release steps
1. `npm test` passes, and the diff is scanned for private info.
2. Bump the version with `npm version X.Y.Z --no-git-tag-version`. Bump the minor number for features and the patch number for fixes.
3. Write `release-notes/vX.Y.Z.md`. Keep it short and plain: what's new, what's fixed, how to download, and "always simulate and dry-run". The workflow fails early if this file is missing.
4. Commit and push to `main`.
5. Optional dry run: `gh api -X POST repos/vijaypenmetsa2/datum-cam/actions/workflows/release.yml/dispatches -f ref=main` builds and tests without publishing.
6. Create the tag and release:
   - From a PC that can push tags: `git tag vX.Y.Z && git push origin vX.Y.Z`.
   - From the cloud session, the owner does it on github.com:
     1. Open Releases → New release.
     2. Type tag `vX.Y.Z` → "Create new tag on publish", with target `main`.
     3. Set the title to `Datum CAM X.Y.Z` and leave the description empty.
     4. **Tick "Set as a pre-release"**, then click Publish.
   - The pre-release step matters: the updater ignores pre-releases, so nobody sees a release that has no files yet.
7. The workflow (`.github/workflows/release.yml`, on `windows-latest`) then does the rest:
   - runs `npm test` and `npm run dist`
   - launch-tests the unpacked app (process running plus HTTP 200 on the app's local server)
   - tests the silent install, launches the installed app, and checks that uninstall removes it
   - launch-tests the portable exe
   - attaches `Datum-CAM-Setup-X.Y.Z.exe` and `Datum-CAM-X.Y.Z-portable.exe`, sets the notes, and marks the release **latest**
   - Keep the exact asset names: the updater matches `Datum-CAM-Setup-*.exe` and `Datum-CAM-*-portable.exe`.
8. Check with `gh api repos/vijaypenmetsa2/datum-cam/releases/latest` that both files are attached and the tag is correct.

## 5. Version history (short)
| Version | What changed |
|---|---|
| v1.0–1.3 | First app, Electron portable exe, projects as tabs, settings page, ncSender groundwork |
| v1.4 | ncSender integration |
| v1.5 | Exact 2.5D paths, G2/G3 arc output |
| v1.6 | Faster toolpaths, spring passes |
| v1.7 | Solid stock, Mastercam-style roughing, smart operation order |
| v1.8 | CAD-style sim shading, simple machine from a picture, built-in updater |
| v1.9 | Sharp finished corners, leftover check, smooth round walls, Z plate, part placement |
| v2.0 | Setups/work offsets, templates, pattern/mirror, G-code pause op, tapping, tool holders and stickout check, stock Compare colours, dogbone/T-bone |
| v2.1 | Real Windows installer, plus updates for installed copies |
| **v2.2** | **Fusion-style CAD display** (details below) and GitHub-built releases |

## 6. Where things stand right now (v2.2.0)
**What's done:** the owner approved the new look from the before/after screenshots.
- **Part display:**
  - `cadmesh.js` welds the mesh, splits it into faces, and gives smooth normals inside faces and sharp creases between them. For STEP/IGES, faces come from the real B-rep face ids (`faceId` attribute kept through `loaders.js`).
  - `edges.js` draws crisp, constant-width fat-line edges where faces meet, plus GPU silhouette lines on curved sides. Hidden lines are hidden.
  - `viewer.js`:
    - The old screen-space outline pass and FXAA are removed.
    - It uses Neutral tone mapping and a satin light-grey material.
    - Lights are retuned for clear face contrast.
    - The light-theme background is a Fusion-like grey gradient.
    - The stock box and envelope are outline-only, because their fills used to tint the part.
- **Sim display:**
  - Light satin stock colour.
  - `simedges.js` extracts clean rim lines from the heightfield. These are top rims only; noisy, terraced and short chains are dropped; the outline is drawn only where material remains.
- **Bug fixed:** the red X-axis arrow at the work origin was hidden under the stock outline.
- **Release workflow:** added and dry-run tested. Every step passed, including the installer and the portable launch tests.

**In progress when this session stopped. Check this first:**
- The owner published v2.2.0 on GitHub as a pre-release. Two workflow runs started, one for the release and one for the tag, and they were still building.
- Check that both runs succeeded. The release should be marked latest with both .exe files attached: `gh api repos/vijaypenmetsa2/datum-cam/releases/latest --jq '.tag_name, [.assets[].name]'`
- If a run failed, read its log (`gh api repos/vijaypenmetsa2/datum-cam/actions/runs?per_page=5`), fix, and re-run. Re-runs upload with `--clobber`.

## 7. Known limits and open items
- **Sim display:**
  - The tall round boss wall in the sim shows faint vertical streaks. This is a heightfield limit.
  - Some rim lines are left out where the heightfield rim is ragged; that is deliberate, because no line is better than a noisy one.
  - A possible upgrade is to smooth rim heights before judging them, or fit circles for round bosses.
- **Display options:**
  - There is no Visual Style menu yet (Shaded / Shaded with edges / Wireframe) and no ViewCube. Both were offered and not yet picked.
  - There is also no UI toggle for effects (localStorage `datum.effects`).
- **v2.1 updater checks still not done on a real PC:**
  - an installed copy updating itself (test hooks `DATUM_UPDATE_API=<url>` and `DATUM_UPDATE_ALLOW_HTTP_LOCAL=1`)
  - a portable copy moving to installed with "Install as an app", keeping its data (saved data lives in the browser storage of the local server page, so it depends on getting the same port)
  - running the portable and installed copies at the same time
  - The GitHub workflow now covers install, launch and uninstall.
- **Other open items:**
  - Mirrored bore and thread copies cut conventional instead of climb.
  - Simulating setup 2 starts from fresh stock.
  - The worker's stickout check ignores uncut stock when there's no remaining-stock map. The sim check covers that case.
  - ncSender has only been tested against `scripts/fake-ncsender.mjs`.
  - Thin-wall ordering and step-up passes have only synthetic tests.
- **Sim internals (keep these):**
  - The gouge check uses part heights eroded by 0.4 mm (`sim.partZ`). The leftover check uses the raw ones (`sim.partRaw`).
  - Keep the wall rim and foot vertices on the wall normal.
- **Machine-model convention:** the tool tip at Z-down = bed top, Z-up = bed + Z travel, beam bottom = bed + clearance.
- **Fusion features not picked yet** (offer these when the owner asks what's next):
  - Visual Style menu, ViewCube
  - stock shapes
  - G41/G42 cutter comp
  - custom post + setup sheets
  - vises
  - probing
  - trimming
  - tool library import
  - blend/geodesic finishing
  - corner rest
  - 4th axis
  - 5-axis

## 8. How to check display and toolpath changes
Compare before and after:
- screenshots of the demo part (part view and sim), from an iso angle, a low angle and a close-up;
- the final stock heightfield, which should be unchanged;
- the demo job time.

Show the owner a single before/after sheet image.
