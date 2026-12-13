# My Terrain Generator

A from-scratch heightfield terrain renderer in **raw WebGL2**: no three.js, no
libraries, no build step. The goal is learning, so every step from "random
numbers" to "triangles on screen" is plain, commented code.

## Running it

ES modules won't load from `file://`, so serve the folder with any static server:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Any static host works too (GitHub Pages,
Netlify, an artifact link…).

Controls: drag to look, **WASD** to move, **Q/E** down/up, **Shift** to go faster (4×), **Ctrl** to go 25% slower, **Camera speed** slider (top of the panel, 10–50,000 km/h, 400 to start) or mouse wheel to change the base speed.

## How it works (read the files in this order)

| Step | File | What happens |
|------|------|--------------|
| 1 | `src/noise.js` | Perlin noise + fBm: stack octaves of smooth noise into hill shapes |
| 2 | `src/heightfield.js` | Sample fBm on an N×N grid → `Float32Array` of heights (0..1) |
| 2b | `src/erosion.js` | Hydraulic erosion: simulated raindrops carve the heights before drawing |
| 2c | `src/water.js` | Lakes (priority-flood), rivers (flow accumulation), carved channels, the water surface map |
| 3 | `src/mesh.js` | Cut the grid into chunks: a bounding box and LOD errors per chunk, and the one small grid all chunks share |
| 4 | `src/frustum.js` | Frustum planes from the camera matrix, box-vs-frustum test |
| 4b | `src/lod.js` | GeoMipMapping: index buffers per detail level, crack stitching, per-frame level choice |
| 4c | `src/cdlod.js` | CDLOD: quadtree bounds, the patch mesh, distance ranges, node selection |
| 4d | `src/normalmap.js` | Normal map: the slope at every texel, plus its mipmaps |
| 4e | `src/detail.js` | Detail noise: GLSL gradient noise with derivatives, shared by both shaders |
| 4f | `src/materials.js` | Texture splatting: procedural, tileable material textures (sand, grass, rock, snow) |
| 4g | `src/shadows.js` | Shadows: a GPU pass that walks the heightmap towards the sun, into a shadow texture |
| 4h | `src/atmosphere.js` | Atmospheric scattering: the sky texture, sunlight colour, aerial perspective, the sky shader |
| 4i | `src/clouds.js` | Volumetric clouds: 3D noise, the ray march, the scene framebuffer, compositing |
| 4j | `src/daynight.js` | Day/night: sun and moon positions from time, latitude and season; star rotation; which light is the main one |
| 4l | `src/ao.js` | Ambient occlusion: how much sky each point sees, baked from the heightmap on the GPU |
| 4k | `src/weather.js` | Weather: presets and transitions, wet ground and snow cover over time, lightning, rain/snow particles |
| 4m | `src/vegetation.js` | Vegetation: where forests grow, instanced trees and grass placed and grounded on the GPU |
| 5 | `src/renderer.js` | Heightmap texture, the vertex shader that turns grid coords + heights into positions and normals, loop over visible chunks: **`gl.drawElements(gl.TRIANGLES, …)`** |
| 6 | `src/camera.js`, `src/math.js` | Fly camera, perspective + view matrices |
| – | `src/main.js` | Glue: UI → generate → upload → render loop |

The heightfield (what the terrain *is*) is deliberately separate from the mesh
and renderer (how it's *drawn*). Every optimization below only replaces steps 3–5.

### Why WebGL2?

* It's basically **OpenGL ES 3.0**, so OpenGL books and tutorials
  (learnopengl.com and others) translate almost line for line.
* It runs in every current browser, on any machine, including in the cloud.
* DirectX doesn't exist in browsers. **WebGPU** is the modern alternative
  (designed like Vulkan/DX12/Metal) and has compute shaders, which are nice for
  generating terrain on the GPU. It also has more boilerplate. Learn the ideas here
  and porting later will be easy.

## Step 1 (done): chunks + frustum culling

Every change for this step is marked in the code with **`[CHUNKS]`** or
**`[FRUSTUM CULLING]`**. Search for those tags. Each changed file starts
with a *BEFORE / NOW* comment explaining what changed. The brute-force
version is in the git history (commit "Add 2049 and 4097 grid sizes, GPU frame timer").

| Where | What changed |
|-------|--------------|
| `src/mesh.js` | `buildTerrainMesh` → `buildChunkedTerrain`: per-chunk vertex arrays + bounding boxes, one shared `Uint16` index buffer |
| `src/frustum.js` | **New.** `extractFrustumPlanes` and `boxInFrustum` |
| `src/renderer.js` | Per-chunk VAO/buffer upload; `render()` culls, then loops `drawElements` per visible chunk; debug line drawing |
| `src/camera.js` | Far plane 20000 → 4000 (it now matters for culling) |
| `src/math.js` | `invert` / `transformPoint`, only to draw the frozen frustum |
| `src/main.js`, `index.html` | Chunk size, culling toggles, stats |

Things to try:

* **Show chunk boxes + Freeze (F), then fly away.** Green = drawn, red = culled,
  yellow = the frozen frustum.
* Stand *inside* the terrain and look sideways: the `tris drawn` % drops.
  From far away seeing everything, culling saves nothing. That's what LOD fixes next.
* **Chunk size 16 at 2049².** 16k draw calls: `cpu frame` explodes. Every draw call
  has a fixed CPU cost, so chunks that are too small hurt. Too large and culling
  gets coarse. 64 is a decent middle.
* GPU memory went *down*: one tiny shared 16-bit index buffer replaces a giant
  32-bit one.

## Sharing a view

Tagged **`[CAMERA STATS]`**. The stats show the camera as
`[x, y, z, yaw, pitch]` and its height above the ground. **Copy camera view**
(under the Vegetation section) puts `terrain.view([...])` in a text box and on
the clipboard. Paste it into the browser console to come back to exactly that
view, which is handy for reporting a bug.

## Leaf flicker (fix)

Tagged **`[LEAF FLICKER]`** (in `src/vegetation.js`).

The crowns sparkled. Leaf detail (cut-out leaves on the cards, holes and fine
shading on the crowns) was drawn at the same size at any distance, so further
away a leaf was smaller than a pixel. From frame to frame, as the camera or the
wind moved, it hit a pixel or missed it. Now the leaf functions know how big a
pixel is (`fwidth`) and drop detail smaller than about 2–4 pixels: card leaves
grow and merge into soft clusters, and crown holes and fine shading fade out.
Cards also take their tree shadow at their centre, so the speckle they cast on
themselves no longer moves as they turn to face the camera.

## Leaf cards (done)

Every change is tagged **`[LEAF CARDS]`** (in `src/vegetation.js`, plus the
stats line in `src/main.js` and the draw count in `src/renderer.js`).

Small squares (**cards**) now stick out of the crowns: 35 leaf-cluster cards
per broadleaf tree (7 per clump, mostly on the upper, outer side) and 30
needle sprays per conifer (one at each branch tip).

- Each card **faces the viewer** (a billboard), so it's never seen edge-on.
  In the shadow pass it faces the sun instead, so its shadow has the same shape.
- The leaves are **cut out in the fragment shader**, with no texture. The
  card is split into a small grid, and each cell holds one pointed leaf at a
  random spot and angle. There are fewer leaves towards the card's edge, so
  it reads as a ragged cluster. Needles are thin and point outwards. The
  rest of the card is thrown away (`discard`), in the shadow map too.
- Each leaf gets its own random brightness.
- Cards exist only **within 300 m** (they shrink away from 180 m). They are a
  second instanced draw over just the middle cells of the tree grid: every
  instance runs all of its mesh's vertices even where no tree grows, so the
  cards in the main draw would have cost more than the trees.

| Where | What changed |
|---|---|
| `src/vegetation.js` | card quads in the mesh, billboarding in the tree vertex shader, `cardLeaf()`, `drawCards()`, card shadow bias |
| `src/renderer.js` | trees now count 2 draws (trees + cards) |
| `src/main.js` | stats: leaf-card instances |

Things to try: stand in a forest and look up at the crowns against the sky;
fly along a forest edge at treetop height; look at the needle sprays on
conifers up close.

## Tree overhaul (done)

Every change is tagged **`[TREE OVERHAUL]`** (in `src/vegetation.js` and
`src/renderer.js`).

The old trees were one smooth turned shape lit with faceted normals: they
read as green rocks. Still no textures or downloaded models, but:

- **Broadleaf trees** are a trunk plus 5 round **clumps**, placed a little
  differently on every tree, so outlines are lumpy and varied.
- **Conifers** are a trunk plus 5 star-shaped **tiers** of drooping branch
  tips, smaller towards the top.
- **Soft lighting**: each crown is lit as one soft ball shaped by its
  clumps, darker inside and underneath (but never black: light comes
  through leaves).
- **Leaves from noise**: a 3D noise pattern gives light and dark leaf
  clusters, and where a clump turns edge-on, pixels are thrown away
  (`discard`), so the outline breaks up and sky shows through. The tree
  shadows use the same cut, so they are dappled. Looking towards the sun,
  leaves glow a little.
- **Per-tree colour**: lighter, darker, yellower or bluer.
- **Placement once per tree**: a small pass writes where every tree stands
  (ground height, size, species) into a texture, one texel per tree, and the
  tree vertices just read it. Before, every vertex recomputed it; with about 3×
  more vertices per tree that would have been too slow.

| Where | What changed |
|---|---|
| `src/vegetation.js` | new tree mesh (clumps, tiers), `LEAF_GLSL`, placement pass `place()`, colours, lighting |
| `src/renderer.js` | calls `vegetation.place()` before the tree shadow pass |

Things to try: fly low through a broadleaf forest and look up at the
crowns against the sky; look towards a low sun; compare conifers high up
with broadleaf trees in the valleys.

## Shorelines (fix)

Tagged **`[SHORE FIX 2]`** (in `src/water.js`, `src/renderer.js`, `src/vegetation.js`).

* **Dry cells by a lake took the wrong water's level.** `water.js` spreads
  each water's level out under the dry land around it (so a lake stays flat
  up to its shore). A dry cell took the level of whichever water reached it
  *first*. Where a river runs into a lake, the shore cells often took the
  river's level, metres above the lake, which they can't hide. So they were
  set 50 m below the ground, and the lake sloped down into them. That cut
  the shoreline off along straight cell edges, and it tilted the lake's
  "slope" map, so the lake seemed to flow in a streak of stretched waves.
  Now the spread goes in rings, and a cell reached by several waters in
  the same ring takes the **lowest** level it can hide (`spreadLevels()`).
* **Detail noise made puddles and islands.** The detail noise moves the
  ground by up to tens of metres. On a flat shore it dug holes under the
  water level all over the meadow, and raised bumps out of the shallows.
  Now, with water on, the noise can't carry the ground across the water
  level. It also fades out near the water, so banks meet the water
  smoothly (`keepShore()`, used by the terrain, the water and the trees).

## Tree shadows (done)

Every change is tagged **`[TREE SHADOWS]`** (in `src/vegetation.js` and
`src/renderer.js`).

The terrain shadow map (step 8) marches the heightmap, so it knows nothing
about trees. Trees now get a classic **shadow map**: each frame the trees are
drawn from the sun with an orthographic camera into a 2048² depth texture
that covers the tree distance around the camera (snapped to texels so it does
not shimmer). The terrain, the trees and the grass then look up that depth
map (`sampler2DShadow`, 3×3 PCF) and darken where something nearer the sun
was drawn. Only trees that are on screen, or whose shadow tip is on screen,
are drawn into it. The shadow fades out at the edge of the map.

| Where | What changed |
|---|---|
| `src/vegetation.js` | depth-only tree program, `drawShadows()`, `TREE_SHADOW_GLSL` (`treeShadow()`), culling by the camera |
| `src/renderer.js` | shadow pass before the scene; terrain multiplies sunlight by `treeShadow()` |
| `src/main.js` | stats line "tree shadow" |

Things to try: turn **Shadows** off and on in a forest; set a low sun
(evening) to see long tree shadows across meadows.

## Step 17 (done): vegetation

Every change is tagged **`[VEGETATION]`**. The new file `src/vegetation.js`
opens with an explanation.

A 32 km world forested every 12 metres holds millions of trees, far too many
to store or draw. Three ideas make it cheap:

* **Trees only near the camera, made on the fly.** This is the rain trick
  again. One instanced draw puts one instance in each cell of a 12 m grid
  around the camera (up to "Tree distance"). The grid is snapped to the
  *world*, so a given cell always holds the same tree. Each instance, in the
  vertex shader:
  * hashes its cell coordinates into random numbers (position in the cell,
    size, species, rotation);
  * finds the ground with **the same height function as the terrain**
    (heightmap plus detail noise), so it stands on it rather than floating;
  * asks `forestDensity()` whether a tree grows there. If not, its vertices
    all go to one point outside the screen, which gives no triangles.

  Nothing is stored on the CPU. Most instances throw themselves away; the
  stats show how many the GPU looked at.
* **One mesh, two species.** The tree is 8 rings of 8 vertices. A table gives
  each ring's height and radius: a stack of cones for **conifers**, a short
  trunk and a round crown for **broadleaf** trees. Normals come from the
  profile's slope. A random wobble per vertex and alternating ring rotations
  break up the turned-wood look. Lighting matches the terrain: sun times the
  shadow map times the cloud shadow, sky light times the AO map, and aerial
  perspective. Leaves use "wrap" lighting, because light comes through them
  and the far side isn't black.
* **Far away, a forest is a colour.** From 75% to 100% of the tree distance
  the trees shrink to nothing. The **terrain shader** evaluates the same
  `forestDensity()` and fades in a dark canopy colour over that same range,
  with noise at crown size, so the switch is hard to spot. Under the near
  trees the ground becomes **forest floor**, darker and browner.

`forestDensity()` places forests the way real ones grow:

* in **patches**, from noise at several sizes with ragged edges ("Forest
  cover" moves the threshold);
* below a **tree line** where they thin out and get smaller;
* not on slopes over ~35°, not on beaches or in water;
* with **broadleaf trees low down and conifers higher up**.

**Grass**: when the camera is less than 60 m above the ground, a second
instanced draw puts one tuft of 4 blades (triangles made from
`gl_VertexID`, with no buffers at all) in every 0.5 m cell within ~30 m. The
tufts bend in waves of wind. There is no grass on steep ground, at the rock
line, on beaches, or under snow.

| Where | What changed |
|-------|--------------|
| `src/vegetation.js` | **New.** `VEGETATION_GLSL` (forest density, species mix), the ground function shared with the terrain, the tree and grass vertex shaders, the shared plant fragment shader, the lathe tree mesh, `Vegetation.draw()` |
| `src/renderer.js` | Trees and grass drawn after the terrain, before the water, using the terrain's bound textures; terrain shader: forest floor near, canopy colour far |
| `src/camera.js` | The near plane follows the height above the ground (it was 6.5 m on a 32 km world, which cut the grass at your feet away) |
| `src/main.js`, `index.html` | Vegetation section: Vegetation (V), Trees, Grass, Forest cover, Tree line, Tree distance; stats |

Things to try:

* Fly low over a valley (Q) and toggle V.
* Drag Tree distance down to 300 m and fly: the trees turn into canopy colour
  at the edge of the ring. At 3000 m the forests are real trees out to the
  far hills (and the GPU works harder).
* Forest cover 0 → 1: from scattered woods to a forest with clearings.
  Tree line: drag it down and the forests retreat into the valleys.
* Snow preset: snow on the crowns, grass disappears.
* Sun elevation 5°: the trees catch the terrain's shadows.
* Ideas to go further:
  * do the per-instance work once per cell in a compute-like pass (transform
    feedback) instead of in every vertex;
  * billboard "impostors" for mid-distance trees;
  * trees in the shadow map, so they cast shadows;
  * rocks and bushes as more instanced species;
  * leaves that change colour with the season (day of year).

## Step 16 (done): materials and light

Every change is tagged **`[MATERIALS+LIGHT]`**. The new file `src/ao.js` opens
with an explanation.

**Light.**

* **Ambient occlusion** (`ao.js`). About half the light outdoors comes from
  the whole sky, and until now every point got all of it, so valleys and
  gullies were as bright as hilltops and the land looked flat. A GPU pass now
  bakes **sky visibility** into a texture. For each texel it looks in 16
  directions, walks out over the heightmap to find the horizon angle `h`, and
  averages `1 − sin(h)`, the part of that slice of sky above the horizon.
  Slopes count too (uphill, the horizon is high), so this replaces "sky light
  depends on which way the surface faces". It's the most expensive pass we run
  (16 × 32 lookups per texel), so it's baked once and rebuilt only when the
  terrain or Height changes, never per frame.
* **Bounce light.** What a point doesn't see of the sky, it sees of terrain,
  which reflects about 20% of its sun and sky light. So the hidden part gets
  that instead of black.
* **Filmic highlights.** Colours above 0.7 are compressed smoothly towards 1
  (the "shoulder" of a film response curve) instead of clipping, so sunlit
  snow keeps its shading.

**Materials.** Decided by what the terrain *did* and where it *is*, not just
height and slope:

* **Beaches** only within a few metres of the nearest water. The water map's
  second channel already holds the nearest lake or river level for dry land.
  Before, sand was a height band: 50–200 m of sand on a 2500 m map.
* **Sediment** from the erosion map: on flat valley floors it's fertile soil
  (lush grass); on slopes it's loose debris (rock). Before, it was sand
  everywhere, which made the blotchy sand patches on hillsides.
* **Rock from 35°** (was 41°: grass doesn't hold on a 40° slope), and a
  lighter, greyer **scree** band at 28–38° above the grass line.
* **Aspect**: world z points south, so north-facing slopes have `n.z < 0`.
  Snow comes lower there, and grass is drier on south faces.
* **Grass colour** varies on a large scale: deep green low down and where water
  collects, yellow-brown high up and on sunny slopes. It's also darker and less
  saturated, closer to real grass.
* **Rock strata**: bands in height, bent by noise and faded out where they'd be
  smaller than a pixel. Plus dark streaks where water runs down rock.

"Realistic materials" (I) switches back to the old rules, so you can compare.

| Where | What changed |
|-------|--------------|
| `src/ao.js` | **New.** `TerrainAO`: horizon-based sky visibility, a GPU pass into an R8 texture with mipmaps |
| `src/renderer.js` | Terrain shader: material rules (beaches, sediment, rock angle, scree, aspect, grass tint, strata, streaks), AO + bounce ambient, filmic shoulder, AO debug tint; binds the AO map (unit 8) and water map (unit 5) for the terrain |
| `src/main.js`, `index.html` | Realistic materials (I), Ambient occlusion (J), Filmic highlights; Tint: Ambient occlusion; stats |

Things to try:

* From the valley viewpoint, toggle J: the valleys and the creases between
  ridges get their depth back. Tint: Ambient occlusion shows the map itself.
* Toggle I: the sand patches on the hills come back, the snow line flattens,
  and the grass turns one uniform green.
* Fly round a mountain: more snow on its north side.
* Sun elevation 5°: with AO, the shadowed valleys aren't flat grey any more.
* Ideas to go further: a 5th material layer for scree/gravel, bent normals
  (the *direction* of the open sky), snow that's blue in shadow, specular
  highlights on wet rock and snow, a proper HDR pipeline (render in floating
  point, one tone-mapping pass at the end).

## Step 15 (done): realistic landforms

Every change is tagged **`[LANDFORMS]`**.

The terrain used to read as a model on a table, for two reasons: the
**shapes** (fBm makes every hill a similar rounded blob) and the
**proportions** (1 km wide, 220 m tall, hills 300 m apart). Real mountain
ranges have 1–4 km of relief, main ridges 10–20 km apart, and most slopes
under 35°.

* **Ridged multifractal noise** (Musgrave). `1 − |noise|` has a sharp crest
  wherever the noise crosses zero; squared, crests get sharper and valleys
  wider. Each octave is weighted by the one before it, so detail grows on the
  ridges and the valleys stay smooth (like real valleys full of sediment).
* **Domain warping.** Look the noise up at `p + warp(p)` instead of `p`, where
  the warp is more noise. The ridges bend and branch instead of running
  straight. It costs two extra low-octave fBm lookups.
* **A mountain mask.** Very low-frequency noise decides where the mountains
  are ("Mountains" = how much of the map). Elsewhere the land is low, gentle
  fBm, and mountain ranges stand on a raised base above the plains.
* **Thermal erosion** (`thermalErosion` in `erosion.js`, after the droplets).
  Loose rock slides down until the slope is no steeper than its **angle of
  repose** (~33° for scree). For 40 passes, every texel that is too far above
  a neighbour moves part (15%) of the excess down to it. Cliffs wear back, and **scree
  aprons** pile up at their feet. Because an angle needs real metres, it uses
  Height and world size, so with it on, the Height slider rebuilds on release.
* **Landscape presets** set realistic proportions in one go and move the camera
  to a valley viewpoint. The new default is **Alpine** (32 km, 2500 m peaks,
  ridges ~8 km apart). "Toy model" is the old default, for comparison.

Measured on the Alpine preset (mountain areas): mean slope about 21°, close
to real alpine terrain; thermal erosion takes slopes steeper than 40° from 7%
to 3% and grows the 30–40° (scree) band from 15% to 23%.

What went wrong along the way (worth knowing, it's typical):

* **Dead-straight ridges** across the whole map. Perlin noise lives on a square
  grid and its zero lines like to follow the grid; ridged noise turns zero
  lines into crests. Fix: rotate and shift every octave.
* **Combed streaks** from too much domain warp: a strong warp stretches the
  small octaves into parallel lines. Keep the warp gentle.
* **A long straight escarpment** where the mountain mask switched on too
  sharply. Fix: a wide transition.
* **Flat-sided pyramids** from running thermal erosion to completion: every
  big slope ends up at exactly 33°. Real faces are rock and much steeper, so
  only a fraction of the excess slides each pass.

| Where | What changed |
|-------|--------------|
| `src/heightfield.js` | `ridged()` multifractal; terrain type, domain warp, mountain mask |
| `src/erosion.js` | `thermalErosion()`: angle of repose, scree slopes |
| `src/main.js` | Thermal erosion as a cache level (noise → droplets → thermal → water); landscape presets and viewpoint; Height rebuilds when thermal is on |
| `index.html` | Landscape preset, terrain type, Mountains, Warp; Thermal erosion + scree angle; Alpine defaults |

Things to try:

* Landscape: Toy model, then Alpine. Same renderer; the proportions make most
  of the difference.
* Terrain type fBm vs Ridged at the Alpine scale: blobs vs ridges.
* Warp 0 vs 1.2: straight ridges vs bent, branching ones.
* Thermal erosion off/on (look at the foot of a steep face from low down), and
  Scree angle 25° (soft, rounded mountains) vs 45° (craggy).
* Ideas to go further: alternate droplets and thermal passes several times
  (each shapes the other), let the droplets use the real Height (they assume
  fixed proportions), sharper rock strata, and glaciers (U-shaped valleys).

## Step 14 (done): weather

Every change is tagged **`[WEATHER]`**. The new file `src/weather.js` opens
with an explanation.

Weather in a game is mostly *not* a simulation: it's a handful of numbers that
many shaders listen to, plus a few effects that sell them.

* **Presets and transitions.** Clear, Fair, Overcast, Rain, Thunderstorm,
  Snow, Fog. A preset is just values for sliders we already had (cloud
  coverage, density, base, wind, visibility) plus the new precipitation. Picking
  one blends there over "Change over" seconds, and the sliders move while it
  happens, so you can see what each weather actually is.
* **Overcast.** From the cloud coverage. In `ATMOSPHERE_GLSL`, `skyColor` and
  `skyAmbient` blend towards grey, so the sky, the haze, water reflections,
  cloud lighting and ambient light all change together. The sun's disc, moon
  and stars are hidden and direct light is dimmed, but the grey dome gives
  *more* ambient light: overcast days are soft and shadowless, not dark.
* **Wet ground and snow cover build up over time** (much faster than real life):
  wetness rises while it rains and dries when it stops; snow cover grows while
  it snows and melts afterwards, which makes the ground wet. In the terrain shader:
  * wet ground is **darker** (water fills the pores) and slightly shiny;
  * **puddles** form on flat ground (noise, plus where the erosion map says
    water flows). They are flat mirrors with Fresnel, a sky reflection, a sun
    glint and **rain ripples**: rings spreading from random drops in a grid of
    cells (`rainRipples` in `WEATHER_GLSL`, also used on lakes and rivers);
  * **snow cover** pushes the material weights to snow on ground flat enough
    to hold it, starting at the peaks: the **snow line comes down** as the
    cover grows, with noisy edges.
* **Rain and snow particles: no vertex buffer at all.** One
  `drawArraysInstanced(TRIANGLES, 0, 6, count)`: each instance builds a random
  start position from `gl_InstanceID` with a hash, moves it by
  `velocity × time`, and **wraps it with `mod()` into a box around the
  camera**. A drop that falls out of the bottom comes back at the top, so it
  rains wherever you fly, and the GPU stores nothing. Rain is a streak from
  where the drop was 60 ms ago (motion blur); snow is a soft, fluttering dot.
  The particles fade above the cloud base. With clouds on they're drawn
  *after* the clouds (rain is in front of them), testing the scene's depth
  texture by hand.
* **Lightning**: a strike is 2–4 flashes a few tens of milliseconds apart,
  each fading in 60 ms. That flicker is what makes it read as lightning. One
  number, `uFlash`, brightens the sky and ambient light, so the clouds and
  land light up together.
* **Wind**: the cloud wind also tilts the rain and makes waves bigger.

| Where | What changed |
|-------|--------------|
| `src/weather.js` | **New.** Presets, `Weather` (transitions, wetness/snow over time, lightning), `WEATHER_GLSL` (rain ripples), `Precipitation` (instanced particles) |
| `src/atmosphere.js` | `uOvercast` and `uFlash` in `skyColor`/`skyAmbient`; dimmer light, hidden sun disc, moon and stars under overcast |
| `src/renderer.js` | Terrain: snow cover, wetness, puddles with reflections. Water: rain ripples, wind waves. The particle pass (before or after the clouds). Atmosphere off: the fog greys and flashes |
| `src/clouds.js` | The march shader gets `uOvercast`/`uFlash` (its sky light) |
| `src/main.js`, `index.html` | Weather section: preset (X), change-over time, precipitation, snow/rain, lightning, wet ground, snow cover; the transition drives the sliders |

Things to try:

* Weather: Rain. Watch the sliders slide, then the ground darken and puddles
  appear. Fly low (Q) over flat ground and lakes to see the ripples.
* Snow, Change over 0, then drag Snow cover slowly from 0 to 1: the snow line
  comes down the mountains. Then pick Clear and watch it melt (and the ground
  get wet).
* Thunderstorm at dusk (Time of day 20:30): the flashes light up the clouds.
* Fog: Visibility 2 km, almost no sky. Then try Snow + Fog-like visibility for
  a whiteout.
* Turn clouds off (U) in the rain: the overcast still greys the sky.
* Ideas to go further: wind-driven cloud *shapes* (anvils, fronts moving in),
  rain shafts visible in the distance, splashes where drops hit, footprints of
  snow on water (ice), thunder delayed by distance (sound travels ~340 m/s),
  and a real lightning bolt.

## Step 13 (done): day/night cycle

Every change is tagged **`[DAY/NIGHT]`**. The new file `src/daynight.js` opens
with an explanation.

* **The sun from a clock**, like on the real Earth. The time of day gives the
  **hour angle** (15° per hour). The season gives the **declination** (the
  23.44° axis tilt moves the sun's daily circle north and south). The
  **latitude** tilts that circle against your horizon:
  `sin(elevation) = sin(lat)·sin(decl) + cos(lat)·cos(decl)·cos(hour angle)`.
  So it rises in the north-east on a summer morning, stands due south at noon,
  and at latitude 80 in summer it never sets.
* **The moon** follows the same path, lagging behind the sun by its **phase**:
  a full moon (0.5) rises at sunset. How much of it is lit is
  `(1 − cos(phase angle)) / 2`.
* **The main light**: the sun by day, the **moon** once the sun is 1° below the
  horizon. The switch happens while both are dark, so nothing pops. Moonlight
  is dim and bluish, crosses the same air (a rising moon is orange), and casts
  shadows, glints on the water and lights the clouds: the terrain, water and
  cloud shaders didn't change, they just get a different light.
* **The night sky**: single scattering goes black once the sun is well down,
  so a small **night-sky colour** (airglow, starlight, scattered moonlight) is
  added to the sky, the haze and the ambient light. **Stars**: the celestial
  sphere is cut into cells, a few hold a star, and they **turn around the
  celestial pole** with the time (a rotation matrix from `daynight.js`) and
  twinkle. **The moon's disc** is shaded as a sphere lit from the sun's side,
  which gives the crescent, half and full phases for free.
* **Exposure**: our eyes adapt to the dark much more than the daytime auto
  exposure allowed, so its limit rises from 4× to 12× during twilight.
* **Shadows while the clock runs**: the sun moves all the time, so the shadow
  map follows the light in 0.25° steps (a few rebuilds per second), not every frame.

| Where | What changed |
|-------|--------------|
| `src/daynight.js` | **New.** `celestial` (sun, moon, phase, star matrix), `mainLight`, `sunFromAngles`/`anglesOf` |
| `src/atmosphere.js` | Main-light colour (sun or moon), night-sky colour in `skyColor`/`skyAmbient`, exposure up to 12× in twilight; the sky shader draws stars, the moon (phase, maria, glow) |
| `src/renderer.js` | Sun/moon/stars passed in; `uSunDir`/`uSunColor` = the main light for terrain, water, clouds; shadow map follows it in 0.25° steps; atmosphere off: a simple daylight factor |
| `src/main.js`, `index.html` | Clock (Y), time of day (hh:mm), day length, latitude, season, moon phase; the sun sliders show the sun's position while the clock runs |

Things to try:

* Day length 1 min: watch shadows swing round and the sky go through sunset,
  twilight and night.
* Time 21:00 and later: stars, a moonlit sky, moon glints on the lakes, bluish
  moonlit clouds. Moon phase 0.5 for a full moon, 0.15 for a crescent, 0 for a
  dark night.
* Latitude 80 + summer: the midnight sun. Latitude 0: it rises straight up and
  sets fast.
* Winter solstice at latitude 45: a low sun all day, long shadows.
* Ideas to go further: precompute the sky for the moon as well (a moonlit sky
  with real scattering), real star catalogues and constellations, a Milky Way,
  a city-light glow, wet/dewy colours at dawn.

## Step 12 (done): clouds

Every change is tagged **`[CLOUDS]`**. The new file `src/clouds.js` opens with
an explanation.

Clouds are volumes, not surfaces, so there's no mesh. Every pixel **ray-marches**
through the cloud layer (a slab of air, e.g. 1500 to 2700 m up):

* **Shape:** a tileable **3D noise texture** (48³, built once at startup):
  *Perlin-Worley* noise for the billowy base shape, finer *Worley* noise to
  erode the edges into wisps. **Coverage** is a threshold on it (the noise is
  histogram-equalized, so 0.45 really means 45%). The threshold rises with
  height, so clouds become domes with flat bottoms. A 4× larger lookup of the
  same noise varies the coverage ("weather"), and the **wind** moves it all.
* **Light:** at every step inside a cloud, a short second march **towards the
  sun** applies Beer's law, `exp(−density × distance)`. Sunny sides are bright,
  bottoms are grey. A phase function makes edges glow when you look towards the
  sun (silver lining), and a cheap stand-in for **multiple scattering** keeps
  the insides from going black. Sky light (ambient) comes from the atmosphere.
* **Accumulate** front to back: light dimmed by the cloud in front of it.
  Stop when almost nothing shows through anymore.

New rendering plumbing, the main lesson of this step:

* **Render to a framebuffer with a depth texture.** Terrain and clouds can be
  in front of each other (a peak inside a cloud, flying above the clouds), so
  the scene is first drawn into our own **multisampled framebuffer**. It's then
  **resolved** (`blitFramebuffer`) into a colour texture and a **depth
  texture**. The cloud shader turns depth back into a distance (inverse
  view-projection matrix) and stops each ray there.
* **Lower resolution:** the clouds are marched at ½ (or ¼) of the screen
  resolution into their own image, then a **composite** pass draws
  `scene × transmittance + cloud light` onto the canvas, with a small blur.
  Ray starts are **jittered** per pixel, which turns step banding into fine
  noise. Steps start small and grow 8% each, so rays from inside the layer
  stay detailed nearby.
* **Cloud shadows:** the terrain and water shaders look up the cloud density
  where the sun ray crosses the middle of the layer. One texture lookup.
* Far clouds fade out, and get aerial perspective like the terrain.

| Where | What changed |
|-------|--------------|
| `src/clouds.js` | **New.** `buildCloudNoise` (Perlin, Worley, histogram equalization), `CLOUD_GLSL` (`cloudDensity`, `cloudShadow`), the ray-march and composite shaders, the `Clouds` class (framebuffers, resolve, march, composite) |
| `src/renderer.js` | Scene drawn into the cloud framebuffer when clouds are on; `clouds.finish()` at the end; cloud shadows in the terrain and water shaders; `uploadCloudNoise` |
| `src/main.js`, `index.html` | Cloud noise built at startup; Clouds section: toggle (U), coverage, base, thickness, size, density, wind, resolution; stats |

Cost: about 0.3 s once for the noise. Per frame, up to 96 steps × (2 lookups
+ 5 towards the sun inside clouds) per cloud pixel, which is why the clouds are
drawn smaller. Pixels where the terrain is in front of the layer skip the march.

Things to try:

* **16 km world**, Height 1400 m: peaks poke into the clouds. Fly up through
  them (E) and look down at the cloud tops and their shadows.
* Low sun (5°): orange-lit cloud bottoms. Look towards the sun for silver linings.
* **Coverage** 0.1 (fair weather) to 0.9 (overcast); **Density** changes how
  dark they get inside; **Cloud size** stretches the shapes.
* **Cloud resolution** Full vs Quarter: barely visible, much faster.
* Ideas to go further: **temporal reprojection** (march 1/16 of the pixels per
  frame and reuse the rest: how games afford clouds), **curl noise** for
  swirls, a round planet (the layer curves away at the horizon), **god rays**
  (light shafts) through gaps.

## Step 11 (done): atmospheric scattering

Every change is tagged **`[ATMOSPHERE]`**. The new file `src/atmosphere.js`
opens with an explanation.

Before, the sky was the clear colour, the sun a fixed white, and distance fog
faded everything to that same flat blue. Now the light is **scattered by the
air**, the way real sunlight is:

* **Rayleigh** (air molecules) scatters blue about 5× more than red: blue sky;
  and sunlight that crossed a lot of air has lost its blue: orange sunsets.
* **Mie** (haze, dust) scatters every colour the same way, mostly *forward*:
  the white glow around the sun. The **Visibility** slider sets how much haze.
* **Ozone** absorbs a little orange-green. At sunset it keeps the sky overhead
  blue instead of grey.

Three uses, from cheap to expensive:

1. **Sunlight colour** (CPU, once per frame): how much of each colour survives
   the path from space to the camera = `exp(−optical depth)`. White at noon,
   orange-red near the horizon. A simple **auto exposure** brightens low-sun
   scenes, up to 4×.
2. **The sky** (GPU, into a small 128×64 texture, rebuilt only when the sun,
   haze or camera height change): for each direction, march along the view
   ray; at each step, a second march towards the sun tells how much light
   arrives there, and the **phase functions** tell how much of it turns
   towards the eye. This is **single scattering** (Nishita 1993 / O'Neil 2005).
   Samples are spaced quadratically, dense near the eye: rays to the horizon
   are 1000 km long, and evenly spaced samples skip the near air and come out
   dark and banded. The sky is drawn as one full-screen triangle behind
   everything; the water reflects it, and its average is the ambient light.
3. **Aerial perspective** (per pixel; replaces the fog): the air between the
   eye and a mountain dims it and adds the horizon sky's light, per colour:
   `seen = colour × T + horizon × (1 − T)`. Density falls off exponentially
   with height, so the amount of air on the segment has an exact formula (no
   marching). Valleys are hazier than peaks; blue fades first, so distant
   ridges turn blue. Because the haze colour *is* the horizon sky, the
   terrain melts into the sky at the horizon.

| Where | What changed |
|-------|--------------|
| `src/atmosphere.js` | **New.** Scattering GLSL (Rayleigh, Mie, ozone, phase functions, ray-sphere), the sky texture pass, the sky shader, `sunTransmittance` (CPU), `ATMOSPHERE_GLSL` (`skyColor`, `skyAmbient`, `aerialPerspective`) for the other shaders |
| `src/renderer.js` | Sky drawn first; terrain lit by `uSunColor` + sky ambient; fog → aerial perspective (terrain and water); water reflects `skyColor(r)`; with Atmosphere off, the old look |
| `src/main.js`, `index.html` | Atmosphere section: toggle (K) and Visibility (km), both instant; "sky texture rebuilt" stat |

Cost: the sky texture (128×64 pixels × 32 × 12 samples) is rebuilt only when
something it depends on changes. Every frame pays for one full-screen sky pass
and a few `exp()`s per terrain pixel.

Things to try:

* **32 km world**, Height ~1500 m, fly up high: blue distant ridges, a pale
  horizon, a deep blue zenith.
* Drag **Sun elevation** down to 3°, then look towards the sun and away from it.
* **Visibility** at 5 km: a hazy summer day. At 200 km: crisp mountain air.
* Toggle **K** to compare with the old flat fog.
* On a **1 km world** there's barely any haze: there isn't enough air in 1 km.
  That's physically right, and it's why scale is so hard to judge in small scenes.
* Ideas to go further: **multiple scattering** (light bounced more than once:
  brighter twilight), precomputed **transmittance and scattering tables**
  (Bruneton 2008, Hillaire 2020) so the atmosphere can be seen from space,
  **night** (the sun below the horizon, stars, moonlight), **clouds**.

## Step 10 (done): water

Every change is tagged **`[WATER]`**. The new file `src/water.js` opens with an
explanation; the water shaders are in `src/renderer.js`.

**Where the water is** (CPU, `water.js`):

* **Sea**: everything below a level. Just a uniform, so the slider is instant.
* **Lakes**: **priority-flood** (Barnes et al., 2014). Flood the map from its
  edges, always continuing from the lowest cell reached so far; a cell lower
  than the one it was reached from is in a hollow and fills up to that level.
  One pass finds the spill level of every hollow. Tiny ones (puddles) are dropped.
* **Rivers**: the flood also says where each cell drains (the cell it was
  reached from). Passing every cell's rain downstream, from the top, gives
  **flow accumulation**: how much land drains through each cell. Enough land
  = a river, which **carves a channel** into the terrain, wider and deeper
  downstream.
* The result is a **water surface map**: the surface where wet, slightly below
  the ground where dry.

**How it's drawn** (GPU, `renderer.js`): a second pass over the same CDLOD
nodes, with the terrain's vertex shader compiled with `#define WATER`, so the
surface follows the water map (same LOD, same morphing, no cracks). The **depth
test draws the shorelines**: wherever the surface is below the ground, the
terrain hides it.

Getting shorelines clean took two rules (the first version had jagged,
"rising" walls of water along the shores):

* **Keep the surface flat up to the shore.** Dry cells near water get the
  same water level (spread outwards breadth-first, only over ground that's
  higher). Otherwise the surface interpolates *down* across the last cell
  before the shore and shows up as tilted sheets.
* **Never far above the terrain mesh where there's no water:** the vertex
  shader uses `max(water level, ground − small gap)` with the *same* ground
  height as the terrain at that vertex. Same triangles, always below: no
  spikes, even on coarse LOD nodes where a vertex lands in a narrow river.
  River levels are also capped at each bank's own height, so water can't
  float on the downhill side of a hillside river.

A second fix (tagged **`[WATER FIX 2]`**) for slanted "walls" of water:

* **The whole flooded area is the lake**, including its shallow margins.
  Before, only the deeper part counted, and the drainage paths through the
  margins carved rivers along the shore, right next to the lake.
* **Lakes are flooded twice**: once to find the rivers, and again after the
  channels are carved. So a lake spills exactly at the surface of the river
  that leaves it, instead of hanging above a channel cut through its rim.
* **Steep water is white water.** Where a river drops (from one lake to the
  next, or down a mountain) the surface really is a tilted sheet. It was shaded
  like a flat mirror, so it looked like a glass wall. Now the shader takes the
  surface's slope from the water map (a second channel, where dry land holds
  the *nearest* water's level, so shores stay flat), tilts the normal with it,
  and turns steep water into foamy rapids flowing downhill.

And a third (**`[WATER FIX 3]`**), because rivers seemed to flow uphill:

* The waves all drifted one way (a "wind"), and the rapids' noise was moved
  backwards: `noise(p + v·t)` moves a pattern *against* `v`; `noise(p − v·t)`
  moves it along `v`. Now water on a slope **flows downhill**, faster when
  steeper, and only still water drifts with the wind. A pattern pushed along a
  velocity that changes from place to place gets stretched more and more, so it
  uses the classic **two-phase flow map**: two copies half a cycle apart, each
  reset while its weight is zero.
* River levels now only go **down** along the river (rivers crossing a small
  hollow used to climb out of it); where the ground is in the way, the channel
  is cut deeper.

The fragment shader does:

* **depth** = surface minus the heightmap below, so shallow water is clear and
  deep water is dark, **blended** over the terrain (premultiplied alpha, no depth writes)
* **waves**: moving noise slopes (the derivative trick from detail noise)
* **Fresnel reflection** of a sky gradient: mirror-like at grazing angles,
  see-through looking down
* a **sun glint**, switched off where the shadow map says the sun is blocked
* **foam** in very shallow water along the shores

| Where | What changed |
|-------|--------------|
| `src/water.js` | **New.** `buildWater` (priority-flood, flow accumulation, lakes, river channels, surface map) and `buildWaterBounds` (highest water per quadtree node) |
| `src/renderer.js` | Water program (`WATER_VERTEX_SHADER` = terrain's + `#define WATER`, `WATER_FRAGMENT_SHADER`), `uploadWater`, the blended water pass; nodes without water above their lowest ground are skipped |
| `src/cdlod.js` | Node boxes reach up to the water surface / sea, so nodes that are all lake aren't culled; nodes report `waterTop` |
| `src/main.js`, `index.html` | Third cache stage (noise → erosion → water); Water section: toggle (O), sea level (instant), lakes, river catchment |

Cost at 1025²: ~0.2 s to find the water (513² grid); the water pass adds
one draw call per node that has water.

Things to try:

* Drag **Sea level**: valleys flood into fjords and islands.
* Fly low over a lake towards the sun (azimuth): Fresnel reflection and glints.
* **River catchment** at 0.05%: streams everywhere; 2%: only big rivers.
* Turn **Lakes** off: rivers still flow through the basins (in channels).
* Ideas to go further: flowing water (scroll the waves along the river
  direction: a "flow map"), real reflections of the terrain (render the scene
  mirrored into a texture), underwater fog when the camera dives.

## Step 9 (done): erosion

Every change is tagged **`[EROSION]`**. The new file `src/erosion.js` opens with
an explanation.

The problem: noise makes hills, but real mountains are shaped by water. Noise
terrain looks "blobby": no gullies, no sharp ridges between them, no flat
valley floors.

The fix: **hydraulic erosion with droplets** (Hans Theobald Beyer, 2015).
Simulate raindrops one at a time: each rolls downhill, digs soil where it's
fast and carrying little, drops soil where it slows down, and evaporates.
After ~130,000 drops, the paths many drops share have become gullies. Nobody
drew them: they emerge.

| Where | What changed |
|-------|--------------|
| `src/erosion.js` | **New.** `erodeHeightfield`: the droplet simulation, run in batches with progress. Also records where water **flowed** and where **sediment** settled |
| `src/main.js` | A second cache level: noise → (erosion) → drawn heightfield, so erosion settings don't regenerate the noise. Progress in the status line |
| `src/renderer.js` | `uploadErosionMap`; the fragment shader turns sediment into sand and darkens water channels; "Tint: Erosion" debug view |
| `src/noise.js` | Exports its seeded random generator (droplet positions) |
| `index.html` | Erosion section: toggle (R), rain amount, erosion grid |

Design choices worth knowing:

* **Fixed working resolution.** The droplets run on a resampled 513² copy
  (257 or 1025 selectable), and the height *change* is interpolated back
  onto the full grid. Same look and cost at any grid size; the detail noise
  and normal map add the fine scale.
* **Physical units, slider stays instant.** Heights are converted to texel
  units assuming mountains about ¼ as tall as the map is wide. The Height
  slider still just scales the result.
* **Correct speed.** Speed grows going downhill (`v² − Δh·g`). Several
  popular implementations have that sign flipped; the defaults here are tuned
  for the physical version.
* **Everything downstream just works:** normals, shadows, LOD bounds and
  splatting all read the eroded heightfield like any other.

Cost at 1025²: about 1 second (513² erosion grid, 0.5 drops per texel).

Things to try:

* Toggle **R** with a low sun (elevation ~15°): gullies and ridges show
  best in raking light.
* **Tint: Erosion**: blue = where water ran (branching channels), pink =
  where sediment settled (valley floors).
* **Rain** at 2 to 3: deep canyons and wide sediment plains. 0.1: barely weathered.
* **Erosion grid 1025** for finer gullies (about 4× slower), 257 for broad
  valleys in a fraction of a second.
* Ideas to go further: thermal erosion (loose material slides until slopes
  are stable: scree), rivers and lakes from the flow map, or running the
  simulation on the GPU for millions of drops.

## Step 8 (done): shadows

Every change is tagged **`[SHADOWS]`**. The new file `src/shadows.js` opens
with an explanation.

The problem: lighting only asked "does this point *face* the sun?". A valley
behind a mountain was lit as if the mountain wasn't there.

The fix: a **heightfield shadow map**. For every point of the terrain, walk
across the heightmap towards the sun; if the terrain is ever higher than the
ray, the point is in shadow. The GPU does this for all points at once by
drawing into a texture, and the terrain shader looks the result up.

| Where | What changed |
|-------|--------------|
| `src/shadows.js` | **New.** `TerrainShadows`: renders a full-screen triangle into an `R8` texture through a **framebuffer** (render to texture). Its fragment shader ray-marches the heightmap, with soft penumbras and early exit. Rebuilt only when sun, height or terrain change |
| `src/renderer.js` | Sun direction from elevation/azimuth (was a constant); calls the shadow update before drawing; **fragment shader** multiplies sunlight by the shadow map |
| `src/main.js`, `index.html` | Sun & shadows section: toggle (H), sun elevation, azimuth, softness; "shadow map" stat with a rebuild counter |

Design choices worth knowing:

* **Why not a classic shadow map** (render depth from the sun)? It handles
  any object, but a huge terrain needs several maps at different scales
  ("cascaded shadow maps") and careful tuning. A heightfield can be ray-marched
  exactly instead. Add classic shadow maps when there are trees and buildings.
* **Soft shadows:** the sun is a disc, so shadow edges are soft. The march
  keeps the smallest angle between the ray and the terrain; near zero means
  "partly hidden". Distant blockers give wider penumbras, as in reality.
* **Strides grow with distance** (5% of the distance so far), so 160 steps
  cross thousands of texels; the ray stops once it's above the highest peak.
* **Compute once, use every frame:** flying around costs nothing extra.
  Watch "rebuilt" stay still while you fly, and climb while you drag the sun.
* Verified against a CPU ray march of the same heightmap: 96% agreement
  (the rest is interpolation near the start of the ray).
* Not included: shadows cast by detail noise (it isn't in the heightmap).

Things to try:

* Drag **Sun elevation** down to 3° to 5° for long evening shadows, and
  **azimuth** around to watch them sweep across valleys.
* **Softness**: 0.002 = hard noon shadows, 0.08 = hazy.
* Toggle **H** with the sun low: shadows are a big part of what makes the
  terrain look 3D.

## Step 7 (done): texture splatting

Every change is tagged **`[TEXTURE SPLATTING]`**. The new file
`src/materials.js` opens with an explanation.

The problem: each material was one flat colour. Up close, the ground was
plastic-smooth green and grey.

The fix: **several tiling textures ("materials"), blended per pixel by
weights.** The old height/slope rules now produce 4 weights
(sand, grass, rock, snow) instead of a colour, and each weight multiplies its
texture. With flat colours the weights give exactly the old picture.

| Where | What changed |
|-------|--------------|
| `src/materials.js` | **New.** Builds 4 tileable 256² RGBA textures from noise at startup (RGB = colour, A = surface height). Tileable because the noise lattice wraps around |
| `src/renderer.js` | `uploadMaterials`: one `TEXTURE_2D_ARRAY` (4 layers, GPU-built mipmaps, repeat). **Fragment shader:** weights from the old rules + noise-wiggled borders; **triplanar** mapping; **height blending**; large-scale noise against visible repetition; a weights debug view |
| `src/main.js`, `index.html` | Texture splatting section: toggle (T), texture size, triplanar, height blending; "Tint: Materials" |

Techniques worth knowing:

* **Texture array:** many same-sized textures behind one binding, picked by a
  layer number. The standard way to hold terrain materials.
* **Triplanar mapping:** projecting straight down stretches textures on
  cliffs. Projecting from all 3 axes and blending by the normal fixes that, at
  3 lookups instead of 1.
* **Height blending:** materials meet along their own shapes (rock tops
  poke through grass) instead of a soft dissolve.
* **`textureGrad` inside `if`:** the GPU picks mip levels by comparing
  neighbouring pixels, which breaks inside branches neighbours don't share. So
  the shader computes the derivatives once, outside the branches.
* Real games usually paint the weights into a **splat map** texture (by hand
  or from simulations like erosion); ours are computed from height and slope,
  so the map size doesn't matter.

Things to try:

* Fly close to a cliff and toggle **Triplanar**: streaks vs. rock.
* Toggle **Height blending** where grass meets rock.
* **Tint: Materials** shows the weights: yellow sand, green grass, red rock,
  white snow.
* Change **Texture size**: small = fine but repetitive from afar.

## Step 6 (done): detail noise

Every change is tagged **`[DETAIL NOISE]`**. The new file `src/detail.js` opens
with an explanation.

The problem: the heightmap knows nothing between its texels. Up close, every
hill is made of smooth squares one grid step wide, and the normal map has the
same resolution, so it can't help.

The fix: **make the missing detail up with noise, on the GPU.** Noise is a
function (same input, same output), so it needs no memory:

    height = heightmap (interpolated between texels) + detail noise

| Where | What changed |
|-------|--------------|
| `src/detail.js` | **New.** GLSL gradient noise that also returns its exact *derivative* (slope), octaves 4, 2, 1, ½… texels wide. Pasted into both shaders |
| `src/cdlod.js` | `selectNodes` can go **below the heightmap's resolution**: "detail levels" with ½, ¼, ⅛… texel between vertices. They borrow the bounds of the leaf they're in, grown by the noise's worst case |
| `src/renderer.js` | **Vertex shader:** float texel positions, bilinear height between texels, plus noise. Each octave fades out where the level that can show it morphs away. **Fragment shader:** adds the noise's slope to the normal, with 3 more octaves than the geometry has, fading out when smaller than a pixel |
| `src/main.js`, `index.html` | Detail noise section: toggle (G), detail levels, strength |

Why it doesn't crack or pop: a vertex's height depends only on its position
(and the camera), so two nodes sharing a vertex agree on it, and detail levels
morph like any other level. The crack test now also runs with 0, 2 and 4
detail levels: 3.3 million edge checks, all OK.

Amplitude is in grid steps: each octave is half as wide and half as tall as the
one before, the same steepness at every scale, which reads as rough rock.
Detail is CDLOD-only; GeoMipMapping draws as before.

Things to try:

* **16 km world**, 1025², fly low (Q) and toggle **G**: smooth squares vs. bumpy
  ground. **Solid + wireframe** shows the much finer mesh near the camera.
* **Tint: LOD level**: the new finest levels appear only right around you.
* Raise **Strength** to 2 for rough badlands; set **Detail levels** to 0 to
  get only lighting detail (geometry stays at heightmap resolution).
* Ideas to go further: more detail on steep slopes and less on flat ground
  (mask by slope), or different noise for rock and grass.

## Step 5 (done): normal map

Every change is tagged **`[NORMAL MAP]`**. The new file `src/normalmap.js` opens
with an explanation.

The problem: lighting came from the vertex normals. Far away, LOD draws a coarse
mesh, so the lighting became coarse too, and it *changed* as nodes morphed.
Shape detail far away is barely visible, but shading detail is.

The fix: **separate shape from shading.** The mesh still uses LOD, but every
pixel looks up the full-resolution surface direction in a texture.

| Where | What changed |
|-------|--------------|
| `src/normalmap.js` | **New.** `buildSlopeMap`: the slope (height difference to the neighbours) at every texel, then mip levels by averaging 2×2 blocks |
| `src/renderer.js` | `uploadNormalMap`: an `RG16F` texture with mipmaps and trilinear + anisotropic filtering. **Fragment shader:** builds the normal from the sampled slope. **Vertex shader:** skips its 4 normal fetches when the map is on |
| `src/main.js`, `index.html` | Lighting section, **Normal map** toggle (N), "normal map" build time and its memory in the stats; rebuilt only when the heightfield changes |

Design choices worth knowing:

* **Slopes, not normals.** A normal depends on the Height slider; a slope in
  0..1 units doesn't, so the shader scales it and the slider stays instant.
  Averaging slopes for mipmaps is also more correct than averaging normals.
* **Mipmaps** (each level half the size): a far-away pixel covers many texels,
  so it reads a pre-averaged level. Without them, distant lighting shimmers.
  We build them on the CPU because the GPU can't auto-generate mipmaps for this
  texture format in WebGL2.
* Memory: 4 bytes per texel, +1/3 for mipmaps (~89 MB at 4097²).

Things to try:

* **Solid + wireframe**, fly high, toggle **N**: big triangles, full-detail lighting.
* Turn **Geomorphing off (M)** with the normal map on: geometry still pops, but
  the lighting doesn't, so popping is much harder to notice.
* Lower the grid size and raise the world size: the normal map can only be as
  detailed as the heightfield. (Next step for that: detail noise in the shader.)

## Step 4 (done): CDLOD

Every change is tagged **`[CDLOD]`**. The core is the new file `src/cdlod.js`,
which opens with an explanation of the whole technique. GeoMipMapping is still
there: switch with **LOD mode** to compare.

| Where | What changed |
|-------|--------------|
| `src/cdlod.js` | **New.** `buildQuadtree` (min/max height per node), `buildPatchIndices` (one N×N patch, laid out quadrant by quadrant so a quarter can be drawn alone), `computeRanges` (distance range + morph zone per level), `selectNodes` (one tree walk does culling and LOD) |
| `src/renderer.js` | **Vertex shader:** `uNodeStep` stretches the patch to the node's size; **geomorphing** slides odd vertices onto their even neighbour across the morph zone. `render()` now builds a *draw list* from either LOD mode and draws it with one loop |
| `src/mesh.js` | Also builds the quadtree and patch (so switching mode needs no rebuild) |
| `src/main.js`, `index.html` | LOD mode, LOD distance, geomorphing toggle, height above ground for LOD distances |

Why CDLOD beats GeoMipMapping:

* **No popping.** A level morphs into the next one *before* the switch, so the
  switch changes nothing on screen.
* **No cracks without stitching.** Neighbours differ by at most one level, and
  the finer one is fully morphed where they meet, so their edges are identical.
* **Few draw calls.** Far away, one quadtree node covers what was hundreds of
  chunks. At 4097² from the same view: 40 draw calls vs 2,640, selection
  0.06 ms vs 2 ms.

The one subtle part, distance measurement: node selection ("nearest point of
this box") and the vertex shader ("this vertex") must use the *same* measure,
or edges stop matching. An automated test (random cameras, steep and gentle
terrain, several patch sizes) caught exactly that with plain 3D distance on
tall bounding boxes. The fix: horizontal distance plus the camera's height above
the ground, and LOD distance ≥ 3. The test then passed 400k edge checks.

Things to try:

* **Tint: LOD level** + Solid + wireframe: colours *blend* into the next level
  where morphing happens. Watch the wireframe triangles fold together as you fly.
* Turn **Geomorphing off (M)** and fly slowly: popping is back, and so are
  hairline cracks between levels.
* **Show chunk boxes** in CDLOD mode: the selected quadtree nodes, coloured by level.
* Compare `draw calls` and `select` between the two LOD modes on 4097².

## Step 3 (done): heightmap on the GPU

Every change is tagged **`[GPU HEIGHTMAP]`**.

| Where | What changed |
|-------|--------------|
| `src/renderer.js` | The heights are uploaded once as an `R32F` texture. **The vertex shader** now does what `mesh.js` did: `texelFetch` the height, build the position, compute the normal from the 4 neighbouring texels. All chunks share ONE VAO with a tiny grid of (x, z) bytes; drawing a chunk is `uniform2i(uChunkOrigin)` + `drawElements` |
| `src/mesh.js` | No more vertex arrays: per chunk only a bounding box (heights 0..1) and LOD errors |
| `src/lod.js` | Errors are 0..1 now, multiplied by the height scale when choosing levels |
| `src/main.js`, `index.html` | Height slider is instant (no rebuild); grid sizes above the GPU's `MAX_TEXTURE_SIZE` are greyed out; 8193² option |

Before → after at 4097²: GPU memory ~400 MB → 67 MB, upload 750 ms → 110 ms.
Vertex data went from 24 bytes per vertex (plus duplicated chunk borders) to
4 bytes per height texel. That's what makes 8193² (134M triangles at full
detail) fit, if your GPU supports 16384-wide textures; most desktop GPUs do.

The cost moved to the GPU: every vertex now does 5 texture fetches per frame.
LOD keeps that cheap, since only a few % of vertices are drawn.

## Step 2 (done): GeoMipMapping

Every change is tagged **`[GEOMIPMAPPING]`**. The core is the new file
`src/lod.js`, which opens with an explanation of the whole technique.

| Where | What changed |
|-------|--------------|
| `src/lod.js` | **New.** `buildLodIndexBuffers` (levels × 16 crack-stitching variants), `computeLevelErrors` (metres of error per level per chunk), `selectLevels` (pixel error → level, neighbours ≤ 1 apart, stitch masks) |
| `src/mesh.js` | Each chunk gets `errors`; the shared index buffer is now all LOD variants |
| `src/renderer.js` | After culling: `selectLevels()`. Each chunk draws *its slice* of the index buffer: `drawElements(TRIANGLES, variant.triCount, UNSIGNED_SHORT, variant.triOffset * 2)` |
| `src/main.js`, `camera.js`, `index.html` | Pixel-error slider, LOD/stitch toggles, LOD tint, `levels` stat, freeze also freezes LOD |

How a level is chosen: for each chunk and level, `computeLevelErrors` finds the
worst height difference (metres) between the real surface and the simplified
one. Each frame, that error is projected to the screen:
`pixels = error × (screenHeight / (2·tan(fov/2))) / distance`. The coarsest
level under **Max error px** wins.

Things to try:

* **Tint: LOD level** + freeze (F), then fly out: rings of detail around
  where you froze. Red = full detail, then orange, yellow, green, cyan, blue, purple.
* Raise **Max error px** to 16, then press **C** to turn stitching off: sky-coloured
  cracks appear along chunk edges. Turn it back on and they're gone.
* Watch `tris drawn`: a few % of the full mesh, with very little visible difference at 1–2 px.
* Fly forward slowly with a high pixel error and you'll see **popping**: chunks
  switching level all at once. Fixing that with geomorphing is the main idea
  in CDLOD (step 4).
* `lod.js` was checked with a test: for every chunk size, level and all 16
  stitching variants, no flipped triangles, no gaps/overlaps, no T-junctions,
  and stitched edges use only the coarse neighbour's vertices.

## World size

Every change is tagged **`[WORLD SIZE]`**. Units are metres. The world size
dropdown goes from 1 km to 64 km. What had to change so big worlds look big,
not just stretched:

* **Hills / km** (was "Frequency" across the whole terrain): a bigger world
  now gets *more* hills, not wider ones.
* **Noise without a 256-entry table** (`noise.js`): classic Perlin repeats
  every 256 cells, which would visibly tile on big worlds. A hash replaces it.
* **Fog, far/near planes and fly speed** scale with the world. Mouse wheel
  changes speed.

Settings for a big mountain range: 16 km, grid 2049 or 4097, hills/km 0.3,
octaves 9, exponent 2, height 2500 m. Watch the `grid step` stat: at 64 km even
4097² is a 16 m grid. Keeping close-up detail on huge worlds without
billions of triangles is exactly the problem LOD solves.

## Roadmap: optimization steps

The original version was intentionally **brute force**: one giant mesh, every triangle
drawn every frame, no matter how far away or whether it's even on screen.
Try the 1025×1025 grid (2 million triangles) to feel where it starts to hurt.
On a real GPU it's usually the *CPU mesh build* that hurts first, not the drawing.

Recommended order:

1. ✅ **Chunks + frustum culling**.
   Split the terrain into tiles (e.g. 64×64 quads each), give each a bounding
   box, and skip tiles outside the camera's view. It's simple, it doubles or triples
   speed right away, and it's the foundation every LOD scheme below is built on.
2. ✅ **GeoMipMapping** (de Boer, 2000). Each chunk keeps several versions at
   lower resolution (every 2nd, 4th, 8th vertex…) and picks one by distance. You
   have to deal with **cracks** where neighbours differ, using edge stitching or skirts.
   Not outdated: it's still a clear, practical technique and a great lesson.
3. ✅ **Move the heightmap to the GPU**. Store heights in a texture and have the
   vertex shader displace one reusable flat grid. This removes per-chunk vertex
   buffers and is how modern terrain renderers work.
4. ✅ **Quadtree LOD → CDLOD** (Strugar, 2009). A quadtree picks node sizes by
   distance, and **geomorphing** in the vertex shader blends between levels so
   nothing pops. It's roughly the modern standard for heightfields, and it combines 1–3.
5. ✅ **Normal map**. Per-pixel lighting from a texture, so distant terrain
   stays detailed even on coarse LOD geometry.
6. ✅ **Detail noise**. Procedural noise below the heightmap's resolution:
   extra CDLOD levels for geometry, and per-pixel slopes for lighting.
7. ✅ **Texture splatting**. Tiling material textures blended per pixel, with
   triplanar mapping and height blending.
8. ✅ **Shadows**. A heightfield shadow map: ray-march towards the sun on the
   GPU into a texture, rebuilt only when the sun or terrain change.
9. ✅ **Erosion**. Droplet-based hydraulic erosion carves gullies and fills
   valleys; its flow and sediment map paints the terrain.
10. ✅ **Water**. Sea, lakes (priority-flood) and rivers (flow accumulation,
    carved channels), drawn as a blended second pass over the CDLOD nodes.
11. ✅ **Atmospheric scattering**. A physically based sky (Rayleigh, Mie, ozone)
    in a small texture, sunlight coloured by the air, and aerial perspective
    instead of fog.
12. ✅ **Clouds**. Volumetric, ray-marched through 3D noise, lit by marching
    towards the sun; the scene goes through a framebuffer with a depth texture.
13. ✅ **Day/night cycle**. Sun and moon from time, latitude and season; the
    moon lights the night; stars turn around the pole.
14. ✅ **Weather**. Presets that blend the cloud and haze settings; rain and
    snow as instanced particles wrapped around the camera; wet ground,
    puddles, snow cover that build up over time; lightning.
15. ✅ **Realistic landforms**. Ridged multifractal noise with domain warping
    and a mountain mask; thermal erosion (scree slopes); realistic proportions
    as presets.
16. ✅ **Materials and light**. Materials from erosion, water, slope and aspect;
    ambient occlusion baked from the heightmap with bounce light; filmic highlights.
17. ✅ **Vegetation**. Forests in patches below a tree line, as instanced trees
    placed and grounded on the GPU near the camera and a canopy colour far
    away; instanced grass tufts that bend in the wind. Trees cast shadows
    through a sun-view depth map; clumped crowns, tiered conifers, noise leaves,
    leaf cards near the camera.
18. Alternatives to know about: **geometry clipmaps** (Losasso & Hoppe;
   nested rings around the camera), and the older **ROAM** / per-triangle CPU
   schemes, which *are* outdated because GPUs prefer big static batches.
   Mesh shaders and hardware tessellation are the cutting edge but aren't
   available in WebGL/WebGPU.

Other directions worth exploring: infinite/streaming
terrain (a natural fit with chunks).
