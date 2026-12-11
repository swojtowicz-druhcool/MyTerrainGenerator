// Turn a heightfield into triangles.
//
import { buildLodIndexBuffers, computeLevelErrors } from './lod.js'; // [GEOMIPMAPPING]
import { buildQuadtree, buildPatchIndices } from './cdlod.js';        // [CDLOD]

// Every grid point becomes one vertex. Every grid square ("quad") between
// four neighbouring vertices becomes two triangles:
//
//     a ----- b        a = (x,   z)      triangle 1: a, c, b
//     |     / |        b = (x+1, z)      triangle 2: b, c, d
//     |   /   |        c = (x,   z+1)
//     | /     |        d = (x+1, z+1)
//     c ----- d
//
// The order of the three corners matters: seen from above, both triangles go
// counter-clockwise, which WebGL treats as the "front" face. With back-face
// culling on, the GPU skips triangles seen from underneath.
//
// We use an INDEX buffer: vertices are stored once, and triangles refer to
// them by number. Each interior vertex is shared by 6 triangles, so this
// saves a lot of memory compared to repeating the vertex 6 times.

// =============================================================================
// [CHUNKS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE (brute force): buildTerrainMesh() made ONE mesh. One vertex buffer
//   with all size*size vertices and one huge Uint32 index buffer, drawn with a
//   single draw call.
//
// NOW (chunks): buildChunkedTerrain() cuts the grid into square tiles of
//   chunkQuads x chunkQuads quads. Each chunk gets:
//     - its OWN vertex array: (chunkQuads+1)^2 vertices. Neighbouring chunks
//       both store their shared border row, so a few % of vertices repeat.
//     - a bounding box (min/max x, y, z), used by frustum culling.
//   All chunks have the same grid layout, so ONE small index buffer (built
//   with LOCAL vertex numbers 0..(n*n-1)) works for every chunk. A 129x129
//   chunk has 16,641 vertices, under 65,536, so those indices fit in Uint16:
//   half the memory of Uint32, and stored once instead of for the whole terrain.
//
//   That shared, per-chunk index buffer is exactly what GeoMipMapping
//   builds on next: it adds a few more of them, one per level of detail.
// =============================================================================
// [GEOMIPMAPPING] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: one shared index buffer (full detail) for all chunks.
// NOW: the shared index buffers come from lod.js: every detail level x 16
//   crack-stitching variants, all in one array. Each chunk also gets
//   `errors`: how far off (in metres) each level is for THIS chunk. A flat
//   chunk can go coarse early; a rugged one has to stay detailed.
//   The vertex data is unchanged: coarse levels just skip vertices.
// =============================================================================

// =============================================================================
// [GPU HEIGHTMAP] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: for every chunk we built a Float32Array of vertices on the CPU:
//   position (x, y, z) + normal (nx, ny, nz) = 24 bytes per vertex, plus
//   duplicated border rows. At 4097x4097 that was ~400 MB, and building it
//   was most of the "mesh" time.
// NOW: no vertex data here at all. The heights go to the GPU as a texture
//   (renderer.js), and the vertex shader turns grid coordinates into
//   positions and normals. What's left for the CPU, per chunk:
//     - which part of the heightmap it covers (cx, cz)
//     - its bounding box, for culling           [FRUSTUM CULLING]
//     - its error per detail level              [GEOMIPMAPPING]
//   Heights are kept in the 0..1 range here (minH, maxH, errors) and only
//   multiplied by the height scale when used, so the Height slider no longer
//   needs a rebuild.
// =============================================================================

export function buildChunkedTerrain(heightfield, worldSize, chunkQuads) {
  const { size, heights } = heightfield;
  const cell = worldSize / (size - 1);  // distance between grid points
  const half = worldSize / 2;           // centre the terrain on the origin

  // [GPU HEIGHTMAP] Heights stay 0..1 (was: * heightScale).
  const H = (x, z) => heights[z * size + x];

  // [CHUNKS] Chunk can't be bigger than the whole terrain (e.g. 65x65 grid).
  const C = Math.min(chunkQuads, size - 1); // quads per chunk side
  const n = C + 1;                          // vertices per chunk side
  const chunksPerSide = (size - 1) / C;     // sizes are 2^k+1, so this divides evenly

  const chunks = [];

  // [CHUNKS] Loop over chunks.
  for (let cz = 0; cz < chunksPerSide; cz++) {
    for (let cx = 0; cx < chunksPerSide; cx++) {
      // [GPU HEIGHTMAP] BEFORE: this loop wrote 6 floats per vertex (position
      // + normal; the normal code now lives in the vertex shader). NOW it only
      // looks for the lowest and highest point, for the bounding box.
      let minH = Infinity, maxH = -Infinity;
      for (let lz = 0; lz < n; lz++) {
        for (let lx = 0; lx < n; lx++) {
          const h = H(cx * C + lx, cz * C + lz);
          if (h < minH) minH = h;
          if (h > maxH) maxH = h;
        }
      }

      // [GEOMIPMAPPING] Geometric error of each detail level for this chunk.
      // [GPU HEIGHTMAP] In 0..1 height units now; lod.js scales it.
      const errors = computeLevelErrors((lx, lz) => H(cx * C + lx, cz * C + lz), C);

      // [CHUNKS] Axis-aligned bounding box: the smallest box containing every
      // vertex of the chunk. Culling tests this box instead of the triangles
      // inside: 1 cheap test instead of thousands of triangles.
      // [GPU HEIGHTMAP] The y values of min/max are filled in by the renderer
      // each frame as minH/maxH * heightScale.
      chunks.push({
        cx, cz,
        errors,       // [GEOMIPMAPPING]
        minH, maxH,   // [GPU HEIGHTMAP] 0..1
        min: [cx * C * cell - half, 0, cz * C * cell - half],
        max: [(cx + 1) * C * cell - half, 0, (cz + 1) * C * cell - half],
      });
    }
  }

  // [GEOMIPMAPPING] BEFORE: triangleIndices/lineIndices were one full-detail
  // grid (buildGridTriangleIndices / buildGridLineIndices below, now unused
  // but kept for comparison). NOW: all levels and stitching variants.
  const lod = buildLodIndexBuffers(C);

  // [GPU HEIGHTMAP] The ONE grid every chunk shares: just the local (x, z)
  // of each of the n*n vertices, in the same order the index buffers number
  // them (z * n + x). 2 bytes per vertex; n <= 129, so Uint8 is enough.
  const gridCoords = new Uint8Array(n * n * 2);
  for (let lz = 0; lz < n; lz++) {
    for (let lx = 0; lx < n; lx++) {
      gridCoords[(lz * n + lx) * 2 + 0] = lx;
      gridCoords[(lz * n + lx) * 2 + 1] = lz;
    }
  }

  // [CDLOD] The quadtree's bounding boxes, and the patch index buffer. The
  // patch is C x C quads, the same as a chunk, so it reuses gridCoords.
  // (Built alongside the chunks so you can switch LOD mode without a rebuild.)
  const quadtree = buildQuadtree(heightfield, C);
  const patch = buildPatchIndices(C);

  return {
    quadtree, patch, // [CDLOD]
    chunks,
    chunkQuads: C,
    chunksPerSide,
    cellSize: cell,                 // [GPU HEIGHTMAP] the shader needs these
    halfWorld: half,                //   to turn grid coords into positions
    gridCoords,                     // [GPU HEIGHTMAP]
    // [CHUNKS] Shared by all chunks:
    triangleIndices: lod.triangleIndices,
    lineIndices: lod.lineIndices,
    lod, // [GEOMIPMAPPING] levelCount + where each variant lives in those arrays
    trianglesPerChunk: C * C * 2,
    vertexCount: size * size,       // [GPU HEIGHTMAP] one height texel per vertex, no duplicates
    triangleCount: (size - 1) * (size - 1) * 2,
  };
}

// [GEOMIPMAPPING] The two functions below are no longer called: lod.js builds
// the same grid (level 0, no stitching) plus all the coarser variants.
// Kept so you can compare with buildLodIndexBuffers().

// Triangle indices for an n x n grid of vertices: 2 triangles x 3 indices per quad.
// [CHUNKS] Was Uint32 over the whole terrain; now Uint16 over one chunk.
function buildGridTriangleIndices(n) {
  const quads = (n - 1) * (n - 1);
  const indices = new Uint16Array(quads * 6);
  let t = 0;
  for (let z = 0; z < n - 1; z++) {
    for (let x = 0; x < n - 1; x++) {
      const a = z * n + x;
      const b = a + 1;
      const c = a + n;
      const d = c + 1;
      indices[t++] = a; indices[t++] = c; indices[t++] = b;
      indices[t++] = b; indices[t++] = c; indices[t++] = d;
    }
  }
  return indices;
}

// Wireframe indices for an n x n grid: each edge once, drawn with gl.LINES.
// WebGL has no "glPolygonMode(GL_LINE)" like desktop OpenGL, so to see the
// triangles we build a second index buffer of line segments.
// Per quad we emit its top edge (a-b), left edge (a-c) and diagonal (b-c);
// the last row/column get their closing edges.
// [CHUNKS] Like the triangles, this is now one small buffer shared by every
// chunk, so it's cheap enough to always build (it was 400 MB at 4097^2 before).
function buildGridLineIndices(n) {
  const edges = 2 * n * (n - 1) + (n - 1) * (n - 1);
  const lines = new Uint16Array(edges * 2);
  let i = 0;
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const a = z * n + x;
      if (x < n - 1) { lines[i++] = a; lines[i++] = a + 1; }                    // horizontal
      if (z < n - 1) { lines[i++] = a; lines[i++] = a + n; }                    // vertical
      if (x < n - 1 && z < n - 1) { lines[i++] = a + 1; lines[i++] = a + n; }   // diagonal b-c
    }
  }
  return lines;
}
