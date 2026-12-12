// =============================================================================
// [EROSION] This whole file is new.
// -----------------------------------------------------------------------------
// Noise makes hills, but real mountains are shaped by WATER: rain runs
// downhill, picks up soil where it flows fast, and drops it where it slows
// down. That carves gullies into slopes, sharpens ridges between them, and
// fills valley floors with flat sediment. Noise has none of that; it looks
// "blobby" next to real terrain.
//
// HYDRAULIC EROSION WITH DROPLETS (Hans Theobald Beyer, 2015). Simulate
// raindrops one at a time. Each droplet:
//
//   1. lands at a random spot, with some water and no sediment;
//   2. rolls DOWNHILL: its direction is mostly the slope, plus a bit of its
//      previous direction ("inertia", so it can't turn on the spot);
//   3. works out how much sediment it can carry: more when it is fast, has
//      lots of water and goes steeply down ("capacity");
//   4. carrying LESS than it could?  -> ERODE: dig soil out of the ground
//      around it (a small round brush, so it digs smooth channels, not pits);
//      carrying MORE (it slowed down, or the ground rises)?  -> DEPOSIT some
//      of it where it is;
//   5. speeds up going down, slows going up, loses a little water each step
//      (evaporation), and after a fixed number of steps it's gone.
//
// Tens of thousands of droplets later, the paths most droplets share have
// become gullies and valleys. That's emergent: nobody drew a river.
//
// TWO PRACTICAL TRICKS used here:
//
//   - WORKING RESOLUTION. The cost grows with the number of texels, and the
//     look depends on how many texels a droplet crosses. So we erode a
//     resampled copy at a fixed resolution (513² by default), and add the
//     CHANGE (eroded - before) back onto the full grid, interpolated. Any grid
//     size: same look, same cost.
//
//   - UNITS. Heights are 0..1 and the Height slider scales them in the shader
//     (instant, no rebuild). Erosion needs real slopes, so during erosion
//     heights are converted to "texels" assuming the default proportions
//     (mountains about a quarter as tall as the map is wide). The Height
//     slider stays instant; erosion just doesn't know about it.
//
// The droplets also leave a record: how many passed each texel (FLOW: where
// water runs) and how much they left behind (SEDIMENT). The renderer paints
// with that: sediment becomes sand, flow channels get darker (wet soil).
// =============================================================================
//
// =============================================================================
// [LANDFORMS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: only hydraulic erosion (water).
// NOW: also THERMAL EROSION (thermalErosion below), run after it.
//   Rock cracks (frost, heat), and loose material slides down until the
//   slope is no steeper than its ANGLE OF REPOSE: about 30-38 degrees for
//   scree and gravel (pour sand into a pile: it always makes the same cone).
//   So, over and over: wherever a texel is higher than a neighbour by more
//   than that angle allows, move part of the excess down to it.
//   What that does to the land:
//     - cliffs and knife-edge noise ridges get worn back,
//     - material piles up at their feet into straight-sloped SCREE APRONS
//       (talus slopes), the smooth fans under every real mountain face,
//     - valley floors fill and flatten.
//   It's deliberately PARTIAL (a small fraction per pass, 40 passes): fully
//   relaxed, every mountain becomes a smooth 33-degree pyramid, but real
//   faces are rock, much steeper. Partial: small steep bits settle, aprons
//   start to form, big faces stay.
//   Unlike the droplets, this one needs REAL slopes (an angle is an angle),
//   so it uses the Height slider and the world size: with it on, changing
//   Height re-runs it (on release).
// =============================================================================

import { mulberry32 } from './noise.js';

export const EROSION_DEFAULTS = {
  resolution: 513,      // working grid (texels per side)
  density: 0.5,         // droplets per working texel
  inertia: 0.05,        // 0 = always straight downhill, 1 = never turns
  capacity: 4,          // how much sediment a fast, wet, steep droplet carries
  minCapacity: 0.01,
  erodeSpeed: 0.3,      // fraction of the missing capacity dug per step
  depositSpeed: 0.3,    // fraction of the excess dropped per step
  evaporation: 0.01,    // water lost per step
  gravity: 4,
  lifetime: 30,         // steps per droplet
  radius: 3,            // erosion brush radius (working texels)
  heightToWidth: 0.25,  // assumed mountain height / map width (see UNITS)
};

// Bilinear resample of a square height grid to another size.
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

// The erosion brush: offsets within `radius`, weighted more in the centre,
// weights adding up to 1.
function makeBrush(radius) {
  const brush = [];
  let sum = 0;
  for (let dz = -radius; dz <= radius; dz++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const d = Math.hypot(dx, dz);
      if (d < radius) { const w = 1 - d / radius; brush.push({ dx, dz, w }); sum += w; }
    }
  }
  for (const b of brush) b.w /= sum;
  return brush;
}

// Height and slope at a position between texels (bilinear), like the shader.
function heightAndGradient(map, size, x, z) {
  const xi = Math.floor(x), zi = Math.floor(z);
  const fx = x - xi, fz = z - zi;
  const i = zi * size + xi;
  const nw = map[i], ne = map[i + 1], sw = map[i + size], se = map[i + size + 1];
  return {
    height: nw * (1 - fx) * (1 - fz) + ne * fx * (1 - fz) + sw * (1 - fx) * fz + se * fx * fz,
    gx: (ne - nw) * (1 - fz) + (se - sw) * fz,
    gz: (sw - nw) * (1 - fx) + (se - ne) * fx,
  };
}

// =============================================================================
// [LANDFORMS] Thermal erosion. heights 0..1; heightScale and worldSize in
// metres; angle in degrees; works at `resolution` like the droplets and adds
// the change back onto the full grid. Returns { heights, stats }.
// =============================================================================
// rate: how much of the excess slides per pass. Small rate + few passes =
// PARTIAL relaxation on purpose: real mountain faces are solid rock, far
// steeper than scree; only loose debris settles to the angle of repose. Run
// to completion, it planes whole mountains into flat-sided pyramids.
export async function thermalErosion(heightfield, { heightScale, worldSize, angle = 33, iterations = 40,
                                                    rate = 0.15, resolution = 513 }, onProgress = async () => {}) {
  const { size, heights } = heightfield;
  const R = Math.min(resolution, size);
  const before = resample(heights, size, R);
  const map = before.map((h) => h * heightScale);           // metres
  const cell = worldSize / (R - 1);                          // metres between texels
  // The largest height difference allowed between neighbours: straight
  // neighbours are 1 cell apart, diagonal ones sqrt(2).
  const tanAngle = Math.tan(angle * Math.PI / 180);
  const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    .map(([dx, dz]) => ({ offset: dz * R + dx, dx, dz, limit: tanAngle * cell * Math.hypot(dx, dz) }));
  const change = new Float32Array(R * R);
  let moved = 0;

  for (let it = 0; it < iterations; it++) {
    if (it % 10 === 0) await onProgress(it / iterations);
    change.fill(0);
    moved = 0;
    // Every texel looks at its 8 neighbours at the same time (changes go into
    // a separate array, applied after: no bias from the order we visit them).
    for (let z = 1; z < R - 1; z++) {
      for (let x = 1; x < R - 1; x++) {
        const i = z * R + x;
        const h = map[i];
        // How much too steep is it towards each lower neighbour?
        let totalExcess = 0, maxExcess = 0;
        for (const n of NEIGHBOURS) {
          const excess = h - map[i + n.offset] - n.limit;
          if (excess > 0) { totalExcess += excess; if (excess > maxExcess) maxExcess = excess; }
        }
        if (totalExcess === 0) continue;
        // Move a fraction of the biggest excess (never more than half: the
        // neighbour rises as we sink), shared in proportion to excess.
        const amount = rate * maxExcess;
        for (const n of NEIGHBOURS) {
          const excess = h - map[i + n.offset] - n.limit;
          if (excess > 0) change[i + n.offset] += amount * excess / totalExcess;
        }
        change[i] -= amount;
        moved += amount;
      }
    }
    for (let i = 0; i < R * R; i++) map[i] += change[i];
  }
  await onProgress(1);

  // The change, back to 0..1 units, added to the full grid (like the droplets).
  const delta = new Float32Array(R * R);
  for (let i = 0; i < R * R; i++) delta[i] = map[i] / heightScale - before[i];
  const fullDelta = R === size ? delta : resample(delta, R, size);
  const out = new Float32Array(heights.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(0, heights[i] + fullDelta[i]);
  return { heights: out, stats: { resolution: R, iterations, lastMoved: moved / (R * R) } };
}

// Erode a copy of `heightfield` ({size, heights 0..1}). Runs in batches and
// awaits onProgress(fraction) between them, so the page can show progress.
// Returns { heights (new Float32Array), map ({size, data: RG bytes}), stats }.
export async function erodeHeightfield(heightfield, options = {}, onProgress = async () => {}) {
  const o = { ...EROSION_DEFAULTS, ...options };
  const { size, heights } = heightfield;
  const R = o.resolution;

  // (1) Working copy, heights in texel units (see UNITS above).
  const toTexels = (R - 1) * o.heightToWidth;
  const before = resample(heights, size, R);
  const map = before.map((h) => h * toTexels);
  const flow = new Float32Array(R * R);
  const brush = makeBrush(o.radius);
  const random = mulberry32(o.seed ?? 1);

  // (2) The droplets.
  const droplets = Math.round(R * R * o.density);
  const batch = 20000;
  for (let n = 0; n < droplets; n++) {
    if (n % batch === 0) await onProgress(n / droplets);

    let x = random() * (R - 1), z = random() * (R - 1);
    let dirX = 0, dirZ = 0, speed = 1, water = 1, sediment = 0;

    for (let step = 0; step < o.lifetime; step++) {
      const xi = Math.floor(x), zi = Math.floor(z);
      const fx = x - xi, fz = z - zi;
      const here = heightAndGradient(map, R, x, z);
      flow[zi * R + xi] += 1;

      // Roll downhill (minus the gradient), keeping some of the old direction.
      dirX = dirX * o.inertia - here.gx * (1 - o.inertia);
      dirZ = dirZ * o.inertia - here.gz * (1 - o.inertia);
      const len = Math.hypot(dirX, dirZ);
      if (len < 1e-9) break;                    // flat: nowhere to go
      dirX /= len; dirZ /= len;                 // move exactly one texel
      x += dirX; z += dirZ;
      if (x < 0 || z < 0 || x >= R - 1 || z >= R - 1) break; // left the map

      const deltaH = heightAndGradient(map, R, x, z).height - here.height; // < 0: downhill

      // How much can it carry? Fast + wet + steeply downhill = a lot.
      const capacity = Math.max(-deltaH * speed * water * o.capacity, o.minCapacity);

      if (sediment > capacity || deltaH > 0) {
        // DEPOSIT at the old position, split over its 4 corner texels.
        // Going uphill: fill the hole behind it (at most what it carries).
        const amount = deltaH > 0 ? Math.min(deltaH, sediment) : (sediment - capacity) * o.depositSpeed;
        sediment -= amount;
        const i = zi * R + xi;
        map[i] += amount * (1 - fx) * (1 - fz);
        map[i + 1] += amount * fx * (1 - fz);
        map[i + R] += amount * (1 - fx) * fz;
        map[i + R + 1] += amount * fx * fz;
      } else {
        // ERODE around the old position with the brush. Never dig deeper
        // than the drop it just made (that would dig holes).
        const amount = Math.min((capacity - sediment) * o.erodeSpeed, -deltaH);
        for (const b of brush) {
          const bx = xi + b.dx, bz = zi + b.dz;
          if (bx < 0 || bz < 0 || bx >= R || bz >= R) continue;
          const j = bz * R + bx;
          const dig = Math.min(map[j], amount * b.w); // ... nor below zero
          map[j] -= dig;
          sediment += dig;
        }
      }

      // Faster downhill, slower uphill; a little water evaporates.
      speed = Math.sqrt(Math.max(0, speed * speed - deltaH * o.gravity));
      water *= 1 - o.evaporation;
    }
  }
  await onProgress(1);

  // (3) The change, back to 0..1 units, added to the FULL grid.
  const delta = new Float32Array(R * R);
  for (let i = 0; i < R * R; i++) delta[i] = map[i] / toTexels - before[i];
  const fullDelta = resample(delta, R, size);
  const out = new Float32Array(heights.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(0, heights[i] + fullDelta[i]);

  // (4) The erosion map, at working resolution: R = flow, G = sediment.
  // Flow is measured against the AVERAGE texel, logarithmically: 0 at the
  // average (an ordinary slope), 1 at 16x (a channel many droplets share). Sediment saturates at a quarter texel of height.
  let totalFlow = 0;
  for (let i = 0; i < flow.length; i++) totalFlow += flow[i];
  const meanFlow = Math.max(totalFlow / flow.length, 1e-6);
  const data = new Uint8Array(R * R * 2);
  for (let i = 0; i < R * R; i++) {
    const f = Math.log2(Math.max(flow[i], 1e-6) / meanFlow) / 4;
    data[i * 2] = Math.round(255 * Math.min(Math.max(f, 0), 1));
    const deposited = map[i] - before[i] * toTexels;          // texels
    data[i * 2 + 1] = Math.round(255 * Math.min(Math.max(deposited * 4, 0), 1));
  }

  return { heights: out, map: { size: R, data }, stats: { droplets, resolution: R } };
}
