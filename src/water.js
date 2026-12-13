// =============================================================================
// [SHORE FIX] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: a lake's level spread under the dry land around it (to keep the
//   shore flat) right up to cells with LOWER ground, which got a value far
//   below the ground. The renderer blends neighbouring cells, so the hidden
//   level sloped down across that one cell and showed as a tilted sheet of
//   water above the low ground or the sea.
// NOW: (5) a hidden-level cell that borders lower ground goes below the
//   ground too, so the slope lies under the land between two hidden cells.
//   And the main cause: whether a dry cell gets the lake's level was
//   decided by the LOWEST ground within ~1.5 cells, which for every shore
//   cell is the lake bed: all shore cells got values far below the ground,
//   and the water sloped steeply down across them. Now the cell's own
//   ground decides (the water shader hides levels below the heightmap).
// =============================================================================
//
// =============================================================================
// [WATER] This whole file is new: WHERE the water is (the CPU part).
// How it looks is the water shader in renderer.js.
// -----------------------------------------------------------------------------
// Three kinds of water:
//
//   SEA    everything below one level. Just a number: the shader takes
//          max(water surface, sea level), so the Sea level slider is instant.
//
//   LAKES  rain collects in every hollow until it spills over the lowest
//          point of the rim. "Priority-flood" (Barnes et al., 2014) finds the
//          spill level of EVERY hollow in one pass:
//
//            Start from the map's edge (water can always leave there). Always
//            continue from the LOWEST cell reached so far (a priority queue).
//            A neighbour lower than the cell we came from must be in a hollow
//            that can only drain over this cell, so it fills up to this level.
//
//          Like water rising from the edges of the world. "filled - terrain"
//          is the lake depth.
//
//   RIVERS the same flood gives every cell a "receiver": the cell it was
//          reached from, i.e. where its water drains. Walk the cells from the
//          last flooded (highest up) to the first, each passing its water to
//          its receiver, and every cell knows how much land drains through it
//          ("flow accumulation"). Lots of land = a river. Rivers carve a
//          channel into the terrain, deeper and wider the more land they drain.
//
// The result is a WATER SURFACE MAP (same units as the heightmap, 0..1):
//   wet cells: the water surface height
//   dry cells: a little BELOW the lowest ground nearby
// The renderer draws this surface everywhere, and the depth test hides it
// where it's below the ground. So shorelines come out exactly where water
// meets terrain, even between texels, with no extra work.
//
// Like erosion, this runs on a working grid (the "simulation grid") and the
// carving is interpolated back onto the full heightmap.
// =============================================================================

export const WATER_DEFAULTS = {
  resolution: 513,
  lakes: true,
  lakeMinDepth: 0.002,     // shallower than this (0..1 units) = not a lake, just damp
  lakeMinArea: 0.0005,     // smaller than this fraction of the map = a puddle: dropped
  riverThreshold: 0.003,   // a river drains at least this fraction of the map's area
  riverDepth: 0.012,       // channel depth (0..1 units) at the threshold
};

// A binary min-heap of cell indices, ordered by key[cell]. The "priority
// queue" of priority-flood: push/pop in O(log n).
class MinHeap {
  constructor(capacity, key) { this.items = new Int32Array(capacity); this.n = 0; this.key = key; }
  push(i) {
    const items = this.items, key = this.key;
    let c = this.n++;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (key[items[p]] <= key[i]) break;
      items[c] = items[p]; c = p;
    }
    items[c] = i;
  }
  pop() {
    const items = this.items, key = this.key;
    const top = items[0], last = items[--this.n];
    let c = 0;
    for (;;) {
      let child = 2 * c + 1;
      if (child >= this.n) break;
      if (child + 1 < this.n && key[items[child + 1]] < key[items[child]]) child++;
      if (key[items[child]] >= key[last]) break;
      items[c] = items[child]; c = child;
    }
    items[c] = last;
    return top;
  }
}

function resample(src, srcSize, dstSize) {
  const dst = new Float32Array(dstSize * dstSize);
  const scale = (srcSize - 1) / (dstSize - 1);
  for (let z = 0; z < dstSize; z++) {
    const sz = z * scale, z0 = Math.min(Math.floor(sz), srcSize - 2), fz = sz - z0;
    for (let x = 0; x < dstSize; x++) {
      const sx = x * scale, x0 = Math.min(Math.floor(sx), srcSize - 2), fx = sx - x0;
      const i = z0 * srcSize + x0;
      const top = src[i] + (src[i + 1] - src[i]) * fx;
      const bottom = src[i + srcSize] + (src[i + srcSize + 1] - src[i + srcSize]) * fx;
      dst[z * dstSize + x] = top + (bottom - top) * fz;
    }
  }
  return dst;
}

const NEIGHBOURS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];

// Which cells are LAKES, given a flood: every connected region of flooded
// cells (filled above the ground) that's big enough and deep enough.
// [WATER FIX 2] BEFORE: only cells flooded deeper than lakeMinDepth were
// lake, and the shallow margins were not. But the flood's drainage paths
// run THROUGH those margins, so rivers got carved along the lake shores,
// right next to the water: steps and slanted sheets of water everywhere.
// NOW the whole flooded region is the lake; depth only decides if it's kept.
function findLakes(filled, base, W, o) {
  const cells = W * W;
  const flooded = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) flooded[i] = filled[i] > base[i] ? 1 : 0;
  const isLake = new Uint8Array(cells);
  const seen = new Uint8Array(cells), stack = [], members = [];
  for (let start = 0; start < cells; start++) {
    if (!flooded[start] || seen[start]) continue;
    members.length = 0; stack.push(start); seen[start] = 1;
    let deepest = 0;
    while (stack.length) {
      const c = stack.pop(); members.push(c);
      deepest = Math.max(deepest, filled[c] - base[c]);
      const cx = c % W, cz = (c / W) | 0;
      for (const [dx, dz] of NEIGHBOURS) {
        const nx = cx + dx, nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= W || nz >= W) continue;
        const n = nz * W + nx;
        if (flooded[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
      }
    }
    // Too small = a puddle, too shallow = damp ground: dropped.
    if (members.length >= o.lakeMinArea * cells && deepest > o.lakeMinDepth) for (const c of members) isLake[c] = 1;
  }
  return isLake;
}

// Priority-flood (see the top of the file) of the heights h on a W x W grid.
// filled: h with every hollow filled to its spill level; receiver: where
// each cell drains (-1 = off the map); order: cells from lowest to highest.
// [WATER FIX 2] A function now: buildWater floods twice.
function priorityFlood(h, W) {
  const cells = W * W;
  const filled = Float32Array.from(h);
  const receiver = new Int32Array(cells).fill(-1);   // -1 = drains off the map
  const order = new Int32Array(cells);                // flood order, low to high
  const closed = new Uint8Array(cells);
  const heap = new MinHeap(cells, filled);
  for (let i = 0; i < W; i++) {                       // the map's edge
    for (const c of [i, (W - 1) * W + i, i * W, i * W + W - 1]) {
      if (!closed[c]) { closed[c] = 1; heap.push(c); }
    }
  }
  const EPS = 1e-7; // makes flooded areas slope a tiny bit, so they still drain
  let count = 0;
  while (heap.n > 0) {
    const c = heap.pop();
    order[count++] = c;
    const cx = c % W, cz = (c / W) | 0;
    for (const [dx, dz] of NEIGHBOURS) {
      const nx = cx + dx, nz = cz + dz;
      if (nx < 0 || nz < 0 || nx >= W || nz >= W) continue;
      const n = nz * W + nx;
      if (closed[n]) continue;
      closed[n] = 1;
      filled[n] = Math.max(filled[n], filled[c] + EPS); // in a hollow? fill it up
      receiver[n] = c;                                   // its water drains to c
      heap.push(n);
    }
  }
  return { filled, receiver, order };
}

// [SHORE FIX 2] Spread water levels from the wet cells out over the dry
// ones, in rings: first every cell next to water, then every cell next to
// those, and so on. A cell reached in the same ring from several cells
// takes the LOWEST of their levels that canTake(cell, level) accepts; if it
// accepts none, the cell gets `refused` and the spread stops there.
// level: wet cells hold their level, all others `unset`.
function spreadLevels(level, wet, W, unset, canTake, refused) {
  const cells = W * W;
  const best = new Float32Array(cells).fill(Infinity);
  const reached = new Uint8Array(cells);
  let ring = [];
  for (let i = 0; i < cells; i++) if (wet[i]) ring.push(i);
  while (ring.length) {
    const next = [];
    for (const c of ring) {
      const cx = c % W, cz = (c / W) | 0, l = level[c];
      for (const [dx, dz] of NEIGHBOURS) {
        const nx = cx + dx, nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= W || nz >= W) continue;
        const n = nz * W + nx;
        if (level[n] !== unset) continue;                  // already set
        if (!reached[n]) { reached[n] = 1; next.push(n); }
        if (l < best[n] && canTake(n, l)) best[n] = l;
      }
    }
    ring = [];
    for (const n of next) {
      if (best[n] < Infinity) { level[n] = best[n]; ring.push(n); }
      else level[n] = refused;
    }
  }
}

// heightfield: {size, heights 0..1}. Returns
//   heights  the heightfield with river channels carved (new array)
//   water    {size, surface (Float32Array, 0..1 units)} for the renderer
//   stats
export function buildWater(heightfield, options = {}) {
  const o = { ...WATER_DEFAULTS, ...options };
  const { size, heights } = heightfield;
  const W = Math.min(o.resolution, size);
  const terrain = resample(heights, size, W);
  const cells = W * W;

  // ---- (1) Priority-flood ---------------------------------------------------
  const first = priorityFlood(terrain, W);
  const { receiver, order } = first;
  // Lakes of the uncarved terrain: no rivers are made inside them.
  const firstLakes = o.lakes ? findLakes(first.filled, terrain, W, o) : new Uint8Array(cells);

  // ---- (2) Flow accumulation ----------------------------------------------
  // Every cell gets 1 unit of rain; from the highest (flooded last) down,
  // each cell hands everything it has to its receiver.
  const flow = new Float32Array(cells).fill(1);
  for (let k = cells - 1; k >= 0; k--) {
    const c = order[k];
    if (receiver[c] >= 0) flow[receiver[c]] += flow[c];
  }

  // ---- (3) River channels ------------------------------------------------------
  const DRY = -1e9, LOW = -2e9;                       // markers: not water (yet) / below nearby water
  const surface = new Float32Array(cells).fill(DRY);
  const carve = new Float32Array(cells);
  const riverSurface = new Float32Array(cells).fill(DRY);
  const nearest = new Float32Array(cells).fill(Infinity); // distance to the river cell that set the level
  let lakeCells = 0, riverCells = 0;

  // [WATER FIX 2] BEFORE: rivers were only made OUTSIDE lakes, and the lake
  // levels came from the flood of the UNCARVED terrain. But a big river
  // leaving a lake carves a channel up to 8 cells wide, right through the
  // lake's rim: the rim ended up lower than the lake, and the lake hung in
  // the air above the breach, a slanted "wall" of water down to the river.
  // NOW: the channels are carved first, and the final lakes come from a
  // SECOND flood, of the carved terrain with the river water in it (step 3b).
  // A lake then spills exactly at the surface of the river that leaves it.
  const threshold = o.riverThreshold * cells;          // in cells of land drained
  const isRiver = (c) => flow[c] >= threshold && !firstLakes[c]; // in a lake: the lake covers it
  const riverDepthAt = (c) => o.riverDepth * Math.min(Math.pow(flow[c] / threshold, 0.25), 3);

  // [WATER FIX 3] Water levels that only go DOWN along the river.
  // BEFORE: level = its own ground - a bit. But a river can flow through a
  // small hollow (too small to be a lake) and climb out of it: there its
  // level went UP downstream, and the waves flowed uphill.
  // NOW: walk the rivers from the sources down (the reverse flood order:
  // every cell comes before the cell it drains into) and never let a
  // cell's level be higher than the level upstream of it. Where the ground
  // is higher than that, the channel is cut deeper (below).
  const riverLevel = new Float32Array(cells).fill(Infinity);
  for (let c = 0; c < cells; c++) if (isRiver(c)) riverLevel[c] = terrain[c] - riverDepthAt(c) * 0.2;
  for (let k = cells - 1; k >= 0; k--) {
    const c = order[k], r = receiver[c];
    if (r >= 0 && isRiver(c) && isRiver(r)) riverLevel[r] = Math.min(riverLevel[r], riverLevel[c]);
  }

  for (let c = 0; c < cells; c++) {
    if (!isRiver(c)) continue;
    riverCells++;
    // Bigger rivers: wider (radius in cells) and deeper.
    const strength = Math.sqrt(flow[c] / threshold);   // 1 at the threshold
    const radius = Math.min(1.2 + 0.8 * strength, 8);
    const depth = riverDepthAt(c);                      // (same formula as before)
    const level = riverLevel[c];                        // [WATER FIX 3] was terrain[c] - depth * 0.2
    // [WATER FIX 3] The channel bottom stays 0.8 * depth below the water,
    // even where the level had to stay lower than the ground.
    const cut = terrain[c] - level + depth * 0.8;      // = depth, unless climbing out of a hollow
    const cx = c % W, cz = (c / W) | 0, r = Math.ceil(radius);
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const nx = cx + dx, nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= W || nz >= W) continue;
        const d = Math.hypot(dx, dz) / radius;
        if (d >= 1) continue;
        const n = nz * W + nx;
        carve[n] = Math.max(carve[n], cut * (1 - d * d)); // round channel profile ([WATER FIX 3] was depth)
        // Water level from the NEAREST river cell (not the highest: on a
        // steep river, an upstream cell's level would flood the banks here).
        // ... and never above this cell's own (uncarved) ground: on a
        // hillside, the downhill bank is lower than the river, and water
        // there would float in the air.
        if (d < nearest[n]) {
          nearest[n] = d;
          riverSurface[n] = Math.min(level, terrain[n] - depth * 0.05);
        }
      }
    }
  }

  // ---- (3b) Lakes: flood the CARVED terrain, rivers included --------------------
  // [WATER FIX 2] "base" = the carved ground, or the river surface where
  // there's a river. Hollows of THAT fill up to where they spill.
  const base = new Float32Array(cells);
  for (let i = 0; i < cells; i++) base[i] = Math.max(terrain[i] - carve[i], riverSurface[i]);
  const { filled } = priorityFlood(base, W);

  const isLake = o.lakes ? findLakes(filled, base, W, o) : new Uint8Array(cells);
  for (let i = 0; i < cells; i++) if (isLake[i]) { surface[i] = filled[i]; lakeCells++; }
  // Rivers wherever there's no lake on top of them.
  for (let i = 0; i < cells; i++) if (!isLake[i] && riverSurface[i] !== DRY) surface[i] = riverSurface[i];

  // ---- (4) Carve the channels into the FULL heightfield --------------------------
  const carveFull = resample(carve, W, size);
  const out = new Float32Array(heights.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(0, heights[i] - carveFull[i]);

  // ---- (5) Dry cells -----------------------------------------------------------
  // The renderer interpolates the surface between cells. If a dry cell next
  // to a lake simply sat below the ground, the surface would TILT down across
  // the last cell before the shore: a slanted, jagged sheet of water wherever
  // the shore is lower than that sheet. So instead, the water level SPREADS
  // outwards over dry land (breadth-first from all wet cells at once), as
  // long as the ground there is above it (then the terrain hides it). The
  // surface stays flat right up to the shore, and the shoreline is exactly
  // where that flat surface meets the terrain.
  // Only where the ground is LOWER than the nearby water (downhill of a river)
  // does a cell get a value safely below the ground.
  //
  // "Ground" = the lowest full-resolution texel around the cell, so the
  // surface never peeks out between texels.
  const step = (size - 1) / (W - 1);
  const reach = Math.ceil(step) + 1;
  const lowestGround = new Float32Array(cells);
  const cellGround = new Float32Array(cells); // [SHORE FIX] the ground AT the cell
  for (let z = 0; z < W; z++) {
    for (let x = 0; x < W; x++) {
      const gx = Math.round(x * step), gz = Math.round(z * step);
      cellGround[z * W + x] = out[gz * size + gx];
      let lo = Infinity;
      for (let dz = -reach; dz <= reach; dz += Math.max(1, reach >> 1)) {
        for (let dx = -reach; dx <= reach; dx += Math.max(1, reach >> 1)) {
          const sx = Math.min(Math.max(gx + dx, 0), size - 1), sz = Math.min(Math.max(gz + dz, 0), size - 1);
          lo = Math.min(lo, out[sz * size + sx]);
        }
      }
      lowestGround[z * W + x] = lo;
    }
  }
  const wet = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) if (surface[i] !== DRY) wet[i] = 1;
  // [SHORE FIX 2] BEFORE: a plain breadth-first spread, where a dry cell
  // took the level of whichever water reached it FIRST (queue order). By a
  // lake that a river flows into, the shore cells next to both often got
  // the RIVER's level, metres above the lake; their ground is lower than
  // that, so they became LOW (50 m below the ground). The lake then sloped
  // down into them: straight, cut-off shorelines along cell edges.
  // NOW the spread goes in rings (all cells one step out, then two...) and
  // a cell reached by several waters in the same ring takes the LOWEST
  // level it can hide. Only if it can hide none is it LOW.
  spreadLevels(surface, wet, W, DRY, (n, level) => cellGround[n] > level, LOW);
  // [SHORE FIX] A cell that got a lake's level only to hide it (not real
  // water) but borders LOWER ground: the renderer blends between the two,
  // so the hidden level would slope down across that cell and stick out
  // above the low ground (or the sea). Such cells go below the ground too:
  // the slope then lies between two cells that are both under the land.
  // [SHORE FIX 2] ...except cells right on a shore (next to real water):
  // there the shore must stay flat, or the water slopes down into the bank
  // and is cut off along a straight line. The slope into the low cell drops
  // far faster than any ground, so it stays hidden (and the water shader
  // only draws water above the heightmap ground anyway).
  const hiddenNextToLow = [];
  for (let i = 0; i < cells; i++) {
    if (wet[i] || surface[i] === DRY || surface[i] === LOW) continue;
    const x = i % W, z = (i / W) | 0;
    let low = false, shore = false;
    for (const [dx, dz] of NEIGHBOURS) {
      const nx = x + dx, nz = z + dz;
      if (nx < 0 || nz < 0 || nx >= W || nz >= W) continue;
      if (surface[nz * W + nx] === LOW) low = true;
      if (wet[nz * W + nx]) shore = true;
    }
    if (low && !shore) hiddenNextToLow.push(i);
  }
  for (const i of hiddenNextToLow) surface[i] = LOW;
  for (let i = 0; i < cells; i++) {
    if (surface[i] === DRY || surface[i] === LOW) surface[i] = lowestGround[i] - 0.02;
  }

  // ---- (6) [WATER FIX 2] A second map, only for the SLOPE of the water ----------
  // The shader turns steep water into rapids. It can't take the slope of
  // "surface": next to every lake, the dry cells are far below the lake
  // (to stay hidden), so every shore would look like a waterfall. Here dry
  // cells get the level of the NEAREST real water instead (breadth-first
  // again, now over everything): flat around lakes, sloped only where real
  // water really goes downhill.
  const slopeSurface = new Float32Array(cells).fill(DRY);
  let anyWet = false;
  for (let i = 0; i < cells; i++) if (wet[i]) { slopeSurface[i] = surface[i]; anyWet = true; }
  // [SHORE FIX 2] In rings, lowest level first (see spreadLevels): next to
  // a river's mouth, the lake shore gets the LAKE's level, not the river's.
  // (Before, the river's level there tilted the lake's surface for a few
  // hundred metres: the lake "flowed", in a streak of stretched waves.)
  spreadLevels(slopeSurface, wet, W, DRY, () => true, DRY);
  if (!anyWet) slopeSurface.fill(0);                // no water at all

  return {
    heights: out,
    water: { size: W, surface, wet, slopeSurface }, // [WATER FIX 2] slopeSurface  // wet: real water (for the node bounds)
    stats: { lakeCells, riverCells, resolution: W },
  };
}

// Highest water surface inside every quadtree node (same layout as
// cdlod.js's maxH), so node boxes include the water and nodes without
// visible water can skip the water pass. tree: from buildQuadtree.
export function buildWaterBounds(water, tree, gridSize) {
  const { size: W, surface } = water;
  const { N, levelCount, leavesPerSide } = tree;
  const scale = (W - 1) / (gridSize - 1);
  const waterMax = [new Float32Array(leavesPerSide * leavesPerSide)];
  for (let nz = 0; nz < leavesPerSide; nz++) {
    for (let nx = 0; nx < leavesPerSide; nx++) {
      const x0 = Math.floor(nx * N * scale), x1 = Math.min(Math.ceil((nx + 1) * N * scale), W - 1);
      const z0 = Math.floor(nz * N * scale), z1 = Math.min(Math.ceil((nz + 1) * N * scale), W - 1);
      let hi = -Infinity;
      // Only REAL water counts (the level spread under dry land is hidden).
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) if (water.wet[z * W + x]) hi = Math.max(hi, surface[z * W + x]);
      waterMax[0][nz * leavesPerSide + nx] = hi;
    }
  }
  for (let L = 1; L < levelCount; L++) {
    const per = leavesPerSide >> L, childPer = per * 2;
    waterMax[L] = new Float32Array(per * per);
    for (let nz = 0; nz < per; nz++) {
      for (let nx = 0; nx < per; nx++) {
        let hi = -Infinity;
        for (let q = 0; q < 4; q++) {
          hi = Math.max(hi, waterMax[L - 1][(nz * 2 + (q >> 1)) * childPer + nx * 2 + (q & 1)]);
        }
        waterMax[L][nz * per + nx] = hi;
      }
    }
  }
  return waterMax;
}
