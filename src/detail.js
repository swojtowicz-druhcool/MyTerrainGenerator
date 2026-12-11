// =============================================================================
// [DETAIL NOISE] This whole file is new.
// -----------------------------------------------------------------------------
// The heightmap is a grid: between two texels it knows nothing. Fly close
// enough and every hill is made of big smooth flat-ish squares, and the
// normal map can't help, because it has the same resolution.
//
// Storing a bigger heightmap costs memory (4097^2 is already 67 MB). Instead
// we make the missing detail UP, on the GPU, with noise:
//
//     height(x, z) = heightmap, interpolated between texels   (the big shapes)
//                  + detail noise                             (the small bumps)
//
// Noise is a function: same input, same output, no storage. So the detail is
// "infinite" and costs only GPU time, and only where it is drawn.
//
// THREE PIECES, each in a different file:
//
//   1. THE NOISE (this file, GLSL shared by both shaders). Gradient noise, the
//      same idea as noise.js, but each call also returns its DERIVATIVE
//      (how steep it is in x and z), computed exactly with calculus rather than
//      by sampling neighbours. The derivative is what lighting needs.
//      Octaves get smaller by 2x each, like fBm: octave 0 has bumps 4 texels
//      across, octave 1 has 2-texel bumps, then 1, 1/2, 1/4...
//
//   2. GEOMETRY (cdlod.js + the vertex shader). A vertex 1 texel apart can't
//      show a bump 1/2 texel wide. So the quadtree gets extra levels BELOW the
//      heightmap's resolution ("detail levels"): 1/2, 1/4, 1/8 texel between
//      vertices. They exist only near the camera, like every CDLOD level, and
//      morph like every other level, so no popping and no cracks.
//      Each noise octave fades out where the finest level that can show it
//      morphs away (octave i needs vertices <= 1/4 of its width apart).
//
//   3. LIGHTING (the fragment shader). Per pixel, add the noise's derivative
//      to the slope. Here we keep going with smaller octaves the geometry
//      doesn't have, until an octave becomes smaller than a pixel (then it would
//      only flicker, so it fades out).
//
// Everything is measured in TEXELS of the heightmap, so the detail continues
// where the heightmap stops, whatever the grid or world size.
// Amplitude: "strength" x grid step metres for octave 0, half that for each
// next octave (half as wide, half as tall: the same steepness at every scale,
// which looks rocky).
// =============================================================================

// Octave 0 is this many texels across; each next octave is half as wide.
export const DETAIL_WAVELENGTH = 4;
// Uniform arrays need a fixed size: 4 detail levels + 1 = 5 geometry
// octaves, + 3 lighting-only octaves.
export const MAX_DETAIL_OCTAVES = 8;
// Lighting keeps this many more octaves than the geometry has.
export const EXTRA_NORMAL_OCTAVES = 3;

// The worst case of the detail height (metres), so bounding boxes can be
// grown by it. Gradient noise stays within about +-0.71; 1 is a safe bound.
export function detailBound(amplitude, octaves) {
  let sum = 0;
  for (let i = 0; i < octaves; i++) sum += 0.5 ** i;
  return amplitude * sum;
}

// GLSL pasted into BOTH shaders, so the vertex shader (shape) and the fragment
// shader (lighting) compute exactly the same noise.
export const DETAIL_GLSL = `
// A random unit vector for each integer lattice point: integer hash -> angle.
// (Same idea as the hash in noise.js; uint maths, so it's identical in every
// shader and on every GPU.)
vec2 latticeGradient(ivec2 p) {
  uvec2 q = uvec2(p + 65536);
  uint h = q.x * 0x8da6b343u ^ q.y * 0xd8163841u;
  h ^= h >> 15; h *= 0x2c1b3c6du; h ^= h >> 12; h *= 0x297a2d39u; h ^= h >> 15;
  float angle = float(h) * (6.2831853 / 4294967296.0);
  return vec2(cos(angle), sin(angle));
}

// 2D gradient noise WITH its derivative: returns (value, d/dx, d/dz).
// Value: blend the 4 corner "ramps" dot(gradient, offset) with the smooth
// curve u = 6f^5 - 15f^4 + 10f^3. Derivative: the same formula, differentiated
// by hand (product rule), so it is exact and costs no extra samples.
vec3 gradientNoise(vec2 p) {
  ivec2 i = ivec2(floor(p));
  vec2 f = p - floor(p);
  vec2 u  = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  vec2 ga = latticeGradient(i);
  vec2 gb = latticeGradient(i + ivec2(1, 0));
  vec2 gc = latticeGradient(i + ivec2(0, 1));
  vec2 gd = latticeGradient(i + ivec2(1, 1));
  float va = dot(ga, f);
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));

  float value = va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * (va - vb - vc + vd);
  vec2 deriv = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd)
             + du * (u.yx * (va - vb - vc + vd) + vec2(vb, vc) - va);
  return vec3(value, deriv);
}

// Octave i at texel position t: (height, d/dt.x, d/dt.y) in units of the
// octave-0 amplitude. Each octave is shifted so they don't line up.
vec3 detailOctave(vec2 t, int i) {
  float scale = exp2(float(i));                          // 1, 2, 4, 8...
  vec2 p = t * scale / ${DETAIL_WAVELENGTH.toFixed(1)} + float(i) * vec2(37.1, 17.7);
  vec3 n = gradientNoise(p);
  // height / scale (half as tall), derivative * scale / scale / wavelength
  return vec3(n.x / scale, n.yz / ${DETAIL_WAVELENGTH.toFixed(1)});
}
`;
