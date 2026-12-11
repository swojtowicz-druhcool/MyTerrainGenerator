// A heightfield is just a 2D grid of numbers: heights[z * size + x].
// It knows nothing about triangles or GPUs. Keeping "what the terrain is"
// separate from "how we draw it" is what lets us swap in a smarter
// renderer later (chunks, quadtree, geomipmapping...) without touching this.

import { createPerlin2D, fbm } from './noise.js';

export function generateHeightfield({ size, worldSize, seed, frequency, octaves, lacunarity, persistence, exponent }) {
  const noise = createPerlin2D(seed);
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
      const nx = (x / (size - 1)) * frequency * worldKm;
      const nz = (z / (size - 1)) * frequency * worldKm;

      heights[z * size + x] = fbm(noise, nx, nz, octaves, lacunarity, persistence); // ~ -1..1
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
