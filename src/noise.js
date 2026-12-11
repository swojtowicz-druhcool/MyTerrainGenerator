// 2D Perlin ("gradient") noise and fractal Brownian motion (fBm).
//
// Perlin noise gives smooth, random-looking hills of ONE size.
// fBm stacks several layers ("octaves") of it: each layer has higher frequency
// (smaller features) and lower amplitude (less height) than the previous one.
// Big hills + medium bumps + small rocks = something that looks like terrain.

// Small deterministic random number generator, so the same seed always
// produces the same terrain. (Math.random() can't be seeded.)
function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createPerlin2D(seed) {
  const rand = mulberry32(seed);

  // A shuffled table of 0..255, doubled so we can index perm[i + 1] without wrapping.
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  const perm = new Uint8Array(512);
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];

  // 8 gradient directions to pick from at each lattice point.
  const GX = [1, -1, 1, -1, 1, -1, 0, 0];
  const GY = [1, 1, -1, -1, 0, 0, 1, -1];

  // Smooth curve 6t^5 - 15t^4 + 10t^3: makes the blend between
  // lattice points continuous in its 1st and 2nd derivatives (no creases).
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a, b, t) => a + (b - a) * t;

  function grad(hash, x, y) {
    const h = hash & 7;
    return GX[h] * x + GY[h] * y;
  }

  // Returns roughly -1..1
  return function noise(x, y) {
    // Which lattice cell are we in?
    const xi = Math.floor(x), yi = Math.floor(y);
    // Where in the cell (0..1)?
    const xf = x - xi, yf = y - yi;
    const X = xi & 255, Y = yi & 255;

    // Hash the 4 corners to pick their gradients.
    const aa = perm[perm[X] + Y];
    const ab = perm[perm[X] + Y + 1];
    const ba = perm[perm[X + 1] + Y];
    const bb = perm[perm[X + 1] + Y + 1];

    // Dot each corner's gradient with the vector from that corner to our point.
    const n00 = grad(aa, xf, yf);
    const n10 = grad(ba, xf - 1, yf);
    const n01 = grad(ab, xf, yf - 1);
    const n11 = grad(bb, xf - 1, yf - 1);

    // Blend the four results.
    const u = fade(xf), v = fade(yf);
    return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v);
  };
}

// Fractal Brownian motion: sum of octaves of noise.
//   lacunarity  = how much the frequency grows per octave (usually 2)
//   persistence = how much the amplitude shrinks per octave (usually 0.5)
// Returns roughly -1..1
export function fbm(noise, x, y, octaves, lacunarity, persistence) {
  let sum = 0, amplitude = 1, frequency = 1, norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amplitude * noise(x * frequency, y * frequency);
    norm += amplitude;
    amplitude *= persistence;
    frequency *= lacunarity;
  }
  return sum / norm;
}
