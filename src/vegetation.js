// =============================================================================
// [TREE SHADOWS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: trees were lit by the terrain's shadow map, which only knows the
//   heightmap (shadows.js marches over it): hills shadowed trees, but trees
//   shadowed nothing.
// NOW: a classic SHADOW MAP for the trees, rendered from the sun:
//   1. drawShadows(): look at the trees FROM THE SUN with an orthographic
//      camera (the sun is so far away its rays are parallel) centred on
//      the player, and draw them with a depth-only program into a depth
//      texture (2048 x 2048). Each texel = the distance from the sun to the
//      first tree in that direction.
//   2. treeShadow(p) (TREE_SHADOW_GLSL, used by the terrain, trees and
//      grass): transform the pixel's position the same way; if the depth
//      texture holds something NEARER the sun than the pixel, a tree is in
//      between: shadow. 3 x 3 samples with hardware comparison
//      (sampler2DShadow) soften the edges.
//   The square is snapped to whole texels as the camera moves, otherwise
//   the shadow edges would crawl ("shimmer").
// =============================================================================
//
// =============================================================================
// [VEGETATION] This whole file is new: forests and grass.
// -----------------------------------------------------------------------------
// A 32 km world with a forest every few metres holds MILLIONS of trees. We
// can't store them, let alone draw them. Three ideas make it cheap:
//
// 1. TREES ONLY NEAR THE CAMERA, MADE ON THE FLY (the rain trick again).
//    One instanced draw: N x N instances, one per cell of a grid
//    (12 m cells) centred on the camera. The grid is snapped to the WORLD
//    (cell = floor(camera / 12 m) + offset), so as you fly, cells leave on one
//    side and come back on the other, but a given cell always holds the same
//    tree. Each instance (in the vertex shader):
//      - hashes its cell coordinates into random numbers: where in the cell,
//        how tall, which species, its rotation;
//      - finds the ground there: the SAME height function as the terrain's
//        vertex shader (heightmap + detail noise), so it stands on it;
//      - asks forestDensity() (below) whether a tree grows here, and keeps
//        itself if random < density. Otherwise all its vertices go to the
//        same off-screen point: no triangles, no pixels.
//    Nothing is stored on the CPU. The GPU recomputes it every frame (the
//    vertex shader runs per vertex, so this is wasteful, but simple; a real
//    engine would do it once per cell, in a compute shader).
//
// 2. ONE MESH, TWO SPECIES. The tree is 8 rings of 8 vertices (a "lathe"
//    shape). A ring's height and radius come from a PROFILE table: one for
//    conifers (a stack of cones: trunk, then three tiers getting narrower),
//    one for broadleaf trees (a short trunk, a round crown). Same vertices,
//    different table: the vertex shader picks one per tree. Normals come from
//    the profile's slope; a little random wobble per vertex makes the crowns
//    look less like turned wood.
//
// 3. FAR AWAY, FORESTS ARE A COLOUR. Beyond "Tree distance" the instances
//    shrink to nothing, and the TERRAIN shader paints the same
//    forestDensity() as a dark canopy colour, fading in over the same range.
//    From a distance that's all a forest is. Up close, the ground between
//    trees becomes forest floor (darker, browner).
//
// forestDensity() decides where forests grow, like real ones:
//    - in patches (noise at several sizes; "Forest cover" moves the threshold),
//    - below the TREE LINE (trees thin out and shrink towards it),
//    - not on slopes steeper than ~35 degrees, not on beaches or in water.
//    Low down: broadleaf trees; higher up: conifers.
//
// GRASS: the same trick with a smaller grid (0.5 m cells, ~60 m across),
// each instance a tuft of 4 blades (triangles, made from gl_VertexID: no
// buffers at all), bending in the wind. Drawn only when the camera is low.
//
// Lighting: like the terrain (sun x the terrain's shadow map x cloud shadow,
// sky light x the AO map, aerial perspective), plus "wrap" lighting for
// foliage (light comes through leaves, so the dark side isn't black) and a
// crude self-shadow: lower and inner parts of a crown are darker.
// =============================================================================

// ---- Shared GLSL: where forests grow (terrain shader + tree shader) --------
// Needs gradientNoise (detail.js DETAIL_GLSL).
export const VEGETATION_GLSL = `
uniform float uForestCover;   // 0..1: how much of the possible land is forest
uniform float uTreeLine;      // 0..1 of Height: no trees above
uniform float uTreeDistance;  // metres: instanced trees up to here, canopy colour beyond

// h01: height 0..1; ny: the (smooth) surface normal's y (1 = flat).
float forestDensity(vec2 xz, float h01, float ny) {
  float patches = gradientNoise(xz / 1500.0).x + 0.5 * gradientNoise(xz / 450.0 + 7.3).x
                + 0.25 * gradientNoise(xz / 120.0 + 3.1).x + 0.12 * gradientNoise(xz / 35.0 + 8.7).x; // ragged edges
  float threshold = 0.55 - 1.1 * uForestCover;
  float cover = smoothstep(threshold, threshold + 0.2, patches);
  float line = uTreeLine + 0.03 * gradientNoise(xz / 300.0 + 11.0).x;
  float below = 1.0 - smoothstep(line - 0.08, line, h01);   // thinning towards the tree line
  float notSteep = smoothstep(0.76, 0.86, ny);              // ~40 .. ~30 degrees
  return cover * below * notSteep;
}

// How much of the forest is broadleaf (low) rather than conifer (high).
float broadleafShare(float h01, vec2 xz) {
  return 1.0 - smoothstep(0.1, 0.25, h01 + 0.05 * gradientNoise(xz / 700.0 + 5.0).x);
}
`;

// ---- [TREE SHADOWS] Shared GLSL: is a tree between this point and the sun? --
export const TREE_SHADOW_GLSL = `
uniform bool uTreeShadows;
uniform highp sampler2DShadow uTreeShadowMap;
uniform mat4 uTreeShadowMatrix;   // world -> the sun's view (-1..1)
uniform float uTreeShadowDepth;   // metres covered by depth 0..1
// 1 = in the sun, 0 = behind a tree. bias (metres) keeps a surface from
// shadowing itself (its own depth, rounded, can be a little nearer).
float treeShadow(vec3 p, float bias) {
  if (!uTreeShadows) return 1.0;
  vec3 s = (uTreeShadowMatrix * vec4(p, 1.0)).xyz * 0.5 + 0.5;
  if (any(lessThan(s, vec3(0.0))) || any(greaterThan(s, vec3(1.0)))) return 1.0;
  s.z -= bias / uTreeShadowDepth;
  vec2 texel = 1.0 / vec2(textureSize(uTreeShadowMap, 0));
  float lit = 0.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++)
      lit += texture(uTreeShadowMap, vec3(s.xy + vec2(x, y) * texel, s.z));
  // Fade out at the square's edge (no hard line where the map ends).
  float edge = max(abs(s.x - 0.5), abs(s.y - 0.5)) * 2.0;
  return mix(lit / 9.0, 1.0, smoothstep(0.85, 1.0, edge));
}
`;

// ---- The ground, exactly as the terrain's vertex shader makes it ----------
// (A copy of heightBetween + detailHeight from renderer.js: the trees must
// use the same function, or they'd float or sink.)
const GROUND_GLSL = `
uniform highp sampler2D uHeightmap;
uniform int uGridSize;
uniform float uCellSize;
uniform float uHalfWorld;
uniform float uHeightScale;
uniform float uDetailAmplitude;
uniform int uDetailOctaves;
uniform vec2 uDetailFade[MAX_DETAIL_OCTAVES];
uniform vec3 uLodCameraPos;
uniform sampler2D uNormalMap;
uniform highp sampler2D uWaterMap;
uniform float uWaterScale;
uniform float uSeaLevel;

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
float detailHeight(vec2 t, float d) {
  float h = 0.0;
  for (int i = 0; i < uDetailOctaves; i++) {
    vec2 fade = uDetailFade[i];
    float w = 1.0 - clamp((d - fade.x) / max(fade.y - fade.x, 1e-3), 0.0, 1.0);
    if (w > 0.0) h += w * detailOctave(t, i).x;
  }
  return h * uDetailAmplitude;
}
// [SHORE FIX 2] Copies of waterSurfaceAt, shoreGap and keepShore from
// renderer.js: with water on, the terrain's detail noise can't push the
// ground across the water level, so the trees' ground must do the same.
float waterSurfaceAt(vec2 t) {
  vec2 w = t * uWaterScale;
  ivec2 hi = textureSize(uWaterMap, 0) - 1;
  ivec2 i = ivec2(floor(w));
  vec2 f = w - floor(w);
  float a = max(texelFetch(uWaterMap, min(i, hi), 0).r, uSeaLevel);
  float b = max(texelFetch(uWaterMap, min(i + ivec2(1, 0), hi), 0).r, uSeaLevel);
  float c = max(texelFetch(uWaterMap, min(i + ivec2(0, 1), hi), 0).r, uSeaLevel);
  float e = max(texelFetch(uWaterMap, min(i + ivec2(1, 1), hi), 0).r, uSeaLevel);
  return mix(mix(a, b, f.x), mix(c, e, f.x), f.y) * uHeightScale;
}
float shoreGap(float d) { return 0.3 + d * 0.003; }
float keepShore(float base, float detail, float level, float gap) {
  float above = base - level;
  // Near the water (heightmap within a quarter of the noise's height of
  // it) the noise fades out, so the bank meets the water smoothly; without
  // this, the clamp below cut a noise bump next to the shore into a cliff.
  float ground = base + detail * smoothstep(0.0, 0.25 * uDetailAmplitude + 0.01, abs(above));
  float margin = min(gap, abs(above));
  return above > 0.0 ? max(ground, level + margin) : min(ground, level - margin);
}
// t: heightmap texel coordinates; xz: world position.
float groundHeight(vec2 t, vec2 xz) {
  float d = distance(vec3(xz.x, 0.0, xz.y), uLodCameraPos);
  float base = heightBetween(t);
  float detail = uDetailOctaves > 0 ? detailHeight(t, d) : 0.0;
  // [SHORE FIX 2] seaLevel is -1 with water off (no water map then either).
  if (uSeaLevel >= 0.0 && uWaterScale > 0.0) return keepShore(base, detail, waterSurfaceAt(t), shoreGap(d));
  return base + detail;
}
vec3 groundNormal(vec2 t) {  // the normal map's (smooth) normal
  vec2 slope = texture(uNormalMap, (t + 0.5) / vec2(textureSize(uNormalMap, 0))).rg;
  return normalize(vec3(-slope.x * uHeightScale, uCellSize, -slope.y * uHeightScale));
}
// In (or right at the edge of) a lake, river or the sea? Compared with the
// HEIGHTMAP ground, without detail noise: on dry land the water map holds
// the nearest lake's level, a few metres below the heightmap (water.js),
// and the detail noise moves the ground by about as much, which made
// meadows next to lakes count as water.
bool inWater(vec2 t) {
  float base = heightBetween(t);
  if (base < uSeaLevel * uHeightScale + 1.0) return true;
  if (uWaterScale <= 0.0) return false;
  ivec2 hi = textureSize(uWaterMap, 0) - 1;
  float level = texelFetch(uWaterMap, clamp(ivec2(t * uWaterScale + 0.5), ivec2(0), hi), 0).r * uHeightScale;
  return level > base - 0.5;
}

const uint K1 = 0x8da6b343u, K2 = 0xd8163841u;
vec4 cellRandom(ivec2 c, uint salt) {   // 4 random numbers 0..1 for a grid cell
  uvec2 q = uvec2(c + 1048576);
  uint h = q.x * K1 ^ q.y * K2 ^ salt;
  vec4 r;
  for (int i = 0; i < 4; i++) {
    h ^= h >> 15; h *= 0x2c1b3c6du; h ^= h >> 12; h *= 0x297a2d39u; h ^= h >> 15;
    r[i] = float(h) / 4294967295.0;
  }
  return r;
}
`;

// ---- Trees ------------------------------------------------------------------
const TREE_VERTEX_SHADER = (DETAIL_GLSL) => `#version 300 es
precision highp float;
precision highp int;
#define MAX_DETAIL_OCTAVES 8
layout(location = 0) in vec2 aVertex;   // (around: 0..7, ring: 0..7)

uniform mat4 uViewProj;
uniform vec3 uCameraPos;
uniform int uGrid;           // instances per side
uniform float uSpacing;      // metres per cell
uniform float uTime;
uniform float uWind;         // m/s
uniform mat4 uCullViewProj;  // [TREE SHADOWS] the CAMERA's, also in the shadow pass
uniform vec2 uShadowReach;   // [TREE SHADOWS] shadow pass: where a tree's shadow ends (x, z offset); else 0

${DETAIL_GLSL}
${VEGETATION_GLSL}
${GROUND_GLSL}

out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out float vShade;            // 0 = bottom/inside of a crown .. 1 = top

// Roughly on the camera's screen? (A sphere of ~25 m around p.)
bool onScreen(vec3 p) {
  vec4 c = uCullViewProj * vec4(p, 1.0);
  return c.w > -25.0 && all(lessThanEqual(abs(c.xy), vec2(c.w * 1.1 + 50.0)));
}

// PROFILES: height (fraction of the tree's height) and radius (same units)
// of each ring. Rings 0-1: the trunk. Ring 2: the bottom edge of the crown
// (a little BELOW the trunk top: that band is the crown's underside).
const float CON_Y[8] = float[8](-0.05, 0.14, 0.12, 0.42, 0.38, 0.68, 0.64, 1.0);
const float CON_R[8] = float[8](0.025, 0.025, 0.21, 0.10, 0.17, 0.06, 0.11, 0.0);
const float BL_Y[8]  = float[8](-0.05, 0.34, 0.28, 0.45, 0.62, 0.80, 0.93, 1.0);
const float BL_R[8]  = float[8](0.035, 0.035, 0.22, 0.40, 0.44, 0.38, 0.24, 0.0);

void collapse() { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); } // outside the clip volume: no triangle

void main() {
  // Which cell: the grid is snapped to the world, centred on the camera.
  ivec2 base = ivec2(floor(uCameraPos.xz / uSpacing)) - uGrid / 2;
  ivec2 cell = base + ivec2(gl_InstanceID % uGrid, gl_InstanceID / uGrid);
  vec4 r = cellRandom(cell, 17u);
  vec4 r2 = cellRandom(cell, 91u);
  vec2 xz = (vec2(cell) + 0.15 + 0.7 * r.xy) * uSpacing;

  // Shrink to nothing near the edge of the tree distance (the terrain's
  // canopy colour fades in over the same range).
  float dist = length(xz - uCameraPos.xz);
  float edge = 1.0 - smoothstep(0.75 * uTreeDistance, uTreeDistance, dist);
  vec2 t = (xz + uHalfWorld) / uCellSize;
  if (edge <= 0.0 || any(lessThan(t, vec2(0.0))) || any(greaterThan(t, vec2(float(uGridSize - 1))))) { collapse(); return; }

  float ground = groundHeight(t, xz);
  // Cheap test first: is the tree on screen at all? (A sphere of ~25 m.)
  // [TREE SHADOWS] Always the camera's screen, also when drawing the view
  // from the sun: there, a tree counts if it OR the end of its shadow is
  // on screen (an off-screen tree can shadow what you see).
  bool visible = onScreen(vec3(xz.x, ground + 12.0, xz.y));
  if (!visible && uShadowReach != vec2(0.0)) visible = onScreen(vec3(xz.x + uShadowReach.x, ground, xz.y + uShadowReach.y));
  if (!visible) { collapse(); return; }

  float h01 = ground / uHeightScale;
  float density = forestDensity(xz, h01, groundNormal(t).y);
  if (r.z >= density || inWater(t)) { collapse(); return; }

  bool broadleaf = r2.x < broadleafShare(h01, xz);
  // Tall in the middle of a forest, smaller at its edges and near the tree line.
  float size = (broadleaf ? 10.0 + 9.0 * r.w : 13.0 + 15.0 * r.w) * (0.55 + 0.45 * smoothstep(0.0, 0.6, density)) * edge;

  int around = int(aVertex.x), ring = int(aVertex.y);
  float y = broadleaf ? BL_Y[ring] : CON_Y[ring];
  float rad = broadleaf ? BL_R[ring] : CON_R[ring];
  bool trunk = ring < 2;
  // Wobble the crown's rings a little (random per vertex) so it's not a perfect lathe shape.
  if (!trunk && ring < 7) rad *= 0.8 + 0.4 * fract(sin(float(around * 13 + ring * 7) + r2.y * 91.0) * 43758.5);
  // Odd rings turned half a step: a zig-zag silhouette instead of straight facets.
  float angle = (float(around) + 0.5 * float(ring & 1)) * 0.7853982 + r2.z * 6.2831853;
  vec2 dir = vec2(cos(angle), sin(angle));
  vec3 p = vec3(xz.x, ground, xz.y) + vec3(dir.x * rad, y, dir.y * rad) * size;
  // Wind: the top sways (more for the flexible broadleaf crowns).
  p.xz += vec2(0.8, 0.6) * y * y * size * 0.004 * uWind * (1.0 + 0.5 * sin(uTime * 1.7 + r2.w * 30.0));

  // Normal from the profile: perpendicular to the line between the rings
  // above and below (radius change dr over height change dy).
  int k0 = max(ring - 1, 0), k1 = min(ring + 1, 7);
  float dy = (broadleaf ? BL_Y[k1] - BL_Y[k0] : CON_Y[k1] - CON_Y[k0]);
  float dr = (broadleaf ? BL_R[k1] - BL_R[k0] : CON_R[k1] - CON_R[k0]);
  vNormal = trunk ? vec3(dir.x, 0.0, dir.y) : normalize(vec3(dir.x * dy, -dr, dir.y * dy));

  vec3 needles = vec3(0.08, 0.14, 0.07), leaves = vec3(0.08, 0.16, 0.05);
  vec3 colour = broadleaf ? leaves * vec3(0.85 + 0.4 * r2.y, 0.9 + 0.2 * r2.w, 1.0) : needles * (0.85 + 0.3 * r2.y);
  vColor = trunk ? vec3(0.17, 0.12, 0.08) : colour;
  vShade = trunk ? 0.35 : mix(0.45, 1.0, (y - 0.12) / 0.88);
  vWorldPos = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}
`;

// ---- Grass ------------------------------------------------------------------
const GRASS_VERTEX_SHADER = (DETAIL_GLSL) => `#version 300 es
precision highp float;
precision highp int;
#define MAX_DETAIL_OCTAVES 8

uniform mat4 uViewProj;
uniform vec3 uCameraPos;
uniform int uGrid;
uniform float uSpacing;
uniform float uTime;
uniform float uWind;
uniform float uSnowCover;

${DETAIL_GLSL}
${VEGETATION_GLSL}
${GROUND_GLSL}

out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out float vShade;

void collapse() { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); }

void main() {
  ivec2 base = ivec2(floor(uCameraPos.xz / uSpacing)) - uGrid / 2;
  ivec2 cell = base + ivec2(gl_InstanceID % uGrid, gl_InstanceID / uGrid);
  vec4 r = cellRandom(cell, 5u);
  vec2 xz = (vec2(cell) + r.xy) * uSpacing;
  float radius = 0.5 * float(uGrid) * uSpacing;
  float dist = length(xz - uCameraPos.xz);
  float edge = 1.0 - smoothstep(0.6 * radius, radius, dist);
  vec2 t = (xz + uHalfWorld) / uCellSize;
  if (edge <= 0.0) { collapse(); return; }

  float ground = groundHeight(t, xz);
  float h01 = ground / uHeightScale;
  vec3 n = groundNormal(t);
  // Grass: below the rock line, not steep, not in water or on the beach, less in forests, none under snow.
  float density = (1.0 - smoothstep(0.3, 0.36, h01)) * smoothstep(0.84, 0.9, n.y) * (1.0 - 0.6 * forestDensity(xz, h01, n.y))
                * (1.0 - uSnowCover);
  if (r.z >= density || inWater(t)) { collapse(); return; }

  // A tuft: 4 blades, each one triangle (base left, base right, tip).
  int blade = gl_VertexID / 3, corner = gl_VertexID % 3;
  float angle = r.w * 6.2831853 + float(blade) * 1.9;
  vec2 dir = vec2(cos(angle), sin(angle));          // which way the blade faces
  vec2 side = vec2(-dir.y, dir.x);
  vec2 spot = xz + side * (float(blade) - 1.5) * 0.06;
  float height = (0.3 + 0.4 * fract(r.w * 7.3 + float(blade) * 0.37)) * edge;
  vec3 p = vec3(spot.x, ground - 0.05, spot.y);
  if (corner < 2) p.xz += side * (corner == 0 ? -0.035 : 0.035);
  else {
    p.y += height;
    // The tip leans outwards and bends in the wind (waves rolling across).
    float gust = sin(uTime * 2.2 - dot(xz, vec2(0.25, 0.18))) * 0.5 + 0.5;
    p.xz += dir * height * 0.35 + vec2(0.8, 0.6) * height * (0.1 + 0.02 * uWind * gust);
  }
  vNormal = normalize(vec3(dir.x, 1.5, dir.y));
  float dry = smoothstep(0.15, 0.3, h01 + 0.1 * (r.y - 0.5));
  vec3 green = mix(vec3(0.11, 0.2, 0.06), vec3(0.22, 0.21, 0.1), dry);
  vColor = corner == 2 ? green * 1.5 : green;
  vShade = corner == 2 ? 1.0 : 0.6;
  vWorldPos = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}
`;

// ---- Fragment shader shared by trees and grass ------------------------------
const PLANT_FRAGMENT_SHADER = (ATMOSPHERE_GLSL, CLOUD_GLSL) => `#version 300 es
precision highp float;
uniform vec3 uCameraPos;
uniform vec3 uSunDir;          // the main light (sun or moon)
uniform float uHalfWorld;
uniform float uCellSize;
uniform bool uShadows;
uniform sampler2D uShadowMap;
uniform float uShadowScale;
uniform bool uUseAO;
uniform sampler2D uAO;
uniform float uAOScale;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uDaylight;
uniform bool uFilmic;
uniform float uSnowCover;
${ATMOSPHERE_GLSL}
${CLOUD_GLSL}
${TREE_SHADOW_GLSL}
in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in float vShade;
out vec4 outColor;

vec3 filmic(vec3 c) {
  vec3 over = max(c - 0.7, 0.0);
  return min(c, 0.7) + 0.3 * (1.0 - exp(-over / 0.3));
}

void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
  // Sun: "wrap" lighting (light shines through foliage: the far side isn't
  // black), times the terrain's shadow map and the clouds' shadow.
  float sunVisible = 1.0;
  if (uShadows) sunVisible = texture(uShadowMap, (texel * uShadowScale + 0.5) / vec2(textureSize(uShadowMap, 0))).r;
  sunVisible *= cloudShadow(vWorldPos, uSunDir);
  sunVisible *= treeShadow(vWorldPos, 2.5); // [TREE SHADOWS] other trees (and itself: the far side)
  float diffuse = max(dot(n, uSunDir) * 0.6 + 0.4, 0.0) * sunVisible * vShade;
  float skyVisible = uUseAO ? texture(uAO, (texel * uAOScale + 0.5) / vec2(textureSize(uAO, 0))).r : 1.0;
  float ambient = (0.5 + 0.5 * n.y) * skyVisible * vShade;

  // Snow on the upward-facing parts.
  vec3 albedo = mix(vColor, vec3(0.85, 0.88, 0.92), uSnowCover * smoothstep(0.2, 0.7, n.y) * 0.85);

  vec3 lit;
  if (uAtmosphere) lit = albedo * (uSunColor * diffuse + skyAmbient() * 0.72 * ambient);
  else lit = albedo * (vec3(1.0, 0.95, 0.85) * diffuse * uDaylight + vec3(0.25, 0.30, 0.40) * mix(0.1, 1.0, uDaylight) * ambient + uFlash * 0.5);

  vec3 color;
  if (uAtmosphere) color = aerialPerspective(lit, uCameraPos, vWorldPos);
  else {
    float fog = 1.0 - exp(-pow(length(vWorldPos - uCameraPos) * uFogDensity, 2.0));
    color = mix(lit, uFogColor, fog);
  }
  outColor = vec4(uFilmic ? filmic(color) : color, 1.0);
}
`;

// ---- [TREE SHADOWS] Depth only: the depth buffer is all the shadow map needs.
const DEPTH_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
out vec4 outColor;
void main() { outColor = vec4(1.0); } // (no colour attachment: discarded)
`;
export const TREE_SHADOW_SIZE = 2048;     // texels per side
export const TREE_SHADOW_UNIT = 9;        // texture unit (0-8 are the terrain's)
const SHADOW_DEPTH = 8000;                // metres of depth range (tall terrain, low sun)

// ---- The mesh: 8 rings x 8 vertices, 7 bands of quads between them ---------
function buildTreeMesh() {
  const AROUND = 8, RINGS = 8;
  const verts = [];
  for (let ring = 0; ring < RINGS; ring++) for (let a = 0; a < AROUND; a++) verts.push(a, ring);
  const indices = [];
  for (let ring = 0; ring < RINGS - 1; ring++) {
    for (let a = 0; a < AROUND; a++) {
      const i0 = ring * AROUND + a, i1 = ring * AROUND + (a + 1) % AROUND;
      const j0 = i0 + AROUND, j1 = i1 + AROUND;
      indices.push(i0, j0, i1, i1, j0, j1);
    }
  }
  return { verts: new Float32Array(verts), indices: new Uint16Array(indices) };
}

function compile(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Vegetation shader:\n' + gl.getShaderInfoLog(s));
  return s;
}

const UNIFORMS = ['uViewProj', 'uCameraPos', 'uGrid', 'uSpacing', 'uTime', 'uWind',
  'uForestCover', 'uTreeLine', 'uTreeDistance',
  'uHeightmap', 'uGridSize', 'uCellSize', 'uHalfWorld', 'uHeightScale',
  'uDetailAmplitude', 'uDetailOctaves', 'uDetailFade', 'uLodCameraPos', 'uNormalMap',
  'uWaterMap', 'uWaterScale', 'uSeaLevel',
  'uSunDir', 'uShadows', 'uShadowMap', 'uShadowScale', 'uUseAO', 'uAO', 'uAOScale',
  'uFogColor', 'uFogDensity', 'uDaylight', 'uFilmic', 'uSnowCover',
  'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky', 'uOvercast', 'uFlash',
  'uTreeShadows', 'uTreeShadowMap', 'uTreeShadowMatrix', 'uTreeShadowDepth', 'uCullViewProj', 'uShadowReach']; // [TREE SHADOWS]

export const TREE_SPACING = 12;   // metres per cell
export const GRASS_SPACING = 0.5;
export const GRASS_GRID = 128;    // 64 m across

export class Vegetation {
  constructor(gl, { ATMOSPHERE_GLSL, CLOUD_GLSL, CLOUD_UNIFORMS, DETAIL_GLSL }) {
    this.gl = gl;
    const make = (vs, fs = PLANT_FRAGMENT_SHADER(ATMOSPHERE_GLSL, CLOUD_GLSL)) => { // [TREE SHADOWS] fs
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
      gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      for (const name of [...UNIFORMS, ...CLOUD_UNIFORMS]) u[name] = gl.getUniformLocation(p, name);
      return { p, u };
    };
    this.tree = make(TREE_VERTEX_SHADER(DETAIL_GLSL));
    this.grass = make(GRASS_VERTEX_SHADER(DETAIL_GLSL));
    // [TREE SHADOWS] The same trees, depth only, for the view from the sun.
    this.treeDepth = make(TREE_VERTEX_SHADER(DETAIL_GLSL), DEPTH_FRAGMENT_SHADER);
    // A depth texture (no colour) to render into, read with comparison:
    // texture(sampler2DShadow, (x, y, depth)) = 1 if depth <= stored, else 0,
    // and LINEAR filtering blends 4 such answers (free soft edges).
    this.shadowTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, TREE_SHADOW_SIZE, TREE_SHADOW_SIZE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.shadowFb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTexture, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.shadowMatrix = null; // null = no tree shadows this frame

    const mesh = buildTreeMesh();
    this.treeIndexCount = mesh.indices.length;
    this.treeVao = gl.createVertexArray();
    gl.bindVertexArray(this.treeVao);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    this.grassVao = gl.createVertexArray(); // no attributes at all
    gl.bindVertexArray(null);
    this.stats = { treeInstances: 0, grassInstances: 0 };
  }

  // s: everything the shaders need (see renderer.js). The textures are
  // already bound by the terrain pass, on the units given in s.units.
  // [TREE SHADOWS] Render the trees' depth as seen from the sun (call
  // before the scene: it uses its own framebuffer). s as for draw(), plus
  // the textures bound on s.units. Returns false if there's no sun to cast them.
  drawShadows(s) {
    const gl = this.gl;
    this.shadowMatrix = null;
    const L = s.lightDir;
    if (!s.trees || L[1] < 0.03) return false;
    // The sun's camera: axes r, u across the square, L towards the sun.
    const len = (v) => Math.hypot(v[0], v[1], v[2]);
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let r = cross([0, 1, 0], L);
    if (len(r) < 1e-3) r = [1, 0, 0];
    r = r.map((v) => v / len(r));
    const u = cross(L, r);
    // Half-size of the square: the trees' ring, plus room for their shadows.
    const E = s.treeDistance + 60;
    const texel = 2 * E / TREE_SHADOW_SIZE;
    // Centre on the camera, SNAPPED to whole texels (no shimmering edges).
    const cx = Math.round(dot(s.cameraPos, r) / texel) * texel;
    const cy = Math.round(dot(s.cameraPos, u) / texel) * texel;
    const cz = dot(s.cameraPos, L);
    const D = SHADOW_DEPTH / 2;
    // Orthographic: clip = ((p.r - cx)/E, (p.u - cy)/E, -(p.L - cz)/D).
    // Column-major, like every matrix here: m[col * 4 + row].
    const m = new Float32Array([
      r[0] / E, u[0] / E, -L[0] / D, 0,
      r[1] / E, u[1] / E, -L[1] / D, 0,
      r[2] / E, u[2] / E, -L[2] / D, 0,
      -cx / E, -cy / E, cz / D, 1,
    ]);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFb);
    gl.viewport(0, 0, TREE_SHADOW_SIZE, TREE_SHADOW_SIZE);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.5, 2.0);   // push depths back a little: less self-shadowing "acne"
    const grid = Math.ceil(2 * s.treeDistance / TREE_SPACING);
    gl.useProgram(this.treeDepth.p);
    this.setCommon(this.treeDepth, { ...s, viewProj: m });
    // Where a ~25 m tree's shadow ends: away from the sun, longer when it's low (max 400 m).
    const flat = Math.max(Math.hypot(L[0], L[2]), 1e-3);
    const reach = Math.min(25 * flat / L[1], 400) / flat; // shadow length / |L.xz|
    gl.uniform2f(this.treeDepth.u.uShadowReach, -L[0] * reach, -L[2] * reach);
    gl.uniform1i(this.treeDepth.u.uGrid, grid);
    gl.uniform1f(this.treeDepth.u.uSpacing, TREE_SPACING);
    gl.bindVertexArray(this.treeVao);
    gl.drawElementsInstanced(gl.TRIANGLES, this.treeIndexCount, gl.UNSIGNED_SHORT, 0, grid * grid);
    gl.bindVertexArray(null);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.enable(gl.CULL_FACE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    this.shadowMatrix = m;
    return true;
  }

  // [TREE SHADOWS] The shadow uniforms of any program with TREE_SHADOW_GLSL
  // (the terrain's too). Binds the depth texture on TREE_SHADOW_UNIT.
  setShadowUniforms(u) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + TREE_SHADOW_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTexture);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uTreeShadowMap, TREE_SHADOW_UNIT);
    gl.uniform1i(u.uTreeShadows, this.shadowMatrix ? 1 : 0);
    if (this.shadowMatrix) gl.uniformMatrix4fv(u.uTreeShadowMatrix, false, this.shadowMatrix);
    gl.uniform1f(u.uTreeShadowDepth, SHADOW_DEPTH);
  }

  // Uniforms shared by the tree, grass and depth programs.
  setCommon({ u }, s) {
    const gl = this.gl;
    {
      gl.uniformMatrix4fv(u.uViewProj, false, s.viewProj);
      gl.uniformMatrix4fv(u.uCullViewProj, false, s.cullViewProj || s.viewProj); // [TREE SHADOWS]
      gl.uniform2f(u.uShadowReach, 0, 0);
      gl.uniform3fv(u.uCameraPos, s.cameraPos);
      gl.uniform1f(u.uTime, s.time % 10000);
      gl.uniform1f(u.uWind, s.wind);
      gl.uniform1f(u.uForestCover, s.forestCover);
      gl.uniform1f(u.uTreeLine, s.treeLine);
      gl.uniform1f(u.uTreeDistance, s.treeDistance);
      gl.uniform1i(u.uGridSize, s.gridSize);
      gl.uniform1f(u.uCellSize, s.cellSize);
      gl.uniform1f(u.uHalfWorld, s.halfWorld);
      gl.uniform1f(u.uHeightScale, s.heightScale);
      gl.uniform1f(u.uDetailAmplitude, s.detailAmplitude);
      gl.uniform1i(u.uDetailOctaves, s.detailOctaves);
      gl.uniform2fv(u.uDetailFade, s.detailFade);
      gl.uniform3fv(u.uLodCameraPos, s.lodCamera);
      gl.uniform1f(u.uWaterScale, s.waterScale);
      gl.uniform1f(u.uSeaLevel, s.seaLevel);
      gl.uniform3fv(u.uSunDir, s.lightDir);
      gl.uniform1i(u.uShadows, s.shadows ? 1 : 0);
      gl.uniform1f(u.uShadowScale, s.shadowScale);
      gl.uniform1i(u.uUseAO, s.useAO ? 1 : 0);
      gl.uniform1f(u.uAOScale, s.aoScale);
      gl.uniform3fv(u.uFogColor, s.fog);
      gl.uniform1f(u.uFogDensity, s.fogDensity);
      gl.uniform1f(u.uDaylight, s.daylight);
      gl.uniform1i(u.uFilmic, s.filmic ? 1 : 0);
      gl.uniform1f(u.uSnowCover, s.snowCover);
      const t = s.units;
      gl.uniform1i(u.uHeightmap, t.heightmap);
      gl.uniform1i(u.uNormalMap, t.normalMap);
      gl.uniform1i(u.uShadowMap, t.shadowMap);
      gl.uniform1i(u.uWaterMap, t.waterMap);
      gl.uniform1i(u.uAO, t.ao);
      s.setAtmosphere(u);
      s.setClouds(u);
      this.setShadowUniforms(u); // [TREE SHADOWS]
    }
  }

  draw(s) {
    const gl = this.gl;
    this.stats = { treeInstances: 0, grassInstances: 0, treeTriangles: this.treeIndexCount / 3 };
    const setCommon = (program) => this.setCommon(program, s);

    gl.disable(gl.CULL_FACE); // leaves and blades: both sides (the shader flips the normal)
    if (s.trees) {
      const grid = Math.ceil(2 * s.treeDistance / TREE_SPACING);
      gl.useProgram(this.tree.p);
      setCommon(this.tree);
      gl.uniform1i(this.tree.u.uGrid, grid);
      gl.uniform1f(this.tree.u.uSpacing, TREE_SPACING);
      gl.bindVertexArray(this.treeVao);
      // ======================================================
      //  EVERY tree in view: one draw call. grid x grid copies
      //  of the 112-triangle tree; most of them discard
      //  themselves in the vertex shader (no forest there).
      // ======================================================
      gl.drawElementsInstanced(gl.TRIANGLES, this.treeIndexCount, gl.UNSIGNED_SHORT, 0, grid * grid);
      this.stats.treeInstances = grid * grid;
    }
    if (s.grass) {
      gl.useProgram(this.grass.p);
      setCommon(this.grass);
      gl.uniform1i(this.grass.u.uGrid, GRASS_GRID);
      gl.uniform1f(this.grass.u.uSpacing, GRASS_SPACING);
      gl.bindVertexArray(this.grassVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 12, GRASS_GRID * GRASS_GRID); // 4 blades x 3 corners
      this.stats.grassInstances = GRASS_GRID * GRASS_GRID;
    }
    gl.bindVertexArray(null);
  }
}
