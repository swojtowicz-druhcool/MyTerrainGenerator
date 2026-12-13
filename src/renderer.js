// Everything that talks to WebGL lives here.
//
// =============================================================================
// [TREE OVERHAUL] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: before the scene, only the tree shadow pass (when Shadows is on).
// NOW: first vegetation.place() works out where every tree stands (one
//   texel per tree), then the shadow pass; both trees and their shadows
//   read that. The new tree shapes and leaf shading live in vegetation.js.
// =============================================================================
//
// =============================================================================
// [CHUNKS] + [FRUSTUM CULLING] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE (brute force): one vertex buffer, one VAO, one index buffer, and
//   render() made a single gl.drawElements() call for the whole terrain.
//
// NOW: every chunk has its own vertex buffer + VAO (uploadTerrain), all chunks
//   share one small index buffer, and render() LOOPS over the chunks:
//
//       for each chunk:
//         if its bounding box is outside the camera frustum -> skip  [FRUSTUM CULLING]
//         else bind its VAO and gl.drawElements()                    [CHUNKS]
//
//   So the number of draw calls is now "number of visible chunks". Each draw
//   call costs some CPU time, which is why chunks shouldn't be too small.
//
//   There's also a debug-line shader (new) to draw chunk bounding boxes and
//   the frozen frustum, so you can SEE culling happen.
// =============================================================================
//
// =============================================================================
// [GEOMIPMAPPING] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: every visible chunk drew the same full-detail index buffer:
//     gl.drawElements(gl.TRIANGLES, allIndices, gl.UNSIGNED_SHORT, 0)
// NOW: after culling, selectLevels() (lod.js) picks a detail level and a
//   crack-stitching variant per chunk, and each chunk draws just ITS slice of
//   the big shared index buffer:
//     gl.drawElements(gl.TRIANGLES, variant.triCount, gl.UNSIGNED_SHORT, variant.triOffset * 2)
//   The last argument is a BYTE offset into the index buffer (2 bytes per
//   Uint16 index). Vertex buffers and shaders are unchanged.
// =============================================================================
//
// =============================================================================
// [GPU HEIGHTMAP] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: each chunk had a vertex buffer of finished vertices (position +
//   normal, 24 bytes each), built on the CPU. The vertex shader just passed
//   them through.
// NOW: the heights live in ONE texture (4 bytes per height). All chunks share
//   ONE tiny grid mesh of (x, z) coordinates. The VERTEX SHADER does what
//   mesh.js used to do: it looks up the height with texelFetch(), builds the
//   position, and computes the normal from the neighbouring heights.
//   Drawing a chunk = "set uChunkOrigin, drawElements": no VAO switching.
//   Height scale is a uniform, so changing it is instant.
// =============================================================================
//
// =============================================================================
// [NORMAL MAP] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the vertex shader computed a normal per vertex; the fragment shader
//   used the blend of the triangle's 3 normals. With LOD, far triangles span
//   dozens of texels, so their lighting lost all that detail.
// NOW: a second texture holds the slope of EVERY texel (normalmap.js), with
//   mipmaps. The FRAGMENT shader samples it at the pixel's position and turns
//   it into a normal: lighting is per pixel, whatever the triangle size.
//   The vertex shader skips its 4-8 normal fetches when the map is on.
//   "Normal map" in the panel switches back to vertex normals to compare.
// =============================================================================
//
// =============================================================================
// [DETAIL NOISE] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: vertices sat exactly on heightmap texels (uChunkOrigin, uNodeStep
//   were integers) and the height was one texelFetch.
// NOW:
//   - Origin and step are FLOATS: detail levels put vertices 1/2, 1/4...
//     texel apart, so the height is interpolated between the 4 nearest
//     texels (bilinear), and detail noise (detail.js) is added on top.
//   - The fragment shader adds the noise's slope to the normal, with more
//     octaves than the geometry has, faded out when smaller than a pixel.
//   - render() gives the quadtree its extra levels (CDLOD only; GeoMipMapping
//     draws without detail).
// =============================================================================
//
// =============================================================================
// [TEXTURE SPLATTING] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: each pixel's colour was a blend of 4 flat colours (sand, grass,
//   rock, snow), picked by height and slope.
// NOW: the same rules give 4 WEIGHTS, and each weight multiplies a tiling
//   texture from a texture array (materials.js), sampled per pixel:
//   - triplanar mapping on steep slopes (no stretched cliffs)
//   - height blending (rock pokes through grass instead of dissolving)
//   - noise wiggles the borders and breaks up visible repetition
//   uploadMaterials() uploads the textures; "Tint: Materials" shows weights.
// =============================================================================
//
// =============================================================================
// [SHADOWS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: light = how much a pixel faces the sun. The sun was fixed, and
//   nothing ever blocked it.
// NOW: the sun direction comes from the panel (elevation, azimuth), and a
//   SHADOW MAP texture (shadows.js) says how much sunlight reaches each point
//   of the terrain. render() asks shadows.js to rebuild it when something it
//   depends on changed; the fragment shader multiplies the sunlight by it.
//   Sky (ambient) light still reaches shadowed areas, so they're bluish.
// =============================================================================
//
// =============================================================================
// [EROSION] What changed in this file
// -----------------------------------------------------------------------------
// The eroded heights arrive through uploadTerrain() like any heightfield:
// nothing changes for geometry, normals or shadows. What's new is the
// EROSION MAP (uploadErosionMap): where water flowed and where sediment
// settled. The fragment shader uses it to paint: sediment pushes the
// material weights towards sand, flow darkens the ground (wet soil).
// "Tint: Erosion" shows the map itself (blue = flow, pink = sediment).
// =============================================================================
//
// =============================================================================
// [WATER] What changed in this file
// -----------------------------------------------------------------------------
// A SECOND PASS after the terrain: the same CDLOD nodes are drawn again
// with the water shaders (a second program). Its vertex shader is the
// terrain's, compiled with WATER defined: heights come from the water
// surface map (water.js) or the sea level. It's drawn with BLENDING on
// (see-through) and without writing depth. Nodes with no water above their
// lowest ground are skipped. uploadWater() uploads the water surface map.
// =============================================================================
//
// =============================================================================
// [ATMOSPHERE] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the "sky" was the clear colour (a flat light blue), the sunlight
//   was a fixed warm white, the ambient light a fixed blue-grey, and far
//   away things faded to that flat colour with distance (exponential fog):
//       outColor = mix(lit, uFogColor, fog);
// NOW (atmosphere.js does the physics):
//   - The SKY is drawn first, a full-screen triangle behind everything: each
//     pixel looks up its direction in a sky texture computed by scattering
//     sunlight through the air. Blue overhead, pale at the horizon, a glow
//     around the sun, orange/red when the sun is low.
//   - SUNLIGHT colour = what survives the trip through the air (uSunColor).
//   - AMBIENT light = the average colour of the sky (skyAmbient()).
//   - FOG is replaced by AERIAL PERSPECTIVE: the air between the eye and a
//     surface dims it and adds the horizon sky's light, per colour channel,
//     depending on how much air (thick near the ground) is in between.
//   - WATER reflects the real sky (skyColor of the reflected direction).
//   "Atmosphere" off (K) = exactly the old look.
// =============================================================================
//
// =============================================================================
// [CLOUDS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: everything was drawn straight onto the canvas.
// NOW, with clouds on:
//   1. the sky, terrain, water (and debug lines) are drawn into a
//      FRAMEBUFFER of our own (clouds.beginScene), with a depth buffer we
//      can read back as a texture,
//   2. clouds.finish() ray-marches the clouds into a smaller image, stopping
//      each ray at the terrain's depth, and composites: scene x T + clouds.
//   The terrain and water shaders also get CLOUD_GLSL, for CLOUD SHADOWS:
//   less sunlight where a cloud is between the point and the sun.
// =============================================================================
//
// =============================================================================
// [DAY/NIGHT] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: render() turned the two sun sliders into the sun direction, and
//   the sun lit everything.
// NOW: main.js passes the sun, the moon and the stars' rotation (from the
//   time of day, daynight.js). mainLight() picks the light: the sun by day,
//   the moon by night. "uSunDir"/"uSunColor" in the terrain, water and cloud
//   shaders now mean that MAIN light (so the moon casts shadows, makes
//   glints on the water and lights the clouds). The sky still gets the real
//   sun (its disc, the sky texture), plus the moon and the stars.
//   The shadow map follows the main light in 0.25 degree steps: with the
//   clock running, the sun moves all the time, and the shadow map is
//   rebuilt only when it has moved a visible amount.
// =============================================================================
//
// =============================================================================
// [MATERIALS+LIGHT] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: materials came from height and slope only (sand in a band near
//   the bottom of the height range, anywhere there was sediment, too), and
//   every point got the same sky light, so valleys were as bright as
//   hilltops and very bright things clipped to flat white.
// NOW (all in the terrain fragment shader, "Realistic materials" toggles
//   the material part, so you can compare):
//   - MATERIALS from what the terrain DID and where it IS:
//       beaches only a few metres above the nearest water (sea, lake or
//       river: the water map's second channel); sediment = lush grass on
//       flat valley floors, scree on slopes; rock from ~35 degrees; a
//       scree band (28-38 degrees) above the grass line; ASPECT: snow comes
//       lower on north-facing slopes, grass is drier on south-facing ones;
//       large-scale colour variation of the grass (lush low and wet, dry and
//       yellow-brown high up); rock STRATA (bands in height) and dark
//       streaks where water runs down rock.
//   - AMBIENT OCCLUSION (ao.js): the sky light is scaled by how much sky
//     each point sees; the hidden part sees terrain instead, which adds a
//     little BOUNCE light (sunlit ground reflecting).
//   - FILMIC HIGHLIGHTS: colours above 0.7 are compressed smoothly
//     towards 1 instead of being clipped (the "shoulder" of a film curve):
//     sunlit snow keeps its shading.
//   - Debug: Tint "Ambient occlusion" shows the sky visibility.
// =============================================================================
//
// =============================================================================
// [WEATHER] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the ground was always dry, water waves only moved with the flow
//   and a fixed breeze, and nothing fell from the sky.
// NOW: render() takes a "weather" object (weather.js Weather.frame()):
//   - TERRAIN shader: SNOW COVER pushes the material weights towards snow on
//     flat-enough ground, from the top down (a descending snow line);
//     WETNESS darkens the ground and adds a faint sky reflection; PUDDLES on
//     flat ground are mirrors with rain ripples (WEATHER_GLSL).
//   - WATER shader: rain ripples, and bigger waves in strong wind.
//   - ATMOSPHERE: overcast and lightning flash (atmosphere.js) are passed on
//     to the sky texture's users; with the atmosphere off, the fog colour
//     greys and flashes instead.
//   - A new last pass: RAIN/SNOW PARTICLES (weather.js Precipitation). With
//     clouds off it's drawn after the water (normal depth test). With
//     clouds on, after the clouds are composited onto the canvas (rain is
//     in FRONT of the clouds), testing depth by hand against the scene's
//     depth texture.
// =============================================================================
//
// =============================================================================
// [VEGETATION] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the land was bare: grass and forest were only a green texture.
// NOW:
//   - After the terrain (before the water), one instanced draw of TREES
//     and one of GRASS tufts (vegetation.js): each instance finds its own
//     place, ground height and species in the vertex shader. They use the
//     terrain's textures, on the units the terrain pass already bound
//     (heightmap 0, normal map 1, shadow map 3, water map 5, AO 8).
//   - TERRAIN shader: the same forestDensity() (VEGETATION_GLSL) paints the
//     forests as a dark canopy colour where the instanced trees end (far
//     away), and as darker, browner forest floor under the near trees.
// =============================================================================
//
// =============================================================================
// [TREE SHADOWS] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: only the terrain cast shadows (shadows.js, from the heightmap).
// NOW: with Shadows and Trees on, before the scene: the trees are drawn
//   from the sun into their own depth texture (vegetation.js
//   drawShadows()). The terrain shader multiplies its sunlight by
//   treeShadow() (TREE_SHADOW_GLSL) like it does by the cloud shadow; the
//   trees and grass do the same. The tree/grass state object is built
//   before the shadow pass now, and reused when drawing them.
// =============================================================================
//
// =============================================================================
// [SHORE FIX] What changed in this file
// -----------------------------------------------------------------------------
// BEFORE: the water vertex shader blended the water map's 4 nearest cells,
//   then took the max with the sea level. Where a water level (a river, or
//   a lake's level hidden under the land) met a cell water.js had put far
//   below the ground (the sea floor, low land), that blend made a steep,
//   tilted sheet of water across one cell, sticking up out of the sea.
// NOW: the sea level is applied to each of the 4 values before blending
//   (a river mouth slopes gently into the sea), and water.js no longer
//   leaves a lake's hidden level right next to lower ground.
//   And the main cause: water is drawn only where its level is above the
//   HEIGHTMAP ground. The hidden levels (under dry land, 2.5 m below the
//   heightmap) used to show through wherever the detail noise made the
//   drawn ground lower than that.
// =============================================================================
//
// The life of a triangle in WebGL:
//   1. Put vertex data in a GPU buffer               (gl.bufferData)
//   2. Describe its layout to the vertex shader      (gl.vertexAttribPointer)
//   3. Put the triangle indices in another buffer    (ELEMENT_ARRAY_BUFFER)
//   4. Each frame: pick a shader, set uniforms, and  (gl.drawElements)
//      the GPU runs the vertex shader once per vertex and the fragment
//      shader once per pixel each triangle covers.

import { extractFrustumPlanes, boxInFrustum } from './frustum.js'; // [FRUSTUM CULLING]
import { invert, transformPoint, multiply } from './math.js';
import { selectLevels } from './lod.js'; // [GEOMIPMAPPING]
import { computeRanges, selectNodes } from './cdlod.js'; // [CDLOD]
import { TerrainShadows } from './shadows.js'; // [SHADOWS]
import { buildWaterBounds } from './water.js'; // [WATER]
import { Atmosphere, ATMOSPHERE_GLSL } from './atmosphere.js'; // [ATMOSPHERE]
import { Clouds, CLOUD_GLSL, CLOUD_UNIFORMS } from './clouds.js'; // [CLOUDS]
import { mainLight, anglesOf, sunFromAngles } from './daynight.js'; // [DAY/NIGHT]
import { Precipitation, WEATHER_GLSL } from './weather.js'; // [WEATHER]
import { TerrainAO } from './ao.js'; // [MATERIALS+LIGHT]
import { Vegetation, VEGETATION_GLSL, TREE_SHADOW_GLSL } from './vegetation.js'; // [VEGETATION] [TREE SHADOWS] TREE_SHADOW_GLSL
import { DETAIL_GLSL, DETAIL_WAVELENGTH, MAX_DETAIL_OCTAVES, EXTRA_NORMAL_OCTAVES, detailBound } from './detail.js'; // [DETAIL NOISE]

// [GPU HEIGHTMAP] BEFORE, the whole vertex shader was:
//
//   layout(location = 0) in vec3 aPosition;
//   layout(location = 1) in vec3 aNormal;
//   void main() {
//     vWorldPos = aPosition;  vNormal = aNormal;
//     gl_Position = uViewProj * vec4(aPosition, 1.0);
//   }
//
// NOW the only input is the vertex's (x, z) inside its chunk. The rest is
// computed here, on the GPU, for every vertex, every frame. (It's the same
// maths mesh.js used to do on the CPU.)
// [CDLOD] The vertex shader learned two things (marked [CDLOD] inside):
//   - uNodeStep: texels between vertices. A level-L CDLOD node is the same
//     grid stretched: step = 2^L. GeoMipMapping chunks use step 1.
//   - GEOMORPHING: odd vertices slide onto their even neighbour as the
//     vertex gets close to the end of its level's distance range.
const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aGridPos;   // (x, z) inside the chunk/patch, 0..N

uniform mat4 uViewProj;           // world space -> clip space
uniform highp sampler2D uHeightmap; // R32F: one height (0..1) per texel
// [DETAIL NOISE] BEFORE: ivec2 / int. NOW: floats, since detail levels put
// vertices between texels (e.g. step 0.25 = 4 vertices per texel).
uniform vec2 uChunkOrigin;        // first texel of this chunk / [CDLOD] node
uniform float uNodeStep;          // [CDLOD] texels between vertices (2^level)
uniform vec2 uMorphRange;         // [CDLOD] (start, end) distance of the morph
uniform vec3 uLodCameraPos;       // [CDLOD] (x, height above ground, z) of the LOD camera
uniform int uGridSize;            // heightmap width/height in texels
uniform float uCellSize;          // metres between texels
uniform float uHalfWorld;         // half the world size, to centre it
uniform float uHeightScale;       // metres for height 1.0
uniform bool uUseNormalMap;       // [NORMAL MAP] on: the fragment shader does normals
// [DETAIL NOISE]
uniform float uDetailAmplitude;   // metres, octave 0 (0 = no detail)
uniform int uDetailOctaves;       // how many octaves the geometry gets
uniform vec2 uDetailFade[${MAX_DETAIL_OCTAVES}];   // per octave: (start, end) LOD distance of its fade-out
// [WATER] (used when compiled as the water shader, see WATER_VERTEX_SHADER)
uniform highp sampler2D uWaterMap; // water surface (R), 0..1 units (water.js); [WATER FIX 2] now RG32F
uniform float uWaterScale;         // water-map texels per heightmap texel
uniform float uSeaLevel;           // 0..1 units
uniform bool uKeepShore;           // [SHORE FIX 2] water on: detail noise can't cross the water level

${DETAIL_GLSL}

out vec3 vWorldPos;
out vec3 vNormal;
out float vMorph;                 // [CDLOD] 0..1, for the debug tint

// Height in metres of texel g, clamped to the edge of the map.
float heightAt(ivec2 g) {
  g = clamp(g, ivec2(0), ivec2(uGridSize - 1));
  return texelFetch(uHeightmap, g, 0).r * uHeightScale;
}

// [DETAIL NOISE] Height at ANY texel position t, not just whole texels:
// blend the 4 surrounding texels (bilinear). On a whole texel this is just
// that texel, so everything at heightmap resolution is unchanged.
float heightBetween(vec2 t) {
  ivec2 i = ivec2(floor(t));
  vec2 f = t - floor(t);
  if (f == vec2(0.0)) return heightAt(i);        // on a texel: 1 fetch
  float a = heightAt(i),               b = heightAt(i + ivec2(1, 0));
  float c = heightAt(i + ivec2(0, 1)), d = heightAt(i + ivec2(1, 1));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// [DETAIL NOISE] The noise height in metres at texel position t. Octave i
// fades out over (uDetailFade[i].x .. .y) of LOD distance d: where vertices
// get too far apart to show it. (The fade depends only on t and the camera,
// so two nodes sharing a vertex still agree on its height: no cracks.)
float detailHeight(vec2 t, float d) {
  float h = 0.0;
  for (int i = 0; i < uDetailOctaves; i++) {
    vec2 fade = uDetailFade[i];
    float w = 1.0 - clamp((d - fade.x) / max(fade.y - fade.x, 1e-3), 0.0, 1.0);
    if (w > 0.0) h += w * detailOctave(t, i).x;
  }
  return h * uDetailAmplitude;
}

// [SHORE FIX 2] The water level the water pass draws at texel position t
// (metres): the water map, blended between its 4 nearest cells, each never
// below the sea.
float waterSurfaceAt(vec2 t) {
  vec2 w = t * uWaterScale;
  ivec2 hi = textureSize(uWaterMap, 0) - 1;
  ivec2 i = ivec2(floor(w));
  vec2 f = w - floor(w);
  // [SHORE FIX] The sea level is applied to each corner BEFORE blending
  // (was: max(blend, sea) after). A river cell next to the sea floor (which
  // water.js put far below the ground) blended into a steep sheet that cut
  // up out of the sea; now the river slopes gently down to the sea level.
  float a = max(texelFetch(uWaterMap, min(i, hi), 0).r, uSeaLevel);
  float b = max(texelFetch(uWaterMap, min(i + ivec2(1, 0), hi), 0).r, uSeaLevel);
  float c = max(texelFetch(uWaterMap, min(i + ivec2(0, 1), hi), 0).r, uSeaLevel);
  float e = max(texelFetch(uWaterMap, min(i + ivec2(1, 1), hi), 0).r, uSeaLevel);
  return mix(mix(a, b, f.x), mix(c, e, f.x), f.y) * uHeightScale;
}

// How far the water surface stays under the terrain where there's no water
// (see positionAt). It grows with distance: the depth buffer gets less
// precise far away.
float shoreGap(float d) { return 0.3 + d * 0.003; }

// [SHORE FIX 2] The detail noise moves the ground by up to tens of metres
// (Strength 0.5 at 32 km: 16 m for the first octave). On a flat shore the
// heightmap is within a metre or two of the lake for hundreds of metres, so
// the noise dug holes below the water level all over the meadow (puddles
// of water speckled through the grass) and raised bumps out of the
// shallows. Now the noise may not carry the ground ACROSS the water level:
// where the heightmap is above the water, the ground stays above it (by up
// to the gap, never more than the heightmap itself is); below, it stays
// below. The shoreline is where the heightmap meets the water.
// base: heightmap (metres), detail: the detail noise (metres), level: waterSurfaceAt.
float keepShore(float base, float detail, float level, float gap) {
  float above = base - level;
  // Near the water (heightmap within a quarter of the noise's height of
  // it) the noise fades out, so the bank meets the water smoothly; without
  // this, the clamp below cut a noise bump next to the shore into a cliff.
  float ground = base + detail * smoothstep(0.0, 0.25 * uDetailAmplitude + 0.01, abs(above));
  float margin = min(gap, abs(above));
  return above > 0.0 ? max(ground, level + margin) : min(ground, level - margin);
}

// Position of texel position t: grid coordinates -> metres, height from the
// texture. [DETAIL NOISE] BEFORE: ivec2 g, height = heightAt(g).
// NOW: any position, height = heightmap between texels + detail noise.
vec3 positionAt(vec2 t) {
  vec3 p = vec3(t.x * uCellSize - uHalfWorld, 0.0, t.y * uCellSize - uHalfWorld);
  // [CDLOD] Horizontal distance + the camera's height above the ground (which
  // is uLodCameraPos.y): the same measure node selection uses (see cdlod.js).
  float d = distance(vec3(p.x, 0.0, p.z), uLodCameraPos);
#ifdef WATER
  // [WATER] The water pass: same grid, same LOD and morphing, but the height
  // is the WATER SURFACE: the water map (bilinear, like heightBetween) or the
  // sea, whichever is higher.
  //
  // ...but never more than a small gap BELOW the terrain at this same vertex:
  //     water = max(water level, ground - gap)
  // Where there is no water, the surface then sits just under the terrain
  // mesh at EVERY vertex, so with the same triangles it can never poke out,
  // even on coarse LOD nodes where a vertex lands in a narrow river and its
  // neighbours don't (that used to make thin spikes of water). Lakes stay
  // flat (their level is above the ground), and the depth test draws the
  // shorelines where the flat water meets the terrain.
  // The gap grows with distance: the depth buffer gets less precise far away.
  float base = heightBetween(t);  // [SHORE FIX] the heightmap alone, without detail noise
  float gap = shoreGap(d);
  float level = waterSurfaceAt(t); // [SHORE FIX 2] moved into waterSurfaceAt()
  // [SHORE FIX 2] The same ground as the terrain pass: kept on its side of the water.
  float ground = keepShore(base, uDetailOctaves > 0 ? detailHeight(t, d) : 0.0, level, gap);
  // [SHORE FIX] BEFORE: p.y = max(level, ground - gap) everywhere.
  // On dry land the water map holds a HIDDEN level (water.js spreads a
  // lake's level under the land around it, at least 2.5 m below the
  // heightmap, to keep the shore flat). But the ground we draw is the
  // heightmap PLUS detail noise, which moves it by more than that: where
  // the noise dipped, the hidden sheet showed through, and at its edge it
  // sloped down to the sea like a wave climbing the shore.
  // NOW: water only where its level is above the heightmap ground (minus
  // a little). Hidden levels never are; real lakes, rivers and the sea
  // always are (they're above their floor).
  p.y = level > base - 0.5 ? max(level, ground - gap) : ground - gap;
#else
  float detail = uDetailOctaves > 0 ? detailHeight(t, d) : 0.0;
  p.y = heightBetween(t) + detail;
  // [SHORE FIX 2] With water on, the detail noise can't push the ground
  // across the water level (see keepShore). The water pass does the same.
  if (uKeepShore) p.y = keepShore(heightBetween(t), detail, waterSurfaceAt(t), shoreGap(d));
#endif
  return p;
}

// Normal from central differences: the heights left/right and up/down of
// this texel (was in mesh.js). Neighbours in OTHER chunks are just other
// texels, so normals match across chunk borders automatically.
// [DETAIL NOISE] Takes any position now; the detail's slope is added in the
// fragment shader (for both normal sources).
vec3 normalAt(vec2 t) {
  float hL = heightBetween(t - vec2(1.0, 0.0));
  float hR = heightBetween(t + vec2(1.0, 0.0));
  float hD = heightBetween(t - vec2(0.0, 1.0));
  float hU = heightBetween(t + vec2(0.0, 1.0));
  return normalize(vec3(hL - hR, 2.0 * uCellSize, hD - hU));
}

void main() {
  // Which texel of the whole heightmap is this vertex?
  // [CDLOD] BEFORE: uChunkOrigin + ivec2(aGridPos)  (always 1 texel apart)
  //         NOW:    the patch is stretched by uNodeStep.
  // [DETAIL NOISE] g is a float texel position now (was ivec2).
  ivec2 grid = ivec2(aGridPos);
  vec2 g = uChunkOrigin + aGridPos * uNodeStep;
  vec3 pos = positionAt(g);
  // [NORMAL MAP] Vertex normals cost 4 texture reads (8 while morphing). With
  // the normal map on, the fragment shader doesn't use them: skip.
  vec3 normal = uUseNormalMap ? vec3(0.0, 1.0, 0.0) : normalAt(g);

  // ===========================================================================
  // [CDLOD] Geomorphing.
  // The next coarser level only has the EVEN vertices of this patch. Over the
  // morph zone (uMorphRange), each odd vertex slides to its even neighbour at
  // the lower coordinate:
  //
  //     even   odd   even            even         even
  //      *------*------*      ->      *------------*     (odd one now sits
  //                                                       on the left one)
  //
  // At k = 1 the mesh is exactly the coarser level's mesh, so when the parent
  // node takes over there's nothing to pop. And because the vertex's distance
  // decides k, two nodes sharing an edge always agree on where it is: no
  // cracks, no stitching.
  // ===========================================================================
  float k = 0.0;
  if (uMorphRange.y > uMorphRange.x) {
    // Same distance measure as in positionAt() above.
    float d = distance(vec3(pos.x, 0.0, pos.z), uLodCameraPos);
    k = clamp((d - uMorphRange.x) / (uMorphRange.y - uMorphRange.x), 0.0, 1.0);
  }
  if (k > 0.0) {
    ivec2 odd = grid & 1;                       // 1 where the coordinate is odd
    vec2 target = g - vec2(odd) * uNodeStep;    // even neighbour (same g if even)
    pos = mix(pos, positionAt(target), k);
    if (!uUseNormalMap) normal = normalize(mix(normal, normalAt(target), k)); // [NORMAL MAP]
  }

  vMorph = k;
  vNormal = normal;
  vWorldPos = pos;
  gl_Position = uViewProj * vec4(pos, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in float vMorph;           // [CDLOD]

uniform vec3 uCameraPos;
uniform float uHeightScale;
uniform vec3 uSunDir;      // direction TO the sun, normalised
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform bool uWireframe;
uniform vec3 uChunkTint;   // [CHUNKS] debug: a colour per chunk (0,0,0 = off)
uniform vec3 uTintNext;    // [CDLOD] next level's colour: tint blends towards it while morphing
// [NORMAL MAP]
uniform bool uUseNormalMap;
uniform sampler2D uNormalMap; // RG16F: slope (x, z) per texel, with mipmaps
uniform float uCellSize;      // metres between texels  (same uniforms as the
uniform float uHalfWorld;     // half the world size     vertex shader uses)
// [DETAIL NOISE]
uniform float uDetailAmplitude;     // metres, octave 0 (0 = no detail)
uniform int uDetailNormalOctaves;   // octaves for lighting (more than the geometry)
// [TEXTURE SPLATTING]
uniform bool uSplat;                        // false = flat colours, like before
uniform highp sampler2DArray uMaterials;    // layers: 0 sand, 1 grass, 2 rock, 3 snow
uniform float uTexScale;                    // metres per texture repeat
uniform bool uTriplanar;
uniform bool uHeightBlend;
uniform bool uShowWeights;                  // debug: colour = weights
// [SHADOWS]
uniform bool uShadows;
uniform sampler2D uShadowMap;   // R8: sunlight 0..1 per point of the terrain
uniform float uShadowScale;     // shadow-map texels per heightmap texel
// [EROSION]
uniform bool uUseErosionMap;
uniform sampler2D uErosionMap;  // RG8: R = water flow, G = sediment (erosion.js)
uniform float uErosionScale;    // erosion-map texels per heightmap texel
uniform bool uShowErosion;      // debug view
// [MATERIALS+LIGHT]
uniform bool uMaterialRules;    // false = the old height/slope rules
uniform bool uUseAO;
uniform sampler2D uAO;          // R8: sky visibility (ao.js)
uniform float uAOScale;         // AO texels per heightmap texel
uniform bool uShowAO;           // debug view
uniform bool uFilmic;           // soft highlights instead of clipping
uniform float uSeaLevel;        // 0..1 of Height
uniform highp sampler2D uWaterMap; // RG32F (water.js); G = nearest water's level on dry land
uniform float uWaterScale;      // water texels per heightmap texel (0 = no water map)
uniform highp sampler2D uHeightmap; // (the vertex shader's) to compare with the water surface
uniform float uDaylight;        // [DAY/NIGHT] atmosphere off: 1 day .. small at night
${WEATHER_GLSL} // [WEATHER] wetness, snow cover, rain ripples
// [ATMOSPHERE] uAtmosphere, uSkyLut, uSunColor, skyColor(), skyAmbient(),
// aerialPerspective(): see atmosphere.js.
${ATMOSPHERE_GLSL}
// [CLOUDS] cloudShadow(): see clouds.js.
${CLOUD_GLSL}

${DETAIL_GLSL}
// [VEGETATION] forestDensity(), broadleafShare(): see vegetation.js.
${VEGETATION_GLSL}
// [TREE SHADOWS] treeShadow(): the trees' shadow map, see vegetation.js.
${TREE_SHADOW_GLSL}
uniform bool uVegetation;   // [VEGETATION] forests on the ground at all
uniform bool uTreesDrawn;   // [VEGETATION] instanced trees near the camera (canopy colour only beyond)

out vec4 outColor;

// [TEXTURE SPLATTING] One material's RGBA (colour + height) at this pixel.
//
// Normal ("planar") mapping projects the texture straight down: u,v = x,z.
// On a cliff, x,z barely change while you go up, so the texture is
// stretched into streaks. TRIPLANAR mapping projects from all 3 axes (down,
// from the side along x, along z) and blends by how much the surface faces
// each axis (from the normal). Cliffs get the side projections: no streaks.
// Costs 3 lookups instead of 1, so we skip projections with ~0 weight.
//
// Why textureGrad and not texture(): to pick a mip level, the GPU compares
// texture coordinates of neighbouring pixels. Inside an "if" that differs
// between neighbours, those neighbours may not have run the lookup, and the
// mip level becomes garbage (seams). So the coordinate derivatives are
// computed once, OUTSIDE any if, and passed in.
struct Proj { vec2 uv; vec2 dx; vec2 dy; };

vec4 sampleProj(Proj p, float layer) {
  return textureGrad(uMaterials, vec3(p.uv, layer), p.dx, p.dy);
}

vec4 sampleMaterial(float layer, Proj top, Proj sideX, Proj sideZ, vec3 blend) {
  if (!uTriplanar || blend.y > 0.99) return sampleProj(top, layer);
  vec4 c = vec4(0.0);
  if (blend.x > 0.01) c += blend.x * sampleProj(sideX, layer);
  if (blend.y > 0.01) c += blend.y * sampleProj(top, layer);
  if (blend.z > 0.01) c += blend.z * sampleProj(sideZ, layer);
  return c;
}

// [MATERIALS+LIGHT] Metres above the nearest water: the sea, or the lake or
// river the water map says is nearest (bilinear, by hand: float textures
// can't be filtered everywhere).
float heightAboveWater(vec3 p) {
  float above = p.y - uSeaLevel * uHeightScale;
  if (uWaterScale > 0.0) {
    vec2 w = (p.xz + uHalfWorld) / uCellSize * uWaterScale;
    ivec2 i = ivec2(floor(w));
    vec2 f = w - floor(w);
    ivec2 hi = ivec2(textureSize(uWaterMap, 0) - 1);
    float a = texelFetch(uWaterMap, clamp(i, ivec2(0), hi), 0).g;
    float b = texelFetch(uWaterMap, clamp(i + ivec2(1, 0), ivec2(0), hi), 0).g;
    float c = texelFetch(uWaterMap, clamp(i + ivec2(0, 1), ivec2(0), hi), 0).g;
    float d = texelFetch(uWaterMap, clamp(i + ivec2(1, 1), ivec2(0), hi), 0).g;
    float lake = p.y - mix(mix(a, b, f.x), mix(c, d, f.x), f.y) * uHeightScale;
    // That level is the NEAREST water's, however far away it is: a hillside
    // 5 km from a lake, at the lake's height, would get a "beach" contour
    // line. So also check there's real water close by: in a ring ~1.5
    // water-map texels around, is the water surface (R) above the ground?
    bool near = false;
    float toHeightmap = 1.0 / uWaterScale;
    for (int k = 0; k < 8; k++) {
      float angle = float(k) * 0.785398;
      vec2 s = w + 1.5 * vec2(cos(angle), sin(angle));
      ivec2 si = clamp(ivec2(s + 0.5), ivec2(0), hi);
      float water = texelFetch(uWaterMap, si, 0).r;
      ivec2 gi = clamp(ivec2(vec2(si) * toHeightmap + 0.5), ivec2(0), ivec2(textureSize(uHeightmap, 0) - 1));
      if (water > texelFetch(uHeightmap, gi, 0).r + 0.0002) near = true;
    }
    if (near && lake > -1.0) above = min(above, lake);   // (below it: a lake higher up, not ours)
  }
  return above;
}

// [MATERIALS+LIGHT] Filmic "shoulder": unchanged up to 0.7, then a smooth
// curve that approaches 1 instead of clipping at it.
vec3 filmic(vec3 c) {
  vec3 over = max(c - 0.7, 0.0);
  return min(c, 0.7) + 0.3 * (1.0 - exp(-over / 0.3));
}

void main() {
  if (uWireframe) {
    outColor = vec4(0.05, 0.05, 0.05, 1.0);
    return;
  }

  // Interpolation between vertices makes normals slightly shorter: re-normalise.
  vec3 n = normalize(vNormal);

  // ===========================================================================
  // [NORMAL MAP] BEFORE: n came from the vertices (above), always.
  // NOW: look up the slope at THIS pixel's position on the map.
  //   1. world x/z -> texel coordinates (texel i sits at i * cellSize - half)
  //   2. texel -> texture coordinates 0..1 (+0.5: texel centres)
  //   3. texture() filters between texels and picks the right mip level
  //   4. slope -> normal, same formula as the vertex shader's normalAt():
  //      normal = (hLeft - hRight, 2 * cell, hDown - hUp), with
  //      hRight - hLeft = 2 * slope.x * heightScale  ->  divided by 2.
  // ===========================================================================
  if (uUseNormalMap) {
    vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
    vec2 uv = (texel + 0.5) / vec2(textureSize(uNormalMap, 0));
    vec2 slope = texture(uNormalMap, uv).rg;
    n = normalize(vec3(-slope.x * uHeightScale, uCellSize, -slope.y * uHeightScale));
  }

  // ===========================================================================
  // [DETAIL NOISE] Add the noise's slope to this pixel's normal.
  //   1. normal -> slope: a surface with normal n rises by -n.x/n.y metres
  //      per metre in x (and -n.z/n.y in z)
  //   2. add each octave's derivative (texels -> metres: / cellSize)
  //   3. slope -> normal again
  // Octaves smaller than ~2 pixels would just flicker, so they fade out:
  // "footprint" = how many texels one pixel covers here.
  // ===========================================================================
  vec3 nMacro = n; // [WEATHER] the smooth normal, before the small bumps: where puddles can lie
  if (uDetailAmplitude > 0.0) {
    vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
    float footprint = max(length(dFdx(texel)), length(dFdy(texel)));
    vec2 slopeXZ = -n.xz / n.y;
    vec2 detail = vec2(0.0);
    for (int i = 0; i < uDetailNormalOctaves; i++) {
      float wavelength = ${DETAIL_WAVELENGTH.toFixed(1)} * exp2(-float(i)); // texels
      float w = 1.0 - smoothstep(0.25 * wavelength, 0.5 * wavelength, footprint);
      if (w <= 0.0) break;            // this and all smaller octaves: invisible
      detail += w * detailOctave(texel, i).yz;
    }
    slopeXZ += detail * uDetailAmplitude / uCellSize;
    n = normalize(vec3(-slopeXZ.x, 1.0, -slopeXZ.y));
  }

  // --- Colour by height and slope ---
  float h = vWorldPos.y / max(uHeightScale, 0.0001);  // 0..1
  float slope = 1.0 - n.y;                            // 0 = flat, 1 = vertical

  // ===========================================================================
  // [TEXTURE SPLATTING] BEFORE, colour was one flat colour per material,
  // blended by height and slope:
  //
  //   vec3 albedo = mix(sand, grass, smoothstep(0.02, 0.08, h));
  //   albedo = mix(albedo, rock, smoothstep(0.35, 0.55, h));
  //   albedo = mix(albedo, snow, smoothstep(0.70, 0.80, h));
  //   albedo = mix(albedo, rock, smoothstep(0.25, 0.45, slope)); // steep = rock
  //
  // NOW the same rules produce WEIGHTS instead: w = (sand, grass, rock, snow),
  // one number per material, adding up to 1. With flat colours this gives
  // exactly the old result; with splatting each weight multiplies a texture.
  // ===========================================================================
  float hRule = h, slopeRule = slope;
  if (uSplat) {
    // Wiggle the borders with noise, so they don't follow perfect contour
    // lines (snow line, beach line) across the whole map.
    vec2 q = vWorldPos.xz / (uTexScale * 6.0);
    hRule += 0.03 * gradientNoise(q).x + 0.015 * gradientNoise(q * 3.7).x;
    slopeRule += 0.06 * gradientNoise(q * 1.3 + 50.0).x;
  }
  vec4 w = vec4(1.0, 0.0, 0.0, 0.0);                                  // sand
  // [MATERIALS+LIGHT] ASPECT: which way the slope faces. World z points
  // south, so a north-facing slope has n.z < 0. North faces get less sun:
  // snow lies lower there (we pretend they're higher), south faces dry out.
  float northFacing = uMaterialRules ? clamp(-n.z / max(length(n.xz), 0.2), -1.0, 1.0) * smoothstep(0.02, 0.15, slope) : 0.0;
  float snowRule = hRule + 0.06 * northFacing;
  // [MATERIALS+LIGHT] BEFORE: sand in a band of HEIGHT (the bottom 2-8% of
  // the range: 50-200 m on a 2500 m map). NOW: only within a few metres of
  // the nearest water: beaches and river gravel.
  float beach = uMaterialRules
    ? 1.0 - smoothstep(1.5, 5.0, heightAboveWater(vWorldPos) + 2.0 * gradientNoise(vWorldPos.xz / 23.0).x)
    : 1.0 - smoothstep(0.02, 0.08, hRule);
  w = mix(w, vec4(0.0, 1.0, 0.0, 0.0), 1.0 - beach);                  // grass
  w = mix(w, vec4(0.0, 0.0, 1.0, 0.0), smoothstep(0.35, 0.55, hRule)); // rock
  w = mix(w, vec4(0.0, 0.0, 0.0, 1.0), smoothstep(0.70, 0.80, snowRule)); // snow
  // [MATERIALS+LIGHT] Steep = rock: BEFORE from 41-56 degrees (0.25-0.45);
  // grass doesn't hold on 40-degree slopes. NOW from 35-45 degrees.
  if (uMaterialRules) w = mix(w, vec4(0.0, 0.0, 1.0, 0.0), smoothstep(0.17, 0.29, slopeRule));
  else w = mix(w, vec4(0.0, 0.0, 1.0, 0.0), smoothstep(0.25, 0.45, slopeRule)); // steep = rock

  // [EROSION] Where the droplets left sediment, the ground is sand/gravel
  // (not on snow). The flow is used further down, to darken wet ground.
  vec2 erosion = vec2(0.0);
  if (uUseErosionMap) {
    vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
    vec2 uv = (texel * uErosionScale + 0.5) / vec2(textureSize(uErosionMap, 0));
    erosion = texture(uErosionMap, uv).rg;
    float sediment = smoothstep(0.15, 0.6, erosion.g) * (1.0 - w.w);
    // [MATERIALS+LIGHT] BEFORE: sediment = sand everywhere (blotchy sand
    // patches on hillsides). NOW: on flat valley floors it's fertile soil
    // (grass, made lusher below); on slopes it's loose debris (rock/scree).
    if (uMaterialRules) w = mix(w, mix(vec4(0.0, 1.0 - w.w, 0.0, w.w), vec4(0.0, 0.0, 1.0 - w.w, w.w),
                                       smoothstep(0.06, 0.15, slope)), sediment);
    else
    w = mix(w, vec4(1.0 - w.w, 0.0, 0.0, w.w), sediment);
  }

  // [WEATHER] SNOW COVER. A snow line that comes down as the cover grows:
  // at 0.3 only the peaks, at 1.0 everything down to the beach. Snow only
  // sticks where it's flat enough (here: steeper than ~40 degrees stays
  // bare), and noise breaks up both edges into drifts and patches.
  if (uSnowCover > 0.0) {
    vec2 q = vWorldPos.xz;
    float patchy = 0.6 * gradientNoise(q / 37.0).x + 0.3 * gradientNoise(q / 11.0).x;
    float snowLine = 1.0 - 1.15 * uSnowCover;               // in 0..1 heights
    float above = smoothstep(snowLine - 0.04, snowLine + 0.04, hRule + 0.08 * patchy);
    float flatEnough = smoothstep(0.62, 0.82, n.y + 0.12 * patchy);
    w = mix(w, vec4(0.0, 0.0, 0.0, 1.0), above * flatEnough);
  }

  vec3 sand  = vec3(0.76, 0.70, 0.50);
  vec3 grass = vec3(0.25, 0.45, 0.18);
  vec3 rock  = vec3(0.42, 0.38, 0.34);
  vec3 snow  = vec3(0.95, 0.96, 0.98);
  vec3 albedo = w.x * sand + w.y * grass + w.z * rock + w.w * snow;   // = the old mix chain

  if (uSplat) {
    // [TEXTURE SPLATTING] The 3 projections (see sampleMaterial) and their
    // derivatives, computed here where every pixel runs them.
    vec3 p = vWorldPos / uTexScale;
    Proj top   = Proj(p.xz, dFdx(p.xz), dFdy(p.xz));
    Proj sideX = Proj(p.zy, dFdx(p.zy), dFdy(p.zy));
    Proj sideZ = Proj(p.xy, dFdx(p.xy), dFdy(p.xy));
    vec3 blend = pow(abs(n), vec3(4.0));      // ^4: sharper switch between axes
    blend /= blend.x + blend.y + blend.z;

    // Sample only the materials that are present (most pixels: 1 or 2).
    vec4 m0 = vec4(0.0), m1 = vec4(0.0), m2 = vec4(0.0), m3 = vec4(0.0);
    if (w.x > 0.004) m0 = sampleMaterial(0.0, top, sideX, sideZ, blend);
    if (w.y > 0.004) m1 = sampleMaterial(1.0, top, sideX, sideZ, blend);
    if (w.z > 0.004) m2 = sampleMaterial(2.0, top, sideX, sideZ, blend);
    if (w.w > 0.004) m3 = sampleMaterial(3.0, top, sideX, sideZ, blend);

    // HEIGHT BLENDING. Plain weights make a soft dissolve between materials.
    // Real transitions follow the surface: rock tops stick out of the grass,
    // sand fills the gaps between pebbles. So: add each material's height
    // (alpha) to its weight, keep only the ones within "depth" of the top.
    //   - a material wins where it's strong AND its surface is high
    //   - small depth = sharp edges along the texture's shapes
    if (uHeightBlend) {
      vec4 heights = vec4(m0.a, m1.a, m2.a, m3.a);
      vec4 s = w + heights * min(w * 4.0, 1.0) * 0.6;  // height only counts where present
      float top4 = max(max(s.x, s.y), max(s.z, s.w));
      const float depth = 0.2;
      vec4 b = max(s - (top4 - depth), 0.0);
      w = b / (b.x + b.y + b.z + b.w);
    }

    albedo = w.x * m0.rgb + w.y * m1.rgb + w.z * m2.rgb + w.w * m3.rgb;

    // Anti-tiling: a texture repeated 1000 times shows a pattern from far
    // away. Darken/lighten it with a noise much bigger than one repeat.
    vec2 big = vWorldPos.xz / (uTexScale * 23.0);
    albedo *= 0.85 + 0.21 * (gradientNoise(big).x + 0.5 * gradientNoise(big * 2.3).x + 1.0) * 0.67;
  }

  // [EROSION] Water channels: darker, damp soil (less on snow and rock).
  albedo *= 1.0 - 0.35 * smoothstep(0.2, 0.9, erosion.r) * (w.x + w.y);

  // [MATERIALS+LIGHT] Colour variation that the 4 tiling textures can't give.
  if (uMaterialRules) {
    vec2 q = vWorldPos.xz;
    float big = gradientNoise(q / 900.0).x + 0.5 * gradientNoise(q / 260.0).x;
    // GRASS: real grass is darker and less saturated than the texture.
    // Lush (deep green) low down and where water collects; dry (yellow-
    // brown) high up, on south faces and in patches.
    float dryness = clamp(0.35 + 1.3 * (h - 0.25) - 0.35 * northFacing + 0.45 * big
                          - 0.6 * smoothstep(0.1, 0.7, erosion.r + erosion.g), 0.0, 1.0);
    vec3 grassTint = mix(vec3(0.72, 0.85, 0.66), vec3(1.15, 1.02, 0.66), dryness);
    float grey = dot(albedo, vec3(0.3, 0.59, 0.11));
    albedo = mix(albedo, mix(vec3(grey), albedo, 0.8) * grassTint, w.y);
    // ROCK: strata (layers of different rock, bands in height, bent by
    // noise; faded where the bands would be smaller than a pixel), and dark
    // streaks where water runs down it.
    float bandFade = 1.0 - smoothstep(1.5, 4.0, fwidth(vWorldPos.y));
    float strata = sin(vWorldPos.y / 6.0 + 3.0 * gradientNoise(q / 180.0).x) * 0.5 + 0.5;
    albedo *= mix(1.0, 0.82 + 0.3 * strata, w.z * 0.7 * bandFade);
    albedo *= 1.0 - 0.3 * smoothstep(0.3, 0.9, erosion.r) * w.z;
    // SCREE: on rock at 28-38 degrees above the grass line: loose, lighter,
    // greyer broken rock (the aprons thermal erosion made).
    float scree = w.z * smoothstep(0.11, 0.14, slope) * (1.0 - smoothstep(0.2, 0.24, slope)) * smoothstep(0.25, 0.4, hRule);
    albedo = mix(albedo, vec3(dot(albedo, vec3(0.33))) * vec3(1.18, 1.16, 1.12) + 0.02, scree);
    albedo *= 0.92 + 0.16 * smoothstep(-0.8, 0.8, big); // and broad light/dark patches everywhere
  }

  // [WEATHER] WET GROUND is darker: water fills the pores, so less light
  // scatters back out of the surface. Snow doesn't (it's snow).
  // PUDDLES: on flat ground, where noise says so (more where the erosion
  // map says water flows). The wetter, the more of the flat ground they
  // cover. Under a puddle it's darker still.
  float wet = uWetness * (1.0 - w.w);
  float puddle = 0.0;
  float footprint = length(fwidth(vWorldPos.xz));  // metres per pixel (outside any if: derivatives)
  if (wet > 0.0) {
    vec2 q = vWorldPos.xz;
    float noise = gradientNoise(q / 12.0).x + 0.35 * gradientNoise(q / 4.5 + 17.0).x + 0.6 * erosion.r;
    float flatness = smoothstep(0.965, 0.99, nMacro.y);
    puddle = flatness * smoothstep(0.55 - 0.65 * wet, 0.6 - 0.65 * wet, noise) * smoothstep(0.2, 0.5, wet);
    albedo *= mix(1.0, 0.65, wet) * (1.0 - 0.5 * puddle);
  }

  // ===========================================================================
  // [VEGETATION] FORESTS on the ground. The same density the trees use
  // (vegetation.js). Near the camera the trees are real (instanced) and
  // the ground under them is FOREST FLOOR (needles, leaf litter, shade:
  // darker and browner). Where the trees end (from 75% to 100% of the tree
  // distance) the forest becomes a CANOPY COLOUR: from far away, a forest
  // is a dark green texture with a bit of variation. No trees on beaches
  // (sand weight) or above the tree line; snow cover lightens the canopy.
  // ===========================================================================
  if (uVegetation && !uShowWeights) {
    float forest = forestDensity(vWorldPos.xz, h, nMacro.y) * (1.0 - w.x) * (1.0 - w.w * (1.0 - uSnowCover));
    float distXZ = length(vWorldPos.xz - uCameraPos.xz);
    float far = uTreesDrawn ? smoothstep(0.75 * uTreeDistance, uTreeDistance, distXZ) : 1.0;
    // Crowns and gaps: noise at ~tree size, faded out where smaller than a pixel.
    float crowns = gradientNoise(vWorldPos.xz / 9.0).x * (1.0 - smoothstep(2.0, 5.0, footprint));
    float variation = 0.8 + 0.3 * gradientNoise(vWorldPos.xz / 60.0).x + 0.35 * crowns;
    vec3 canopy = mix(vec3(0.05, 0.095, 0.055), vec3(0.075, 0.145, 0.05), broadleafShare(h, vWorldPos.xz)) * variation;
    canopy = mix(canopy, vec3(0.6, 0.63, 0.66), 0.45 * uSnowCover);
    albedo = mix(albedo, albedo * vec3(0.7, 0.62, 0.5), forest * (1.0 - far) * 0.85); // forest floor
    albedo = mix(albedo, canopy, smoothstep(0.0, 0.5, forest) * far);                // canopy
  }

  // [TEXTURE SPLATTING] Debug: show the weights as colours
  // (sand yellow, grass green, rock red, snow white).
  if (uShowWeights) {
    albedo = w.x * vec3(0.9, 0.8, 0.1) + w.y * vec3(0.1, 0.7, 0.1)
           + w.z * vec3(0.8, 0.15, 0.1) + w.w * vec3(1.0);
  }

  // [CHUNKS] Debug tint so you can see where one chunk ends and the next starts.
  // [GEOMIPMAPPING] Stronger tint, and no fog with a debug tint, so the
  // colours stay readable when you fly far out to inspect the LOD rings.
  // [CDLOD] The LOD tint fades into the next level's colour as it morphs.
  if (uChunkTint != vec3(0.0)) albedo = mix(albedo, mix(uChunkTint, uTintNext, vMorph), 0.6);

  // [EROSION] Debug: the erosion map itself (blue = flow, pink = sediment).
  if (uShowErosion) {
    albedo = mix(vec3(0.25), vec3(0.1, 0.4, 1.0), erosion.r);
    albedo = mix(albedo, vec3(1.0, 0.3, 0.6), erosion.g);
  }

  // [MATERIALS+LIGHT] Sky visibility from the AO map (1 = open sky).
  float skyVisible = 1.0;
  if (uUseAO) {
    vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
    vec2 uv = (texel * uAOScale + 0.5) / vec2(textureSize(uAO, 0));
    skyVisible = texture(uAO, uv).r;
  }

  // --- Simple lighting: Lambert diffuse + sky ambient ---
  float diffuse = max(dot(n, uSunDir), 0.0);
  float sunVisible = 1.0; // [WEATHER] shadow x cloud shadow, kept for the puddles' glints

  // [SHADOWS] BEFORE: only the line above (does it FACE the sun?).
  // NOW also: does the sun REACH it? Look it up in the shadow map, at this
  // pixel's position (same mapping as the normal map, scaled to the shadow
  // map's size, which can be smaller than the heightmap).
  if (uShadows) {
    vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
    vec2 uv = (texel * uShadowScale + 0.5) / vec2(textureSize(uShadowMap, 0));
    sunVisible = texture(uShadowMap, uv).r;  // [WEATHER] was diffuse *= ...
  }
  sunVisible *= cloudShadow(vWorldPos, uSunDir); // [CLOUDS] less sun under a cloud
  sunVisible *= treeShadow(vWorldPos, 1.0);      // [TREE SHADOWS] trees cast shadows on the ground
  diffuse *= sunVisible;
  // [ATMOSPHERE] BEFORE: always the fixed colours of the "else" branch.
  // NOW: sunlight coloured by the air it crossed, ambient = the average sky.
  // [MATERIALS+LIGHT] BEFORE: ambient = skyAmbient() * 0.6 everywhere.
  // NOW: sky light x how much sky it sees (a bit more of it: the average
  // point doesn't see all of the sky), plus BOUNCE light for the rest: the
  // terrain it sees instead, lit by the sun and sky, reflecting ~20%.
  vec3 lit;
  vec3 skyLight = uAtmosphere ? skyAmbient() : vec3(0.25, 0.30, 0.40) * mix(0.1, 1.0, uDaylight);
  vec3 sunLight = uAtmosphere ? uSunColor : vec3(1.0, 0.95, 0.85) * uDaylight;
  vec3 bounce = 0.2 * (sunLight * max(uSunDir.y, 0.0) * 0.6 + skyLight * 0.7);
  vec3 ambient = uUseAO ? skyLight * 0.72 * skyVisible + bounce * (1.0 - skyVisible)
                        : skyLight * (uAtmosphere ? 0.6 : 1.0);
  if (uAtmosphere) lit = albedo * (uSunColor * diffuse + ambient);
  else lit = albedo * (vec3(1.0, 0.95, 0.85) * diffuse * uDaylight +            // [DAY/NIGHT] * uDaylight
                       ambient + uFlash * 0.5); // [WEATHER] + flash [MATERIALS+LIGHT] ambient was the fixed colour
  if (uShowAO) lit = vec3(skyVisible);  // [MATERIALS+LIGHT] debug
  bool debugView = uChunkTint != vec3(0.0) || uShowWeights || uShowErosion || uShowAO;

  // [WEATHER] REFLECTIONS on wet ground. A puddle is a flat mirror (its
  // normal is straight up, plus rain ripples); wet ground is only a little
  // shiny. Same Fresnel + sky + glint recipe as the water shader.
  if (wet > 0.0 && !debugView) {
    vec3 toEye = normalize(uCameraPos - vWorldPos);
    vec2 ripple = rainRipples(vWorldPos.xz, footprint) * puddle;
    vec3 pn = normalize(mix(n, vec3(0.0, 1.0, 0.0), puddle) + vec3(-ripple.x, 0.0, -ripple.y));
    float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(pn, toEye), 0.0), 5.0);
    vec3 r = reflect(-toEye, pn);
    vec3 sky = uAtmosphere ? skyColor(r)
                           : mix(uFogColor, vec3(0.22, 0.42, 0.75), clamp(r.y * 2.0, 0.0, 1.0)) * mix(0.1, 1.0, uDaylight);
    float shine = max(puddle, 0.25 * wet);
    lit = mix(lit, sky, fresnel * shine);
    vec3 light = uAtmosphere ? uSunColor : vec3(1.0, 0.95, 0.85) * uDaylight;
    lit += light * pow(max(dot(r, uSunDir), 0.0), 300.0) * 4.0 * sunVisible * shine;
  }

  // [ATMOSPHERE] BEFORE: always the distance fog below. NOW: aerial perspective.
  if (uAtmosphere && !debugView) {
    vec3 seen = aerialPerspective(lit, uCameraPos, vWorldPos);
    outColor = vec4(uFilmic ? filmic(seen) : seen, 1.0); // [MATERIALS+LIGHT] filmic
    return;
  }

  // --- Distance fog ---
  float dist = length(vWorldPos - uCameraPos);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  if (debugView) fog = 0.0; // [GEOMIPMAPPING] debug views: no fog
  vec3 color = mix(lit, uFogColor, fog);
  outColor = vec4(uFilmic && !debugView ? filmic(color) : color, 1.0); // [MATERIALS+LIGHT] filmic
}
`;

// =============================================================================
// [WATER] The water shaders.
// Vertex: the terrain's vertex shader with WATER defined (see positionAt).
// Fragment: how water looks. Everything here is per pixel:
//   - DEPTH: water surface minus the terrain under it (read from the
//     heightmap). Shallow water is clear, deep water dark: opacity grows
//     with depth, and we BLEND with the terrain already drawn behind it.
//   - WAVES: a few octaves of moving noise give a rippled normal (the
//     derivative trick from detail.js again).
//   - REFLECTION: water reflects the sky more at grazing angles (Fresnel:
//     look straight down = see into it, look across = see a mirror).
//     The "sky" is a simple gradient + a sharp sun glint, which the shadow
//     map switches off where mountains block the sun.
//   - FOAM where the water gets very shallow, along the shores.
//
// [WATER FIX 3] The water FLOWS downhill: waves and foam are carried along
//   the slope (a two-phase "flow map"), instead of all drifting one way.
//
// [WATER FIX 2] BEFORE: the waves were added to a FLAT surface normal
//   (0, 1, 0), everywhere. Where a river drops steeply (from one lake down
//   to the next, or down a mountainside) the water surface is a TILTED
//   sheet, but it was shaded like a flat mirror-lake: it looked like a wall
//   of glass standing up out of the water.
// NOW: the surface's real slope comes from the water map (its gradient).
//   The normal tilts with it, and STEEP water turns into white water
//   (rapids, falls): foamy, opaque, rough, flowing downhill.
// =============================================================================
const WATER_VERTEX_SHADER = VERTEX_SHADER.replace('#version 300 es', '#version 300 es\n#define WATER');

const WATER_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int; // uGridSize is shared with the vertex shader: same precision needed

in vec3 vWorldPos;

uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uTime;                 // seconds, for moving waves
uniform highp sampler2D uHeightmap;  // to know the depth
uniform int uGridSize;
uniform float uCellSize;
uniform float uHalfWorld;
uniform float uHeightScale;
uniform bool uShadows;               // [SHADOWS] no sun glint in shadow
uniform sampler2D uShadowMap;
uniform float uShadowScale;
uniform highp sampler2D uWaterMap;   // [WATER FIX 2] the surface, for its slope
uniform float uWaterScale;
uniform float uSeaLevel;
${ATMOSPHERE_GLSL} // [ATMOSPHERE]
${CLOUD_GLSL} // [CLOUDS]
${WEATHER_GLSL} // [WEATHER] rain ripples, wind
${DETAIL_GLSL}

out vec4 outColor;

float terrainHeight(vec2 t) {        // bilinear heightmap, metres
  ivec2 i = ivec2(floor(t));
  vec2 f = t - floor(t);
  ivec2 hi = ivec2(uGridSize - 1);
  float a = texelFetch(uHeightmap, clamp(i, ivec2(0), hi), 0).r;
  float b = texelFetch(uHeightmap, clamp(i + ivec2(1, 0), ivec2(0), hi), 0).r;
  float c = texelFetch(uHeightmap, clamp(i + ivec2(0, 1), ivec2(0), hi), 0).r;
  float d = texelFetch(uHeightmap, clamp(i + ivec2(1, 1), ivec2(0), hi), 0).r;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) * uHeightScale;
}

// [WATER FIX 2] Water level in metres at water-map coordinates w, bilinear.
// channel 0 = the surface (like the vertex shader), 1 = the slope map
// (dry land = the nearest water's level, see water.js).
// [WATER FIX 3] Wave slopes: 3 sizes (metres) of noise, fading when < 2
// pixels. "offset" = how far the flow has carried the pattern (metres),
// "wind" = the old drift (still water only), "rough" = bigger waves.
// [WEATHER] x (1 + 1.5 * uWaves): bigger waves in strong wind.
vec2 waveSlope(vec2 p, vec2 offset, float wind, float rough, float footprint) {
  vec2 slope = vec2(0.0);
  for (int i = 0; i < 3; i++) {
    float wavelength = 9.0 / pow(2.6, float(i));
    vec2 drift = wind * uTime * vec2(0.4, 0.3) * (1.0 + float(i) * 0.6);
    float fade = 1.0 - smoothstep(0.25 * wavelength, 0.5 * wavelength, footprint);
    slope += fade * (0.12 + 0.35 * rough) * (1.0 + 1.5 * uWaves) * gradientNoise((p - offset) / wavelength + drift + float(i) * 13.0).yz;
  }
  return slope;
}

float waterLevel(vec2 w, int channel) {
  ivec2 i = ivec2(floor(w));
  vec2 f = w - floor(w);
  ivec2 hi = ivec2(textureSize(uWaterMap, 0) - 1);
  float a = texelFetch(uWaterMap, clamp(i, ivec2(0), hi), 0)[channel];
  float b = texelFetch(uWaterMap, clamp(i + ivec2(1, 0), ivec2(0), hi), 0)[channel];
  float c = texelFetch(uWaterMap, clamp(i + ivec2(0, 1), ivec2(0), hi), 0)[channel];
  float d = texelFetch(uWaterMap, clamp(i + ivec2(1, 1), ivec2(0), hi), 0)[channel];
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) * uHeightScale;
}

void main() {
  vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;

  // [WATER FIX 2] The surface's slope (rise per metre, x and z): central
  // differences one water-map cell apart. Then "steepness" -> rapids:
  // none below ~8 degrees, all white water above ~27 degrees.
  vec2 grad = vec2(0.0);
  if (uWaterScale > 0.0) {
    vec2 w = texel * uWaterScale;
    float cellMetres = uCellSize / uWaterScale;
    grad = vec2(waterLevel(w + vec2(1.0, 0.0), 1) - waterLevel(w - vec2(1.0, 0.0), 1),
                waterLevel(w + vec2(0.0, 1.0), 1) - waterLevel(w - vec2(0.0, 1.0), 1)) / (2.0 * cellMetres);
    // The sea is flat: where it's higher than the map's water, no slope.
    if (waterLevel(w, 0) < uSeaLevel * uHeightScale) grad = vec2(0.0);
  }
  float rapids = smoothstep(0.15, 0.5, length(grad));
  vec2 downhill = length(grad) > 1e-4 ? -normalize(grad) : vec2(0.0);

  // [WATER FIX 3] FLOW. BEFORE: every wave pattern drifted in the same
  // direction (a "wind"), so on half the rivers it went uphill, and the
  // rapids' noise was even moved the wrong way (p + v*t moves a pattern
  // BACKWARDS; p - v*t moves it forwards).
  // NOW: water on a slope flows downhill (faster when steeper); still water
  // (lakes, the sea) keeps the wind drift.
  // Pushing a pattern along a velocity that differs from place to place
  // stretches it more and more over time. The standard "flow map" trick: two
  // copies half a cycle apart, each pushed for one cycle then reset, and
  // cross-faded so each resets while it's invisible (weight 0).
  float flowing = smoothstep(0.002, 0.02, length(grad));     // ~0.1 to ~1 degree
  vec2 velocity = downhill * flowing * (0.8 + 3.0 * rapids);  // metres per second
  const float CYCLE = 2.0;                                    // seconds
  float phaseA = fract(uTime / CYCLE), phaseB = fract(uTime / CYCLE + 0.5);
  float weightA = 1.0 - abs(2.0 * phaseA - 1.0);              // 0 at the reset, 1 halfway
  vec2 offsetA = velocity * phaseA * CYCLE, offsetB = velocity * phaseB * CYCLE + vec2(37.0, 11.0);

  // Metres of water here. The terrain mesh (LOD, detail noise) isn't exactly
  // this bilinear heightmap, so near the shore this can be a bit off, even
  // negative. So it only sets how see-through the water is; whether water is
  // visible at all is the depth test's job (cutting by this value made the
  // shoreline ragged).
  float depth = max(vWorldPos.y - terrainHeight(texel), 0.05);

  // --- Waves: moving noise slopes, 3 sizes (metres), fading when < 2 pixels ---
  vec2 p = vWorldPos.xz;
  float footprint = max(length(dFdx(p)), length(dFdy(p)));   // metres per pixel
  // [WATER FIX 3] The wave loop moved into waveSlope(), called for both copies.
  float wind = 1.0 - flowing;
  vec2 slope = mix(waveSlope(p, offsetB, wind, rapids, footprint),
                   waveSlope(p, offsetA, wind, rapids, footprint), weightA);
  // [WATER FIX 2] BEFORE: vec3(-slope.x, 1.0, -slope.y), a flat surface + waves.
  // NOW the surface's own slope is added: tilted water reflects as tilted.
  slope += grad;
  slope += rainRipples(p, footprint) * (1.0 - rapids); // [WEATHER] raindrops (lost in white water)
  vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));

  // --- Sunlight reaching the water ([SHADOWS] map) ---
  float sun = 1.0;
  if (uShadows) {
    vec2 uv = (texel * uShadowScale + 0.5) / vec2(textureSize(uShadowMap, 0));
    sun = texture(uShadowMap, uv).r;
  }
  sun *= cloudShadow(vWorldPos, uSunDir); // [CLOUDS]

  // --- Reflection: Fresnel (Schlick's approximation, water: 2% head-on) ---
  vec3 toEye = normalize(uCameraPos - vWorldPos);
  float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(n, toEye), 0.0), 5.0);
  vec3 r = reflect(-toEye, n);
  vec3 sky = mix(uFogColor, vec3(0.22, 0.42, 0.75), clamp(r.y * 2.0, 0.0, 1.0));
  float glint = pow(max(dot(r, uSunDir), 0.0), 400.0) * 6.0 * sun;
  // [ATMOSPHERE] BEFORE: always the made-up gradient above. NOW: the real sky
  // in the reflected direction, and a glint the colour of the sunlight.
  if (uAtmosphere) {
    sky = skyColor(r);
    glint = pow(max(dot(r, uSunDir), 0.0), 400.0) * 5.0 * sun;
  }

  // --- The water body: dark blue-green, lit a little by the sun ---
  vec3 body = vec3(0.02, 0.09, 0.11) * (0.35 + 0.65 * sun * max(uSunDir.y, 0.0) * 2.0);
  if (uAtmosphere) // [ATMOSPHERE] lit by the coloured sun and the sky instead
    body = vec3(0.02, 0.09, 0.11) * (uSunColor * 1.3 * sun * max(uSunDir.y, 0.0) + skyAmbient() * 0.6);
  float opacity = 1.0 - exp(-depth * 0.8);              // 63% at 1.25 m

  vec3 color = mix(body, sky, fresnel);
  float alpha = opacity + (1.0 - opacity) * fresnel;    // reflection also hides the bottom

  // --- [WATER FIX 2] White water where it's steep: churning foam, opaque ---
  float fine = 1.0 - smoothstep(0.1, 0.4, footprint);  // the small swirls fade out far away
  // [WATER FIX 3] Carried by the flow like the waves (same two copies).
  vec2 pa = p - offsetA, pb = p - offsetB;
  float churnA = gradientNoise(pa * 0.35).x + 0.5 * fine * gradientNoise(pa * 1.1).x;
  float churnB = gradientNoise(pb * 0.35).x + 0.5 * fine * gradientNoise(pb * 1.1).x;
  float churn = smoothstep(-0.3, 0.4, mix(churnB, churnA, weightA));
  float white = rapids * mix(0.55, 1.0, churn);
  vec3 foamLight = uAtmosphere ? uSunColor * sun * max(uSunDir.y, 0.0) + skyAmbient() * 0.8
                               : vec3(1.0, 0.95, 0.85) * sun * max(uSunDir.y, 0.0) + vec3(0.3, 0.35, 0.45);
  color = mix(color, vec3(0.85) * foamLight, white);
  alpha = mix(alpha, 1.0, rapids);
  glint *= 1.0 - rapids;

  // --- Shore foam ---
  float shore = 1.0 - smoothstep(0.0, 0.5, depth);
  float foam = shore * smoothstep(0.0, 0.35, gradientNoise(p * 0.7 + uTime * vec2(0.2, -0.15)).x + 0.15);
  color = mix(color, vec3(0.9), foam * 0.7);
  alpha = max(alpha, foam * 0.7);

  // --- Fog, same as the terrain ---
  float dist = length(vWorldPos - uCameraPos);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  if (uAtmosphere) {
    // [ATMOSPHERE] Aerial perspective instead. The glint is light FROM the
    // sun, so it's dimmed by the air (black in, the dimming out) and coloured.
    vec3 seen = aerialPerspective(color, uCameraPos, vWorldPos);
    vec3 dim = aerialPerspective(vec3(1.0), uCameraPos, vWorldPos) - aerialPerspective(vec3(0.0), uCameraPos, vWorldPos);
    color = seen;
    outColor = vec4(color * alpha + glint * uSunColor * dim, alpha);
    return;
  }
  color = mix(color, uFogColor, fog);
  glint *= 1.0 - fog;

  // Premultiplied alpha: blend with ONE, ONE_MINUS_SRC_ALPHA. The glint is
  // added on top (light, not paint).
  outColor = vec4(color * alpha + glint, alpha);
}
`;

// [FRUSTUM CULLING] Debug shader for coloured lines (chunk boxes, frustum).
const LINE_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColor;
uniform mat4 uViewProj;
out vec3 vColor;
void main() {
  vColor = aColor;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

const LINE_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 outColor;
void main() { outColor = vec4(vColor, 1.0); }
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error('Shader compile error:\n' + log);
  }
  return shader;
}

function createProgram(gl, vsSource, fsSource) {
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, vsSource));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fsSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error('Program link error:\n' + gl.getProgramInfoLog(program));
  }
  return program;
}

export class TerrainRenderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true });
    if (!gl) throw new Error('WebGL2 is not supported in this browser.');
    this.gl = gl;

    this.program = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
    this.uniforms = {};
    for (const name of ['uViewProj', 'uCameraPos', 'uHeightScale', 'uSunDir',
                        'uFogColor', 'uFogDensity', 'uWireframe', 'uChunkTint',
                        // [GPU HEIGHTMAP]
                        'uHeightmap', 'uChunkOrigin', 'uGridSize', 'uCellSize', 'uHalfWorld',
                        // [CDLOD]
                        'uNodeStep', 'uMorphRange', 'uLodCameraPos', 'uTintNext',
                        // [NORMAL MAP]
                        'uUseNormalMap', 'uNormalMap',
                        // [DETAIL NOISE]
                        'uDetailAmplitude', 'uDetailOctaves', 'uDetailFade', 'uDetailNormalOctaves',
                        // [TEXTURE SPLATTING]
                        'uSplat', 'uMaterials', 'uTexScale', 'uTriplanar', 'uHeightBlend', 'uShowWeights',
                        // [SHADOWS]
                        'uShadows', 'uShadowMap', 'uShadowScale',
                        // [EROSION]
                        'uUseErosionMap', 'uErosionMap', 'uErosionScale', 'uShowErosion',
                        // [ATMOSPHERE]
                        'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky',
                        'uDaylight', // [DAY/NIGHT]
                        // [MATERIALS+LIGHT]
                        'uMaterialRules', 'uUseAO', 'uAO', 'uAOScale', 'uShowAO', 'uFilmic',
                        'uSeaLevel', 'uWaterMap', 'uWaterScale',
                        'uKeepShore', // [SHORE FIX 2]
                        ...WEATHER_UNIFORMS, // [WEATHER]
                        'uVegetation', 'uTreesDrawn', 'uForestCover', 'uTreeLine', 'uTreeDistance', // [VEGETATION]
                        'uTreeShadows', 'uTreeShadowMap', 'uTreeShadowMatrix', 'uTreeShadowDepth', // [TREE SHADOWS]
                        ...CLOUD_UNIFORMS]) { // [CLOUDS]
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    // [CHUNKS] BEFORE: one VAO + one vertex buffer created here for the whole
    // terrain. NOW: each chunk gets its own (see uploadTerrain). Only the
    // shared index buffers are created once, here.
    this.chunks = [];
    this.triangleIndexBuffer = gl.createBuffer();
    this.lineIndexBuffer = gl.createBuffer();

    // [GPU HEIGHTMAP] Created once and reused for every terrain:
    // the heightmap texture, and ONE VAO + vertex buffer holding the grid
    // that all chunks share. (Replaces the per-chunk VAOs from [CHUNKS].)
    this.heightmap = gl.createTexture();

    // [NORMAL MAP] The slope texture (recreated by uploadNormalMap), and
    // anisotropic filtering if the GPU has it: keeps the normal map sharp on
    // terrain seen at a grazing angle, which is most terrain.
    this.normalMap = null;
    this.anisotropyExt = gl.getExtension('EXT_texture_filter_anisotropic');

    this.materials = null; // [TEXTURE SPLATTING] the texture array (uploadMaterials)

    // [SHADOWS] The shadow-map builder, and a counter that changes with every
    // new terrain (so the shadow map knows it must be rebuilt).
    this.shadows = new TerrainShadows(gl);
    this.ao = new TerrainAO(gl); // [MATERIALS+LIGHT] sky visibility map
    this.atmosphere = new Atmosphere(gl); // [ATMOSPHERE] sky texture + sky shader
    this.clouds = new Clouds(gl, ATMOSPHERE_GLSL); // [CLOUDS] framebuffers + cloud shaders
    this.precipitation = new Precipitation(gl, ATMOSPHERE_GLSL); // [WEATHER] rain and snow particles
    this.vegetation = new Vegetation(gl, { ATMOSPHERE_GLSL, CLOUD_GLSL, CLOUD_UNIFORMS, DETAIL_GLSL }); // [VEGETATION]
    this.terrainVersion = 0;

    this.erosionMap = null; // [EROSION] flow + sediment texture (uploadErosionMap)
    this.erosionSize = 0;

    // [WATER] The water program: terrain vertex shader (+ WATER), water
    // fragment shader. Same names, different program -> its own locations.
    this.waterProgram = createProgram(gl, WATER_VERTEX_SHADER, WATER_FRAGMENT_SHADER);
    this.waterUniforms = {};
    for (const name of ['uViewProj', 'uChunkOrigin', 'uNodeStep', 'uMorphRange', 'uLodCameraPos',
                        'uGridSize', 'uCellSize', 'uHalfWorld', 'uHeightScale', 'uUseNormalMap',
                        'uDetailOctaves', 'uDetailAmplitude', 'uDetailFade', // the same ground as the terrain
                        'uHeightmap', 'uWaterMap', 'uWaterScale', 'uSeaLevel',
                        'uCameraPos', 'uSunDir', 'uFogColor', 'uFogDensity', 'uTime',
                        'uShadows', 'uShadowMap', 'uShadowScale',
                        'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky', // [ATMOSPHERE] [DAY/NIGHT]
                        ...WEATHER_UNIFORMS, // [WEATHER]
                        ...CLOUD_UNIFORMS]) { // [CLOUDS]
      this.waterUniforms[name] = gl.getUniformLocation(this.waterProgram, name);
    }
    this.waterMap = null;
    this.waterSize = 0;

    // [CDLOD] The patch's index buffers (triangles + wireframe lines).
    this.cdlodTriBuffer = gl.createBuffer();
    this.cdlodLineBuffer = gl.createBuffer();
    this.gridVao = gl.createVertexArray();
    this.gridBuffer = gl.createBuffer();

    // [FRUSTUM CULLING] Debug lines: one dynamic buffer refilled every frame.
    this.lineProgram = createProgram(gl, LINE_VERTEX_SHADER, LINE_FRAGMENT_SHADER);
    this.lineViewProjLoc = gl.getUniformLocation(this.lineProgram, 'uViewProj');
    this.debugVao = gl.createVertexArray();
    this.debugBuffer = gl.createBuffer();
    gl.bindVertexArray(this.debugVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.debugBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 6 * 4, 0);     // position
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 6 * 4, 3 * 4); // colour
    gl.bindVertexArray(null);

    // GPU timer. With vsync on, fps is capped at the monitor's refresh rate
    // (60/75/144...), so it can't tell you how much headroom is left. A timer
    // query measures how long the GPU actually spent drawing. Not every
    // browser/GPU exposes it, so it's optional.
    this.timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.pendingQueries = [];
    this.gpuMs = null;

    gl.enable(gl.DEPTH_TEST);   // nearer triangles hide farther ones
    gl.enable(gl.CULL_FACE);    // skip triangles facing away from us
    gl.cullFace(gl.BACK);
  }

  // Upload a chunked terrain from mesh.js to the GPU. Called whenever the
  // terrain changes. Throws if the GPU ran out of memory.
  // [GPU HEIGHTMAP] Now also takes the heightfield, to upload as a texture.
  uploadTerrain(terrain, heightfield) {
    const gl = this.gl;

    // [GPU HEIGHTMAP] A texture can't be bigger than the GPU allows (often
    // 8192 or 16384). Check BEFORE touching anything, so a refused terrain
    // leaves the previous one on screen.
    const size = heightfield.size;
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (size > maxTextureSize) {
      throw new Error(`This GPU's largest texture is ${maxTextureSize}², too small for ${size}².`);
    }

    this.deleteChunks();

    // [CHUNKS] The index buffers are shared by all chunks. The
    // ELEMENT_ARRAY_BUFFER binding is part of a VAO's state, so we upload
    // with no VAO bound and attach a buffer to each chunk's VAO in render().
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, terrain.triangleIndices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.lineIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, terrain.lineIndices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    // [GEOMIPMAPPING] Index COUNTS are no longer the whole buffer: each
    // chunk draws one variant (offset + count) out of it. Remember the table.
    this.lod = terrain.lod;
    this.chunksPerSide = terrain.chunksPerSide;

    // =========================================================================
    // [GPU HEIGHTMAP] BEFORE: one vertex buffer + one VAO per chunk, each full
    // of positions and normals:
    //
    //     for (const chunk of terrain.chunks) {
    //       const vao = gl.createVertexArray(), vbo = gl.createBuffer();
    //       gl.bufferData(gl.ARRAY_BUFFER, chunk.vertexData, gl.STATIC_DRAW);
    //       ...position at location 0, normal at location 1
    //     }
    //
    // NOW: (1) the heights go into ONE texture, (2) ONE small grid of (x, z)
    // coordinates is shared by every chunk, and (3) a chunk is just data:
    // where it is in the heightmap. No per-chunk GPU objects at all.
    // =========================================================================

    // (1) The heightmap texture. R32F = one 32-bit float per texel ("red"
    // channel only), exactly the Float32Array from heightfield.js.
    gl.bindTexture(gl.TEXTURE_2D, this.heightmap);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, size, size, 0, gl.RED, gl.FLOAT, heightfield.heights);
    // We read exact texels with texelFetch(), so no filtering or mipmaps.
    // (Float textures can't be filtered in WebGL2 without an extension anyway.)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.gridSize = size;
    this.terrainVersion++; // [SHADOWS]
    this.cellSize = terrain.cellSize;
    this.halfWorld = terrain.halfWorld;

    // (2) The shared grid: 2 unsigned bytes per vertex, read by the shader as
    // vec2 aGridPos. vertexAttribPointer converts the bytes to floats.
    gl.bindVertexArray(this.gridVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, terrain.gridCoords, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.UNSIGNED_BYTE, false, 0, 0);
    gl.bindVertexArray(null);

    // [CDLOD] Upload the patch index buffers and keep the quadtree bounds.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cdlodTriBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, terrain.patch.triangleIndices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cdlodLineBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, terrain.patch.lineIndices, gl.STATIC_DRAW);
    this.patch = terrain.patch;
    this.quadtree = terrain.quadtree;

    // (3) Chunks: no GPU objects, just where they are and what they need.
    for (const chunk of terrain.chunks) {
      this.chunks.push({
        // [GPU HEIGHTMAP] first texel of this chunk in the heightmap
        origin: [chunk.cx * terrain.chunkQuads, chunk.cz * terrain.chunkQuads],
        min: chunk.min, max: chunk.max,
        minH: chunk.minH, maxH: chunk.maxH, // [GPU HEIGHTMAP] box heights, 0..1
        tint: debugTint(chunk.cx, chunk.cz),
        errors: chunk.errors,      // [GEOMIPMAPPING] error per level (0..1 units)
        level: 0, stitchMask: 0,   // [GEOMIPMAPPING] chosen every frame
      });
    }
    this.checkOutOfMemory();
  }

  // ===========================================================================
  // [NORMAL MAP] Upload the slope map and its mipmaps (from normalmap.js).
  // RG16F = 2 channels (slope x, slope z), 16-bit floats each: 4 bytes per
  // texel, precise for tiny and huge slopes alike, and (unlike R32F) the GPU
  // can FILTER it, i.e. blend between texels and between mip levels.
  // We hand WebGL 32-bit floats and it converts them to 16-bit.
  // ===========================================================================
  // ===========================================================================
  // [TEXTURE SPLATTING] Upload the material textures (from materials.js) as a
  // TEXTURE_2D_ARRAY: like a 2D texture, with a 3rd coordinate = layer.
  // RGBA8 is a renderable format, so the GPU can build the mipmaps itself
  // (generateMipmap), unlike the RG16F normal map.
  // ===========================================================================
  uploadMaterials({ size, layers, data }) {
    const gl = this.gl;
    this.materials = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.materials);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, size, size, layers, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT); // tiles: repeat forever
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    if (this.anisotropyExt) {
      const max = gl.getParameter(this.anisotropyExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
      gl.texParameterf(gl.TEXTURE_2D_ARRAY, this.anisotropyExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }
    return size * size * 4 * layers * 4 / 3; // bytes, with mipmaps
  }

  // ===========================================================================
  // [EROSION] Upload the flow/sediment map: RG8 (2 bytes per texel), filtered
  // and mipmapped like the others. null = no erosion: remove it.
  // ===========================================================================
  uploadErosionMap(map) {
    const gl = this.gl;
    if (this.erosionMap) { gl.deleteTexture(this.erosionMap); this.erosionMap = null; }
    if (!map) return;
    this.erosionMap = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.erosionMap);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, map.size, map.size, 0, gl.RG, gl.UNSIGNED_BYTE, map.data);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.erosionSize = map.size;
  }

  // ===========================================================================
  // [WATER] Upload the water surface map (R32F, read with texelFetch like the
  // heightmap) and add its highest water per node to the quadtree.
  // null = no lakes or rivers (the sea still works: it's a uniform).
  // Call after uploadTerrain (it needs the new quadtree).
  // ===========================================================================
  uploadWater(water) {
    const gl = this.gl;
    if (this.waterMap) { gl.deleteTexture(this.waterMap); this.waterMap = null; }
    if (this.quadtree) this.quadtree.waterMax = undefined;
    if (!water) return;
    this.waterMap = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.waterMap);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    // [WATER FIX 2] BEFORE: R32F, the surface only. NOW RG32F: R = the surface
    // (vertex shader), G = the level used for the water's SLOPE (rapids).
    const rg = new Float32Array(water.size * water.size * 2);
    for (let i = 0; i < water.surface.length; i++) { rg[2 * i] = water.surface[i]; rg[2 * i + 1] = water.slopeSurface[i]; }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, water.size, water.size, 0, gl.RG, gl.FLOAT, rg);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.waterSize = water.size;
    this.quadtree.waterMax = buildWaterBounds(water, this.quadtree, this.gridSize);
  }

  // [CLOUDS] The 3D noise texture (clouds.js buildCloudNoise), once at startup.
  uploadCloudNoise(noise) { return this.clouds.uploadNoise(noise); }

  uploadNormalMap(levels) {
    const gl = this.gl;
    if (this.normalMap) gl.deleteTexture(this.normalMap);
    this.normalMap = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.normalMap);

    // texStorage2D allocates every mip level at once; then we fill each.
    const size = levels[0].size;
    gl.texStorage2D(gl.TEXTURE_2D, levels.length, gl.RG16F, size, size);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    levels.forEach((level, m) => {
      gl.texSubImage2D(gl.TEXTURE_2D, m, 0, 0, level.size, level.size, gl.RG, gl.FLOAT, level.data);
    });

    // LINEAR_MIPMAP_LINEAR ("trilinear"): blend the 4 nearest texels in the
    // 2 nearest mip levels. Far away = smaller mip = no shimmering.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.anisotropyExt) {
      const max = gl.getParameter(this.anisotropyExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
      gl.texParameterf(gl.TEXTURE_2D, this.anisotropyExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }
    this.checkOutOfMemory();
  }

  deleteChunks() {
    // [GPU HEIGHTMAP] BEFORE: deleted every chunk's VAO and vertex buffer.
    // NOW: chunks own no GPU objects; the texture and grid buffer are reused.
    this.chunks = [];
    this.chunksPerSide = 0; // so LOD selection never looks for missing chunks
  }

  // WebGL doesn't throw on errors: you have to ask. bufferData reports
  // OUT_OF_MEMORY when the GPU can't fit a buffer.
  checkOutOfMemory() {
    const gl = this.gl;
    let err, oom = false;
    while ((err = gl.getError()) !== gl.NO_ERROR) if (err === gl.OUT_OF_MEMORY) oom = true;
    if (oom || gl.isContextLost()) {
      this.deleteChunks();
      throw new Error('The GPU ran out of memory for this grid size.');
    }
  }

  resize() {
    const gl = this.gl;
    const canvas = gl.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(canvas.clientWidth * dpr);
    const h = Math.floor(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    return w / h;
  }

  // viewProj:     the camera we draw with
  // cullViewProj: the camera whose frustum decides what's visible. Normally
  //               the same; different when "freeze culling" is on.
  // Returns stats about what was drawn.
  //
  // [GEOMIPMAPPING] options:
  //   lod:             false = everything at full detail
  //   lodCameraPos:    where distances are measured from (frozen camera when
  //                    "freeze" is on, so you can fly out and look at the rings)
  //   pixelsPerRadian: converts "metres of error at distance d" into pixels
  //   maxPixelError:   how much error (in pixels) is acceptable
  //   stitch:          false = don't fix cracks (to see them)
  //   tintMode:        'none' | 'chunks' | 'lod'
  // [CDLOD] options:
  //   lodMode:         'cdlod' | 'geomipmapping'
  //   lodDistance:     range[0] in leaf-node sizes (bigger = more detail)
  //   morph:           false = no geomorphing (to see popping and cracks)
  //   lodCameraHeight: height of the LOD camera above the ground under it
  // [DETAIL NOISE] options (CDLOD only):
  //   detail:          false = no detail, like before
  //   detailLevels:    extra quadtree levels below the heightmap's resolution
  //   detailStrength:  octave-0 height, in grid steps
  // [TEXTURE SPLATTING] options:
  //   splat:           false = flat colours, like before
  //   texScale:        metres per texture repeat
  //   triplanar, heightBlend: the two techniques, to switch off and compare
  //   (tintMode 'materials' shows the weights)
  // [SHADOWS] options:
  //   shadows:         false = no shadows, like before
  //   sunElevation:    degrees above the horizon      } [DAY/NIGHT] used only
  //   sunAzimuth:      degrees around the vertical axis } without sunDir
  //   shadowSoftness:  penumbra width (bigger = softer edges)
  // [WATER] options:
  //   water:           false = no water pass
  //   seaLevel:        0..1 of the Height (instant: a uniform)
  //   time:            seconds, animates the waves
  render({ viewProj, cullViewProj, cameraPos, heightScale, worldSize, drawMode,
           culling, tintMode, showBoxes, showFrustum,
           lod, lodCameraPos, pixelsPerRadian, maxPixelError, stitch,
           lodMode, lodDistance, morph, lodCameraHeight,
           normalMap, // [NORMAL MAP] false = per-vertex normals, like before
           detail, detailLevels, detailStrength, // [DETAIL NOISE]
           splat, texScale, triplanar, heightBlend, // [TEXTURE SPLATTING]
           shadows, sunElevation, sunAzimuth, shadowSoftness, // [SHADOWS]
           water, seaLevel, time, // [WATER]
           atmosphere, visibility, // [ATMOSPHERE]
           sunDir: givenSunDir, moonDir = [0, -1, 0], moonIllumination = 0, starMatrix, // [DAY/NIGHT]
           clouds, cloudCoverage, cloudBase, cloudThickness, cloudSize, cloudDensity, // [CLOUDS]
           cloudWind, cloudResolution,
           weather = CALM, // [WEATHER] weather.js Weather.frame()
           materialRules = true, ao = true, filmic = true, // [MATERIALS+LIGHT]
           // [VEGETATION] trees/grass: instanced near the camera; vegetation: forests at all
           vegetation = false, trees = true, grass = true, forestCover = 0.5, treeLine = 0.42, treeDistance = 1200,
           drawExtras = null }) { // [PLAYER] drawExtras(state, vegetation): the character, drawn with the scene
    const gl = this.gl;
    // [WEATHER] Atmosphere off: the fog greys with overcast and flashes.
    // BEFORE: const fog = [0.62, 0.74, 0.86];
    const fog = [0.62, 0.74, 0.86].map((c, i) =>
      Math.min(1, c + ([0.55, 0.57, 0.6][i] - c) * weather.overcast + 0.5 * weather.flash));

    gl.clearColor(fog[0], fog[1], fog[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Nothing uploaded yet (the first frames, while the terrain generates).
    if (!this.quadtree || !this.lod) {
      return { totalChunks: 0, visibleChunks: 0, drawCalls: 0, trianglesDrawn: 0, levelCounts: [], selectMs: 0 };
    }

    // Start timing the GPU work (results arrive a few frames later).
    let query = null;
    if (this.timerExt && this.pendingQueries.length < 4) {
      query = gl.createQuery();
      gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, query);
    }

    // [FRUSTUM CULLING] 6 planes from the culling camera's matrix.
    const planes = extractFrustumPlanes(cullViewProj);

    // =========================================================================
    // [CDLOD] BEFORE: culling + LOD selection worked on the fixed chunks, and
    // the draw loop drew chunks. NOW both LOD modes produce the same thing, a
    // DRAW LIST, and one loop below draws it. Each item says:
    //   origin, step      which texels the patch covers (step = 2^level)
    //   morphRange        [CDLOD] where it morphs (0,0 = never)
    //   part              which slice of which index buffer
    //   level, box        for stats, tint and the debug boxes
    // =========================================================================
    const items = [];
    const selectStart = performance.now();
    let lodStats;
    // [CDLOD] LOD distances: horizontal + height above ground (see cdlod.js).
    const lodCamera = [lodCameraPos[0], Math.max(lodCameraHeight, 0), lodCameraPos[2]];

    // [DETAIL NOISE] Off in GeoMipMapping mode: its chunks can't go finer
    // than the heightmap, and its error metric doesn't know about noise.
    const useDetail = detail && lodMode === 'cdlod';
    const D = useDetail ? detailLevels : 0;               // extra levels
    const detailAmplitude = useDetail ? detailStrength * this.cellSize : 0; // metres
    const detailOctaves = useDetail ? D + 1 : 0;          // geometry octaves
    const detailFade = new Float32Array(MAX_DETAIL_OCTAVES * 2);

    if (lodMode === 'cdlod') {
      // =======================================================================
      // [CDLOD] Quadtree selection: culling and LOD in one walk of the tree.
      // =======================================================================
      const tree = this.quadtree;
      // [DETAIL NOISE] BEFORE: tree.levelCount levels, the finest one with
      // leaves of N texels. NOW: D more levels, each half the size.
      const levelCount = tree.levelCount + D;
      const leafWorldSize = tree.N * this.cellSize / 2 ** D;
      const r = computeRanges(levelCount, leafWorldSize, lodDistance);
      const nodes = selectNodes(tree, this.patch, {
        lodCamera, ranges: r.ranges, planes, culling,
        cellSize: this.cellSize, halfWorld: this.halfWorld, heightScale,
        detailLevels: D, detailMargin: detailBound(detailAmplitude, detailOctaves), // [DETAIL NOISE]
        seaLevel: water ? seaLevel : -Infinity, // [WATER] boxes reach up to the sea
      });
      // [DETAIL NOISE] Octave i (width 4 / 2^i texels) needs vertices at most
      // 1/4 of its width apart, i.e. level D - i or finer. It fades out while
      // that level morphs into the next (coarser) one.
      for (let i = 0; i < detailOctaves; i++) {
        const L = D - i;
        const start = r.morphStart[L], end = r.morphEnd[L];
        const never = !(end > start) || !isFinite(end); // root level: never fades
        detailFade[i * 2] = never ? 1e30 : start;
        detailFade[i * 2 + 1] = never ? 1e30 : end;
      }
      for (const node of nodes) {
        items.push({
          origin: [node.x, node.z],
          step: node.size / tree.N,
          morphRange: morph ? [r.morphStart[node.level], r.morphEnd[node.level]] : [0, 0],
          part: node.part,
          triBuffer: this.cdlodTriBuffer, lineBuffer: this.cdlodLineBuffer,
          level: node.level,
          box: node.box,
          // [WATER] Any water above this node's lowest ground? Else skip it in the water pass.
          hasWater: water && node.box.waterTop > node.box.min[1],
          tint: this.debugTint(node.x / node.size, node.z / node.size),
        });
      }
      lodStats = { levelCount, totalNodes: nodes.length }; // [DETAIL NOISE] was tree.levelCount
      this.debugBoxes = items.map((it) => ({ ...it.box, color: LOD_COLORS[it.level % LOD_COLORS.length] }));
    } else {
      // =======================================================================
      // GeoMipMapping path: everything below is the previous step's code,
      // now filling the draw list instead of drawing directly.
      // =======================================================================
      // [GPU HEIGHTMAP] Box heights are stored 0..1; scale them to metres now,
      // so the Height slider works without rebuilding anything.
      for (const chunk of this.chunks) {
        chunk.min[1] = chunk.minH * heightScale;
        chunk.max[1] = chunk.maxH * heightScale;
      }
      // [FRUSTUM CULLING] Decide which chunks are visible, BEFORE drawing.
      const visible = [];
      for (const chunk of this.chunks) {
        chunk.visible = !culling || boxInFrustum(planes, chunk.min, chunk.max);
        if (chunk.visible) visible.push(chunk);
      }
      // [GEOMIPMAPPING] Choose a level + stitching variant for every chunk.
      // (All chunks, not only visible ones: a culled chunk's level still
      // decides how its visible neighbour stitches its edge.)
      if (lod) {
        selectLevels(this.chunks, this.chunksPerSide, lodCameraPos, pixelsPerRadian, maxPixelError, stitch,
                     heightScale); // [GPU HEIGHTMAP] errors are 0..1 now
      } else {
        for (const chunk of this.chunks) { chunk.level = 0; chunk.stitchMask = 0; }
      }
      for (const chunk of visible) {
        items.push({
          origin: chunk.origin, step: 1, morphRange: [0, 0],
          hasWater: water, // [WATER] no per-chunk water bounds here: draw all
          // [GEOMIPMAPPING] Which slice of the shared index buffer to draw.
          part: this.lod.variants[chunk.level][chunk.stitchMask],
          triBuffer: this.triangleIndexBuffer, lineBuffer: this.lineIndexBuffer,
          level: chunk.level,
          box: { min: chunk.min, max: chunk.max },
          tint: chunk.tint,
        });
      }
      lodStats = { levelCount: this.lod.levelCount, totalNodes: this.chunks.length };
      this.debugBoxes = this.chunks.map((c) => ({
        min: c.min, max: c.max, color: c.visible ? [0.1, 0.9, 0.2] : [0.95, 0.15, 0.1],
      }));
    }
    const selectMs = performance.now() - selectStart;

    // [SHADOWS] BEFORE: the sun was always normalize([0.5, 0.6, 0.3]).
    // NOW: from elevation and azimuth (angles -> a direction).
    // [DAY/NIGHT] ...or given directly (the clock in main.js).
    const sunDir = givenSunDir || sunFromAngles(sunElevation, sunAzimuth);
    // [DAY/NIGHT] The MAIN light: the sun, or the moon at night.
    const light = mainLight(sunDir, moonDir);
    const lightDir = light.dir;
    // Atmosphere off: a simple brightness instead of the light colours.
    const sunUp = Math.min(Math.max((sunDir[1] * 57.3 + 2) / 7, 0), 1);
    const daylight = light.useMoon ? 0.15 * moonIllumination * light.nightFade : sunUp;
    // [SHADOWS] Rebuild the shadow map if the sun, height or terrain changed.
    // (Done before drawing the terrain: it uses its own framebuffer.)
    // [DAY/NIGHT] For the main light, rounded to 0.25 degree steps (fewer
    // rebuilds while the clock runs) and at least 1 degree up (the march
    // needs to go up; below that the light is ~black anyway).
    let shadowRebuilt = false;
    if (shadows) {
      const { elevation, azimuth } = anglesOf(lightDir);
      const step = (v) => Math.round(v * 4) / 4;
      shadowRebuilt = this.shadows.update({
        heightmap: this.heightmap, gridSize: this.gridSize, cellSize: this.cellSize,
        heightScale, sunDir: sunFromAngles(Math.max(step(elevation), 1), step(azimuth)),
        softness: shadowSoftness, terrainVersion: this.terrainVersion,
      });
    }

    // [MATERIALS+LIGHT] The sky-visibility map: rebuilt only when the
    // terrain or Height changes (it doesn't depend on the sun).
    let aoRebuilt = false;
    if (ao) {
      aoRebuilt = this.ao.update({ heightmap: this.heightmap, gridSize: this.gridSize, cellSize: this.cellSize,
                                   heightScale, terrainVersion: this.terrainVersion });
    }

    // [ATMOSPHERE] Sun colour + (if the sun, haze or camera height changed)
    // a new sky texture. Then the sky itself, behind everything: BEFORE, the
    // clear colour above was the sky.
    let skyRebuilt = false;
    // Screen -> direction. The camera's translation is taken out first
    // (multiply by a translation to the camera, in JS doubles), so the
    // directions stay precise even 30 km from the world's centre.
    // [CLOUDS] Computed here now: the cloud pass needs it too.
    const toCamera = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cameraPos[0], cameraPos[1], cameraPos[2], 1];
    const inverseViewProjFromCamera = invert(multiply(viewProj, toCamera));
    if (atmosphere) {
      skyRebuilt = this.atmosphere.update({ sunDir, cameraHeight: cameraPos[1], visibilityKm: visibility,
                                            moonDir, moonIllumination, light, // [DAY/NIGHT]
                                            overcast: weather.overcast, flash: weather.flash }); // [WEATHER]
    }

    // [CLOUDS] Draw the scene into our own framebuffer (see clouds.js). Done
    // after the sky texture/shadow map updates: they use framebuffers too.
    // The wind moves the clouds; the offset wraps around after 4 noise tiles
    // (where every noise lookup repeats), so it stays a small number.
    const windTravel = time * cloudWind, wrap = 4 * cloudSize;
    const cloudSettings = {
      enabled: clouds && !!this.clouds.noise, base: cloudBase, thickness: cloudThickness, scale: cloudSize,
      coverage: cloudCoverage, sigma: cloudDensity,
      offset: [(windTravel * 0.8) % wrap, 0, (windTravel * 0.6) % wrap],
    };
    // =========================================================================
    // [VEGETATION] Everything the tree/grass shaders need (built here now:
    // [TREE SHADOWS] the shadow pass below needs it before the scene).
    // =========================================================================
    const vegState = {
      viewProj, cullViewProj: viewProj, cameraPos, time, wind: Math.max(1.5, 0.25 * weather.wind), // ground wind (m/s), as for the rain
      forestCover, treeLine, treeDistance, trees: trees && drawMode !== 'wire',
      grass: grass && drawMode !== 'wire' && lodCameraHeight < 60, // grass only matters when you're low
      gridSize: this.gridSize, cellSize: this.cellSize, halfWorld: this.halfWorld, heightScale,
      detailAmplitude, detailOctaves, detailFade, lodCamera,
      waterScale: water && this.waterMap ? (this.waterSize - 1) / (this.gridSize - 1) : 0, seaLevel: water ? seaLevel : -1,
      lightDir, shadows: shadows && !!this.shadows.texture, shadowScale: (this.shadows.size - 1) / (this.gridSize - 1),
      useAO: ao && !!this.ao.texture, aoScale: (this.ao.size - 1) / (this.gridSize - 1),
      fog, fogDensity: 1.0 / worldSize, daylight, filmic, snowCover: weather.snowCover,
      units: { heightmap: 0, normalMap: 1, shadowMap: 3, waterMap: 5, ao: 8 },
      setAtmosphere: (u) => {
        if (atmosphere) this.atmosphere.setUniforms(u, true);
        else { gl.uniform1i(u.uAtmosphere, 0); gl.uniform1f(u.uFlash, weather.flash); }
      },
      setClouds: (u) => { if (this.clouds.noise) this.clouds.setUniforms(u, cloudSettings); },
    };
    // [PLAYER] What the ground's shape depended on this frame, so ground.js
    // can put the character's feet on exactly the ground that is drawn.
    this.groundInfo = { detailAmplitude, detailOctaves, detailFade, lodCamera,
                        keepShore: water && !!this.waterMap, seaLevel: water ? seaLevel : -1 };
    // [TREE SHADOWS] The trees seen from the sun, into their shadow map.
    // Its own framebuffer, so before the scene; it needs the heightmap,
    // normal map and water map, which the terrain pass binds only later.
    // [TREE OVERHAUL] First, where every tree stands (one texel per tree),
    // used by the shadow pass and the trees themselves.
    this.vegetation.shadowMatrix = null;
    let treeShadows = false;
    if (vegetation && vegState.trees) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.heightmap);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.normalMap);
      gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this.waterMap);
      gl.activeTexture(gl.TEXTURE0);
      this.vegetation.place(vegState);
      if (shadows) treeShadows = this.vegetation.drawShadows(vegState);
    }

    if (cloudSettings.enabled) {
      this.clouds.beginScene(cloudResolution);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }

    if (atmosphere) {
      this.atmosphere.drawSky(inverseViewProjFromCamera, [0, 0, 0], sunDir,
                              { moonDir, starMatrix: starMatrix || [1, 0, 0, 0, 1, 0, 0, 0, 1], time }); // [DAY/NIGHT]
    }

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uniforms.uViewProj, false, viewProj);
    if (atmosphere) this.atmosphere.setUniforms(this.uniforms, true); // [ATMOSPHERE]
    else gl.uniform1i(this.uniforms.uAtmosphere, 0);
    if (this.clouds.noise) this.clouds.setUniforms(this.uniforms, cloudSettings); // [CLOUDS] shadows
    gl.uniform3fv(this.uniforms.uCameraPos, cameraPos);
    gl.uniform1f(this.uniforms.uHeightScale, heightScale);
    gl.uniform3fv(this.uniforms.uSunDir, lightDir); // [SHADOWS] was normalize([0.5, 0.6, 0.3]) [DAY/NIGHT] was sunDir
    gl.uniform1f(this.uniforms.uDaylight, daylight); // [DAY/NIGHT]
    this.setWeatherUniforms(this.uniforms, weather, time, atmosphere); // [WEATHER]
    gl.uniform3fv(this.uniforms.uFogColor, fog);
    // [WORLD SIZE] Was a fixed 0.0006 (tuned for 1024 m). Scaling it with the
    // world keeps the far edge hazy at any size. Haze with distance is also
    // what makes big landscapes READ as big ("aerial perspective").
    gl.uniform1f(this.uniforms.uFogDensity, 1.0 / worldSize);
    gl.uniform3fv(this.uniforms.uLodCameraPos, lodCamera); // [CDLOD] morph distances

    // [GPU HEIGHTMAP] The heightmap on texture unit 0, and what the vertex
    // shader needs to turn texel coordinates into metres.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.heightmap);
    gl.uniform1i(this.uniforms.uHeightmap, 0);
    gl.uniform1i(this.uniforms.uGridSize, this.gridSize);
    gl.uniform1f(this.uniforms.uCellSize, this.cellSize);
    gl.uniform1f(this.uniforms.uHalfWorld, this.halfWorld);

    // [NORMAL MAP] The slope map on texture unit 1 (the heightmap is on 0).
    const useNormalMap = normalMap && !!this.normalMap;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.normalMap);
    gl.uniform1i(this.uniforms.uNormalMap, 1);
    gl.uniform1i(this.uniforms.uUseNormalMap, useNormalMap ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);

    // [DETAIL NOISE]
    gl.uniform1f(this.uniforms.uDetailAmplitude, detailAmplitude);
    gl.uniform1i(this.uniforms.uDetailOctaves, detailOctaves);
    gl.uniform2fv(this.uniforms.uDetailFade, detailFade);
    gl.uniform1i(this.uniforms.uDetailNormalOctaves,
                 useDetail ? Math.min(detailOctaves + EXTRA_NORMAL_OCTAVES, MAX_DETAIL_OCTAVES) : 0);

    // [TEXTURE SPLATTING] The material textures on unit 2.
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.materials);
    gl.uniform1i(this.uniforms.uMaterials, 2);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uniforms.uSplat, splat && this.materials ? 1 : 0);
    gl.uniform1f(this.uniforms.uTexScale, texScale);
    gl.uniform1i(this.uniforms.uTriplanar, triplanar ? 1 : 0);
    gl.uniform1i(this.uniforms.uHeightBlend, heightBlend ? 1 : 0);
    gl.uniform1i(this.uniforms.uShowWeights, tintMode === 'materials' ? 1 : 0);

    // [SHADOWS] The shadow map on unit 3.
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.shadows.texture);
    gl.uniform1i(this.uniforms.uShadowMap, 3);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uniforms.uShadows, shadows && this.shadows.texture ? 1 : 0);
    gl.uniform1f(this.uniforms.uShadowScale, (this.shadows.size - 1) / (this.gridSize - 1));

    // [EROSION] The erosion map on unit 4.
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.erosionMap);
    gl.uniform1i(this.uniforms.uErosionMap, 4);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uniforms.uUseErosionMap, this.erosionMap ? 1 : 0);
    gl.uniform1f(this.uniforms.uErosionScale, (this.erosionSize - 1) / (this.gridSize - 1));
    gl.uniform1i(this.uniforms.uShowErosion, tintMode === 'erosion' && this.erosionMap ? 1 : 0);

    // [MATERIALS+LIGHT] AO map on unit 8, the water map (beaches) on unit 5.
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, this.ao.texture);
    gl.uniform1i(this.uniforms.uAO, 8);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, this.waterMap);
    gl.uniform1i(this.uniforms.uWaterMap, 5);
    gl.activeTexture(gl.TEXTURE0);
    const useAO = ao && !!this.ao.texture;
    gl.uniform1i(this.uniforms.uUseAO, useAO ? 1 : 0);
    gl.uniform1f(this.uniforms.uAOScale, (this.ao.size - 1) / (this.gridSize - 1));
    gl.uniform1i(this.uniforms.uShowAO, tintMode === 'ao' && useAO ? 1 : 0);
    gl.uniform1i(this.uniforms.uMaterialRules, materialRules ? 1 : 0);
    gl.uniform1i(this.uniforms.uFilmic, filmic ? 1 : 0);
    gl.uniform1f(this.uniforms.uSeaLevel, seaLevel);
    gl.uniform1f(this.uniforms.uWaterScale, this.waterMap ? (this.waterSize - 1) / (this.gridSize - 1) : 0);
    gl.uniform1i(this.uniforms.uKeepShore, water && this.waterMap ? 1 : 0); // [SHORE FIX 2]
    // [VEGETATION]
    const drawTrees = vegetation && trees && drawMode !== 'wire';
    gl.uniform1i(this.uniforms.uVegetation, vegetation ? 1 : 0);
    gl.uniform1i(this.uniforms.uTreesDrawn, drawTrees ? 1 : 0);
    gl.uniform1f(this.uniforms.uForestCover, forestCover);
    gl.uniform1f(this.uniforms.uTreeLine, treeLine);
    gl.uniform1f(this.uniforms.uTreeDistance, treeDistance);
    this.vegetation.setShadowUniforms(this.uniforms); // [TREE SHADOWS]

    // [GPU HEIGHTMAP] BEFORE: each chunk bound its own VAO inside the loop.
    // NOW: every chunk uses the same grid, so bind it once for all of them.
    // [CDLOD] CDLOD nodes use the same grid too (patch N = chunk size).
    gl.bindVertexArray(this.gridVao);

    let drawCalls = 0;

    // Stats: triangles and items per level actually drawn.
    let trianglesDrawn = 0;
    const levelCounts = new Array(lodStats.levelCount).fill(0);
    for (const item of items) {
      trianglesDrawn += item.part.triCount / 3;
      levelCounts[item.level]++;
    }

    // Per-item uniforms, shared by the triangle and wireframe passes.
    // [WATER] Takes the program's uniform locations (terrain or water).
    const setItemUniforms = (item, u = this.uniforms) => {
      // [GPU HEIGHTMAP] which part of the heightmap; [CDLOD] how stretched
      // [DETAIL NOISE] floats now (was uniform2i / uniform1i)
      gl.uniform2f(u.uChunkOrigin, item.origin[0], item.origin[1]);
      gl.uniform1f(u.uNodeStep, item.step);
      gl.uniform2f(u.uMorphRange, item.morphRange[0], item.morphRange[1]); // [CDLOD]
    };

    if (drawMode === 'solid' || drawMode === 'both') {
      // Push filled triangles slightly back in depth so the wireframe
      // drawn on top of them isn't hidden ("z-fighting").
      if (drawMode === 'both') {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1, 1);
      }
      gl.uniform1i(this.uniforms.uWireframe, 0);

      // =======================================================================
      // [CHUNKS] BEFORE: one gl.drawElements() for the whole terrain.
      //          NOW:    one gl.drawElements() per VISIBLE chunk.
      // [CDLOD]  ...or per selected quadtree node (or node quarter).
      // =======================================================================
      for (const item of items) {
        const levelColor = LOD_COLORS[item.level % LOD_COLORS.length];
        const tint = tintMode === 'chunks' ? item.tint
                   : tintMode === 'lod' ? levelColor // [GEOMIPMAPPING]
                   : NO_TINT;
        gl.uniform3fv(this.uniforms.uChunkTint, tint);
        // [CDLOD] While morphing, the LOD tint blends into the next level's colour.
        gl.uniform3fv(this.uniforms.uTintNext,
          tintMode === 'lod' ? LOD_COLORS[(item.level + 1) % LOD_COLORS.length] : tint);
        setItemUniforms(item);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.triBuffer); // shared indices

        // ======================================================
        //  THIS is the line that draws the terrain's triangles,
        //  once per chunk/node. Uint16 indices (UNSIGNED_SHORT).
        //  [GEOMIPMAPPING] BEFORE: (..., allIndices, ..., 0)
        //                  NOW:    (..., variant count, ..., variant byte offset)
        //  [CDLOD] same call; `part` is the whole patch or one quarter of it.
        // ======================================================
        gl.drawElements(gl.TRIANGLES, item.part.triCount, gl.UNSIGNED_SHORT, item.part.triOffset * 2);
        drawCalls++;
      }

      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    if (drawMode === 'wire' || drawMode === 'both') {
      gl.uniform1i(this.uniforms.uWireframe, 1);
      // [CHUNKS] Same loop for the wireframe, with the shared line indices.
      for (const item of items) {
        setItemUniforms(item);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.lineBuffer);
        gl.drawElements(gl.LINES, item.part.lineCount, gl.UNSIGNED_SHORT, item.part.lineOffset * 2);
        drawCalls++;
      }
    }

    // =========================================================================
    // [VEGETATION] Trees and grass: opaque, so before the (see-through)
    // water. Two instanced draws; the textures are still bound from above.
    // =========================================================================
    let vegetationStats = null;
    if (vegetation && drawMode !== 'wire' && (trees || grass)) {
      const s = vegState; // [TREE SHADOWS] built above, before the shadow pass
      this.vegetation.draw(s);
      gl.enable(gl.CULL_FACE); // (vegetation draws both sides of its triangles)
      vegetationStats = this.vegetation.stats;
      drawCalls += (s.trees ? 2 : 0) + (s.grass ? 1 : 0); // [LEAF CARDS] trees + cards
      gl.bindVertexArray(this.gridVao);
    }

    // [PLAYER] The character: opaque, so before the water (it can wade in
    // it). Same light, fog and shadow inputs as the trees (vegState).
    if (drawExtras && drawMode !== 'wire') {
      drawExtras(vegState, this.vegetation);
      gl.bindVertexArray(this.gridVao);
      gl.useProgram(this.program);
    }

    // =========================================================================
    // [WATER] The water pass: same nodes, water program, blended on top of the
    // terrain. depthMask(false): water doesn't write depth (it's see-through),
    // but still TESTS it, so terrain in front of the water hides it.
    // =========================================================================
    if (water && drawMode !== 'wire') {
      const u = this.waterUniforms;
      gl.useProgram(this.waterProgram);
      gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
      gl.uniform3fv(u.uLodCameraPos, lodCamera);
      gl.uniform1i(u.uGridSize, this.gridSize);
      gl.uniform1f(u.uCellSize, this.cellSize);
      gl.uniform1f(u.uHalfWorld, this.halfWorld);
      gl.uniform1f(u.uHeightScale, heightScale);
      gl.uniform1i(u.uUseNormalMap, 1);   // = skip the vertex normals: water makes its own
      // The same detail noise as the terrain: the water needs the same ground.
      gl.uniform1i(u.uDetailOctaves, detailOctaves);
      gl.uniform1f(u.uDetailAmplitude, detailAmplitude);
      gl.uniform2fv(u.uDetailFade, detailFade);
      gl.uniform1f(u.uSeaLevel, seaLevel);
      gl.uniform1f(u.uWaterScale, this.waterMap ? (this.waterSize - 1) / (this.gridSize - 1) : 0);
      gl.uniform3fv(u.uCameraPos, cameraPos);
      gl.uniform3fv(u.uSunDir, lightDir); // [DAY/NIGHT] was sunDir
      gl.uniform3fv(u.uFogColor, fog);
      gl.uniform1f(u.uFogDensity, 1.0 / worldSize);
      gl.uniform1f(u.uTime, time);
      if (atmosphere) this.atmosphere.setUniforms(u, true); // [ATMOSPHERE]
      else gl.uniform1i(u.uAtmosphere, 0);
      if (this.clouds.noise) this.clouds.setUniforms(u, cloudSettings); // [CLOUDS] shadows
      this.setWeatherUniforms(u, weather, time, atmosphere); // [WEATHER]
      gl.uniform1i(u.uHeightmap, 0);      // textures: same units as the terrain pass
      gl.uniform1i(u.uShadowMap, 3);
      gl.uniform1i(u.uShadows, shadows && this.shadows.texture ? 1 : 0);
      gl.uniform1f(u.uShadowScale, (this.shadows.size - 1) / (this.gridSize - 1));
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, this.waterMap);
      gl.uniform1i(u.uWaterMap, 5);
      gl.activeTexture(gl.TEXTURE0);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied alpha
      gl.depthMask(false);
      for (const item of items) {
        if (!item.hasWater) continue;
        setItemUniforms(item, u);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.triBuffer);
        gl.drawElements(gl.TRIANGLES, item.part.triCount, gl.UNSIGNED_SHORT, item.part.triOffset * 2);
        drawCalls++;
      }
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);

    // [WEATHER] Rain/snow: one instanced draw. Clouds off: now, with the
    // normal depth test. (Clouds on: below, after the clouds.)
    const precipitationArgs = {
      viewProj, cameraPos, time, weather, pixelsPerRadian,
      cloudBase: clouds ? cloudBase : 1e9,
      atmosphere: { enabled: atmosphere, object: this.atmosphere },
      plainLight: [0.75, 0.78, 0.82].map((c) => c * Math.max(daylight, 0.08) + 0.5 * weather.flash),
    };
    if (drawMode !== 'wire' && !cloudSettings.enabled) this.precipitation.draw({ ...precipitationArgs, sceneDepth: null });

    // [FRUSTUM CULLING] Debug overlay: boxes and the culling frustum.
    if (showBoxes || showFrustum) {
      this.drawDebugLines(viewProj, showBoxes ? this.debugBoxes : [], showFrustum ? cullViewProj : null);
    }

    // [CLOUDS] March the clouds and put scene + clouds on the canvas.
    if (cloudSettings.enabled) {
      this.clouds.finish({
        inverseViewProj: inverseViewProjFromCamera, cameraPos, sunDir: lightDir, // [DAY/NIGHT] was sunDir
        maxDistance: Math.max(40000, worldSize), settings: cloudSettings,
        atmosphere: { enabled: atmosphere, object: this.atmosphere },
        fogColor: fog, fogDensity: 1.0 / worldSize,
      });
      // [WEATHER] Rain/snow in front of the clouds, hidden by terrain via
      // the scene's depth texture.
      if (drawMode !== 'wire') this.precipitation.draw({ ...precipitationArgs, sceneDepth: this.clouds.sceneDepth });
    }

    if (query) {
      gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this.pendingQueries.push(query);
    }
    this.collectTimerResults();

    return {
      totalChunks: lodStats.totalNodes,
      visibleChunks: items.length,
      drawCalls,
      trianglesDrawn,  // [GEOMIPMAPPING] now depends on each chunk's level
      levelCounts,     // [GEOMIPMAPPING] how many visible chunks/nodes at each level
      selectMs,        // [CDLOD] culling + LOD selection together
      shadowRebuilt,   // [SHADOWS] true in frames where the shadow map was rebuilt
      shadowSize: this.shadows.size,
      skyRebuilt,      // [ATMOSPHERE] true in frames where the sky texture was rebuilt
      cloudImage: cloudSettings.enabled ? [this.clouds.cloudWidth, this.clouds.cloudHeight] : null, // [CLOUDS]
      lightIsMoon: light.useMoon, // [DAY/NIGHT]
      particles: this.precipitation.count, // [WEATHER]
      aoRebuilt, aoSize: this.ao.size, // [MATERIALS+LIGHT]
      vegetation: vegetationStats, // [VEGETATION]
      treeShadows, // [TREE SHADOWS] true if the trees' shadow map was drawn this frame
    };
  }

  // [WEATHER] The weather uniforms of the terrain or water program.
  setWeatherUniforms(u, weather, time, atmosphere) {
    const gl = this.gl;
    if (!atmosphere) { // (with it on, atmosphere.setUniforms set these)
      gl.uniform1f(u.uOvercast, 0);
      gl.uniform1f(u.uFlash, weather.flash);
    }
    gl.uniform1f(u.uWetness, weather.wetness);
    gl.uniform1f(u.uSnowCover, weather.snowCover);
    gl.uniform1f(u.uRain, weather.snowing ? 0 : weather.precipitation);
    gl.uniform1f(u.uWaves, weather.waves);
    gl.uniform1f(u.uWeatherTime, time % 10000);
  }

  // [CHUNKS] A checkerboard of distinct debug colours, so neighbours differ.
  debugTint(x, z) { return debugTint(x, z); }

  // [FRUSTUM CULLING] Draw bounding boxes and the outline of the culling
  // frustum (yellow). GeoMipMapping: every chunk, green = drawn, red = culled.
  // [CDLOD] every drawn node, in its LOD level's colour.
  drawDebugLines(viewProj, boxes, frustumViewProj) {
    const gl = this.gl;
    const verts = [];
    const line = (p, q, color) => verts.push(...p, ...color, ...q, ...color);

    for (const b of boxes) {
      const corners = boxCorners(b.min, b.max);
      for (const [i, j] of BOX_EDGES) line(corners[i], corners[j], b.color);
    }

    if (frustumViewProj) {
      // The frustum is the cube -1..1 in clip space. Map its 8 corners back to
      // world space with the inverse matrix to get the pyramid's corners.
      const inv = invert(frustumViewProj);
      const corners = boxCorners([-1, -1, -1], [1, 1, 1]).map(([x, y, z]) => transformPoint(inv, x, y, z));
      for (const [i, j] of BOX_EDGES) line(corners[i], corners[j], [1, 0.85, 0.1]);
    }

    gl.useProgram(this.lineProgram);
    gl.uniformMatrix4fv(this.lineViewProjLoc, false, viewProj);
    gl.bindVertexArray(this.debugVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.debugBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
    gl.disable(gl.DEPTH_TEST); // draw on top so culled boxes under hills show too
    gl.drawArrays(gl.LINES, 0, verts.length / 6);
    gl.enable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
  }

  collectTimerResults() {
    const gl = this.gl;
    while (this.pendingQueries.length) {
      const q = this.pendingQueries[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const disjoint = gl.getParameter(this.timerExt.GPU_DISJOINT_EXT);
      if (!disjoint) {
        const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; // ns -> ms
        // Smooth it so the number is readable.
        this.gpuMs = this.gpuMs === null ? ms : this.gpuMs * 0.9 + ms * 0.1;
      }
      gl.deleteQuery(q);
      this.pendingQueries.shift();
    }
  }
}

const NO_TINT = [0, 0, 0];
// [WEATHER] Uniforms of the terrain and water programs that weather sets.
const WEATHER_UNIFORMS = ['uOvercast', 'uFlash', 'uWetness', 'uSnowCover', 'uRain', 'uWaves', 'uWeatherTime'];
const CALM = { overcast: 0, precipitation: 0, snowing: false, wetness: 0, snowCover: 0, flash: 0, waves: 0, wind: 0 };

// [GEOMIPMAPPING] Debug tint per detail level: red = most detailed, then
// orange, yellow, green, cyan, blue, purple, white.
const LOD_COLORS = [[0.95, 0.2, 0.2], [0.95, 0.55, 0.15], [0.95, 0.9, 0.2], [0.3, 0.85, 0.3],
                    [0.2, 0.85, 0.85], [0.25, 0.4, 0.95], [0.65, 0.3, 0.9], [1, 1, 1]];

// [CHUNKS] A checkerboard of distinct debug colours, so neighbours differ.
function debugTint(cx, cz) {
  const palette = [[0.9, 0.3, 0.3], [0.3, 0.5, 0.95], [0.95, 0.8, 0.2], [0.7, 0.35, 0.9]];
  return palette[(cx & 1) + 2 * (cz & 1)];
}

// 8 corners of a box; corner index bits = (x, y, z) choose min or max.
function boxCorners(min, max) {
  const out = [];
  for (let i = 0; i < 8; i++) {
    out.push([i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]);
  }
  return out;
}
// The 12 edges of a box: pairs of corners that differ in exactly one bit.
const BOX_EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

