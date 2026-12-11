// =============================================================================
// [CDLOD] This whole file is new.
// -----------------------------------------------------------------------------
// CDLOD = "Continuous Distance-Dependent Level of Detail" (Filip Strugar, 2009).
// It fixes GeoMipMapping's two weak spots:
//
//   1. POPPING. In GeoMipMapping a chunk jumps from one level to the next in
//      a single frame. CDLOD *morphs*: near the end of a level's distance
//      range, the vertex shader slides every other vertex onto its neighbour,
//      so by the time the coarser level takes over, the fine mesh already
//      looks exactly like it. (The morphing itself is in the vertex shader,
//      renderer.js.)
//
//   2. FIXED CHUNKS. Every GeoMipMapping chunk costs a draw call, even far
//      away where it's 2 triangles. CDLOD uses a QUADTREE: the root covers the
//      whole map; a node only splits into 4 children when the camera is close
//      enough. Far away, one node can cover square kilometres.
//
// Every node, at every level, is drawn with the SAME small grid mesh (the
// "patch", N x N quads), just stretched to the node's size:
//
//   level 0 (leaves):  node = N texels wide,       1 texel between vertices
//   level 1:           node = 2N texels wide,      2 texels between vertices
//   level L:           node = N * 2^L texels wide, 2^L texels between vertices
//
// Which level is used where is decided purely by DISTANCE: each level has a
// range, and each range is twice the previous one, giving rings of detail
// around the camera:
//
//         +-----------------------------+
//         |  level 2                    |
//         |    +-----------------+      |      range[0] = leaf size * "LOD distance"
//         |    |  level 1        |      |      range[L] = range[0] * 2^L
//         |    |   +-------+     |      |
//         |    |   |lvl 0 *|     |      |      * = camera
//         |    |   +-------+     |      |
//         |    +-----------------+      |
//         +-----------------------------+
//
// Neighbouring nodes never differ by more than one level, and the morph makes
// the edge of the finer one match the coarser one exactly, so there are no
// cracks and no stitching index buffers.
//
// HOW DISTANCE IS MEASURED (this matters!). Node selection asks "how close is
// the NEAREST point of this node?", and the vertex shader asks "how far is
// THIS vertex?". For the edges to match, both must use the same measure.
// A tall 3D bounding box breaks that: the top of the box can be near the
// camera while the actual terrain at its edge is far. So we measure
// HORIZONTAL distance, plus one fixed height per frame (the camera's height
// above the ground under it):
//
//     lodDistance(point) = sqrt(dx^2 + dz^2 + cameraHeightAboveGround^2)
//
// Flying high still makes everything coarser, and the guarantee holds as long
// as "LOD distance" >= ~2.9 leaf sizes (each node's diagonal must fit inside
// the gap between ranges). The slider starts at 3. An automated test checked
// this for many random cameras: no level jumps, edges always match.
// =============================================================================

// =============================================================================
// [DETAIL NOISE] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: level 0 = the leaves, 1 texel between vertices: the heightmap's
//   own resolution, so there was no point going finer.
// NOW: with detail noise there IS something finer to show, so selectNodes()
//   can go `detailLevels` levels further down: 1/2, 1/4, 1/8... texel between
//   vertices. These levels aren't stored: a detail node just borrows the
//   height bounds of the leaf it sits in, grown by the noise's worst case
//   (detailMargin). Level numbers shift: level 0 is now the finest DETAIL
//   level, and the old leaves are level `detailLevels`.
//   Ranges, morphing and the no-cracks guarantee work exactly as before:
//   a detail level is just another level.
// =============================================================================

// =============================================================================
// [WATER] What changed in this file
// -----------------------------------------------------------------------------
// A node's box used to hold just its terrain. Now it also holds its WATER
// (lakes, rivers: tree.waterMax, made by water.js; the sea: seaLevel), so a
// node that is all lake isn't culled because its lake bed is off screen.
// Each selected node also reports waterTop, its highest water, so the
// renderer can skip the water pass for nodes where all water is underground.
// =============================================================================

import { boxInFrustum } from './frustum.js';

// ---- 1. Quadtree bounds --------------------------------------------------------
//
// For frustum culling and distance tests every node needs a bounding box, so
// we need the lowest and highest height inside every node at every level.
// Leaves: scan their texels. Parents: combine their 4 children.
// Stored per level as flat arrays: minH[level][nz * nodesPerSide + nx].
// Heights are 0..1 (scaled by the height slider when used).
export function buildQuadtree(heightfield, patchQuads) {
  const { size, heights } = heightfield;
  const rootSize = size - 1;                         // texels across the root node
  const N = Math.min(patchQuads, rootSize);          // quads per patch side
  const levelCount = Math.log2(rootSize / N) + 1;    // leaves .. root

  const minH = [], maxH = [];

  // Leaves (level 0): N x N quads = (N+1) x (N+1) texels each.
  const leavesPerSide = rootSize / N;
  minH[0] = new Float32Array(leavesPerSide * leavesPerSide);
  maxH[0] = new Float32Array(leavesPerSide * leavesPerSide);
  for (let nz = 0; nz < leavesPerSide; nz++) {
    for (let nx = 0; nx < leavesPerSide; nx++) {
      let lo = Infinity, hi = -Infinity;
      for (let z = nz * N; z <= (nz + 1) * N; z++) {
        for (let x = nx * N; x <= (nx + 1) * N; x++) {
          const h = heights[z * size + x];
          if (h < lo) lo = h;
          if (h > hi) hi = h;
        }
      }
      minH[0][nz * leavesPerSide + nx] = lo;
      maxH[0][nz * leavesPerSide + nx] = hi;
    }
  }

  // Parents: min/max of their 4 children.
  for (let L = 1; L < levelCount; L++) {
    const per = leavesPerSide >> L, childPer = per * 2;
    minH[L] = new Float32Array(per * per);
    maxH[L] = new Float32Array(per * per);
    for (let nz = 0; nz < per; nz++) {
      for (let nx = 0; nx < per; nx++) {
        let lo = Infinity, hi = -Infinity;
        for (let q = 0; q < 4; q++) {
          const c = (nz * 2 + (q >> 1)) * childPer + (nx * 2 + (q & 1));
          lo = Math.min(lo, minH[L - 1][c]);
          hi = Math.max(hi, maxH[L - 1][c]);
        }
        minH[L][nz * per + nx] = lo;
        maxH[L][nz * per + nx] = hi;
      }
    }
  }

  return { N, levelCount, leavesPerSide, minH, maxH };
}

// ---- 2. The patch mesh's index buffer -------------------------------------------
//
// N x N quads, with vertices numbered z * (N+1) + x like everywhere else, so
// it reuses the shared grid of (x, z) bytes from [GPU HEIGHTMAP].
//
// The quads are ordered QUADRANT BY QUADRANT (top-left, top-right,
// bottom-left, bottom-right). Then each quarter of the patch is a contiguous
// range of the index buffer, and we can draw just one quarter of a node.
// That's needed when a node has split but some children turned out to be too
// far for the finer level: the parent covers those quarters itself.
export function buildPatchIndices(N) {
  const n = N + 1, h = N / 2;
  const tris = [], lines = [];
  const quadrants = [];
  for (let q = 0; q < 4; q++) {
    const qx = (q & 1) * h, qz = (q >> 1) * h;
    const triStart = tris.length, lineStart = lines.length;
    for (let z = qz; z < qz + h; z++) {
      for (let x = qx; x < qx + h; x++) {
        const a = z * n + x, b = a + 1, c = a + n, d = c + 1;
        // Same a,c,b / b,c,d split as everywhere else. This diagonal matters:
        // it's the one that collapses cleanly into the coarser level's
        // triangles when odd vertices morph towards lower coordinates.
        tris.push(a, c, b, b, c, d);
        lines.push(a, c, c, b, b, a, b, c, c, d, d, b);
      }
    }
    quadrants.push({
      triOffset: triStart, triCount: tris.length - triStart,
      lineOffset: lineStart, lineCount: lines.length - lineStart,
    });
  }
  return {
    triangleIndices: new Uint16Array(tris),
    lineIndices: new Uint16Array(lines),
    quadrants,                                             // one quarter each
    full: { triOffset: 0, triCount: tris.length, lineOffset: 0, lineCount: lines.length },
  };
}

// ---- 3. Distance ranges and morph zones --------------------------------------
//
// range[L]: level L may be used up to this distance from the camera.
// Each level morphs towards the next over the last part of its range:
//   morphStart[L] = range[L-1] + (range[L] - range[L-1]) * MORPH_START
//   morphEnd[L]   = range[L]
// so at range[L] a level-L vertex has fully become a level-(L+1) vertex.
const MORPH_START = 0.66;

export function computeRanges(levelCount, leafWorldSize, lodDistance) {
  const ranges = [], morphStart = [], morphEnd = [];
  for (let L = 0; L < levelCount; L++) {
    ranges[L] = leafWorldSize * lodDistance * 2 ** L;
  }
  // The root must always be selectable, however far away the camera is.
  ranges[levelCount - 1] = Infinity;
  for (let L = 0; L < levelCount; L++) {
    const prev = L === 0 ? 0 : ranges[L - 1];
    const end = L === levelCount - 1 ? prev * 2 : ranges[L]; // root: no next level to morph into
    morphStart[L] = prev + (end - prev) * MORPH_START;
    morphEnd[L] = L === levelCount - 1 ? morphStart[L] : end; // root never morphs
  }
  return { ranges, morphStart, morphEnd };
}

// ---- 4. Node selection (once per frame) -------------------------------------
//
// Walk the quadtree from the root. For each node at level L:
//
//   - Outside range[L]?            -> not my job; the PARENT draws this area.
//   - Outside the frustum?         -> nothing to draw (culled), but handled.
//   - Level 0, or no part of it
//     within range[L-1]?           -> draw the whole node at level L.
//   - Otherwise                    -> ask the 4 children. Any child that says
//                                     "not my job" (too far for level L-1)
//                                     gets drawn by us: that quarter, level L.
//
// Output: a list of { level, x, z (first texel), size (texels), part } where
// part is the patch range to draw: the full patch or one quadrant.
//
// lodCamera = [x, heightAboveGround, z]: see "HOW DISTANCE IS MEASURED" above.
export function selectNodes(tree, patch, { lodCamera, ranges, planes, culling,
                                           cellSize, halfWorld, heightScale,
                                           detailLevels = 0, detailMargin = 0, // [DETAIL NOISE]
                                           seaLevel = -Infinity }) {           // [WATER] 0..1 units
  const { N, leavesPerSide, minH, maxH } = tree;
  const D = detailLevels;                       // [DETAIL NOISE]
  const levelCount = tree.levelCount + D;       // [DETAIL NOISE] was tree.levelCount
  const selected = [];

  // Texels across a node of level L. [DETAIL NOISE] BEFORE: N << L.
  // NOW: N * 2^(L - D), a fraction of a leaf for the detail levels.
  const nodeTexels = (L) => N * 2 ** (L - D);

  // World-space box of node (L, nx, nz).
  const box = (L, nx, nz) => {
    const sizeTexels = nodeTexels(L);
    // [DETAIL NOISE] Stored bounds: level L - D of the tree. A detail node
    // (L < D) uses the leaf it's inside: shift its index down to the leaf's.
    const T = Math.max(L - D, 0), shift = Math.max(D - L, 0);
    const per = leavesPerSide >> T;
    const i = (nz >> shift) * per + (nx >> shift);
    const x0 = nx * sizeTexels * cellSize - halfWorld, z0 = nz * sizeTexels * cellSize - halfWorld;
    const span = sizeTexels * cellSize;
    // [WATER] Highest water surface in the node (metres; -Infinity = none).
    const waterTop = Math.max(tree.waterMax ? tree.waterMax[T][i] : -Infinity, seaLevel) * heightScale;
    return {
      // [DETAIL NOISE] grown by the most the noise can add or remove
      min: [x0, minH[T][i] * heightScale - detailMargin, z0],
      // [WATER] the box goes up to the water surface if that's higher
      max: [x0 + span, Math.max(maxH[T][i] * heightScale + detailMargin, waterTop), z0 + span],
      waterTop,
    };
  };

  function select(L, nx, nz) {
    const b = box(L, nx, nz);
    if (!withinRange(lodCamera, ranges[L], b)) return false;          // parent's job
    if (culling && !boxInFrustum(planes, b.min, b.max)) return true; // culled

    const sizeTexels = nodeTexels(L); // [DETAIL NOISE] was N << L
    const node = { level: L, x: nx * sizeTexels, z: nz * sizeTexels, size: sizeTexels, box: b };

    if (L === 0 || !withinRange(lodCamera, ranges[L - 1], b)) {
      selected.push({ ...node, part: patch.full });
      return true;
    }

    for (let q = 0; q < 4; q++) {
      const cx = nx * 2 + (q & 1), cz = nz * 2 + (q >> 1);
      if (!select(L - 1, cx, cz)) {
        // The child is too far for level L-1: draw that quarter at level L.
        const cb = box(L - 1, cx, cz);
        if (!culling || boxInFrustum(planes, cb.min, cb.max)) {
          selected.push({ ...node, box: cb, part: patch.quadrants[q] });
        }
      }
    }
    return true;
  }

  select(levelCount - 1, 0, 0);
  return selected;
}

// Is the nearest point of the box (in x/z) within LOD distance r?
// Same measure as the vertex shader: horizontal distance + fixed height.
function withinRange(cam, r, { min, max }) {
  if (r === Infinity) return true;
  const dx = Math.max(min[0] - cam[0], 0, cam[0] - max[0]);
  const dz = Math.max(min[2] - cam[2], 0, cam[2] - max[2]);
  return dx * dx + dz * dz + cam[1] * cam[1] <= r * r;
}
