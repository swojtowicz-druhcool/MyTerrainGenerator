// =============================================================================
// [TEXTURE SPLATTING] This whole file is new.
// -----------------------------------------------------------------------------
// TEXTURE SPLATTING = painting the terrain with several tiling textures
// ("materials": sand, grass, rock, snow) and choosing, PER PIXEL, how much of
// each one to show. Those amounts are the "splat weights":
//
//     colour = w_sand * sand + w_grass * grass + w_rock * rock + w_snow * snow
//     (with w_sand + w_grass + w_rock + w_snow = 1)
//
// Games usually paint weights by hand into a "splat map" texture. Ours are
// computed in the fragment shader from height and slope (renderer.js), the
// same rules that picked the flat colours before, so the terrain is
// textured everywhere, at any world size, with no map to store.
//
// THE TEXTURES are made here, procedurally, once at startup (no image files to
// download or license). Each is a small square that TILES: its right edge
// continues into its left edge and its top into its bottom, so it can repeat
// across the ground without seams. Trick: noise whose lattice wraps around
// (lattice point i is the same as i + period), so the noise itself repeats.
//
// The 4 materials go into ONE "texture array" (TEXTURE_2D_ARRAY): 4 layers of
// the same size, picked by a layer number in the shader. One texture binding,
// one sampler, any number of materials.
//
// Each texel is RGBA: RGB = colour, A = a HEIGHT for the material's surface
// (pebble tops, grass tufts, ripple crests). The shader uses that height to
// make transitions look natural: where grass meets rock, the rock's high
// points poke through first instead of the two fading like a dissolve
// ("height blending").
// =============================================================================

export const MATERIAL_NAMES = ['sand', 'grass', 'rock', 'snow']; // = layer 0..3

// ---- Tileable noise ---------------------------------------------------------
function hash(x, y, seed) {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(seed, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

// Gradient noise on [0,1)^2 with `period` lattice cells per side. Lattice
// coordinates wrap (mod period), so the result tiles. Returns about -0.7..0.7.
// The random gradient of every lattice point is computed once and cached
// (a period x period table), which makes this several times faster.
const gradCache = new Map();
function gradients(period, seed) {
  const key = period * 100003 + seed;
  let g = gradCache.get(key);
  if (!g) {
    g = new Float32Array(period * period * 2);
    for (let j = 0; j < period; j++) {
      for (let i = 0; i < period; i++) {
        const a = hash(i, j, seed) * Math.PI * 2;
        g[(j * period + i) * 2] = Math.cos(a);
        g[(j * period + i) * 2 + 1] = Math.sin(a);
      }
    }
    gradCache.set(key, g);
  }
  return g;
}

function tileNoise(u, v, period, seed) {
  const g = gradients(period, seed);
  const x = u * period, y = v * period;
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const i0 = xi % period, i1 = (xi + 1) % period;     // wrap around: tiles
  const j0 = yi % period, j1 = (yi + 1) % period;
  const dot = (i, j, dx, dy) => { const k = (j * period + i) * 2; return g[k] * dx + g[k + 1] * dy; };
  const s = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const n00 = dot(i0, j0, fx, fy), n10 = dot(i1, j0, fx - 1, fy);
  const n01 = dot(i0, j1, fx, fy - 1), n11 = dot(i1, j1, fx - 1, fy - 1);
  const sx = s(fx), sy = s(fy);
  const a = n00 + (n10 - n00) * sx, b = n01 + (n11 - n01) * sx;
  return a + (b - a) * sy;
}

// fBm of tileable noise. Periods double per octave, so every octave tiles too.
// Returns roughly 0..1.
function tileFbm(u, v, basePeriod, octaves, seed, ridged = false) {
  let sum = 0, amp = 0.5, norm = 0;
  for (let o = 0; o < octaves; o++) {
    let n = tileNoise(u, v, basePeriod << o, seed + o * 101);
    if (ridged) n = 1 - Math.abs(n) * 1.6;   // sharp creases: cracks in rock
    else n = n * 0.7 + 0.5;
    sum += n * amp; norm += amp; amp *= 0.5;
  }
  return Math.min(Math.max(sum / norm, 0), 1);
}

const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const smooth = (e0, e1, x) => { const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1); return t * t * (3 - 2 * t); };

// ---- The materials ------------------------------------------------------------
// Each returns [r, g, b, height] (0..1) for texture coordinates (u, v).
// Average colours are close to the flat colours used before splatting.
const MATERIALS = {
  sand(u, v) {
    const warp = tileFbm(u, v, 4, 3, 11);
    const ripple = 0.5 + 0.5 * Math.sin((v * 10 + warp * 1.5) * Math.PI * 2); // 10 = whole number: tiles
    const grain = tileFbm(u, v, 64, 2, 12);
    const c = mix3([0.66, 0.59, 0.40], [0.84, 0.77, 0.58], ripple * 0.6 + grain * 0.4);
    return [...c, ripple * 0.7 + grain * 0.3];
  },
  grass(u, v) {
    const clumps = tileFbm(u, v, 6, 3, 21);
    const blades = tileFbm(u, v, 48, 3, 22);
    const dry = smooth(0.6, 0.8, tileFbm(u, v, 3, 2, 23));
    let c = mix3([0.13, 0.28, 0.08], [0.32, 0.52, 0.17], blades * 0.7 + clumps * 0.3);
    c = mix3(c, [0.45, 0.47, 0.22], dry * 0.5);            // patches of dry grass
    return [...c, blades * 0.6 + clumps * 0.4];
  },
  rock(u, v) {
    const ridges = tileFbm(u, v, 4, 5, 31, true);
    const tone = tileFbm(u, v, 8, 3, 32);
    const speck = tileFbm(u, v, 64, 1, 33);
    let c = mix3([0.26, 0.24, 0.22], [0.56, 0.52, 0.47], ridges * 0.75 + tone * 0.25);
    c = mix3(c, [0.50, 0.40, 0.32], smooth(0.55, 0.75, tone) * 0.4); // iron stains
    c = c.map((x) => x * (0.9 + speck * 0.2));
    return [...c, ridges];
  },
  snow(u, v) {
    const drift = tileFbm(u, v, 4, 4, 41);
    const sparkle = hash(Math.floor(u * 512), Math.floor(v * 512), 42) > 0.985 ? 0.05 : 0;
    const c = mix3([0.82, 0.86, 0.94], [0.98, 0.99, 1.0], drift).map((x) => Math.min(x + sparkle, 1));
    return [...c, drift];
  },
};

// Build all layers: one Uint8Array of size * size * 4 (RGBA) * layers.
export function buildMaterialTextures(size = 256) {
  const layers = MATERIAL_NAMES.length;
  const data = new Uint8Array(size * size * 4 * layers);
  MATERIAL_NAMES.forEach((name, layer) => {
    const fn = MATERIALS[name];
    let o = layer * size * size * 4;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const t = fn(x / size, y / size);
        for (let k = 0; k < 4; k++) data[o++] = Math.round(Math.min(Math.max(t[k], 0), 1) * 255);
      }
    }
  });
  return { size, layers, data };
}
