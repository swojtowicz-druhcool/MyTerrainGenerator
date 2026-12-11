// =============================================================================
// [SHADOWS] This whole file is new.
// -----------------------------------------------------------------------------
// Until now, lighting was only "does this pixel FACE the sun?" (the dot product
// of normal and sun direction). A valley behind a mountain was lit as if the
// mountain wasn't there. A shadow asks a second question:
//
//     "walking from this point TOWARDS the sun, do I hit terrain?"
//
// Games usually answer it with a SHADOW MAP: draw the scene again from the
// sun's point of view, keep the depth, and compare. That works for anything
// (trees, buildings), but for a huge terrain it needs several maps at
// different scales ("cascades") and lots of tuning.
//
// A heightfield allows something simpler and exact: we know the height
// everywhere, so we can literally walk the ray across the heightmap:
//
//          sun
//            \        the ray climbs as it goes; the point is in shadow if
//             \  /\   the terrain is ever higher than the ray
//      ray ->  \/  \
//      ____*__/     \___
//          ^ this texel
//
// We do that for EVERY texel at once on the GPU, by drawing a single
// screen-covering triangle into a TEXTURE instead of the screen ("render to
// texture": a framebuffer with a texture attached). The fragment shader runs
// once per texel of that texture and writes how much sunlight reaches it,
// 0..1. The terrain shader then just looks it up. Cheap per frame; the map
// is rebuilt only when the sun, the height scale or the terrain changes.
//
// SOFT SHADOWS. The sun isn't a point: it's a disc. Near the edge of a shadow
// only part of the disc is hidden, so the edge is soft (the penumbra). While
// walking, we keep the SMALLEST angle between the ray and the terrain below it
// (height above terrain / distance). Below 0, the terrain hides the sun
// centre; around 0, it grazes it. smoothstep(-softness, softness, angle)
// turns that into a soft 0..1, with wider penumbras for distant blockers,
// as in reality.
//
// STEPS GROW WITH DISTANCE. Near the start we test every texel, further away
// we take bigger strides (5% of the distance travelled), so 160 steps can
// cross thousands of texels. Once the ray is above the highest possible
// terrain, nothing can block it: stop early.
//
// Not included: shadows from the detail noise (it isn't in the heightmap) and
// from objects. Those are what real shadow maps are for.
// =============================================================================

// A triangle big enough to cover the whole target. No vertex buffer: the
// corner positions come from gl_VertexID (0, 1, 2).
const FULLSCREEN_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) * 4 - 1), float((gl_VertexID >> 1) * 4 - 1));
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const SHADOW_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform highp sampler2D uHeightmap;  // R32F heights, 0..1 (as in renderer.js)
uniform int uGridSize;               // heightmap texels per side
uniform float uCellSize;             // metres between heightmap texels
uniform float uHeightScale;          // metres for height 1.0
uniform float uTexelsPerShadowTexel; // heightmap texels between shadow texels
uniform vec3 uSunDir;                // direction TO the sun, normalised
uniform float uSoftness;             // penumbra half-width (slope units)

out vec4 outLight;

float heightAt(ivec2 g) {
  g = clamp(g, ivec2(0), ivec2(uGridSize - 1));
  return texelFetch(uHeightmap, g, 0).r * uHeightScale;
}

// Bilinear height between texels (as in the terrain's vertex shader).
float heightBetween(vec2 t) {
  ivec2 i = ivec2(floor(t));
  vec2 f = t - floor(t);
  float a = heightAt(i),               b = heightAt(i + ivec2(1, 0));
  float c = heightAt(i + ivec2(0, 1)), d = heightAt(i + ivec2(1, 1));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  // Which heightmap position does this shadow-map texel stand for?
  vec2 start = (gl_FragCoord.xy - 0.5) * uTexelsPerShadowTexel;
  float h0 = heightBetween(start);

  // The ray, measured in heightmap texels horizontally:
  float horizontal = length(uSunDir.xz);
  if (horizontal < 1e-4) { outLight = vec4(1.0); return; }  // sun straight up
  vec2 dir = uSunDir.xz / horizontal;               // 1 texel along the ground
  float rise = uSunDir.y / horizontal * uCellSize;  // metres up per texel

  float minAngle = 1e9;   // smallest (ray height - terrain) / distance so far
  float d = 1.0;          // distance walked, in texels
  float maxIndex = float(uGridSize - 1);
  for (int i = 0; i < 160; i++) {
    vec2 p = start + dir * d;
    if (p.x < 0.0 || p.y < 0.0 || p.x > maxIndex || p.y > maxIndex) break; // left the map
    float rayHeight = h0 + d * rise;
    if (rayHeight > uHeightScale) break;  // above the highest possible peak: free
    // Near the start, small errors matter: interpolate. Further away, the
    // nearest texel is good enough and 4x cheaper.
    float terrain = d < 8.0 ? heightBetween(p) : heightAt(ivec2(p + 0.5));
    minAngle = min(minAngle, (rayHeight - terrain) / (d * uCellSize));
    d += max(1.0, d * 0.05);              // strides grow with distance
  }

  outLight = vec4(smoothstep(-uSoftness, uSoftness, minAngle));
}
`;

function compile(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shadow shader:\n' + gl.getShaderInfoLog(s));
  return s;
}

// Largest shadow map we make. Bigger = sharper shadows, slower to rebuild.
const MAX_SHADOW_SIZE = 2048;

export class TerrainShadows {
  constructor(gl) {
    this.gl = gl;
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, SHADOW_FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    this.program = program;
    this.uniforms = {};
    for (const name of ['uHeightmap', 'uGridSize', 'uCellSize', 'uHeightScale',
                        'uTexelsPerShadowTexel', 'uSunDir', 'uSoftness']) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    this.vao = gl.createVertexArray();      // empty: the triangle needs no buffers
    this.framebuffer = gl.createFramebuffer();
    this.texture = null;
    this.size = 0;
    this.key = '';                          // what the current map was made for
    this.lastMs = 0;
  }

  // Rebuild the map if anything it depends on changed. Returns true if rebuilt.
  update({ heightmap, gridSize, cellSize, heightScale, sunDir, softness, terrainVersion }) {
    const key = [terrainVersion, heightScale, ...sunDir, softness].join();
    if (key === this.key) return false;
    this.key = key;
    const gl = this.gl;
    const t0 = performance.now();

    // (1) The target texture: one byte (R8) per texel is plenty for 0..1.
    const size = Math.min(gridSize, MAX_SHADOW_SIZE);
    if (size !== this.size) {
      if (this.texture) gl.deleteTexture(this.texture);
      this.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      const levels = Math.floor(Math.log2(size)) + 1;
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.R8, size, size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.size = size;
    }

    // (2) Draw INTO the texture: attach it to a framebuffer and bind that
    // instead of the screen (null). The viewport must match the texture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
    gl.viewport(0, 0, size, size);
    gl.disable(gl.DEPTH_TEST);

    // (3) One triangle covering it: the fragment shader runs once per texel.
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, heightmap);
    gl.uniform1i(this.uniforms.uHeightmap, 0);
    gl.uniform1i(this.uniforms.uGridSize, gridSize);
    gl.uniform1f(this.uniforms.uCellSize, cellSize);
    gl.uniform1f(this.uniforms.uHeightScale, heightScale);
    gl.uniform1f(this.uniforms.uTexelsPerShadowTexel, (gridSize - 1) / (size - 1));
    gl.uniform3fv(this.uniforms.uSunDir, sunDir);
    gl.uniform1f(this.uniforms.uSoftness, softness);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // (4) Back to drawing on the screen; then mipmaps (R8 is renderable, so
    // the GPU can make them) so far-away shadows don't shimmer.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.generateMipmap(gl.TEXTURE_2D);

    // CPU time to SUBMIT the work. (The GPU does it in the background; the
    // "gpu frame" stat shows the real cost in the frame it happens.)
    this.lastMs = performance.now() - t0;
    return true;
  }
}
