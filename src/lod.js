// =============================================================================
// [GEOMIPMAPPING] This whole file is new.
// -----------------------------------------------------------------------------
// GeoMipMapping (Willem de Boer, 2000): like texture mipmaps, but for terrain
// geometry. Every chunk can be drawn at several levels of detail (LOD):
//
//   level 0: every vertex          (step 1)   64x64 quads  -> 8192 triangles
//   level 1: every 2nd vertex      (step 2)   32x32 quads  -> 2048 triangles
//   level 2: every 4th vertex      (step 4)   16x16 quads  ->  512 triangles
//   ...
//   level 6: only the 4 corners    (step 64)   1x1 quad    ->    2 triangles
//
// Each level is only an INDEX BUFFER. The chunk's vertex buffer (full detail)
// is never changed; a coarser level just skips vertices. Like the [CHUNKS]
// index buffer, they are the same for every chunk, so they're built once.
//
// Three problems to solve, three parts of this file:
//
//   1. Which level should each chunk use?          -> computeLevelErrors()
//      A chunk far away can be coarse without you    + selectLevels()
//      noticing. We measure "noticing" in PIXELS.
//
//   2. CRACKS. Where a level-0 chunk meets a level-1 chunk, the level-0 edge
//      has a vertex in the middle of the level-1 edge. If that vertex isn't
//      exactly on the coarse line, a gap opens and you see sky through it.
//
//          fine chunk edge:    *---*---*        * = vertex
//          coarse chunk edge:  *-------*        middle * is above or below
//                                               the coarse line -> crack
//
//      Fix ("stitching"): on an edge that touches a coarser neighbour, we
//      drop the in-between vertices and reuse their neighbour on the edge
//      instead. Each level gets 16 index-buffer variants, one for each
//      combination of the 4 sides that need stitching.   -> buildLodIndexBuffers()
//
//   3. To keep it to 16 variants, neighbouring chunks may differ by at most
//      one level. selectLevels() enforces that.
// =============================================================================

// Bit flags for "this side touches a coarser neighbour".
export const NORTH = 1; // z = 0 edge   (towards -z)
export const EAST = 2;  // x = C edge   (towards +x)
export const SOUTH = 4; // z = C edge   (towards +z)
export const WEST = 8;  // x = 0 edge   (towards -x)

// Build every level's index buffers, with all 16 stitching variants each.
// C = quads per chunk side (a power of two). Vertex (x, z) of a chunk has
// index z * (C + 1) + x, the same numbering as in mesh.js.
//
// Returns all triangles of all variants in one Uint16Array (and lines for
// wireframe in another), plus where each variant starts and how long it is.
// variants[level][mask] = { triOffset, triCount, lineOffset, lineCount }
export function buildLodIndexBuffers(C) {
  const n = C + 1;
  const levelCount = Math.log2(C) + 1;
  const tris = [];
  const lines = [];
  const variants = [];

  for (let level = 0; level < levelCount; level++) {
    const s = 1 << level;  // step between vertices used at this level
    const m = C / s;       // quads per side at this level
    variants[level] = [];

    for (let mask = 0; mask < 16; mask++) {
      // A 1x1-quad level can't have a coarser neighbour, so its 16 variants
      // are all the plain one.
      if (m < 2 && mask !== 0) { variants[level][mask] = variants[level][0]; continue; }

      // The stitching trick: on a stitched side, every OTHER vertex of this
      // level (the ones the coarser neighbour doesn't have) is replaced by
      // the vertex one step back along the same edge. The triangles that used
      // it now end on the neighbour's vertices, so both sides share exactly
      // the same edge: no crack. Some triangles collapse to zero area; we
      // leave those out.
      const vertex = (x, z) => {
        if (z === 0 && (mask & NORTH) && (x / s) % 2 === 1) x -= s;
        if (z === C && (mask & SOUTH) && (x / s) % 2 === 1) x -= s;
        if (x === 0 && (mask & WEST) && (z / s) % 2 === 1) z -= s;
        if (x === C && (mask & EAST) && (z / s) % 2 === 1) z -= s;
        return z * n + x;
      };
      const triStart = tris.length, lineStart = lines.length;
      const addTriangle = (a, b, c) => {
        // Collapsed triangles have zero area: skip them. Usually two corners
        // became the same vertex. At a corner where two stitched sides meet,
        // the 3 corners can also end up on one straight line, so we check
        // the actual area (2D cross product in x/z), not just the indices.
        const ax = a % n, az = (a - ax) / n, bx = b % n, bz = (b - bx) / n, cx = c % n, cz = (c - cx) / n;
        if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) === 0) return;
        tris.push(a, b, c);
        lines.push(a, b, b, c, c, a); // wireframe: the 3 edges
      };

      // Same quad -> 2 triangles pattern as mesh.js, just with step s.
      for (let qz = 0; qz < m; qz++) {
        for (let qx = 0; qx < m; qx++) {
          const x = qx * s, z = qz * s;
          const a = vertex(x, z), b = vertex(x + s, z);
          const c = vertex(x, z + s), d = vertex(x + s, z + s);
          const seCorner = qx === m - 1 && qz === m - 1 && (mask & EAST) && (mask & SOUTH);
          if (seCorner) {
            // Special case: our b-c diagonal runs from the east edge to the
            // south edge here. With both edges stitched, b and c both move,
            // and `a` would end up in the middle of the new b-c line: a
            // "T-junction" (a vertex in the middle of another triangle's
            // edge), which can show as a hairline crack. Splitting this one
            // quad along the other diagonal (a-d) avoids it.
            addTriangle(a, c, d);
            addTriangle(a, d, b);
          } else {
            addTriangle(a, c, b);
            addTriangle(b, c, d);
          }
        }
      }

      variants[level][mask] = {
        triOffset: triStart, triCount: tris.length - triStart,
        lineOffset: lineStart, lineCount: lines.length - lineStart,
      };
    }
  }

  return {
    levelCount,
    variants,
    triangleIndices: new Uint16Array(tris),
    lineIndices: new Uint16Array(lines),
  };
}

// For one chunk: how wrong is each level, in world units (metres)?
//
// For every vertex that level L skips, compare its real height with the height
// of the coarse level's triangle at that spot. The biggest difference is that
// level's "geometric error". It's computed once per chunk, when the terrain is
// built. Level 0 has error 0 (it IS the real surface).
//
// heightAt(lx, lz) = height of the chunk's local vertex (lx, lz).
export function computeLevelErrors(heightAt, C) {
  const levelCount = Math.log2(C) + 1;
  const errors = new Float32Array(levelCount);

  for (let level = 1; level < levelCount; level++) {
    const s = 1 << level;
    let maxError = 0;
    for (let lz = 0; lz <= C; lz++) {
      for (let lx = 0; lx <= C; lx++) {
        if (lx % s === 0 && lz % s === 0) continue; // this level keeps this vertex

        // Which coarse quad is it in, and where (u, v from 0 to 1)?
        const x0 = Math.min(Math.floor(lx / s) * s, C - s);
        const z0 = Math.min(Math.floor(lz / s) * s, C - s);
        const u = (lx - x0) / s, v = (lz - z0) / s;
        const ha = heightAt(x0, z0), hb = heightAt(x0 + s, z0);
        const hc = heightAt(x0, z0 + s), hd = heightAt(x0 + s, z0 + s);

        // Height of the coarse surface there. The quad is split along the
        // b-c diagonal (u + v = 1), same as the triangles we draw.
        const coarse = u + v <= 1
          ? ha + (hb - ha) * u + (hc - ha) * v                 // triangle a, c, b
          : hd + (hc - hd) * (1 - u) + (hb - hd) * (1 - v);    // triangle b, c, d

        const err = Math.abs(coarse - heightAt(lx, lz));
        if (err > maxError) maxError = err;
      }
    }
    // A coarser level should never claim to be MORE accurate than a finer one.
    errors[level] = Math.max(maxError, errors[level - 1]);
  }
  return errors;
}

// Pick a level for every chunk, then work out which sides need stitching.
//
//   chunks:          in row order, chunks[cz * perSide + cx], each with
//                    .min/.max (bounding box) and .errors (from above)
//   cameraPos:       where we're looking from
//   pixelsPerRadian: viewport height in pixels / (2 * tan(fov / 2)). An object
//                    of height h at distance d covers about h * this / d pixels.
//   maxPixelError:   how many pixels of wrongness we'll accept
//   stitch:          false = skip crack fixing (to SEE the cracks)
//
// Sets chunk.level and chunk.stitchMask on every chunk.
//   heightScale:     [GPU HEIGHTMAP] chunk.errors are in 0..1 height units
//                    now, so they're multiplied by this (metres) here.
export function selectLevels(chunks, perSide, cameraPos, pixelsPerRadian, maxPixelError, stitch, heightScale) {
  // --- 1. Coarsest level whose error, projected to the screen, is small enough.
  for (const chunk of chunks) {
    const d = Math.max(distanceToBox(cameraPos, chunk.min, chunk.max), 1e-3);
    let level = 0;
    for (let L = chunk.errors.length - 1; L > 0; L--) {
      const pixelError = chunk.errors[L] * heightScale * pixelsPerRadian / d; // [GPU HEIGHTMAP] * heightScale
      if (pixelError <= maxPixelError) { level = L; break; }
    }
    chunk.level = level;
  }

  // --- 2. Neighbours may differ by at most 1 level. Where they differ more,
  // refine the coarser one (never make anything coarser: that would break
  // the pixel-error promise). Repeat until nothing changes.
  const at = (cx, cz) => (cx >= 0 && cz >= 0 && cx < perSide && cz < perSide) ? chunks[cz * perSide + cx] : null;
  let changed = true;
  while (changed) {
    changed = false;
    for (let cz = 0; cz < perSide; cz++) {
      for (let cx = 0; cx < perSide; cx++) {
        const c = at(cx, cz);
        for (const nb of [at(cx, cz - 1), at(cx + 1, cz), at(cx, cz + 1), at(cx - 1, cz)]) {
          if (nb && c.level > nb.level + 1) { c.level = nb.level + 1; changed = true; }
        }
      }
    }
  }

  // --- 3. Stitch every side whose neighbour is coarser.
  for (let cz = 0; cz < perSide; cz++) {
    for (let cx = 0; cx < perSide; cx++) {
      const c = at(cx, cz);
      let mask = 0;
      if (stitch) {
        const coarser = (nb) => nb && nb.level > c.level;
        if (coarser(at(cx, cz - 1))) mask |= NORTH;
        if (coarser(at(cx + 1, cz))) mask |= EAST;
        if (coarser(at(cx, cz + 1))) mask |= SOUTH;
        if (coarser(at(cx - 1, cz))) mask |= WEST;
      }
      c.stitchMask = mask;
    }
  }
}

// Shortest distance from point p to an axis-aligned box (0 if inside).
function distanceToBox(p, min, max) {
  const dx = Math.max(min[0] - p[0], 0, p[0] - max[0]);
  const dy = Math.max(min[1] - p[1], 0, p[1] - max[1]);
  const dz = Math.max(min[2] - p[2], 0, p[2] - max[2]);
  return Math.hypot(dx, dy, dz);
}
