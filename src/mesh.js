// Turn a heightfield into triangles.
//
import { buildLodIndexBuffers, computeLevelErrors } from './lod.js'; // [GEOMIPMAPPING]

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

export function buildChunkedTerrain(heightfield, worldSize, heightScale, chunkQuads) {
  const { size, heights } = heightfield;
  const cell = worldSize / (size - 1);  // distance between grid points
  const half = worldSize / 2;           // centre the terrain on the origin

  const H = (x, z) => heights[z * size + x] * heightScale;

  // [CHUNKS] Chunk can't be bigger than the whole terrain (e.g. 65x65 grid).
  const C = Math.min(chunkQuads, size - 1); // quads per chunk side
  const n = C + 1;                          // vertices per chunk side
  const chunksPerSide = (size - 1) / C;     // sizes are 2^k+1, so this divides evenly
  const FLOATS_PER_VERTEX = 6;              // position (x, y, z) + normal (nx, ny, nz)

  const chunks = [];

  // [CHUNKS] Loop over chunks, then over the vertices inside each chunk.
  for (let cz = 0; cz < chunksPerSide; cz++) {
    for (let cx = 0; cx < chunksPerSide; cx++) {
      const vertexData = new Float32Array(n * n * FLOATS_PER_VERTEX);
      let minY = Infinity, maxY = -Infinity;

      for (let lz = 0; lz < n; lz++) {
        for (let lx = 0; lx < n; lx++) {
          // [CHUNKS] local (lx, lz) inside the chunk -> global (x, z) in the heightfield
          const x = cx * C + lx;
          const z = cz * C + lz;
          const i = (lz * n + lx) * FLOATS_PER_VERTEX;

          const y = H(x, z);
          vertexData[i + 0] = x * cell - half;
          vertexData[i + 1] = y;
          vertexData[i + 2] = z * cell - half;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;

          // Normal from central differences: look at the heights left/right and
          // up/down of this vertex. The steeper the slope, the more the normal
          // tilts away from straight up. (At the edges, clamp to the border.)
          // [CHUNKS] We read the GLOBAL heightfield here, even across chunk
          // borders, so normals match on both sides and there is no visible seam.
          const hL = H(Math.max(x - 1, 0), z);
          const hR = H(Math.min(x + 1, size - 1), z);
          const hD = H(x, Math.max(z - 1, 0));
          const hU = H(x, Math.min(z + 1, size - 1));
          const nx = hL - hR;
          const ny = 2 * cell;
          const nz = hD - hU;
          const len = Math.hypot(nx, ny, nz);
          vertexData[i + 3] = nx / len;
          vertexData[i + 4] = ny / len;
          vertexData[i + 5] = nz / len;
        }
      }

      // [CHUNKS] Axis-aligned bounding box: the smallest box containing every
      // vertex of the chunk. Culling tests this box instead of the triangles
      // inside: 1 cheap test instead of thousands of triangles.
      // [GEOMIPMAPPING] Geometric error of each detail level for this chunk.
      const errors = computeLevelErrors((lx, lz) => H(cx * C + lx, cz * C + lz), C);

      chunks.push({
        cx, cz,
        vertexData,
        errors, // [GEOMIPMAPPING]
        min: [cx * C * cell - half, minY, cz * C * cell - half],
        max: [(cx + 1) * C * cell - half, maxY, (cz + 1) * C * cell - half],
      });
    }
  }

  // [GEOMIPMAPPING] BEFORE: triangleIndices/lineIndices were one full-detail
  // grid (buildGridTriangleIndices / buildGridLineIndices below, now unused
  // but kept for comparison). NOW: all levels and stitching variants.
  const lod = buildLodIndexBuffers(C);

  return {
    chunks,
    chunkQuads: C,
    chunksPerSide,
    // [CHUNKS] Shared by all chunks:
    triangleIndices: lod.triangleIndices,
    lineIndices: lod.lineIndices,
    lod, // [GEOMIPMAPPING] levelCount + where each variant lives in those arrays
    trianglesPerChunk: C * C * 2,
    vertexCount: chunks.length * n * n,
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
