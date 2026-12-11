// =============================================================================
// [NORMAL MAP] This whole file is new.
// -----------------------------------------------------------------------------
// The problem: lighting needs a NORMAL (which way the surface faces). Until
// now the vertex shader computed one per vertex and the GPU blended them
// across each triangle. But LOD makes distant triangles huge: a level-5 CDLOD
// node has a vertex only every 32 texels, so all the ridges and gullies in
// between get no shading at all. Distant mountains look smooth and blurry.
//
// The fix: compute the surface direction for EVERY heightmap texel once, store
// it in a texture, and let the FRAGMENT shader (once per pixel) look it up.
// Geometry can then be coarse while lighting stays fully detailed:
//
//     vertex normals:  * - - - - - - - *      shading only knows the 2 ends
//     normal map:      * ^ ^ / \ ^ ^ / *      shading knows every texel
//
// One twist: we store the SLOPE, not the normal itself.
//   slope = (how much height changes per texel in x, ... in z), in 0..1 height
//   units. The shader turns it into a normal with the CURRENT height scale:
//       normal = normalize(-slope.x * heightScale, cellSize, -slope.y * heightScale)
//   (the same formula the vertex shader uses, rearranged). A finished normal
//   would change whenever the Height slider moves, forcing a rebuild.
//
// And the MIPMAPS: far away, one screen pixel covers many texels. Sampling
// just one of them makes the lighting shimmer as you move. A mipmap is a
// chain of pre-shrunk copies (each half the size, every texel the average of
// 4 below it), and the GPU picks the copy that matches the pixel's size.
// Usually gl.generateMipmap() makes them, but it can't for this texture
// format on every GPU, so we build them here, which also shows how simple
// they are. (Averaging slopes is exactly right: the average slope of an area
// is the slope of its averaged surface.)
// =============================================================================

// Returns the mip chain: [{ size, data }], level 0 first. data holds 2 floats
// per texel (slope x, slope z), row by row, like the heightfield.
export function buildSlopeMap(heightfield) {
  const { size, heights } = heightfield;
  const levels = [];

  // Level 0: central differences, the same as the vertex shader's normals.
  // (hR - hL) / 2 is "height change per texel" across this texel; at the map
  // edges we clamp to the border texel, also like the shader.
  const base = new Float32Array(size * size * 2);
  for (let z = 0; z < size; z++) {
    const zD = Math.max(z - 1, 0), zU = Math.min(z + 1, size - 1);
    for (let x = 0; x < size; x++) {
      const xL = Math.max(x - 1, 0), xR = Math.min(x + 1, size - 1);
      const i = (z * size + x) * 2;
      base[i + 0] = (heights[z * size + xR] - heights[z * size + xL]) * 0.5;
      base[i + 1] = (heights[zU * size + x] - heights[zD * size + x]) * 0.5;
    }
  }
  levels.push({ size, data: base });

  // Mip levels: each texel = the average of the 2x2 texels below it.
  // Sizes follow WebGL's rule, floor(size / 2) each step, down to 1x1.
  let prev = levels[0];
  while (prev.size > 1) {
    const s = Math.floor(prev.size / 2);
    const data = new Float32Array(s * s * 2);
    const ps = prev.size, pd = prev.data;
    for (let z = 0; z < s; z++) {
      for (let x = 0; x < s; x++) {
        const a = ((2 * z) * ps + 2 * x) * 2;   // top-left of the 2x2 block
        const b = a + 2;                         // top-right
        const c = a + ps * 2;                    // bottom-left
        const d = c + 2;                         // bottom-right
        const o = (z * s + x) * 2;
        data[o + 0] = (pd[a] + pd[b] + pd[c] + pd[d]) * 0.25;
        data[o + 1] = (pd[a + 1] + pd[b + 1] + pd[c + 1] + pd[d + 1]) * 0.25;
      }
    }
    prev = { size: s, data };
    levels.push(prev);
  }
  return levels;
}
