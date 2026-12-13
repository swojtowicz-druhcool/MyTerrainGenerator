// =============================================================================
// [LEAF FLICKER] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the leaf detail (cut-out leaves on the cards, holes and fine
//   shading on the crowns) was drawn at the same size at any distance.
//   Further away a leaf was smaller than a pixel: from one frame to the
//   next (camera or wind moving) it landed on a pixel or missed it, so the
//   crowns sparkled. And cards took their tree shadow per pixel, from a
//   card that faces the SUN in the shadow map but YOU on screen: a
//   speckle that moved whenever the cards turned to follow the camera.
// NOW:
//   - The leaf functions get the size of a pixel (fwidth: how much a value
//     changes from one pixel to the next) and drop detail that would be
//     smaller than ~2-4 pixels: card leaves grow and merge into one soft
//     cluster, crown holes and fine shading fade out. (Distance alone
//     can't do this: the pixel size also depends on the screen.)
//   - A card takes its tree shadow at its centre (vCardCentre), the same
//     point in both passes.
// =============================================================================
//
// =============================================================================
// [LEAF CARDS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: crowns were closed blobs; leaves were only a noise pattern on them
//   and a ragged cut at their edges.
// NOW: LEAF CARDS, small squares sticking out of the crowns:
//   - broadleaf: 7 per clump (35 per tree), mostly on the upper, outer side;
//     conifer: one needle spray at each branch tip (6 per tier, 30 per tree).
//   - Each card turns to FACE THE VIEWER (a "billboard"), so it's never seen
//     edge-on; in the shadow pass it faces the sun instead (uViewer).
//   - cardLeaf() cuts the leaves out of the card in the fragment shader: one
//     leaf (a pointed ellipse) per cell of a small grid, at a random spot
//     and angle, fewer towards the card's edge; needles are thin and point
//     outwards. Everything else is thrown away (discard), in the shadow
//     pass too, so the shadows show the leaves.
//   - Only within 300 m (they shrink away from 180 m): a SECOND, small draw
//     (drawCards) over the middle cells of the tree grid. Every instance runs
//     every vertex of its mesh even where no tree grows, so over all 40,000
//     cells the 260 card vertices would cost more than the trees.
// =============================================================================
//
// =============================================================================
// [TREE OVERHAUL] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: one 8 x 8 "lathe" mesh for both species, lit with faceted normals:
//   the crowns read as smooth turned lumps (rock, not leaves). And every
//   vertex worked out where its tree stands (ground, density, water...).
// NOW:
//   - NEW SHAPES (buildTreeMesh, TREE_VERTEX_SHADER). Broadleaf: a trunk
//     and 5 round CLUMPS (low-poly spheres) placed a bit randomly per
//     tree, so every crown has a lumpy, different outline. Conifer: a
//     trunk and 5 star-shaped TIERS of drooping branch tips, smaller
//     upwards. One mesh holds both species' parts; a tree collapses the
//     other species' parts.
//   - SOFT LIGHTING: a clump's normal is blended with the direction from
//     the crown's centre, so the crown is lit as ONE soft ball shaped by
//     its clumps. Inside and under the crown is darker; undersides still
//     get some light through the leaves.
//   - LEAVES WITHOUT TEXTURES (LEAF_GLSL): a 3D noise pattern in the tree's
//     own space makes light/dark leaf clusters, and RAGGED EDGES: where a
//     clump turns edge-on to the viewer, fragments are thrown away where
//     the pattern is low, so sky shows between clusters. The shadow pass
//     does the same as seen from the sun (dappled shadows). Looking
//     against the sun, light shines through the leaves.
//   - Colour varies per tree (lighter/darker, some yellower or bluer).
//   - PLACEMENT ONCE PER TREE (place(), PLACE_*_SHADER): a pass writes one
//     texel per tree (x, ground, z, size) into a small texture; the tree
//     vertices just read it. With ~3x more vertices per tree this is what
//     keeps it fast (the shadow pass reuses the same texture).
// =============================================================================
//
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

// [TREE OVERHAUL] A hash: 4 random numbers 0..1 per grid cell (on its own:
// the tree vertex shader needs it without the ground functions).
const CELL_RANDOM_GLSL = `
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

${CELL_RANDOM_GLSL}
`;

// ---- [TREE OVERHAUL] Placement: once per tree per frame -------------------
// BEFORE, every VERTEX of every tree worked out where its tree stands (ground
// height with detail noise, forest density, the water test...): the same
// answer ~100 times per tree, and once more in the shadow pass. Now a pass
// draws one full-screen triangle into a grid x grid texture, one texel per
// tree, and the fragment shader does that work ONCE:
//   texel = (x, ground, z, size); size > 0 broadleaf, < 0 conifer, 0 no tree.
// The tree vertices just read their texel (texelFetch). The texture is
// RGBA32UI holding the bits of the floats (floatBitsToUint): unlike float
// textures, integer ones can always be rendered to in WebGL2.
const PLACE_VERTEX_SHADER = `#version 300 es
void main() {  // one triangle that covers the whole target
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID >> 1) * 4 - 1);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;
const PLACE_FRAGMENT_SHADER = (DETAIL_GLSL) => `#version 300 es
precision highp float;
precision highp int;
#define MAX_DETAIL_OCTAVES 8
uniform vec3 uCameraPos;
uniform int uGrid;
uniform float uSpacing;
${DETAIL_GLSL}
${VEGETATION_GLSL}
${GROUND_GLSL}
out uvec4 outTree;

void main() {
  ivec2 idx = ivec2(gl_FragCoord.xy);
  ivec2 cell = ivec2(floor(uCameraPos.xz / uSpacing)) - uGrid / 2 + idx;
  vec4 r = cellRandom(cell, 17u);
  vec4 r2 = cellRandom(cell, 91u);
  vec2 xz = (vec2(cell) + 0.15 + 0.7 * r.xy) * uSpacing;
  outTree = uvec4(0u);   // no tree (size 0.0 is all zero bits)

  // Shrink to nothing near the edge of the tree distance (the terrain's
  // canopy colour fades in over the same range).
  float dist = length(xz - uCameraPos.xz);
  float edge = 1.0 - smoothstep(0.75 * uTreeDistance, uTreeDistance, dist);
  vec2 t = (xz + uHalfWorld) / uCellSize;
  if (edge <= 0.0 || any(lessThan(t, vec2(0.0))) || any(greaterThan(t, vec2(float(uGridSize - 1))))) return;
  float h01 = heightBetween(t) / uHeightScale;
  float density = forestDensity(xz, h01, groundNormal(t).y);
  if (r.z >= density || inWater(t)) return;
  bool broadleaf = r2.x < broadleafShare(h01, xz);
  // Tall in the middle of a forest, smaller at its edges and near the tree line.
  float size = (broadleaf ? 10.0 + 9.0 * r.w : 13.0 + 15.0 * r.w) * (0.55 + 0.45 * smoothstep(0.0, 0.6, density)) * edge;
  outTree = floatBitsToUint(vec4(xz.x, groundHeight(t, xz), xz.y, broadleaf ? size : -size));
}
`;

// ---- Trees ------------------------------------------------------------------
const TREE_VERTEX_SHADER = () => `#version 300 es
precision highp float;
precision highp int;
#define MAX_DETAIL_OCTAVES 8
layout(location = 0) in vec2 aPart;    // [TREE OVERHAUL] (kind, index), see below
layout(location = 1) in vec3 aShape;   // [TREE OVERHAUL] a point on the part's unit shape

uniform mat4 uViewProj;
uniform vec3 uCameraPos;
uniform int uGrid;           // instances per side
uniform float uSpacing;      // metres per cell
uniform float uTime;
uniform float uWind;         // m/s
uniform mat4 uCullViewProj;  // [TREE SHADOWS] the CAMERA's, also in the shadow pass
uniform vec2 uShadowReach;   // [TREE SHADOWS] shadow pass: where a tree's shadow ends (x, z offset); else 0
uniform highp usampler2D uTrees; // [TREE OVERHAUL] the placement texture
uniform int uSubGrid;        // [LEAF CARDS] 0: every cell; else only the middle uSubGrid x uSubGrid cells
uniform vec4 uViewer;        // [LEAF CARDS] the eye (xyz, w = 1) or the sun's direction (w = 0): cards face it

${CELL_RANDOM_GLSL}

out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out float vShade;            // 0 = bottom/inside of a crown .. 1 = top
out vec3 vShapeNormal;       // [TREE OVERHAUL] the part's own normal (ragged edges)
out vec3 vLocal;             // [TREE OVERHAUL] metres, in the tree (leaf pattern)
out float vLeaf;             // [TREE OVERHAUL] 1 foliage, 0 trunk; [LEAF CARDS] 2 leaf card, 3 needle card
out vec3 vCard;              // [LEAF CARDS] (x, y on the card -1..1, its random seed)
out vec3 vCardCentre;        // [LEAF FLICKER] a card's centre (world), where its shadow is looked up

void collapse() { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); } // outside the clip volume: no triangle

// Roughly on the camera's screen? (A sphere of ~25 m around p.)
bool onScreen(vec3 p) {
  vec4 c = uCullViewProj * vec4(p, 1.0);
  return c.w > -25.0 && all(lessThanEqual(abs(c.xy), vec2(c.w * 1.1 + 50.0)));
}

// [TREE OVERHAUL] The mesh holds the parts of BOTH species (see
// buildTreeMesh): aPart = (kind, index), aShape = a point on a unit shape.
//   kind 0: broadleaf trunk   aShape = (cos, 0 bottom / 1 top, sin)
//   kind 1: broadleaf clump   aShape = a point on a unit sphere; index = which clump
//   kind 2: conifer trunk     as kind 0
//   kind 3: conifer tier      aShape = (cos, what, sin), index = which tier;
//           what: 0 branch tip, 0.5 notch between tips, 1 apex, -1 centre underneath
//   [LEAF CARDS]
//   kind 4: broadleaf leaf card   aShape = (corner x, corner y, 0), index = which card
//   kind 5: conifer needle card   as kind 4
// Every tree uses the parts of its own species and collapses the others.
// All sizes below are fractions of the tree's height.
#define TIERS 5.0
#define CARDS_PER_CLUMP 7   // [LEAF CARDS] must match buildTreeMesh
#define CARDS_PER_TIER 6
#define CARD_NEAR 180.0     // [LEAF CARDS] cards shrink away between these distances (metres)
#define CARD_FAR 300.0

float rand1(float seed) { return fract(sin(seed * 12.9898 + 4.1) * 43758.5453); }

// Where broadleaf clump i sits (xyz) and its radius (w), for this tree.
vec4 clump(int i, float seed) {
  if (i == 0) return vec4(0.0, 0.60, 0.0, 0.29);                       // the core
  if (i == 4) return vec4(0.06 * (rand1(seed + 9.0) - 0.5), 0.80, 0.06 * (rand1(seed + 3.0) - 0.5), 0.19); // the top
  float a = float(i) * 2.0944 + 0.7 * rand1(seed + float(i));          // three around the side
  float out_ = 0.17 + 0.07 * rand1(seed + float(i) * 3.7);
  return vec4(cos(a) * out_, 0.48 + 0.12 * rand1(seed + float(i) * 5.3), sin(a) * out_, 0.2 + 0.06 * rand1(seed + float(i) * 7.1));
}

void main() {
  // [TREE OVERHAUL] Where this tree stands, worked out by the placement pass.
  // [LEAF CARDS] The cards' draw covers only the cells near the camera.
  int g = uSubGrid > 0 ? uSubGrid : uGrid;
  ivec2 idx = ivec2(gl_InstanceID % g, gl_InstanceID / g) + (uGrid - g) / 2;
  vec4 tree = uintBitsToFloat(texelFetch(uTrees, idx, 0));
  int kind = int(aPart.x + 0.5), index = int(aPart.y + 0.5);
  bool broadleaf = tree.w > 0.0;
  // No tree here, or this vertex belongs to the other species' parts.
  bool partBroadleaf = kind < 2 || kind == 4; // [LEAF CARDS]
  if (tree.w == 0.0 || broadleaf != partBroadleaf) { collapse(); return; }
  vec2 xz = tree.xz;
  float ground = tree.y, size = abs(tree.w);
  // [LEAF CARDS] Only near the camera: farther away a card is a few pixels.
  float cardScale = 1.0 - smoothstep(CARD_NEAR, CARD_FAR, distance(vec3(xz.x, ground, xz.y), uCameraPos));
  if (kind >= 4 && cardScale <= 0.0) { collapse(); return; }
  // Is the tree on screen at all? (A sphere of ~25 m.)
  // [TREE SHADOWS] Always the camera's screen, also when drawing the view
  // from the sun: there, a tree counts if it OR the end of its shadow is
  // on screen (an off-screen tree can shadow what you see).
  bool visible = onScreen(vec3(xz.x, ground + 12.0, xz.y));
  if (!visible && uShadowReach != vec2(0.0)) visible = onScreen(vec3(xz.x + uShadowReach.x, ground, xz.y + uShadowReach.y));
  if (!visible) { collapse(); return; }
  ivec2 cell = ivec2(floor(uCameraPos.xz / uSpacing)) - uGrid / 2 + idx;
  vec4 r2 = cellRandom(cell, 91u);
  float seed = r2.y * 97.0 + r2.w * 13.0;

  vec3 local;      // position, in tree heights, before turning
  vec3 n;          // the normal used for lighting
  vec3 shapeN;     // the part's own normal (for the ragged edges)
  float shade;     // 0 = deep inside the crown .. 1 = outside, on top
  float leaf = 1.0;
  vec2 corner = vec2(0.0);  // [LEAF CARDS] a card corner's offset, across the view (in tree heights)
  float cardSeed = 0.0;
  vec3 crownCentre = broadleaf ? vec3(0.0, 0.62, 0.0) : vec3(0.0, 0.55, 0.0);
  if (kind == 0 || kind == 2) {
    // Trunk: a tapering 6-sided prism, up into the crown.
    float top = kind == 0 ? 0.55 : 0.9;
    float rad = mix(kind == 0 ? 0.03 : 0.022, 0.008, aShape.y);
    local = vec3(aShape.x * rad, mix(-0.05, top, aShape.y), aShape.z * rad);
    n = shapeN = vec3(aShape.x, 0.0, aShape.z);
    shade = 0.35;
    leaf = 0.0;
  } else if (kind == 1) {
    // Broadleaf: one of 5 round clumps, a little flattened.
    vec4 c = clump(index, seed);
    local = c.xyz + aShape * vec3(1.0, 0.8, 1.0) * c.w;
    shapeN = normalize(aShape * vec3(1.0, 1.25, 1.0));
    // Light the crown as ONE soft ball, a little shaped by the clumps:
    // that's what reads as foliage (faceted normals read as rock).
    n = normalize(mix(shapeN, normalize(local - crownCentre), 0.6));
    // Inside and underneath the crown: less light gets there.
    float out_ = smoothstep(0.1, 0.42, length((local - crownCentre) * vec3(1.0, 1.3, 1.0)));
    shade = mix(0.35, 1.0, 0.55 * out_ + 0.45 * clamp((local.y - 0.3) / 0.6, 0.0, 1.0));
  } else if (kind == 4) {
    // [LEAF CARDS] Broadleaf: a leaf-cluster card sticking out of a clump,
    // mostly on its upper, outer side.
    vec4 c = clump(index % 5, seed);
    float h1 = rand1(seed + float(index) * 7.13), h2 = rand1(seed + float(index) * 3.31 + 1.7);
    float ang = h1 * 6.2831853;
    float y = mix(-0.35, 0.95, h2);
    vec3 dir = normalize(vec3(cos(ang) * sqrt(1.0 - y * y), y, sin(ang) * sqrt(1.0 - y * y)));
    local = c.xyz + dir * vec3(1.0, 0.8, 1.0) * c.w * 0.85;
    corner = aShape.xy * c.w * 0.6;
    shapeN = dir;
    n = normalize(mix(dir, normalize(local - crownCentre), 0.6));
    float out_ = smoothstep(0.1, 0.42, length((local - crownCentre) * vec3(1.0, 1.3, 1.0)));
    shade = mix(0.35, 1.0, 0.55 * out_ + 0.45 * clamp((local.y - 0.3) / 0.6, 0.0, 1.0));
    leaf = 2.0;
    cardSeed = h1 * 31.0 + h2 * 7.0;
  } else if (kind == 5) {
    // [LEAF CARDS] Conifer: a spray of needles at each branch tip.
    int tier = index / CARDS_PER_TIER, tip = index % CARDS_PER_TIER;
    float k = float(tier) / TIERS;
    float yb = 0.16 + 0.72 * k;
    float rb = (0.25 - 0.19 * k) * (0.9 + 0.2 * rand1(seed + float(tier)));
    float ang = float(tip) * 1.0471976;   // the tips of the tier's star
    vec2 dir = vec2(cos(ang), sin(ang));
    local = vec3(dir.x * rb * 0.75, yb + 0.0, dir.y * rb * 0.75);
    corner = aShape.xy * rb * 0.42;
    shapeN = normalize(vec3(dir.x, 0.6, dir.y));
    n = normalize(mix(shapeN, normalize(local - crownCentre + vec3(0.0, 0.2, 0.0)), 0.35));
    shade = mix(0.55, 1.0, local.y);
    leaf = 3.0;
    cardSeed = rand1(seed + float(index) * 5.7) * 31.0;
  } else {
    // Conifer: 5 star-shaped tiers of drooping branches, smaller upwards.
    float k = float(index) / TIERS;
    float yb = 0.16 + 0.72 * k;                           // the tier's lowest edge
    float ya = index == int(TIERS) - 1 ? 1.0 : yb + 0.27; // its apex
    float rb = (0.25 - 0.19 * k) * (0.9 + 0.2 * rand1(seed + float(index)));
    vec2 dir = aShape.xz;
    float what = aShape.y;
    if (what > 0.9) local = vec3(0.0, ya, 0.0);
    else if (what < -0.5) local = vec3(0.0, yb + 0.07, 0.0);
    else if (what > 0.25) local = vec3(dir.x * rb * 0.62, yb + 0.035, dir.y * rb * 0.62);   // notch: in and up
    else local = vec3(dir.x * rb, yb - 0.03, dir.y * rb);                                    // tip: droops
    shapeN = what < -0.5 ? vec3(0.0, -1.0, 0.0) : normalize(vec3(dir.x * (ya - yb), rb, dir.y * (ya - yb)));
    n = normalize(mix(shapeN, normalize(local - crownCentre + vec3(0.0, 0.2, 0.0)), 0.35));
    float part = what < -0.5 ? 0.25 : what > 0.9 ? 0.95 : what > 0.25 ? 0.6 : 1.0;
    shade = part * mix(0.55, 1.0, local.y);
  }

  // Turn the tree (random per tree), place it, sway the top in the wind.
  float a = r2.z * 6.2831853;
  mat2 turn = mat2(cos(a), sin(a), -sin(a), cos(a));
  local.xz = turn * local.xz;
  n.xz = turn * n.xz;
  shapeN.xz = turn * shapeN.xz;
  vec3 p = vec3(xz.x, ground, xz.y) + local * size;
  vCardCentre = p; // [LEAF FLICKER] (moved by the wind below, like the card)
  if (kind >= 4) {
    // [LEAF CARDS] The card faces the viewer (the eye, or the sun in the
    // shadow pass), so it's never seen edge-on, turned randomly in its plane.
    vec3 toViewer = uViewer.w > 0.5 ? normalize(uViewer.xyz - p) : uViewer.xyz;
    vec3 right = normalize(cross(abs(toViewer.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0), toViewer));
    vec3 up = cross(toViewer, right);
    float spin = cardSeed * 2.1;
    vec2 c2 = mat2(cos(spin), sin(spin), -sin(spin), cos(spin)) * corner;
    p += (right * c2.x + up * c2.y) * size * cardScale;
  }
  vec2 sway = vec2(0.8, 0.6) * local.y * local.y * size * 0.004 * uWind * (1.0 + 0.5 * sin(uTime * 1.7 + r2.w * 30.0));
  p.xz += sway;
  vCardCentre.xz += sway;

  vNormal = n;
  vShapeNormal = shapeN;
  vLocal = local * size + seed * 7.0;  // metres; the offset gives every tree its own leaf pattern
  vLeaf = leaf;
  vCard = vec3(aShape.xy, cardSeed);
  vec3 needles = vec3(0.08, 0.15, 0.075), leaves = vec3(0.1, 0.18, 0.055);
  // Per tree: lighter/darker, a few yellower (broadleaf) or bluer (conifer).
  vec3 colour = broadleaf ? mix(leaves, vec3(0.16, 0.17, 0.05), r2.y * r2.y) * (0.8 + 0.4 * r2.w)
                          : mix(needles, vec3(0.06, 0.11, 0.09), r2.y) * (0.85 + 0.3 * r2.w);
  vColor = leaf > 0.5 ? colour * (leaf > 2.5 ? 1.3 : leaf > 1.5 ? 1.1 : 1.0) : vec3(0.17, 0.12, 0.08);
  vShade = shade;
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
out vec3 vShapeNormal; // [TREE OVERHAUL] unused by grass (vLeaf = 0)
out vec3 vLocal;
out float vLeaf;
out vec3 vCard;        // [LEAF CARDS] unused by grass
out vec3 vCardCentre;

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
  vShapeNormal = vNormal; vLocal = vec3(0.0); vLeaf = 0.0; vCard = vec3(0.0); vCardCentre = p; // [TREE OVERHAUL] [LEAF CARDS]
  vWorldPos = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}
`;


// ---- [TREE OVERHAUL] Leaves without textures --------------------------------
// The crowns are closed blobs; what makes them read as FOLIAGE:
//  - a lumpy leaf pattern (3D noise in the tree's own space, in metres),
//    used for light and dark clusters;
//  - RAGGED EDGES: where a crown part turns away from the viewer (its edge
//    on screen), fragments are thrown away (discard) where the pattern is
//    low. The silhouette breaks into clusters with sky between them. The
//    shadow pass does the same as seen from the sun: dappled shadows.
//  Far away the clusters are smaller than a pixel and would flicker, so the
//  effect fades out with distance.
const LEAF_GLSL = `
float hash3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1) * 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float valueNoise3(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x),
                 mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x),
                 mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// [LEAF FLICKER] Detail smaller than a pixel can't be drawn: as anything
// moves (camera, wind) it lands on a pixel one frame and misses it the
// next, and flickers. So every pattern here takes the PIXEL'S SIZE (from
// fwidth: how much a value changes to the next pixel) and fades out detail
// that would be smaller than ~2-3 pixels. Bigger screens keep more detail.

// 0..1: leaf clusters (~0.5 m) with finer bumps. mpp: metres per pixel.
float leafPattern(vec3 local, float mpp) {
  float coarse = 1.0 - smoothstep(0.12, 0.3, mpp), fine = 1.0 - smoothstep(0.04, 0.1, mpp);
  return 0.5 + 0.65 * coarse * (valueNoise3(local * 1.8) - 0.5) + 0.35 * fine * (valueNoise3(local * 5.0 + 3.7) - 0.5);
}
// [LEAF CARDS] Is (uv) on a leaf of this card? Leaves are scattered on a
// grid (one per cell, random spot and angle), fewer towards the card's
// edge, so the card is a ragged cluster, not a square. needles: many
// thin ones pointing outwards. bright: a random brightness per leaf.
// [LEAF FLICKER] cellsPerPixel: when a leaf would be under ~4 pixels, the
// leaves grow until they merge into one soft cluster (no tiny gaps left).
bool cardLeaf(vec2 uv, float seed, bool needles, float uvPerPixel, out float bright) {
  bright = 1.0;
  if (dot(uv, uv) > 1.0) return false;
  float cells = needles ? 4.0 : 5.5;
  float merge = smoothstep(0.12, 0.35, uvPerPixel * cells);
  vec2 g = uv * cells;
  vec2 base = floor(g);
  for (int j = -1; j <= 1; j++)
    for (int i = -1; i <= 1; i++) {
      vec2 c = base + vec2(i, j);
      float h1 = hash3(vec3(c, seed)), h2 = hash3(vec3(c + 17.0, seed + 3.0));
      vec2 centre = c + 0.5 + 0.5 * (vec2(h1, h2) - 0.5);
      if (length(centre / cells) > 0.35 + 0.65 * h1 + 0.3 * merge) continue;   // thinner towards the edge
      float a = needles ? atan(centre.y, centre.x) + (h2 - 0.5) : h2 * 6.2831853;
      vec2 q = mat2(cos(a), -sin(a), sin(a), cos(a)) * (g - centre);
      float len = mix(needles ? 0.85 : 0.6, 1.0, merge), wid = mix(needles ? 0.16 : 0.3, 0.8, merge);
      // A leaf: an ellipse, pointed at both ends.
      float w = wid * (1.0 - 0.7 * abs(q.x) / len);
      if (abs(q.x) < len && abs(q.y) < w) { bright = mix(0.6 + 0.8 * h1, 1.0, merge); return true; } // [LEAF FLICKER] merged: no blotches
    }
  return false;
}

// Throw this fragment away? toViewer: unit vector to the eye (or the sun).
// [LEAF FLICKER] mpp: metres per pixel (was: the distance), so the holes fade
// out when they'd be under ~3 pixels, however far that is on this screen.
bool leafCut(vec3 shapeNormal, vec3 toViewer, vec3 local, float mpp) {
  float near = 1.0 - smoothstep(0.1, 0.22, mpp);
  float edge = 1.0 - abs(dot(normalize(shapeNormal), toViewer)); // 0 facing .. 1 edge-on
  float threshold = (edge * 1.25 - 0.3) * near;
  if (threshold <= 0.0) return false;   // facing us, or far: skip the noise (it's the slow part)
  return leafPattern(local, mpp) < threshold;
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
${LEAF_GLSL}
in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in float vShade;
in vec3 vShapeNormal; // [TREE OVERHAUL]
in vec3 vLocal;
in float vLeaf;
in vec3 vCard;   // [LEAF CARDS]
in vec3 vCardCentre; // [LEAF FLICKER]
out vec4 outColor;

vec3 filmic(vec3 c) {
  vec3 over = max(c - 0.7, 0.0);
  return min(c, 0.7) + 0.3 * (1.0 - exp(-over / 0.3));
}

void main() {
  vec3 toEye = normalize(uCameraPos - vWorldPos);
  // [LEAF FLICKER] Pixel sizes, worked out before any discard (derivatives
  // need all the neighbouring pixels to still be running).
  float mpp = length(fwidth(vLocal));
  float uvpp = length(fwidth(vCard.xy));
  float pattern = 0.5;
  float inside = 1.0;
  if (vLeaf > 1.5) {  // [LEAF CARDS] a card: only its leaves
    if (!cardLeaf(vCard.xy, vCard.z, vLeaf > 2.5, uvpp, pattern)) discard;
    pattern *= 0.5;
  } else if (vLeaf > 0.5) {  // [TREE OVERHAUL]
    if (leafCut(vShapeNormal, toEye, vLocal, mpp)) discard;
    pattern = leafPattern(vLocal, mpp);
    // Seen through a gap: the inside of the crown, dark.
    if (!gl_FrontFacing) inside = 0.6;
  }
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing && vLeaf < 0.5) n = -n;
  vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
  // Sun: "wrap" lighting (light shines through foliage: the far side isn't
  // black), times the terrain's shadow map and the clouds' shadow.
  float sunVisible = 1.0;
  if (uShadows) sunVisible = texture(uShadowMap, (texel * uShadowScale + 0.5) / vec2(textureSize(uShadowMap, 0))).r;
  sunVisible *= cloudShadow(vWorldPos, uSunDir);
  // [LEAF CARDS] cards face the eye here but the sun in the shadow map, so they need more bias.
  // [LEAF FLICKER] A card takes the shadow at its CENTRE, which is the same
  // point in the shadow map (where the card faces the sun) and here (where it
  // faces you): its own pixels no longer shadow it in a speckle that moves
  // as it turns to follow the camera.
  sunVisible *= treeShadow(vLeaf > 1.5 ? vCardCentre : vWorldPos, vLeaf > 1.5 ? 3.0 : 2.5); // [TREE SHADOWS] other trees (and itself: the far side)
  // [TREE OVERHAUL] Leaf clusters: bumps facing the light are brighter,
  // the gaps between them darker.
  float shade = vShade * inside * (vLeaf > 0.5 ? 0.6 + 0.8 * pattern : 1.0);
  float diffuse = max(dot(n, uSunDir) * 0.6 + 0.4, 0.0) * sunVisible * shade;
  // Light shining THROUGH leaves towards the eye (looking against the sun).
  if (vLeaf > 0.5) diffuse += 0.35 * pow(max(dot(-toEye, uSunDir), 0.0), 4.0) * sunVisible * inside * pattern;
  float skyVisible = uUseAO ? texture(uAO, (texel * uAOScale + 0.5) / vec2(textureSize(uAO, 0))).r : 1.0;
  // (Foliage: light also comes through the leaves and bounces between
  // them, so even the underside sees some sky.) [TREE OVERHAUL]
  float ambient = max(0.5 + 0.5 * n.y, vLeaf > 0.5 ? 0.45 : 0.0) * skyVisible * shade;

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
// [TREE OVERHAUL] ...cut like the leaves, but as seen from the sun.
const DEPTH_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform vec3 uSunDir;
uniform vec3 uCameraPos;
${LEAF_GLSL}
in vec3 vWorldPos;
in vec3 vShapeNormal;
in vec3 vLocal;
in float vLeaf;
in vec3 vCard;   // [LEAF CARDS]
in vec3 vCardCentre; // [LEAF FLICKER]
out vec4 outColor;
void main() {
  float bright;
  float mpp = length(fwidth(vLocal)), uvpp = length(fwidth(vCard.xy)); // [LEAF FLICKER] per shadow-map texel
  if (vLeaf > 1.5 && !cardLeaf(vCard.xy, vCard.z, vLeaf > 2.5, uvpp, bright)) discard;
  if (vLeaf > 0.5 && vLeaf < 1.5 && leafCut(vShapeNormal, uSunDir, vLocal, mpp)) discard;
  outColor = vec4(1.0); // (no colour attachment: thrown away)
}
`;
export const TREE_SHADOW_SIZE = 2048;     // texels per side
export const TREE_SHADOW_UNIT = 9;        // texture unit (0-8 are the terrain's)
const TREE_PLACE_UNIT = 10;               // [TREE OVERHAUL] the placement texture
const SHADOW_DEPTH = 8000;                // metres of depth range (tall terrain, low sun)

// ---- [TREE OVERHAUL] The mesh: both species' parts in one buffer --------
// Per vertex: aPart (kind, index) and aShape (see the vertex shader).
function buildTreeMesh() {
  const part = [], shape = [], indices = [];
  const vertex = (kind, index, x, y, z) => { part.push(kind, index); shape.push(x, y, z); return part.length / 2 - 1; };
  // A trunk: 6 sides, 2 rings.
  const trunk = (kind) => {
    const first = part.length / 2;
    for (let ring = 0; ring < 2; ring++)
      for (let a = 0; a < 6; a++) vertex(kind, 0, Math.cos(a * Math.PI / 3), ring, Math.sin(a * Math.PI / 3));
    for (let a = 0; a < 6; a++) {
      const i0 = first + a, i1 = first + (a + 1) % 6;
      indices.push(i0, i0 + 6, i1, i1, i0 + 6, i1 + 6);
    }
  };
  trunk(0);
  // 5 broadleaf clumps: low-poly spheres, 3 rings of 6 plus the poles.
  for (let c = 0; c < 5; c++) {
    const bottom = vertex(1, c, 0, -1, 0);
    const ring0 = part.length / 2;
    for (let ring = 0; ring < 3; ring++) {
      const lat = (ring - 1) * Math.PI / 4;
      for (let a = 0; a < 6; a++) {
        const lon = (a + 0.5 * (ring & 1)) * Math.PI / 3; // odd rings turned half a step
        vertex(1, c, Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
      }
    }
    const top = vertex(1, c, 0, 1, 0);
    for (let a = 0; a < 6; a++) {
      const b = (a + 1) % 6;
      // (Counter-clockwise seen from outside: the front face is outside.)
      indices.push(bottom, ring0 + a, ring0 + b);
      indices.push(top, ring0 + 12 + b, ring0 + 12 + a);
      for (let ring = 0; ring < 2; ring++) {
        const lo = ring0 + ring * 6, hi = lo + 6;
        // Odd/even rings are offset, so the quads are split along the zig-zag.
        if (ring === 0) indices.push(lo + a, hi + a, lo + b, hi + a, hi + b, lo + b);
        else indices.push(lo + a, hi + b, lo + b, hi + b, lo + a, hi + a);
      }
    }
  }
  trunk(2);
  // 5 conifer tiers: a star of 6 branch tips and 6 notches, an apex, and a
  // centre underneath.
  for (let t = 0; t < 5; t++) {
    const ring0 = part.length / 2;
    for (let k = 0; k < 12; k++) {
      const a = k * Math.PI / 6;
      vertex(3, t, Math.cos(a), k & 1 ? 0.5 : 0, Math.sin(a));
    }
    const apex = vertex(3, t, 0, 1, 0), under = vertex(3, t, 0, -1, 0);
    for (let k = 0; k < 12; k++) {
      const i0 = ring0 + k, i1 = ring0 + (k + 1) % 12;
      indices.push(apex, i1, i0, under, i0, i1);
    }
  }
  // [LEAF CARDS] Quads: 5 clumps x 7 leaf cards, 5 tiers x 6 needle cards.
  const card = (kind, index) => {
    const i = vertex(kind, index, -1, -1, 0);
    vertex(kind, index, 1, -1, 0); vertex(kind, index, 1, 1, 0); vertex(kind, index, -1, 1, 0);
    indices.push(i, i + 1, i + 2, i, i + 2, i + 3);
  };
  // They go in their own index range: drawn by a second, smaller draw.
  const treeIndices = indices.length;
  for (let c = 0; c < 5 * 7; c++) card(4, c);   // CARDS_PER_CLUMP
  for (let c = 0; c < 5 * 6; c++) card(5, c);   // CARDS_PER_TIER
  return { part: new Float32Array(part), shape: new Float32Array(shape), indices: new Uint16Array(indices),
    treeIndices, cardIndices: indices.length - treeIndices };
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
  'uTreeShadows', 'uTreeShadowMap', 'uTreeShadowMatrix', 'uTreeShadowDepth', 'uCullViewProj', 'uShadowReach', // [TREE SHADOWS]
  'uTrees', // [TREE OVERHAUL]
  'uViewer', 'uSubGrid']; // [LEAF CARDS]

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
    this.tree = make(TREE_VERTEX_SHADER());
    this.grass = make(GRASS_VERTEX_SHADER(DETAIL_GLSL));
    // [TREE SHADOWS] The same trees, depth only, for the view from the sun.
    this.treeDepth = make(TREE_VERTEX_SHADER(), DEPTH_FRAGMENT_SHADER);
    // [TREE OVERHAUL] Where every tree stands: one texel per tree (place()).
    this.placer = make(PLACE_VERTEX_SHADER, PLACE_FRAGMENT_SHADER(DETAIL_GLSL));
    this.placeTexture = null;
    this.placeGrid = 0;
    this.placeFb = gl.createFramebuffer();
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
    this.treeIndexCount = mesh.treeIndices;  // [LEAF CARDS] trunks + crowns
    this.cardIndexCount = mesh.cardIndices;  // [LEAF CARDS] the cards, after them in the index buffer
    this.cardOffset = mesh.treeIndices * 2;  // (bytes: 16-bit indices)
    this.treeVao = gl.createVertexArray();
    gl.bindVertexArray(this.treeVao);
    // [TREE OVERHAUL] two attributes: aPart, aShape
    [[mesh.part, 2], [mesh.shape, 3]].forEach(([data, size], location) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    });
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    this.grassVao = gl.createVertexArray(); // no attributes at all
    gl.bindVertexArray(null);
    this.stats = { treeInstances: 0, grassInstances: 0 };
  }

  // s: everything the shaders need (see renderer.js). The textures are
  // already bound by the terrain pass, on the units given in s.units.
  // [LEAF CARDS] The leaf cards: a second draw, only over the cells within
  // CARD_FAR (300 m) of the camera. (Every instance runs every vertex of
  // its mesh, even where no tree grows: over all 40,000 cells the cards
  // would cost more than the trees.) The tree VAO and program must be bound.
  drawCards(program, grid) {
    const gl = this.gl;
    const sub = Math.min(grid, 2 * Math.ceil(300 / TREE_SPACING) + 2);
    gl.uniform1i(program.u.uSubGrid, sub);
    gl.drawElementsInstanced(gl.TRIANGLES, this.cardIndexCount, gl.UNSIGNED_SHORT, this.cardOffset, sub * sub);
    gl.uniform1i(program.u.uSubGrid, 0);
    return sub * sub;
  }

  // [TREE OVERHAUL] Work out where every tree stands, once per frame (call
  // before drawShadows() and draw(); the heightmap, normal map and water
  // map must be bound on s.units).
  place(s) {
    const gl = this.gl;
    if (!s.trees) return;
    const grid = Math.ceil(2 * s.treeDistance / TREE_SPACING);
    if (grid !== this.placeGrid) { // (re)make the texture when "Tree distance" changes
      if (this.placeTexture) gl.deleteTexture(this.placeTexture);
      this.placeTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.placeTexture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, grid, grid);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.placeFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.placeTexture, 0);
      this.placeGrid = grid;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.placeFb);
    gl.viewport(0, 0, grid, grid);
    const depthTest = gl.isEnabled(gl.DEPTH_TEST), blend = gl.isEnabled(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.placer.p);
    this.setCommon(this.placer, s);
    gl.uniform1i(this.placer.u.uGrid, grid);
    gl.uniform1f(this.placer.u.uSpacing, TREE_SPACING);
    gl.bindVertexArray(this.grassVao); // (no attributes)
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    if (depthTest) gl.enable(gl.DEPTH_TEST);
    if (blend) gl.enable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
  }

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
    gl.uniform4f(this.treeDepth.u.uViewer, L[0], L[1], L[2], 0); // [LEAF CARDS] cards face the sun here
    gl.uniform1i(this.treeDepth.u.uGrid, grid);
    gl.uniform1f(this.treeDepth.u.uSpacing, TREE_SPACING);
    gl.bindVertexArray(this.treeVao);
    gl.drawElementsInstanced(gl.TRIANGLES, this.treeIndexCount, gl.UNSIGNED_SHORT, 0, grid * grid);
    this.drawCards(this.treeDepth, grid); // [LEAF CARDS]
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
      gl.uniform1i(u.uSubGrid, 0);
      gl.uniform4f(u.uViewer, s.cameraPos[0], s.cameraPos[1], s.cameraPos[2], 1); // [LEAF CARDS] cards face the eye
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
      if (u.uTrees && this.placeTexture) { // [TREE OVERHAUL]
        gl.activeTexture(gl.TEXTURE0 + TREE_PLACE_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, this.placeTexture);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(u.uTrees, TREE_PLACE_UNIT);
      }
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
      //  of the mesh (both species' parts); most of them
      //  discard themselves in the vertex shader (no forest
      //  there, or the other species' parts).
      // ======================================================
      gl.drawElementsInstanced(gl.TRIANGLES, this.treeIndexCount, gl.UNSIGNED_SHORT, 0, grid * grid);
      this.stats.treeInstances = grid * grid;
      this.stats.cardInstances = this.drawCards(this.tree, grid); // [LEAF CARDS]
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
