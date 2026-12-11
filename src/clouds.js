// =============================================================================
// [CLOUDS] This whole file is new.
// -----------------------------------------------------------------------------
// Clouds are VOLUMES, not surfaces: there's no mesh to draw. Each pixel
// sends a ray through the cloud layer (a slab of air, e.g. 1500-2700 m up)
// and "ray-marches" it: small steps along the ray, and at each step it asks
// how dense the cloud is there and how much sunlight reaches that point.
// The same idea as the sky (atmosphere.js), but the density comes from noise.
//
// 1. THE SHAPE: a 3D NOISE TEXTURE (48x48x48, built once on the CPU here).
//      R = "Perlin-Worley" noise: Perlin noise (smooth blobs) remapped by
//          inverted Worley noise (cell noise: round bulges, like the
//          cauliflower tops of cumulus). The base shape.
//      G = finer Worley noise, to ERODE the edges into wisps.
//    It TILES (wraps around seamlessly), so one small texture repeats over
//    the whole sky. Coverage = which part of the noise counts as cloud: a
//    threshold. Clouds get narrower with height (domes), the wind moves the
//    noise.
//
// 2. THE LIGHT: at every step with cloud, a short second march TOWARDS THE
//    SUN says how much cloud the sunlight went through: Beer's law,
//    light = exp(-density x distance). So the sunny side of a cloud is
//    bright and the far side and the bottoms are dark grey. Light scatters
//    mostly FORWARD in clouds (the "phase function" again): looking towards
//    the sun, cloud edges glow (the silver lining). Plus sky light (ambient),
//    more at the top than at the bottom.
//
// 3. ACCUMULATE along the view ray, front to back: each step adds its light,
//    dimmed by the cloud in front of it ("transmittance" T), and T shrinks.
//    Stop early when T ~ 0 (nothing behind can be seen). The result per pixel
//    is (cloud light, T): final = scene x T + cloud light.
//
// 4. THE SCENE'S DEPTH: clouds and terrain can be in front of each other
//    (a mountain poking into a cloud, flying above the clouds). So the
//    terrain is now drawn into a FRAMEBUFFER (our own image) with a DEPTH
//    TEXTURE, and the cloud pass stops each ray at the terrain's distance.
//
// 5. CHEAPER: marching 40+ steps per pixel is expensive, so clouds are drawn
//    at half (or a quarter of) the screen resolution into their own texture,
//    then stretched over the scene (the COMPOSITE pass). Clouds are soft:
//    you hardly see the difference. The start of each ray is jittered a
//    little (per pixel), which turns step "banding" into fine noise.
//
// 6. CLOUD SHADOWS on the ground: the terrain shader looks up the cloud
//    density where the sun ray from that point crosses the middle of the
//    cloud layer. One texture lookup per pixel.
// =============================================================================
//
// =============================================================================
// [WEATHER] What changed in this file
// BEFORE: the march shader got the atmosphere's uniforms (sky light etc.).
// NOW: also the two new ones, uOvercast and uFlash (atmosphere.js): its sky
//   light (skyAmbient) greys under overcast and lights up in a lightning
//   flash, so the clouds do too. The weather presets (weather.js) drive the
//   cloud sliders.
// =============================================================================

export const CLOUD_NOISE_SIZE = 48;

// ---- CPU: the tileable 3D noise ------------------------------------------------
function makeRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Worley (cell) noise: scatter one random point in each of cells^3 cells; the
// value is the distance to the NEAREST point (in cell sizes). Tiles because
// cell indices wrap around. Returns 1 - distance: 1 at the points.
function worley(N, cells, seed) {
  const random = makeRandom(seed);
  const pts = new Float32Array(cells * cells * cells * 3);
  for (let i = 0; i < pts.length; i++) pts[i] = random();
  const out = new Float32Array(N * N * N);
  const k = cells / N;
  const wrap = new Int32Array(cells + 2);              // cell index -1..cells -> wrapped
  for (let i = -1; i <= cells; i++) wrap[i + 1] = (i + cells) % cells;
  for (let z = 0; z < N; z++) {
    const pz = (z + 0.5) * k, cz = Math.floor(pz);
    for (let y = 0; y < N; y++) {
      const py = (y + 0.5) * k, cy = Math.floor(py);
      for (let x = 0; x < N; x++) {
        const px = (x + 0.5) * k, cx = Math.floor(px);
        let best = 9;
        for (let dz = -1; dz <= 1; dz++) {
          const iz = cz + dz, rowZ = wrap[iz + 1] * cells;
          for (let dy = -1; dy <= 1; dy++) {
            const iy = cy + dy, rowY = (rowZ + wrap[iy + 1]) * cells;
            for (let dx = -1; dx <= 1; dx++) {
              const ix = cx + dx, j = (rowY + wrap[ix + 1]) * 3;
              const ex = ix + pts[j] - px, ey = iy + pts[j + 1] - py, ez = iz + pts[j + 2] - pz;
              const d = ex * ex + ey * ey + ez * ez;
              if (d < best) best = d;
            }
          }
        }
        out[(z * N + y) * N + x] = 1 - Math.min(Math.sqrt(best), 1);
      }
    }
  }
  return out;
}

// Tileable 3D gradient (Perlin) noise, `period` lattice cells per tile, about -1..1.
const GRADIENTS = [[1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, 1],
                   [1, 0, -1], [-1, 0, -1], [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]];
function perlin(N, period, seed) {
  const random = makeRandom(seed);
  const grad = new Uint8Array(period * period * period);
  for (let i = 0; i < grad.length; i++) grad[i] = Math.floor(random() * 12);
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const out = new Float32Array(N * N * N);
  const k = period / N;
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const px = x * k, py = y * k, pz = z * k;
    const x0 = Math.floor(px), y0 = Math.floor(py), z0 = Math.floor(pz);
    const fx = px - x0, fy = py - y0, fz = pz - z0;
    let sum = 0;
    for (let c = 0; c < 8; c++) {
      const dx = c & 1, dy = (c >> 1) & 1, dz = c >> 2;
      const g = GRADIENTS[grad[(((z0 + dz) % period) * period + (y0 + dy) % period) * period + (x0 + dx) % period]];
      const dot = g[0] * (fx - dx) + g[1] * (fy - dy) + g[2] * (fz - dz);
      const w = (dx ? fade(fx) : 1 - fade(fx)) * (dy ? fade(fy) : 1 - fade(fy)) * (dz ? fade(fz) : 1 - fade(fz));
      sum += w * dot;
    }
    out[(z * N + y) * N + x] = sum;
  }
  return out;
}

// RG8, N^3: R = Perlin-Worley (shape), G = Worley fbm (detail).
export function buildCloudNoise(N = CLOUD_NOISE_SIZE) {
  const p1 = perlin(N, 4, 11), p2 = perlin(N, 8, 12), p3 = perlin(N, 16, 13);
  const w1 = worley(N, 4, 21), w2 = worley(N, 8, 22), w3 = worley(N, 16, 23);
  const d1 = worley(N, 5, 31), d2 = worley(N, 10, 32), d3 = worley(N, 20, 33);
  const count = N * N * N;
  const data = new Uint8Array(count * 2);
  const shapes = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const perlinFbm = Math.min(Math.max((p1[i] + 0.5 * p2[i] + 0.25 * p3[i]) * 0.7 + 0.5, 0), 1);
    const worleyFbm = w1[i] * 0.625 + w2[i] * 0.25 + w3[i] * 0.125;
    // Perlin-Worley: remap Perlin from [worley - 1, 1] to [0, 1]: where the
    // Worley cells are, the Perlin blobs get pushed up = round, billowy.
    const shape = (perlinFbm - (worleyFbm - 1)) / (2 - worleyFbm);
    const detail = d1[i] * 0.625 + d2[i] * 0.25 + d3[i] * 0.125;
    shapes[i] = shape;
    data[i * 2 + 1] = Math.round(Math.min(Math.max(detail, 0), 1) * 255);
  }
  // Histogram equalization: replace each shape value by its RANK (0..1).
  // Then "shape > 1 - coverage" is true for exactly "coverage" of the
  // volume, so the Coverage slider means what it says.
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  order.sort((a, b) => shapes[a] - shapes[b]);
  for (let r = 0; r < count; r++) data[order[r] * 2] = Math.round((r / (count - 1)) * 255);
  return { size: N, data };
}

// ---- GLSL: cloud density, shared by the cloud pass and the terrain (shadows) ----
export const CLOUD_GLSL = `
uniform bool uClouds;
uniform mediump sampler3D uCloudNoise;
uniform float uCloudBase;       // metres
uniform float uCloudTop;        // metres
uniform float uCloudScale;      // metres per noise tile
uniform float uCloudCoverage;   // 0..1
uniform float uCloudSigma;      // extinction per metre at density 1
uniform vec3 uCloudOffset;      // wind: how far the clouds have moved (metres)

// 0..1 at world position p. detail = also erode with the fine noise.
float cloudDensity(vec3 p, bool detail) {
  float h = (p.y - uCloudBase) / (uCloudTop - uCloudBase);   // 0 bottom .. 1 top
  if (h <= 0.0 || h >= 1.0) return 0.0;
  vec3 q = (p + uCloudOffset) / uCloudScale;
  float shape = textureLod(uCloudNoise, q, 0.0).r;
  // Weather: the coverage varies over large areas (a 4x bigger lookup of the
  // same noise), so there are clear patches and cloudy patches.
  float weather = textureLod(uCloudNoise, q * 0.25 + 0.37, 0.0).r;
  float coverage = clamp(uCloudCoverage + (weather - 0.5) * 0.7, 0.0, 1.0);
  // Threshold: below it, no cloud. Higher up the threshold rises, so clouds
  // narrow towards the top (domes), with flat-ish bottoms.
  float threshold = 1.0 - coverage + 0.5 * h * h;
  float d = (shape - threshold) / max(1.0 - threshold, 0.05);
  d *= smoothstep(0.0, 0.08, h) * (1.0 - smoothstep(0.85, 1.0, h));
  if (detail && d > 0.0) {
    // Fine Worley noise eats away the edges (thin parts) more than the core.
    float g = textureLod(uCloudNoise, q * 5.0 + uCloudOffset / uCloudScale * 0.5, 0.0).g;
    d -= (1.0 - g) * 0.35 * (1.0 - clamp(d * 2.0, 0.0, 1.0));
  }
  return clamp(d, 0.0, 1.0);
}

// How much sunlight gets through the clouds to point p (terrain, water).
float cloudShadow(vec3 p, vec3 sunDir) {
  if (!uClouds || sunDir.y <= 0.01) return 1.0;
  float mid = 0.5 * (uCloudBase + uCloudTop);
  if (p.y >= mid) return 1.0;
  vec3 c = p + sunDir * ((mid - p.y) / sunDir.y);  // where the sun ray crosses the layer
  float d = cloudDensity(c, false);
  return exp(-d * uCloudSigma * (uCloudTop - uCloudBase) * 0.15);
}
`;

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) * 4 - 1), float((gl_VertexID >> 1) * 4 - 1));
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// The ray march. One pixel of the (smaller) cloud texture per run.
const CLOUD_FRAGMENT_SHADER = (ATMOSPHERE_GLSL) => `#version 300 es
precision highp float;
in vec2 vUv;
uniform highp sampler2D uSceneDepth;   // the terrain's depth buffer, as a texture
uniform mat4 uInverseViewProj;         // screen -> world (camera at the origin)
uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform float uMaxDistance;            // stop marching here (metres)
uniform vec3 uFogColor;                // atmosphere off: the old fog
uniform float uFogDensity;
${ATMOSPHERE_GLSL}
${CLOUD_GLSL}
out vec4 outColor;

// Henyey-Greenstein phase function, scaled so that "even in all directions" = 1.
float phaseHG(float mu, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(1.0 + g2 - 2.0 * g * mu, 1.5);
}

// "Interleaved gradient noise": a fixed per-pixel offset 0..1 whose
// neighbours differ a lot, so the banding turns into a fine, even pattern.
// (Changing it every frame would shimmer.)
float jitter(vec2 pixel) { return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715)))); }

void main() {
  // This pixel's view ray, and how far away the terrain is along it.
  vec2 ndc = vUv * 2.0 - 1.0;
  float depth = texture(uSceneDepth, vUv).r;
  vec4 far = uInverseViewProj * vec4(ndc, 1.0, 1.0);
  vec3 dir = normalize(far.xyz / far.w);
  float sceneDistance = 1e9;                       // sky: nothing in the way
  if (depth < 1.0) {
    vec4 hit = uInverseViewProj * vec4(ndc, depth * 2.0 - 1.0, 1.0);
    sceneDistance = length(hit.xyz / hit.w);
  }

  // Where does the ray cross the cloud layer (a flat slab)?
  float y = uCameraPos.y;
  float t0, t1;
  if (abs(dir.y) < 1e-4) {
    if (y < uCloudBase || y > uCloudTop) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
    t0 = 0.0; t1 = uMaxDistance;
  } else {
    float tb = (uCloudBase - y) / dir.y, tt = (uCloudTop - y) / dir.y;
    t0 = max(min(tb, tt), 0.0);
    t1 = max(tb, tt);
  }
  t1 = min(t1, min(sceneDistance, uMaxDistance));
  if (t1 <= t0) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }  // T = 1: no cloud

  // Light sources: the sun (coloured by the air when the atmosphere is on) and the sky.
  vec3 sunLight = uAtmosphere ? uSunColor : vec3(1.0, 0.95, 0.85);
  vec3 skyLight = uAtmosphere ? skyAmbient() : vec3(0.35, 0.42, 0.55);
  float mu = dot(dir, uSunDir);
  float phase = mix(phaseHG(mu, -0.2), phaseHG(mu, 0.55), 0.45);  // forward + some backward

  // Step sizes: small near where the ray enters the clouds, growing 8% per
  // step, but never more than 1/64 of the way through. Looking up through
  // the layer, that's even steps; looking sideways from INSIDE the layer
  // (a ray up to 40 km long), steps start small near the eye, where detail
  // matters, and grow far away.
  const int MAX_STEPS = 96;
  float minStep = (uCloudTop - uCloudBase) / 64.0;
  float maxStep = max((t1 - t0) / 64.0, minStep);
  float stepLength = minStep;
  float t = t0 + stepLength * jitter(gl_FragCoord.xy);           // jittered start
  float lightStep = (uCloudTop - uCloudBase) / 6.0 / max(uSunDir.y, 0.2);
  vec3 light = vec3(0.0);
  float T = 1.0;
  float distanceSum = 0.0, weightSum = 0.0;  // where the visible cloud is, on average

  for (int i = 0; i < MAX_STEPS; i++) {
    if (t > t1 || T < 0.01) break;
    stepLength = min(minStep + (t - t0) * 0.08, maxStep);
    vec3 p = uCameraPos + dir * t;
    float d = cloudDensity(p, true);
    if (d > 0.0) {
      // March towards the sun: how much cloud the sunlight crossed (Beer's law).
      float sunDepth = 0.0;
      for (int j = 1; j <= 5; j++) {
        vec3 q = p + uSunDir * (lightStep * float(j));
        sunDepth += cloudDensity(q, false) * lightStep;
      }
      // Real clouds are bright inside too: light bounces many times
      // ("multiple scattering"). A common cheap stand-in: also count a
      // weaker attenuation (as if the cloud were 4x thinner) at 60%.
      float toSun = max(exp(-sunDepth * uCloudSigma), 0.6 * exp(-sunDepth * uCloudSigma * 0.25));
      // "Powder" effect: the edges of a dense cloud facing the sun are a bit
      // darker than its insides scattering light around (a cheap approximation).
      float powder = 1.0 - exp(-d * uCloudSigma * 60.0);
      float h = (p.y - uCloudBase) / (uCloudTop - uCloudBase);
      vec3 L = sunLight * toSun * phase * mix(0.6, 1.0, powder) * 0.9 + skyLight * mix(0.9, 1.5, h);

      // This step: how much it lets through, how much light it adds.
      float stepT = exp(-d * uCloudSigma * stepLength);
      light += T * (1.0 - stepT) * L;
      distanceSum += t * T * (1.0 - stepT);
      weightSum += T * (1.0 - stepT);
      T *= stepT;
    }
    t += stepLength;
  }

  // Far away: clouds fade (they also get very thin on the screen, and the
  // march gets coarse), and the air in front of them hazes them like terrain.
  float alpha = 1.0 - T;
  float fade = 1.0 - smoothstep(uMaxDistance * 0.4, uMaxDistance, t0);
  alpha *= fade; light *= fade;
  if (weightSum > 0.0) {
    vec3 at = uCameraPos + dir * (distanceSum / weightSum);
    if (uAtmosphere) {
      // aerialPerspective(c) = c * Tair + haze * (1 - Tair); for a cloud
      // covering "alpha" of the pixel, the haze only covers that part too.
      vec3 hazeOnly = aerialPerspective(vec3(0.0), uCameraPos, at);
      vec3 tAir = aerialPerspective(vec3(1.0), uCameraPos, at) - hazeOnly;
      light = light * tAir + hazeOnly * alpha;
    } else {
      float fog = 1.0 - exp(-pow(length(at - uCameraPos) * uFogDensity, 2.0));
      light = mix(light, uFogColor * alpha, fog);
    }
  }
  outColor = vec4(light, 1.0 - alpha);   // rgb = cloud light, a = what still shows through
}
`;

// Final image = scene x T + cloud light.
const COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uCloudImage;
uniform vec2 uCloudTexel;                   // size of one cloud-image pixel (0..1 units)
out vec4 outColor;
void main() {
  vec3 scene = texture(uScene, vUv).rgb;
  // Four bilinear samples, half a cloud pixel diagonally around this one:
  // a small blur (3x3 "tent") that also smooths the jitter pattern.
  vec2 o = 0.5 * uCloudTexel;
  vec4 cloud = 0.25 * (texture(uCloudImage, vUv + vec2(-o.x, -o.y)) + texture(uCloudImage, vUv + vec2(o.x, -o.y)) +
                       texture(uCloudImage, vUv + vec2(-o.x, o.y)) + texture(uCloudImage, vUv + vec2(o.x, o.y)));
  outColor = vec4(scene * cloud.a + cloud.rgb, 1.0);
}
`;

function compile(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Cloud shader:\n' + gl.getShaderInfoLog(s));
  return s;
}
function program(gl, vs, fs, names) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  for (const n of names) u[n] = gl.getUniformLocation(p, n);
  return { p, u };
}

export const CLOUD_UNIFORMS = ['uClouds', 'uCloudNoise', 'uCloudBase', 'uCloudTop', 'uCloudScale',
                               'uCloudCoverage', 'uCloudSigma', 'uCloudOffset'];
export const CLOUD_NOISE_UNIT = 7; // texture unit of the noise

export class Clouds {
  constructor(gl, ATMOSPHERE_GLSL) {
    this.gl = gl;
    this.march = program(gl, FULLSCREEN_VERTEX_SHADER, CLOUD_FRAGMENT_SHADER(ATMOSPHERE_GLSL),
      ['uSceneDepth', 'uInverseViewProj', 'uCameraPos', 'uSunDir', 'uMaxDistance',
       'uFogColor', 'uFogDensity', 'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky', ...CLOUD_UNIFORMS,
       'uOvercast', 'uFlash']); // [WEATHER]
    this.composite = program(gl, FULLSCREEN_VERTEX_SHADER, COMPOSITE_FRAGMENT_SHADER, ['uScene', 'uCloudImage', 'uCloudTexel']);
    this.vao = gl.createVertexArray();
    this.width = 0; this.height = 0; this.scale = 0;
  }

  uploadNoise({ size, data }) {
    const gl = this.gl;
    this.noise = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.noise);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RG8, size, size, size, 0, gl.RG, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      gl.texParameteri(gl.TEXTURE_3D, wrap, gl.REPEAT);   // tiles
    }
    return data.length;
  }

  // The framebuffers, (re)made when the canvas or the cloud resolution changes.
  //   scene:   multisampled colour + depth (smooth edges, like the canvas)
  //   resolved: the same, as TEXTURES (a multisampled image can't be read by
  //            a shader; blitFramebuffer "resolves" it into these)
  //   cloud:   the small cloud image
  ensureTargets(width, height, scale) {
    const gl = this.gl;
    if (width === this.width && height === this.height && scale === this.scale) return;
    this.width = width; this.height = height; this.scale = scale;
    for (const o of this.objects || []) o.del(o.x);
    this.objects = [];
    const keep = (x, del) => { this.objects.push({ x, del }); return x; };
    const texture = (w, h, internal, format, type, filter) => {
      const t = keep(gl.createTexture(), (x) => gl.deleteTexture(x));
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };

    const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
    this.sceneFb = keep(gl.createFramebuffer(), (x) => gl.deleteFramebuffer(x));
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFb);
    const colorRb = keep(gl.createRenderbuffer(), (x) => gl.deleteRenderbuffer(x));
    gl.bindRenderbuffer(gl.RENDERBUFFER, colorRb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRb);
    const depthRb = keep(gl.createRenderbuffer(), (x) => gl.deleteRenderbuffer(x));
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);

    this.resolvedFb = keep(gl.createFramebuffer(), (x) => gl.deleteFramebuffer(x));
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.resolvedFb);
    this.sceneColor = texture(width, height, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneColor, 0);
    this.sceneDepth = texture(width, height, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.sceneDepth, 0);

    this.cloudWidth = Math.max(1, Math.round(width * scale));
    this.cloudHeight = Math.max(1, Math.round(height * scale));
    this.cloudFb = keep(gl.createFramebuffer(), (x) => gl.deleteFramebuffer(x));
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cloudFb);
    this.cloudImage = texture(this.cloudWidth, this.cloudHeight, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.cloudImage, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // Draw the scene into our framebuffer instead of the canvas.
  beginScene(scale) {
    const gl = this.gl;
    this.ensureTargets(gl.canvas.width, gl.canvas.height, scale);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFb);
    gl.viewport(0, 0, this.width, this.height);
  }

  // Shared cloud uniforms (CLOUD_GLSL) for any program; noise on unit 7.
  setUniforms(u, s) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + CLOUD_NOISE_UNIT);
    gl.bindTexture(gl.TEXTURE_3D, this.noise);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uCloudNoise, CLOUD_NOISE_UNIT);
    gl.uniform1i(u.uClouds, s.enabled ? 1 : 0);
    gl.uniform1f(u.uCloudBase, s.base);
    gl.uniform1f(u.uCloudTop, s.base + s.thickness);
    gl.uniform1f(u.uCloudScale, s.scale);
    gl.uniform1f(u.uCloudCoverage, s.coverage);
    gl.uniform1f(u.uCloudSigma, s.sigma);
    gl.uniform3fv(u.uCloudOffset, s.offset);
  }

  // Resolve the scene, march the clouds into the small image, composite to the canvas.
  finish({ inverseViewProj, cameraPos, sunDir, maxDistance, settings, atmosphere, fogColor, fogDensity }) {
    const gl = this.gl;
    const { width: w, height: h } = this;
    // 1. Resolve: multisampled -> textures (colour and depth).
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sceneFb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.resolvedFb);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);

    // 2. The ray march, into the small cloud image.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cloudFb);
    gl.viewport(0, 0, this.cloudWidth, this.cloudHeight);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    const { p, u } = this.march;
    gl.useProgram(p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneDepth);
    gl.uniform1i(u.uSceneDepth, 0);
    gl.uniformMatrix4fv(u.uInverseViewProj, false, inverseViewProj);
    gl.uniform3fv(u.uCameraPos, cameraPos);
    gl.uniform3fv(u.uSunDir, sunDir);
    gl.uniform1f(u.uMaxDistance, maxDistance);
    gl.uniform3fv(u.uFogColor, fogColor);
    gl.uniform1f(u.uFogDensity, fogDensity);
    if (atmosphere.enabled) atmosphere.object.setUniforms(u, true);
    else gl.uniform1i(u.uAtmosphere, 0);
    this.setUniforms(u, settings);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 3. Composite onto the canvas.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.composite.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneColor);
    gl.uniform1i(this.composite.u.uScene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.cloudImage);
    gl.uniform1i(this.composite.u.uCloudImage, 1);
    gl.uniform2f(this.composite.u.uCloudTexel, 1 / this.cloudWidth, 1 / this.cloudHeight);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }
}
