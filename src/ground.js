// =============================================================================
// [PLAYER] This whole file is new.
// -----------------------------------------------------------------------------
// The height of the ground the GPU DRAWS, computed on the CPU, so a character
// can stand on it.
//
// The drawn ground is not just the heightmap: the vertex shader blends the 4
// nearest texels (bilinear) and then adds DETAIL NOISE (detail.js), which can
// move it by several metres (Strength 0.5 at 32 km: 16 m for octave 0). Feet
// placed on the heightmap alone would float over every dip and sink into
// every bump. So this is a line-by-line copy of the shader's positionAt():
//
//     heightBetween(t)     the heightmap, bilinear          (renderer.js)
//   + detailHeight(t, d)   the same gradient noise octaves  (detail.js)
//   keepShore(...)         water on: noise can't cross the water level
//
// The noise uses the same integer hash as the GLSL (Math.imul is 32-bit
// unsigned multiply, like uint maths in the shader), so CPU and GPU agree to
// within float rounding.
//
// renderer.render() leaves what it used this frame in renderer.groundInfo
// (detail amplitude, octave count and fades, LOD camera, water): that's the
// "d" the octave fades depend on.
// =============================================================================

import { DETAIL_WAVELENGTH } from './detail.js';

// latticeGradient() from detail.js, in JS.
function latticeGradient(ix, iz) {
  const qx = (ix + 65536) >>> 0, qz = (iz + 65536) >>> 0;
  let h = (Math.imul(qx, 0x8da6b343) ^ Math.imul(qz, 0xd8163841)) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0; h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h = (h ^ (h >>> 12)) >>> 0; h = Math.imul(h, 0x297a2d39) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  const angle = h * (6.2831853 / 4294967296.0);
  return [Math.cos(angle), Math.sin(angle)];
}

// gradientNoise() from detail.js: the value only (no derivative needed here).
function gradientNoise(px, pz) {
  const ix = Math.floor(px), iz = Math.floor(pz);
  const fx = px - ix, fz = pz - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const ga = latticeGradient(ix, iz), gb = latticeGradient(ix + 1, iz);
  const gc = latticeGradient(ix, iz + 1), gd = latticeGradient(ix + 1, iz + 1);
  const va = ga[0] * fx + ga[1] * fz;
  const vb = gb[0] * (fx - 1) + gb[1] * fz;
  const vc = gc[0] * fx + gc[1] * (fz - 1);
  const vd = gd[0] * (fx - 1) + gd[1] * (fz - 1);
  return va + ux * (vb - va) + uz * (vc - va) + ux * uz * (va - vb - vc + vd);
}

function detailOctave(tx, tz, i) {
  const scale = 2 ** i;
  const n = gradientNoise(tx * scale / DETAIL_WAVELENGTH + i * 37.1, tz * scale / DETAIL_WAVELENGTH + i * 17.7);
  return n / scale;
}

// Everything the ground depends on. Rebuilt by main.js when the terrain
// changes; info (renderer.groundInfo) can change every frame.
export class Ground {
  constructor() { this.hf = null; }

  set({ heightfield, worldSize, heightScale, water, seaLevel = -1 }) {
    this.seaLevel = seaLevel; // 0..1, or -1: water off (until the renderer's groundInfo says)
    this.hf = heightfield;
    this.worldSize = worldSize;
    this.heightScale = heightScale;
    this.water = water || null; // water.js result .water: { size, surface }
    this.cellSize = heightfield ? worldSize / (heightfield.size - 1) : 1;
  }

  // Heightmap texel g, clamped (heightAt in the shader), in metres.
  texel(ix, iz) {
    const n = this.hf.size;
    ix = Math.min(Math.max(ix, 0), n - 1); iz = Math.min(Math.max(iz, 0), n - 1);
    return this.hf.heights[iz * n + ix] * this.heightScale;
  }

  heightBetween(tx, tz) {
    const ix = Math.floor(tx), iz = Math.floor(tz);
    const fx = tx - ix, fz = tz - iz;
    const a = this.texel(ix, iz), b = this.texel(ix + 1, iz);
    const c = this.texel(ix, iz + 1), d = this.texel(ix + 1, iz + 1);
    return (a + (b - a) * fx) * (1 - fz) + (c + (d - c) * fx) * fz;
  }

  detailHeight(tx, tz, d, info) {
    let h = 0;
    for (let i = 0; i < info.detailOctaves; i++) {
      const s = info.detailFade[i * 2], e = info.detailFade[i * 2 + 1];
      const w = 1 - Math.min(Math.max((d - s) / Math.max(e - s, 1e-3), 0), 1);
      if (w > 0) h += w * detailOctave(tx, tz, i);
    }
    return h * info.detailAmplitude;
  }

  waterSurfaceAt(tx, tz, seaLevel) {
    const w = this.water;
    const scale = (w.size - 1) / (this.hf.size - 1);
    const wx = tx * scale, wz = tz * scale;
    const ix = Math.floor(wx), iz = Math.floor(wz), fx = wx - ix, fz = wz - iz;
    const hi = w.size - 1;
    const at = (x, z) => Math.max(w.surface[Math.min(z, hi) * w.size + Math.min(x, hi)], seaLevel);
    const a = at(ix, iz), b = at(ix + 1, iz), c = at(ix, iz + 1), e = at(ix + 1, iz + 1);
    return ((a + (b - a) * fx) * (1 - fz) + (c + (e - c) * fx) * fz) * this.heightScale;
  }

  // Ground height in metres at world (x, z), as drawn this frame.
  // Also returns the water surface there (or -Infinity) for wading/swimming.
  sample(x, z, info) {
    if (!this.hf) return { ground: 0, water: -Infinity };
    const half = this.worldSize / 2;
    const tx = (x + half) / this.cellSize, tz = (z + half) / this.cellSize;
    const base = this.heightBetween(tx, tz);
    let ground = base, water = -Infinity;
    if (info && info.detailOctaves > 0) {
      const cam = info.lodCamera;
      const d = Math.hypot(x - cam[0], cam[1], z - cam[2]);
      const detail = this.detailHeight(tx, tz, d, info);
      ground = base + detail;
      if (info.keepShore && this.water) {
        const level = this.waterSurfaceAt(tx, tz, info.seaLevel);
        const gap = 0.3 + d * 0.003;
        const above = base - level;
        const k = Math.min(Math.max(Math.abs(above) / (0.25 * info.detailAmplitude + 0.01), 0), 1);
        ground = base + detail * k * k * (3 - 2 * k); // smoothstep
        const margin = Math.min(gap, Math.abs(above));
        ground = above > 0 ? Math.max(ground, level + margin) : Math.min(ground, level - margin);
      }
    }
    // (Before the first frame there's no info yet: the sea level from set().)
    const sea = info ? info.seaLevel : this.seaLevel;
    if (sea >= 0 && this.water) {
      const level = this.waterSurfaceAt(tx, tz, sea);
      if (level > base - 0.5) water = level;
    } else if (sea >= 0) {
      water = sea * this.heightScale;
    }
    return { ground, water };
  }

  // Surface normal from 4 nearby samples (for slope limits).
  normal(x, z, info, e = 0.5) {
    const hl = this.sample(x - e, z, info).ground, hr = this.sample(x + e, z, info).ground;
    const hd = this.sample(x, z - e, info).ground, hu = this.sample(x, z + e, info).ground;
    const nx = hl - hr, nz = hd - hu, ny = 2 * e;
    const len = Math.hypot(nx, ny, nz);
    return [nx / len, ny / len, nz / len];
  }
}
