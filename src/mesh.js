// Turn a heightfield into triangles.
//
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

export function buildTerrainMesh(heightfield, worldSize, heightScale) {
  const { size, heights } = heightfield;
  const cell = worldSize / (size - 1);  // distance between grid points
  const half = worldSize / 2;           // centre the terrain on the origin

  const H = (x, z) => heights[z * size + x] * heightScale;

  // ---- Vertices: position (x, y, z) and normal (nx, ny, nz), interleaved ----
  const FLOATS_PER_VERTEX = 6;
  const vertexData = new Float32Array(size * size * FLOATS_PER_VERTEX);

  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const i = (z * size + x) * FLOATS_PER_VERTEX;

      vertexData[i + 0] = x * cell - half;
      vertexData[i + 1] = H(x, z);
      vertexData[i + 2] = z * cell - half;

      // Normal from central differences: look at the heights left/right and
      // up/down of this vertex. The steeper the slope, the more the normal
      // tilts away from straight up. (At the edges, clamp to the border.)
      const hL = H(Math.max(x - 1, 0), z);
      const hR = H(Math.min(x + 1, size - 1), z);
      const hD = H(x, Math.max(z - 1, 0));
      const hU = H(x, Math.min(z + 1, size - 1));
      let nx = hL - hR;
      let ny = 2 * cell;
      let nz = hD - hU;
      const len = Math.hypot(nx, ny, nz);
      vertexData[i + 3] = nx / len;
      vertexData[i + 4] = ny / len;
      vertexData[i + 5] = nz / len;
    }
  }

  // ---- Triangle indices: 2 triangles x 3 indices per quad ----
  const quads = (size - 1) * (size - 1);
  // Uint32 because a 257x257 grid already has more than 65535 vertices.
  const triangleIndices = new Uint32Array(quads * 6);
  let t = 0;
  for (let z = 0; z < size - 1; z++) {
    for (let x = 0; x < size - 1; x++) {
      const a = z * size + x;
      const b = a + 1;
      const c = a + size;
      const d = c + 1;
      triangleIndices[t++] = a; triangleIndices[t++] = c; triangleIndices[t++] = b;
      triangleIndices[t++] = b; triangleIndices[t++] = c; triangleIndices[t++] = d;
    }
  }

  return {
    vertexData,
    triangleIndices,
    vertexCount: size * size,
    triangleCount: quads * 2,
  };
}

// Wireframe indices: each edge once, drawn with gl.LINES.
// WebGL has no "glPolygonMode(GL_LINE)" like desktop OpenGL, so to see the
// triangles we build a second index buffer of line segments.
// Per quad we emit its top edge (a-b), left edge (a-c) and diagonal (b-c);
// the last row/column get their closing edges.
//
// Only depends on the grid size, not the heights, and is only built when
// wireframe is switched on (at 4097x4097 it's 100 million indices = 400 MB).
export function buildLineIndices(size) {
  const edges = 2 * size * (size - 1) + (size - 1) * (size - 1);
  // Preallocate a typed array: a plain JS array of 100M numbers would need
  // several GB and be very slow to grow.
  const lines = new Uint32Array(edges * 2);
  let i = 0;
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const a = z * size + x;
      if (x < size - 1) { lines[i++] = a; lines[i++] = a + 1; }                       // horizontal
      if (z < size - 1) { lines[i++] = a; lines[i++] = a + size; }                    // vertical
      if (x < size - 1 && z < size - 1) { lines[i++] = a + 1; lines[i++] = a + size; } // diagonal b-c
    }
  }
  return lines;
}
