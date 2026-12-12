// =============================================================================
// [MATERIALS+LIGHT] This whole file is new: AMBIENT OCCLUSION from the heightmap.
// -----------------------------------------------------------------------------
// Sunlight comes from one direction: the shadow map handles it. But half of
// the light outdoors comes from the whole SKY (the blue dome, or the grey
// overcast). Until now every point got the same amount of sky light, as if
// it could see the whole sky. That's why valleys, gullies and the feet of
// cliffs looked as bright as open hilltops, and the land looked flat.
//
// A point at the bottom of a narrow valley sees only a strip of sky; the
// rest of its view is valley walls. "Ambient occlusion" (AO) = how much of
// the sky is hidden. We measure SKY VISIBILITY (1 = open sky, 0 = none):
//
//   For each texel, look in 16 directions. In each, walk outwards over the
//   heightmap (strides growing with distance, like the shadow map) and find
//   the HORIZON: the highest elevation angle h of the terrain in that
//   direction. Of that slice of the sky, the part above the horizon is
//   visible: 1 - sin(h) (for a horizon at 0 degrees, all of it; at 90, none).
//   Average the 16 directions.
//
// On a slope this also counts the hillside itself (uphill, the horizon is
// high), so it replaces "sky light depends on which way the surface faces".
// What a point doesn't see of the sky, it sees of the TERRAIN, which
// reflects some light too: the terrain shader adds that "bounce light"
// for the hidden part (1 - visibility).
//
// Like the shadow map it's a GPU pass into a texture (R8), but it doesn't
// depend on the sun: it's rebuilt only when the terrain or Height changes.
// It's the most expensive pass we run (16 directions x 32 steps per texel),
// which is fine once, and hopeless per frame at full resolution: that's
// exactly why it's "baked" into a texture.
// =============================================================================

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) * 4 - 1), float((gl_VertexID >> 1) * 4 - 1));
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const AO_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform highp sampler2D uHeightmap;  // R32F heights, 0..1
uniform int uGridSize;
uniform float uCellSize;             // metres between heightmap texels
uniform float uHeightScale;
uniform float uTexelsPerAoTexel;

out vec4 outVisibility;

float heightAt(ivec2 g) {
  g = clamp(g, ivec2(0), ivec2(uGridSize - 1));
  return texelFetch(uHeightmap, g, 0).r * uHeightScale;
}

float heightBetween(vec2 t) {
  ivec2 i = ivec2(floor(t));
  vec2 f = t - floor(t);
  float a = heightAt(i),               b = heightAt(i + ivec2(1, 0));
  float c = heightAt(i + ivec2(0, 1)), d = heightAt(i + ivec2(1, 1));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

const int DIRECTIONS = 16;
const int STEPS = 32;

void main() {
  vec2 start = (gl_FragCoord.xy - 0.5) * uTexelsPerAoTexel;
  float h0 = heightBetween(start) + 0.5; // half a metre up: the surface itself doesn't count
  float maxIndex = float(uGridSize - 1);
  // A small per-texel rotation of the 16 directions, so the pattern of
  // directions doesn't show as straight streaks.
  float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);

  float visible = 0.0;
  for (int k = 0; k < DIRECTIONS; k++) {
    float angle = (float(k) + jitter) * 6.2831853 / float(DIRECTIONS);
    vec2 dir = vec2(cos(angle), sin(angle));
    float maxTan = 0.0;                    // tangent of the horizon angle (0 = flat)
    float d = 1.0;
    for (int i = 0; i < STEPS; i++) {
      vec2 p = start + dir * d;
      if (p.x < 0.0 || p.y < 0.0 || p.x > maxIndex || p.y > maxIndex) break;
      float terrain = d < 6.0 ? heightBetween(p) : heightAt(ivec2(p + 0.5));
      maxTan = max(maxTan, (terrain - h0) / (d * uCellSize));
      d += max(1.0, d * 0.15);             // ~230 texels after 32 steps
    }
    visible += 1.0 - maxTan / sqrt(1.0 + maxTan * maxTan); // 1 - sin(horizon)
  }
  outVisibility = vec4(visible / float(DIRECTIONS));
}
`;

function compile(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('AO shader:\n' + gl.getShaderInfoLog(s));
  return s;
}

const MAX_AO_SIZE = 1024;

export class TerrainAO {
  constructor(gl) {
    this.gl = gl;
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, AO_FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    this.program = program;
    this.uniforms = {};
    for (const name of ['uHeightmap', 'uGridSize', 'uCellSize', 'uHeightScale', 'uTexelsPerAoTexel']) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    this.vao = gl.createVertexArray();
    this.framebuffer = gl.createFramebuffer();
    this.texture = null;
    this.size = 0;
    this.key = '';
    this.rebuilds = 0;
  }

  // Rebuild if the terrain or Height changed. Returns true if rebuilt.
  update({ heightmap, gridSize, cellSize, heightScale, terrainVersion }) {
    const key = [terrainVersion, heightScale].join();
    if (key === this.key) return false;
    this.key = key;
    const gl = this.gl;

    const size = Math.min(gridSize, MAX_AO_SIZE);
    if (size !== this.size) {
      if (this.texture) gl.deleteTexture(this.texture);
      this.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(size)) + 1, gl.R8, size, size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.size = size;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
    gl.viewport(0, 0, size, size);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, heightmap);
    gl.uniform1i(this.uniforms.uHeightmap, 0);
    gl.uniform1i(this.uniforms.uGridSize, gridSize);
    gl.uniform1f(this.uniforms.uCellSize, cellSize);
    gl.uniform1f(this.uniforms.uHeightScale, heightScale);
    gl.uniform1f(this.uniforms.uTexelsPerAoTexel, (gridSize - 1) / (size - 1));
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.rebuilds++;
    return true;
  }
}
