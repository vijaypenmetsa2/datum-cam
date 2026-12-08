// Leftover-material check: compares the simulated stock heights with the part heights.
// A cell more than TOL above the part is leftover material:
//  - WALL skin: material standing beside a wall at the wall's own height (roughing left a skin).
//    Its size is the sideways distance to the wall, i.e. how thick the skin is.
//  - FLOOR stock: anything else; its size is how far above the part it sits.
// Cells within ~1.5 grid cells of a wall at the wall's height are grid aliasing, not material.
export const LEFTOVER_TOL = 0.05;

const DIRS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];

// edge: grid size of the part height map (sideways mismatch up to ~1.5 of it at walls is aliasing)
export function leftoverReport({ h, partZ, nx, ny, res = 1, intended, tol = LEFTOVER_TOL, maxSkin = 2, edge = res, axialSlack = 0.5 }) {
  const n = nx * ny;
  const maxSteps = Math.max(2, Math.ceil(maxSkin / res));
  const walls = { maxMm: 0, cells: 0 }, floors = { maxMm: 0, cells: 0 }, mask = new Uint8Array(n), excess = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const z = partZ[k];
    if (!Number.isFinite(z)) continue;
    const hk = h[k], d = hk - z;
    if (!(d > tol)) continue;
    if (intended && intended(k)) continue;
    // nearest wall (along 8 rays) this material is standing against: a skin left by roughing
    const i = k % nx, j = (k - i) / nx;
    let dist = Infinity;
    for (const [di, dj, len] of DIRS) {
      for (let s = 1; s <= maxSteps && s * len * res < dist; s++) {
        const ii = i + di * s, jj = j + dj * s;
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) break;
        const pz = partZ[jj * nx + ii];
        // a higher part region whose top is level with this material (within the axial stock-to-leave)
        if (Number.isFinite(pz) && pz > z + tol && Math.abs(hk - pz) <= axialSlack) { dist = s * len * res; break; }
      }
    }
    if (dist < Infinity) {
      if (dist <= 1.5 * edge) continue; // edge aliasing of the grid, not real material
      walls.cells++; mask[k] = 1; excess[k] = dist;
      if (dist > walls.maxMm) walls.maxMm = dist;
    } else {
      floors.cells++; mask[k] = 1; excess[k] = d;
      if (d > floors.maxMm) floors.maxMm = d;
    }
  }
  return { walls, floors, total: walls.cells + floors.cells, res, mask, excess };
}
