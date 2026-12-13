// A heightfield is just a 2D grid of numbers: heights[z * size + x].
// It knows nothing about triangles or GPUs. Keeping "what the terrain is"
// separate from "how we draw it" is what lets us swap in a smarter
// renderer later (chunks, quadtree, geomipmapping...) without touching this.
//
// =============================================================================
// [LANDFORMS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the terrain was plain fBm: every hill a similar rounded blob, and
//   the valleys just the gaps between them. Real mountains don't look like
//   that: they have sharp RIDGES (where two slopes eroded back to back meet),
//   V-shaped valleys between them, flat plains next to them, and none of it
//   lines up on a grid.
// NOW: a second terrain type, "Ridged mountains" (the old one is still
//   there as "Rolling hills (fBm)"), built from three ideas:
//
//   1. RIDGED MULTIFRACTAL noise (Musgrave). Take noise n (-1..1) and use
//      1 - |n|: where n crosses zero, |n| has a sharp V, so 1 - |n| has a
//      sharp crest. Squared, the crests get sharper and the valleys
//      wider. Each octave is also multiplied by the previous octave's value
//      ("weight"): small detail grows on the ridges, and the valleys stay
//      smooth, like real valleys filled with sediment.
//
//   2. DOMAIN WARPING. Instead of noise(p), look up noise(p + warp(p)),
//      where warp is more (low-frequency) noise. The lookup position is
//      pushed around, which bends the straight-ish ridges into curving,
//      branching ones. Cheap and very effective.
//
//   3. A MOUNTAIN MASK. Real land is not mountains everywhere. A very
//      low-frequency noise decides where the mountains are ("Mountains"
//      slider = how much of the map); elsewhere the land is low, gentle
//      fBm (plains and hills), and the two blend.
// =============================================================================

import { createPerlin2D, fbm } from './noise.js';

// [LANDFORMS] Ridged multifractal (Musgrave): sharp crests, smooth valleys.
// Returns roughly 0..1.
// Each octave is ROTATED (by ~37 degrees more each time) and shifted.
// Perlin noise is built on a square grid, and its zero lines like to run
// along the grid lines; ridged noise turns zero lines into crests, so
// without the rotation you get dead-straight ridges running exactly
// north-south or east-west across the whole map.
const ROT_C = Math.cos(0.65), ROT_S = Math.sin(0.65);
export function ridged(noise, x, y, octaves, lacunarity, persistence) {
  let sum = 0, amplitude = 1, frequency = 1, norm = 0, weight = 1;
  for (let o = 0; o < octaves; o++) {
    const rx = x * ROT_C - y * ROT_S + 17.3 * o, ry = x * ROT_S + y * ROT_C + 9.1 * o;
    x = rx; y = ry;
    let signal = 1 - Math.abs(noise(x * frequency, y * frequency)); // a crest where noise = 0
    signal *= signal;                                              // sharper crest
    signal *= weight;                    // detail only where the previous octave was high
    weight = Math.min(Math.max(signal * 2, 0), 1);
    sum += signal * amplitude;
    norm += amplitude;
    amplitude *= persistence;
    frequency *= lacunarity;
  }
  return sum / norm;
}

const smoothstep = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };

export function generateHeightfield({ size, worldSize, seed, frequency, octaves, lacunarity, persistence, exponent,
                                      terrainType = 'fbm', mountains = 0.5, warp = 0.6 }) { // [LANDFORMS]
  const noise = createPerlin2D(seed);
  // [LANDFORMS] Separate noises for the warp and the mountain mask, so they
  // don't line up with the terrain itself.
  const warpNoiseX = createPerlin2D(seed + 101), warpNoiseZ = createPerlin2D(seed + 202);
  const maskNoise = createPerlin2D(seed + 303);
  const heights = new Float32Array(size * size);

  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      // Map the grid cell to noise space. Dividing by (size - 1) means the
      // terrain has the same shape whatever the resolution: a bigger grid
      // just samples the same hills more finely.
      // [WORLD SIZE] BEFORE: `frequency` was "noise cells across the whole
      //   terrain", so a bigger world would only stretch the same hills.
      // NOW: `frequency` is "noise cells per km", so a 16 km world has 16x
      //   as many hills across it, like real land.
      const worldKm = worldSize / 1000;
      let nx = (x / (size - 1)) * frequency * worldKm;
      let nz = (z / (size - 1)) * frequency * worldKm;

      if (terrainType === 'fbm') {
        heights[z * size + x] = fbm(noise, nx, nz, octaves, lacunarity, persistence); // ~ -1..1
        continue;
      }

      // ======================================================================
      // [LANDFORMS] Ridged mountains.
      // ======================================================================
      // 1. Domain warp: push the lookup position by up to ~`warp`/2 noise
      //    cells, with smooth noise twice as big as the terrain's features.
      //    (Too strong and it shears the small octaves into combed streaks.)
      if (warp > 0) {
        nx += warp * 0.5 * fbm(warpNoiseX, nx * 0.5, nz * 0.5, 2, 2, 0.5);
        nz += warp * 0.5 * fbm(warpNoiseZ, nx * 0.5, nz * 0.5, 2, 2, 0.5);
      }
      // 2. Where are the mountains? Noise 2x bigger than the ridges, with a
      //    WIDE transition (a narrow one makes a long, straight escarpment).
      //    "mountains" 0..1 shifts it: more or less of the map.
      const m = fbm(maskNoise, nx * 0.5, nz * 0.5, 3, 2, 0.5);           // ~ -0.6..0.6
      const mask = smoothstep(-0.35, 0.45, m + (mountains - 0.5) * 0.8);
      // 3. Lowlands: gentle, low hills. Mountains: ridges whose height also
      //    varies over the range (the "massif" noise), so not every peak
      //    reaches the same height (that reads as a plateau).
      const low = 0.1 * (fbm(noise, nx * 0.7, nz * 0.7, Math.min(octaves, 5), lacunarity, persistence) + 0.6);
      const massif = 0.55 + 0.45 * smoothstep(-0.4, 0.4, fbm(maskNoise, nx * 1.3 + 31.7, nz * 1.3, 2, 2, 0.5));
      const high = ridged(noise, nx, nz, octaves, lacunarity, persistence) * massif;
      heights[z * size + x] = low + high * mask;
    }
  }

  // fBm rarely reaches its theoretical -1..1, so stretch whatever range we
  // got to exactly 0..1. Now the lowest point is 0 and the highest is 1.
  let min = Infinity, max = -Infinity;
  for (const h of heights) { if (h < min) min = h; if (h > max) max = h; }
  for (let i = 0; i < heights.length; i++) {
    const h = (heights[i] - min) / (max - min || 1);
    // Raising to a power flattens the low ground into valleys and keeps
    // the peaks sharp. Exponent 1 = no change.
    heights[i] = Math.pow(h, exponent); // 0..1, the mesh builder scales it
  }

  return { size, heights };
}
