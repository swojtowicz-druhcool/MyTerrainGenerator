// Wires everything together: UI -> heightfield -> chunks -> GPU -> screen.

import { generateHeightfield } from './heightfield.js';
import { buildChunkedTerrain } from './mesh.js'; // [CHUNKS] was buildTerrainMesh
import { TerrainRenderer } from './renderer.js';
import { FlyCamera, MIN_SPEED, MAX_SPEED } from './camera.js'; // [CAMERA SPEED] MIN/MAX
import { buildSlopeMap } from './normalmap.js'; // [NORMAL MAP]
import { buildMaterialTextures } from './materials.js'; // [TEXTURE SPLATTING]
import { erodeHeightfield, thermalErosion } from './erosion.js'; // [EROSION] [LANDFORMS] thermalErosion
import { buildWater } from './water.js'; // [WATER]
import { buildCloudNoise } from './clouds.js'; // [CLOUDS]
import { celestial, anglesOf } from './daynight.js'; // [DAY/NIGHT]
import { Weather, WEATHER_SLIDERS } from './weather.js'; // [WEATHER]
import { Ground } from './ground.js';                   // [PLAYER]
import { Player } from './player.js';                   // [PLAYER]
import { FollowCamera } from './followcam.js';          // [PLAYER]
import { CharacterRenderer } from './character.js';     // [PLAYER]

// =============================================================================
// [PLAYER] What changed in this file
// BEFORE: one camera, the fly camera.
// NOW: the start of an open-world RPG. PLAY mode (the default): a character
//   on the ground (player.js) and an over-the-shoulder camera following it
//   (followcam.js); the character is drawn by character.js. FLY mode: the
//   old fly camera, to look around the world. P switches; switching to play
//   drops the character at the spot under the fly camera.
//   `camera` is now whichever camera is in charge; the fly camera is `fly`.
//   A character model: assets/character.glb (loaded at startup if it's
//   there), or drop a .glb file onto the page.
// =============================================================================

// =============================================================================
// [CAMERA SPEED] What changed in this file
// BEFORE: the speed came from the world size (3.3 km/s on 32 km) times a
//   wheel multiplier.
// NOW: a Camera speed slider at the top of the panel, logarithmic from 10
//   to 50,000 km/h (400 to start). The mouse wheel still works and moves
//   the slider along.
// =============================================================================
//
// =============================================================================
// [CAMERA STATS] What changed in this file
// BEFORE: the stats didn't say where the camera was.
// NOW: a "camera" line, [x, y, z, yaw, pitch], and the height above the
//   ground. Copy the line and run terrain.view([...]) in the browser
//   console to return to exactly that view (handy for reporting a bug).
// =============================================================================
//
// =============================================================================
// [VEGETATION] What changed in this file
// BEFORE: no plants.
// NOW: the camera's near plane follows its height above the ground (so
//   the grass at your feet isn't cut away); and a Vegetation section (all instant, DRAW_ONLY): Vegetation on/off (V),
//   Trees, Grass, Forest cover, Tree line, Tree distance, passed to
//   renderer.render(). The stats show how many tree/grass instances the
//   GPU looked at (most of them throw themselves away: no forest there).
// =============================================================================
//
// =============================================================================
// [MATERIALS+LIGHT] What changed in this file
// BEFORE: nothing to set for materials or ambient light.
// NOW: three instant toggles in the Lighting section, passed to
//   renderer.render(): Realistic materials (I), Ambient occlusion (J),
//   Filmic highlights; and a Tint option that shows the AO map. The stats
//   count how often the AO map was rebuilt (only when the terrain or Height
//   changes).
// =============================================================================
//
// =============================================================================
// [LANDFORMS] What changed in this file
// BEFORE: one kind of terrain (fBm), and defaults that made a 1 km world
//   with 220 m hills: it looked like a model on a table.
// NOW:
//   - Terrain type (fBm or ridged mountains), Mountains and Warp: passed to
//     generateHeightfield (heightfield.js), part of the noise cache key.
//   - THERMAL EROSION after the droplets, with its own cache level:
//     noise -> droplets -> thermal -> water. It works in real metres, so
//     it depends on Height too: with it on, the Height slider re-runs it
//     (and the water) when you let go.
//   - LANDSCAPE PRESETS that set realistic proportions in one go (world
//     size, grid, noise, height), and put the camera at a viewpoint in a
//     valley. The default is now "Alpine" (32 km, 2500 m peaks).
// =============================================================================
//
// =============================================================================
// [WEATHER] What changed in this file
// BEFORE: no weather.
// NOW: a Weather section in the panel. Picking a preset (or X to cycle)
//   starts a TRANSITION: every frame, weather.update() returns the blended
//   values, which are written into the sliders (so you see them move) and
//   into params. Wet ground and snow cover build up by themselves (their
//   sliders move; drag them to set them). weather.frame() gives the
//   renderer this frame's weather. Everything is instant (DRAW_ONLY).
// =============================================================================
//
// =============================================================================
// [DAY/NIGHT] What changed in this file
// BEFORE: the sun came from the two sliders (elevation, azimuth).
// NOW: with the CLOCK on, the time of day advances every frame (a whole day
//   takes "Day length" minutes) and daynight.js turns time, latitude and
//   season into the sun's and moon's directions and the stars' rotation,
//   passed to renderer.render(). The sun sliders then just SHOW where the
//   sun is. Y toggles the clock.
// =============================================================================
//
// =============================================================================
// [CLOUDS] What changed in this file
// BEFORE: no clouds.
// NOW: the 3D cloud noise is built once at startup (like the materials), and
//   a Clouds section in the panel: all instant (uniforms), passed to
//   renderer.render(). U toggles them. The stats show the cloud image size.
// =============================================================================
//
// =============================================================================
// [ATMOSPHERE] What changed in this file
// BEFORE: nothing about the sky; the renderer used a fixed fog colour.
// NOW: two new panel settings, both instant (DRAW_ONLY, just uniforms and
//   a small sky texture): "Atmospheric scattering" (K) and Visibility (km of
//   haze), passed to renderer.render(). The stats show how often the sky
//   texture was rebuilt (it only is when the sun, haze or camera height change).
// =============================================================================


// Above this grid size a rebuild takes seconds, so sliders only rebuild when
// you let go of them instead of on every tick of the drag.
const LIVE_UPDATE_MAX_SIZE = 1025;

const canvas = document.getElementById('gl');
const statsEl = document.getElementById('stats');
const statusEl = document.getElementById('status');

const renderer = new TerrainRenderer(canvas);
const fly = new FlyCamera(canvas); // [PLAYER] was: const camera
// [PLAYER] The character, its ground, its camera.
const ground = new Ground();
const player = new Player(ground);
const follow = new FollowCamera(canvas);
const character = new CharacterRenderer(renderer.gl);
let playMode = true;
let camera = follow; // whichever camera is in charge
fly.enabled = false; follow.enabled = true;

// [GPU HEIGHTMAP] The heightmap is one texture, so the grid can't be bigger
// than the GPU's largest texture. Grey out sizes it can't handle.
{
  const maxTextureSize = renderer.gl.getParameter(renderer.gl.MAX_TEXTURE_SIZE);
  for (const option of document.querySelectorAll('#size option')) {
    if (parseInt(option.value, 10) > maxTextureSize) {
      option.disabled = true;
      option.textContent += ` (GPU max ${maxTextureSize})`;
    }
  }
}

// [TEXTURE SPLATTING] Make the material textures once: they don't depend on
// the terrain, they just tile across it.
const materialsStart = performance.now();
const materialBytes = renderer.uploadMaterials(buildMaterialTextures(256));
const materialsMs = performance.now() - materialsStart;
// [CLOUDS] The cloud noise, once.
const cloudStart = performance.now();
const cloudNoiseBytes = renderer.uploadCloudNoise(buildCloudNoise());
const cloudNoiseMs = performance.now() - cloudStart;

// ---- UI ----
const $ = (id) => document.getElementById(id);
const params = {};
let genStats = '';
let totalTriangles = 1; // [GEOMIPMAPPING] full-detail count, for the "% drawn" stat
let busy = false, pending = false;
let lastGoodSize = 0;

// [FRUSTUM CULLING] When "freeze" is on, culling keeps using the camera
// matrix from the moment you froze it, while you fly somewhere else to look.
let frozenCullViewProj = null;

// The heightfield only depends on the noise settings. Changing height scale
// or [CHUNKS] chunk size only needs the mesh rebuilt, so we keep the last one.
let cachedHeightfield = null, cachedKey = '';
// [EROSION] Two levels of cache now:
//   rawHeightfield   the noise only (slow to make at big sizes)
//   cachedHeightfield the one we draw: raw + erosion (or raw itself if off)
// so changing erosion settings re-erodes without re-generating the noise.
let rawHeightfield = null, rawKey = '';
let erosionMs = 0, erosionInfo = '';
// [WATER] A third level: raw -> eroded -> with river channels carved
// (cachedHeightfield, the one we draw). Water settings re-run only this step.
let erodedHeightfield = null, erodedKey = '';
let waterResult = null, waterMs = 0, waterInfo = '';
// [LANDFORMS] Between the droplets and the water: thermal erosion.
let thermalHeightfield = null, thermalKey = '', thermalMs = 0, thermalInfo = '';
// [NORMAL MAP] The slope map depends only on the heightfield (not on the
// Height slider: slopes are stored in 0..1 units and scaled in the shader),
// so we only rebuild and re-upload it when the heightfield changes.
let slopeMapKey = '', slopeMapMs = 0, slopeMapBytes = 0;

function readParams() {
  params.size = parseInt($('size').value, 10);
  params.worldSize = parseInt($('worldSize').value, 10); // [WORLD SIZE] was the WORLD_SIZE constant (1024)
  params.seed = parseInt($('seed').value, 10) || 0;
  params.frequency = parseFloat($('frequency').value);
  params.octaves = parseInt($('octaves').value, 10);
  params.persistence = parseFloat($('persistence').value);
  params.lacunarity = parseFloat($('lacunarity').value);
  params.exponent = parseFloat($('exponent').value);
  params.heightScale = parseFloat($('heightScale').value);
  // [LANDFORMS]
  params.terrainType = $('terrainType').value;
  params.mountains = parseFloat($('mountains').value);
  params.warp = parseFloat($('warp').value);
  params.thermal = $('thermal').checked;
  params.thermalAngle = parseFloat($('thermalAngle').value);
  for (const el of document.querySelectorAll('[data-type]')) { // greyed out for fBm
    el.classList.toggle('inactive', el.dataset.type !== params.terrainType);
  }
  params.drawMode = $('drawMode').value;
  // [CHUNKS] + [FRUSTUM CULLING] options
  params.chunkQuads = parseInt($('chunkQuads').value, 10);
  params.culling = $('culling').checked;
  params.showBoxes = $('showBoxes').checked;
  params.tintMode = $('tintMode').value; // [GEOMIPMAPPING] was the tintChunks checkbox
  // [GEOMIPMAPPING] options
  params.lod = $('lod').checked;
  params.maxPixelError = parseFloat($('maxPixelError').value);
  params.stitch = $('stitch').checked;
  // [CDLOD] options
  params.lodMode = $('lodMode').value;
  params.lodDistance = parseFloat($('lodDistance').value);
  params.morph = $('morph').checked;
  params.normalMap = $('normalMap').checked; // [NORMAL MAP]
  // [MATERIALS+LIGHT]
  params.materialRules = $('materialRules').checked;
  params.ao = $('ao').checked;
  params.filmic = $('filmic').checked;
  // [CAMERA SPEED] The slider is logarithmic: 0..1000 -> 10 .. 50,000 km/h.
  fly.speed = speedFromSlider(parseFloat($('cameraSpeed').value)); // [PLAYER] was camera.speed
  // [VEGETATION]
  params.vegetation = $('vegetation').checked;
  params.trees = $('trees').checked;
  params.grass = $('grass').checked;
  params.forestCover = parseFloat($('forestCover').value);
  params.treeLine = parseFloat($('treeLine').value);
  params.treeDistance = parseFloat($('treeDistance').value);
  // [DETAIL NOISE]
  params.detail = $('detail').checked;
  params.detailLevels = parseInt($('detailLevels').value, 10);
  params.detailStrength = parseFloat($('detailStrength').value);
  // [TEXTURE SPLATTING]
  params.splat = $('splat').checked;
  params.texScale = parseFloat($('texScale').value);
  params.triplanar = $('triplanar').checked;
  params.heightBlend = $('heightBlend').checked;
  // [SHADOWS]
  params.shadows = $('shadows').checked;
  params.sunElevation = parseFloat($('sunElevation').value);
  params.sunAzimuth = parseFloat($('sunAzimuth').value);
  params.shadowSoftness = parseFloat($('shadowSoftness').value);
  // [ATMOSPHERE]
  params.atmosphere = $('atmosphere').checked;
  params.visibility = parseFloat($('visibility').value);
  // [DAY/NIGHT]
  params.clock = $('clock').checked;
  params.dayLength = parseFloat($('dayLength').value);
  params.latitude = parseFloat($('latitude').value);
  params.dayOfYear = parseInt($('dayOfYear').value, 10);
  params.moonPhase = parseFloat($('moonPhase').value);
  $('sunElevation').disabled = $('sunAzimuth').disabled = params.clock;
  // [CLOUDS]
  params.clouds = $('clouds').checked;
  for (const id of ['cloudCoverage', 'cloudBase', 'cloudThickness', 'cloudSize', 'cloudDensity', 'cloudWind', 'cloudResolution']) {
    params[id] = parseFloat($(id).value);
  }
  // [WEATHER]
  params.precipitation = parseFloat($('precipitation').value);
  params.snowing = $('snowing').checked;
  params.lightning = $('lightning').checked;
  params.weatherChange = parseFloat($('weatherChange').value);
  // [EROSION]
  params.erosion = $('erosion').checked;
  params.erosionDensity = parseFloat($('erosionDensity').value);
  params.erosionResolution = parseInt($('erosionResolution').value, 10);
  // [WATER]
  params.water = $('water').checked;
  params.lakes = $('lakes').checked;
  params.riverCatchment = parseFloat($('riverCatchment').value);
  params.seaLevel = parseFloat($('seaLevel').value) / 100; // % of Height -> 0..1
  // Grey out the controls that don't apply to the current LOD mode.
  for (const el of document.querySelectorAll('[data-mode]')) {
    el.classList.toggle('inactive', el.dataset.mode !== params.lodMode);
  }

  // Show slider values next to the sliders.
  for (const input of document.querySelectorAll('#panel input[type=range]')) {
    input.nextElementSibling.textContent = input.value;
  }
  showClock(); // [DAY/NIGHT] hh:mm instead of hours
  showSpeed(); // [CAMERA SPEED] km/h instead of 0..1000
}

// [DAY/NIGHT] The clock: hours as a float (the slider only has 0.05 h steps).
let clockHours = parseFloat($('timeOfDay').value);
$('timeOfDay').addEventListener('input', () => { clockHours = parseFloat($('timeOfDay').value); });
// [CAMERA SPEED] Slider position (0..1000) <-> speed (m/s), logarithmic:
// every step is the same PERCENTAGE change, from 10 to 50,000 km/h.
function speedFromSlider(v) { return MIN_SPEED * (MAX_SPEED / MIN_SPEED) ** (v / 1000); }
function sliderFromSpeed(s) { return 1000 * Math.log(s / MIN_SPEED) / Math.log(MAX_SPEED / MIN_SPEED); }
function showSpeed() {
  const kmh = fly.speed * 3.6; // [PLAYER] was camera.speed
  $('cameraSpeed').nextElementSibling.textContent = kmh < 100 ? kmh.toFixed(0) : kmh < 10000 ? (Math.round(kmh / 10) * 10).toFixed(0) : (kmh / 1000).toFixed(0) + 'k';
}

function showClock() {
  const minutes = Math.floor(clockHours * 60) % 1440;
  $('timeOfDay').nextElementSibling.textContent =
    `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(0) + ' MB';
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// Generation is plain synchronous JavaScript, so the page can't repaint while
// it runs. We show "Generating..." and wait a frame so it appears first.
async function regenerate() {
  if (busy) { pending = true; return; } // coalesce rapid changes
  busy = true;
  readParams();
  statusEl.textContent = `Generating ${params.size} × ${params.size}…`;
  await nextFrame();

  try {
    const t0 = performance.now();
    const key = [params.size, params.worldSize, params.seed, params.frequency, params.octaves,
                 params.persistence, params.lacunarity, params.exponent,
                 params.terrainType, params.mountains, params.warp].join(); // [LANDFORMS]
    if (key !== rawKey) { // [EROSION] was cachedKey / cachedHeightfield
      cachedHeightfield = null; rawHeightfield = null; // let the old ones be freed first
      rawHeightfield = generateHeightfield(params);
      rawKey = key;
    }
    const t1 = performance.now();

    // =========================================================================
    // [EROSION] BEFORE: the noise heightfield went straight to the GPU.
    // NOW: optionally run droplets over it first (erosion.js). It's slow-ish
    // (seconds), so it runs in batches and shows its progress in between.
    // =========================================================================
    const fullKey = key + '|' + (params.erosion ? [params.erosionDensity, params.erosionResolution].join() : 'no erosion');
    let erosionCached = true;
    if (fullKey !== erodedKey) { // [WATER] was cachedKey
      erosionCached = false;
      const e0 = performance.now();
      if (params.erosion) {
        const result = await erodeHeightfield(rawHeightfield,
          { seed: params.seed, density: params.erosionDensity, resolution: params.erosionResolution },
          async (fraction) => {
            statusEl.textContent = `Eroding: ${Math.round(fraction * 100)}%`;
            await nextFrame(); // let the page repaint
          });
        erodedHeightfield = { size: rawHeightfield.size, heights: result.heights }; // [WATER] was cachedHeightfield
        renderer.uploadErosionMap(result.map);
        erosionInfo = `${result.stats.droplets.toLocaleString()} drops at ${result.stats.resolution}²`;
      } else {
        erodedHeightfield = rawHeightfield; // [WATER] was cachedHeightfield
        renderer.uploadErosionMap(null);
        erosionInfo = 'off';
      }
      erosionMs = performance.now() - e0;
      erodedKey = fullKey; // [WATER] was cachedKey
    }

    // =========================================================================
    // [WATER] Lakes and rivers (water.js): find the water, carve the river
    // channels. The sea needs nothing here: it's a level in the shader.
    // =========================================================================
    // =========================================================================
    // [LANDFORMS] Thermal erosion: steep slopes shed material down to the
    // scree angle. After the droplets, so the scree piles up under the
    // cliffs they left. Needs real metres: Height is part of its key.
    // =========================================================================
    const tKey = fullKey + '|' + (params.thermal
      ? [params.thermalAngle, params.heightScale, params.erosionResolution].join() : 'no thermal');
    let thermalCached = true;
    if (tKey !== thermalKey) {
      thermalCached = false;
      const th0 = performance.now();
      if (params.thermal) {
        const result = await thermalErosion(erodedHeightfield,
          { heightScale: params.heightScale, worldSize: params.worldSize, angle: params.thermalAngle,
            resolution: params.erosionResolution },
          async (fraction) => {
            statusEl.textContent = `Scree slopes (thermal erosion): ${Math.round(fraction * 100)}%`;
            await nextFrame();
          });
        thermalHeightfield = { size: erodedHeightfield.size, heights: result.heights };
        thermalInfo = `${result.stats.iterations} passes at ${result.stats.resolution}²`;
      } else {
        thermalHeightfield = erodedHeightfield;
        thermalInfo = 'off';
      }
      thermalMs = performance.now() - th0;
      thermalKey = tKey;
    }

    const waterKey = tKey + '|' + (params.water // [LANDFORMS] was fullKey
      ? [params.lakes, params.riverCatchment, params.erosionResolution].join() : 'no water');
    let waterCached = true;
    if (waterKey !== cachedKey) {
      waterCached = false;
      const w0 = performance.now();
      if (params.water) {
        statusEl.textContent = 'Finding lakes and rivers…';
        await nextFrame();
        waterResult = buildWater(thermalHeightfield, { // [LANDFORMS] was erodedHeightfield
          resolution: params.erosionResolution, lakes: params.lakes,
          riverThreshold: params.riverCatchment / 100,
        });
        cachedHeightfield = { size: thermalHeightfield.size, heights: waterResult.heights };
        const cells = waterResult.water.size ** 2;
        waterInfo = `lakes ${(100 * waterResult.stats.lakeCells / cells).toFixed(1)}%, ` +
                    `river cells ${waterResult.stats.riverCells.toLocaleString()}`;
      } else {
        waterResult = null;
        cachedHeightfield = thermalHeightfield; // [LANDFORMS] was erodedHeightfield
        waterInfo = 'off';
      }
      waterMs = performance.now() - w0;
      cachedKey = waterKey;
    }
    const tMesh = performance.now(); // [EROSION] mesh timing starts after erosion
    // [CHUNKS] Build chunks instead of one big mesh.
    // [GPU HEIGHTMAP] No heightScale here any more: heights stay 0..1 and the
    // shader scales them, so the Height slider doesn't rebuild anything.
    const terrain = buildChunkedTerrain(cachedHeightfield, params.worldSize, params.chunkQuads);
    const t2 = performance.now();
    renderer.uploadTerrain(terrain, cachedHeightfield); // [GPU HEIGHTMAP] + the heights, as a texture
    renderer.uploadWater(waterResult ? waterResult.water : null); // [WATER] after: it extends the new quadtree

    // [NORMAL MAP] Slopes + mipmaps on the CPU, then upload as a texture.
    let slopeMapCached = true;
    if (slopeMapKey !== cachedKey) {
      slopeMapCached = false;
      const s0 = performance.now();
      const levels = buildSlopeMap(cachedHeightfield);
      slopeMapMs = performance.now() - s0;
      renderer.uploadNormalMap(levels);
      slopeMapBytes = levels.reduce((sum, l) => sum + l.size * l.size * 4, 0); // RG16F = 4 bytes
      slopeMapKey = cachedKey;
    }
    renderer.gl.finish(); // wait for the GPU so the upload time is honest
    const t3 = performance.now();

    fly.setWorldSize(params.worldSize); // [WORLD SIZE] [PLAYER] was camera.
    follow.setWorldSize(params.worldSize);
    syncGround(); // [PLAYER]
    if (pendingViewpoint) { pendingViewpoint = false; goToViewpoint(); } // [LANDFORMS]
    totalTriangles = terrain.triangleCount;

    // [GPU HEIGHTMAP] BEFORE: chunks * n*n vertices * 24 bytes.
    // NOW: 4 bytes per height texel + one tiny shared grid.
    const gpuBytes = params.size * params.size * 4 + terrain.gridCoords.byteLength +
                     terrain.triangleIndices.byteLength + terrain.lineIndices.byteLength +
                     slopeMapBytes + // [NORMAL MAP] 4 bytes per texel, +1/3 for mipmaps
                     materialBytes;  // [TEXTURE SPLATTING] 4 layers of 256² RGBA + mipmaps
    genStats =
      `vertices   ${terrain.vertexCount.toLocaleString()}\n` +
      `triangles  ${terrain.triangleCount.toLocaleString()}\n` +
      `gpu memory ${mb(gpuBytes)}\n` +
      `grid step  ${(params.worldSize / (params.size - 1)).toFixed(1)} m\n` + // [WORLD SIZE]
      `noise      ${(t1 - t0).toFixed(0)} ms${t1 - t0 < 1 ? ' (cached)' : ''}\n` +
      `erosion    ${erosionCached ? '0 ms (cached)' : erosionMs.toFixed(0) + ' ms'}, ${erosionInfo}\n` + // [EROSION]
      `thermal    ${thermalCached ? '0 ms (cached)' : thermalMs.toFixed(0) + ' ms'}, ${thermalInfo}\n` + // [LANDFORMS]
      `water      ${waterCached ? '0 ms (cached)' : waterMs.toFixed(0) + ' ms'}, ${waterInfo}\n` +       // [WATER]
      `mesh       ${(t2 - tMesh).toFixed(0)} ms\n` +
      `normal map ${slopeMapCached ? '0 ms (cached)' : slopeMapMs.toFixed(0) + ' ms'}\n` + // [NORMAL MAP]
      `upload     ${(t3 - t2).toFixed(0)} ms\n` +
      `materials  ${materialsMs.toFixed(0)} ms (once, at startup)\n` + // [TEXTURE SPLATTING]
      `cloud noise ${cloudNoiseMs.toFixed(0)} ms, ${(cloudNoiseBytes / 1024).toFixed(0)} KB (once)`; // [CLOUDS]
    statusEl.textContent = '';
    lastGoodSize = params.size;
  } catch (e) {
    statusEl.textContent = e.message + ' Try a smaller size.';
    cachedHeightfield = null; cachedKey = ''; // don't keep a heightfield the GPU refused
    rawHeightfield = null; rawKey = '';       // [EROSION]
    erodedHeightfield = null; erodedKey = ''; // [WATER]
    thermalHeightfield = null; thermalKey = ''; // [LANDFORMS]
    slopeMapKey = '';
    // The previous terrain is still on screen: put the size back to match it.
    if (lastGoodSize) $('size').value = lastGoodSize;
    console.error(e);
  }

  busy = false;
  if (pending) { pending = false; regenerate(); }
}

// Settings that only change how we draw, not what we draw: no rebuild.
const DRAW_ONLY = new Set(['drawMode', 'culling', 'freeze', 'showBoxes', 'tintMode',
                           'lod', 'maxPixelError', 'stitch', // [GEOMIPMAPPING]
                           'heightScale',                     // [GPU HEIGHTMAP] instant now
                           'lodMode', 'lodDistance', 'morph', // [CDLOD]
                           'normalMap',                       // [NORMAL MAP]
                           'materialRules', 'ao', 'filmic',    // [MATERIALS+LIGHT]
                           'vegetation', 'trees', 'grass', 'forestCover', 'treeLine', 'treeDistance', // [VEGETATION]
                           'viewText', // [CAMERA STATS] (read-only text, never rebuilds)
                           'cameraSpeed', // [CAMERA SPEED]
                           'detail', 'detailLevels', 'detailStrength', // [DETAIL NOISE]
                           'splat', 'texScale', 'triplanar', 'heightBlend', // [TEXTURE SPLATTING]
                           'shadows', 'sunElevation', 'sunAzimuth', 'shadowSoftness', // [SHADOWS]
                           'seaLevel', // [WATER] the sea is just a level in the shader
                           'atmosphere', 'visibility', // [ATMOSPHERE]
                           'clouds', 'cloudCoverage', 'cloudBase', 'cloudThickness', 'cloudSize', // [CLOUDS]
                           'cloudDensity', 'cloudWind', 'cloudResolution',
                           'clock', 'timeOfDay', 'dayLength', 'latitude', 'dayOfYear', 'moonPhase', // [DAY/NIGHT]
                           'weatherPreset', 'weatherChange', 'precipitation', 'snowing', 'lightning', // [WEATHER]
                           'wetness', 'snowCover',
                           'landscape']); // [LANDFORMS] (its own listener applies the preset)

// [WEATHER] The weather. A preset starts a transition from the current values.
const weather = new Weather();
function currentWeather() {
  const w = { snowing: params.snowing, lightning: params.lightning };
  for (const id of WEATHER_SLIDERS) w[id] = params[id];
  return w;
}
$('weatherPreset').addEventListener('change', () => {
  weather.startTransition(currentWeather(), $('weatherPreset').value, params.weatherChange);
});
// Dragging these sets the accumulated values directly.
$('wetness').addEventListener('input', () => { weather.wetness = parseFloat($('wetness').value); });
$('snowCover').addEventListener('input', () => { weather.snowCover = parseFloat($('snowCover').value); });
// Show a value on a slider without triggering anything.
function showValue(id, v) {
  $(id).value = v;
  $(id).nextElementSibling.textContent = $(id).value;
}

for (const input of document.querySelectorAll('#panel input, #panel select')) {
  if (DRAW_ONLY.has(input.id)) {
    input.addEventListener('input', readParams);
    continue;
  }
  // 'input' fires continuously while dragging; 'change' fires on release.
  // [EROSION] Erosion takes about a second even on small grids: its slider
  // always waits for release.
  const slow = input.id === 'erosionDensity' || input.id === 'riverCatchment' || // [WATER] rivers too
               input.id === 'thermalAngle'; // [LANDFORMS]
  input.addEventListener('input', () => {
    if (!slow && parseInt($('size').value, 10) <= LIVE_UPDATE_MAX_SIZE) regenerate();
    else readParams(); // just update the number labels
  });
  input.addEventListener('change', () => {
    if (input.type !== 'range' || slow || parseInt($('size').value, 10) > LIVE_UPDATE_MAX_SIZE) regenerate();
  });
}
// [LANDFORMS] Thermal erosion works in metres: with it on, Height rebuilds
// (on release; Height is otherwise instant).
$('heightScale').addEventListener('change', () => { if (params.thermal) regenerate(); });

// [LANDFORMS] Landscape presets: realistic proportions in one go.
//   Real mountain ranges: 1-4 km of relief, main ridges ~10-20 km apart,
//   most slopes under 35 degrees. The old default (1 km wide, 220 m tall,
//   hills 300 m apart) has the proportions of a model on a table.
const LANDSCAPES = {
  toy:    { size: 257,  worldSize: 1024,  terrainType: 'fbm',    frequency: 3,    octaves: 6, persistence: 0.5,  exponent: 1.6, heightScale: 220 },
  hills:  { size: 513,  worldSize: 4096,  terrainType: 'fbm',    frequency: 0.6,  octaves: 7, persistence: 0.45, exponent: 1.2, heightScale: 300 },
  alpine: { size: 1025, worldSize: 32768, terrainType: 'ridged', frequency: 0.12, octaves: 8, persistence: 0.45, exponent: 1.3, heightScale: 2500, mountains: 0.5, warp: 0.6 },
  peaks:  { size: 1025, worldSize: 32768, terrainType: 'ridged', frequency: 0.09, octaves: 8, persistence: 0.45, exponent: 1.4, heightScale: 4000, mountains: 0.75, warp: 0.5 },
};
let pendingViewpoint = true; // the first terrain gets one too
$('landscape').addEventListener('change', () => {
  const preset = LANDSCAPES[$('landscape').value];
  if (!preset) return; // "Custom"
  for (const [id, value] of Object.entries(preset)) $(id).value = value;
  pendingViewpoint = true;
  regenerate();
});
// Any terrain setting changed by hand: the preset no longer applies.
for (const id of ['size', 'worldSize', 'terrainType', 'frequency', 'octaves', 'persistence', 'exponent',
                  'heightScale', 'mountains', 'warp', 'lacunarity']) {
  $(id).addEventListener('input', () => { $('landscape').value = 'custom'; });
}
// A view from a valley: try spots on a coarse grid; a good one is low
// ground (above the sea) with the highest mountains rising 3-12 km in
// front of it (north). Stand a little above the ground there, looking north.
function goToViewpoint() {
  const W = params.worldSize, H = params.heightScale;
  const ground = (x, z) => -heightAboveGround([x, 0, z]);
  const sea = params.seaLevel * H;
  let best = null;
  for (let x = -0.35 * W; x <= 0.35 * W; x += W / 16) {
    for (let z = -0.2 * W; z <= 0.42 * W; z += W / 16) {
      const here = ground(x, z);
      if (here < sea + 0.02 * H || here > sea + 0.3 * H) continue; // a valley, not the sea or a peak
      let view = 0;
      for (let d = 0.1; d <= 0.4; d += 0.05) view = Math.max(view, ground(x, z - d * W) - here);
      if (!best || view > best.view) best = { x, z, here, view };
    }
  }
  if (!best) best = { x: 0, z: 0.3 * W, here: Math.max(ground(0, 0.3 * W), sea) };
  fly.position = [best.x, best.here + Math.max(60, H * 0.08), best.z]; // [PLAYER] was camera.
  fly.yaw = 0;
  fly.pitch = 0.02;
  // [PLAYER] The character starts at the same spot, on the ground, facing north.
  spawnPlayer(best.x, best.z, 0);
}

// [PLAYER] Keep the ground (ground.js) in step with the terrain and sliders.
function syncGround() {
  ground.set({ heightfield: cachedHeightfield, worldSize: params.worldSize, heightScale: params.heightScale,
               water: params.water && waterResult ? waterResult.water : null, seaLevel: params.water ? params.seaLevel : -1 });
}
function spawnPlayer(x, z, heading) {
  syncGround();
  [x, z] = nearestDryLand(x, z);
  player.spawn(x, z, renderer.groundInfo, heading);
  follow.snap(player);
}
// [PLAYER] Don't start in a lake: search rings around (x, z), closest first,
// for ground above the water and not too steep to stand on.
function nearestDryLand(x, z) {
  const info = renderer.groundInfo;
  const ok = (px, pz) => {
    const s = ground.sample(px, pz, info);
    return s.ground > s.water + 0.3 && ground.normal(px, pz, info, 2)[1] > 0.85; // under ~32°
  };
  if (ok(x, z)) return [x, z];
  for (let r = 10; r < params.worldSize / 4; r *= 1.15) {
    const steps = Math.max(12, Math.ceil(2 * Math.PI * r / 10));
    for (let i = 0; i < steps; i++) {
      const a = 2 * Math.PI * i / steps, px = x + r * Math.cos(a), pz = z + r * Math.sin(a);
      if (Math.abs(px) < params.worldSize / 2 && Math.abs(pz) < params.worldSize / 2 && ok(px, pz)) return [px, pz];
    }
  }
  return [x, z]; // all water: swim
}
// [PLAYER] P: play (character + follow camera) <-> fly.
function setPlayMode(on) {
  playMode = on;
  if (on) {
    // Drop the character under the fly camera, facing where it looked.
    spawnPlayer(fly.position[0], fly.position[2], fly.yaw);
    camera = follow;
  } else {
    fly.position = [...follow.position];
    fly.yaw = follow.yaw; fly.pitch = follow.pitch;
    camera = fly;
    if (document.pointerLockElement) document.exitPointerLock();
  }
  fly.enabled = !on; follow.enabled = on; player.enabled = on;
}


$('randomSeed').addEventListener('click', () => {
  $('seed').value = Math.floor(Math.random() * 100000);
  regenerate();
});

// [FRUSTUM CULLING] Keyboard shortcuts for the debug toggles.
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') return;
  const toggle = { KeyF: 'freeze', KeyB: 'showBoxes', KeyL: 'lod', KeyC: 'stitch', // [GEOMIPMAPPING] L, C
                   KeyM: 'morph',                                                    // [CDLOD] M
                   KeyN: 'normalMap',                                                // [NORMAL MAP] N
                   KeyG: 'detail',                                                   // [DETAIL NOISE] G
                   KeyT: 'splat',                                                    // [TEXTURE SPLATTING] T
                   KeyH: 'shadows',                                                  // [SHADOWS] H
                   KeyR: 'erosion',                                                  // [EROSION] R
                   KeyO: 'water',                                                    // [WATER] O
                   KeyK: 'atmosphere',                                               // [ATMOSPHERE] K
                   KeyU: 'clouds',                                                   // [CLOUDS] U
                   KeyY: 'clock',                                                    // [DAY/NIGHT] Y
                   KeyI: 'materialRules', KeyJ: 'ao',                                // [MATERIALS+LIGHT] I, J
                   KeyV: 'vegetation' }[e.code];                                     // [VEGETATION] V
  // [PLAYER] P: play / fly.
  if (e.code === 'KeyP') setPlayMode(!playMode);
  // [WEATHER] X: next weather preset.
  if (e.code === 'KeyX') {
    const select = $('weatherPreset');
    select.selectedIndex = (select.selectedIndex + 1) % select.options.length;
    select.dispatchEvent(new Event('change'));
  }
  if (toggle) {
    $(toggle).checked = !$(toggle).checked;
    if (toggle === 'erosion' || toggle === 'water') regenerate(); // [EROSION] [WATER] change the terrain itself
    else readParams();
  }
});

// [CDLOD] Height of a point above the terrain directly below it (nearest
// heightmap texel). CDLOD uses it as the vertical part of LOD distances.
function heightAboveGround(p) {
  const hf = cachedHeightfield;
  if (!hf) return p[1];
  const cell = params.worldSize / (hf.size - 1);
  const clampIdx = (v) => Math.min(Math.max(Math.round((v + params.worldSize / 2) / cell), 0), hf.size - 1);
  const ground = hf.heights[clampIdx(p[2]) * hf.size + clampIdx(p[0])] * params.heightScale;
  return p[1] - ground;
}

// ---- Main loop ----
let last = performance.now();
let frames = 0, fpsTime = 0, fps = 0, cpuMs = 0, selectMs = 0;
let shadowRebuilds = 0; // [SHADOWS] how often the shadow map was rebuilt
let skyRebuilds = 0;    // [ATMOSPHERE] how often the sky texture was rebuilt
let aoRebuilds = 0;     // [MATERIALS+LIGHT] how often the AO map was rebuilt
let frozenCameraPos = null; // [GEOMIPMAPPING] LOD distances measured from here when frozen

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;

  frames++; fpsTime += dt;
  if (fpsTime >= 0.5) { fps = frames / fpsTime; frames = 0; fpsTime = 0; }

  const c0 = performance.now();
  // [CAMERA SPEED] The wheel changed the speed: move the slider along.
  if (Math.abs(speedFromSlider(parseFloat($('cameraSpeed').value)) / fly.speed - 1) > 0.01) { // [PLAYER] fly.
    $('cameraSpeed').value = sliderFromSpeed(fly.speed);
    showSpeed();
  }
  // [PLAYER] Move the character, then the camera after it.
  syncGround();
  const groundAt = (x, z) => ground.sample(x, z, renderer.groundInfo).ground;
  if (playMode) {
    player.update(dt, follow.yaw, renderer.groundInfo);
    follow.update(dt, player, groundAt);
  } else {
    fly.update(dt);
  }
  character.animate(dt, player);
  const playerGround = groundAt(player.position[0], player.position[2]);
  const aspect = renderer.resize();
  // [VEGETATION] near plane from the height above the ground (see camera.js)
  const viewProj = camera.viewProjection(aspect, Math.max(heightAboveGround(camera.position), 0));

  // [FRUSTUM CULLING] Freeze: remember the matrix once, keep using it.
  const freeze = $('freeze').checked;
  if (freeze && !frozenCullViewProj) frozenCullViewProj = viewProj;
  if (!freeze) frozenCullViewProj = null;
  // [GEOMIPMAPPING] Freeze also freezes LOD selection, so you can fly out and
  // see the detail rings around the spot where you froze.
  if (freeze && !frozenCameraPos) frozenCameraPos = [...camera.position];
  if (!freeze) frozenCameraPos = null;

  // [GEOMIPMAPPING] Something h metres tall at distance d covers about
  // h * pixelsPerRadian / d pixels on screen (for small angles), where
  // pixelsPerRadian = screen height in pixels / (2 * tan(fov / 2)).
  const pixelsPerRadian = renderer.gl.canvas.height / (2 * Math.tan(camera.fovY / 2));

  // [DAY/NIGHT] Advance the clock; where are the sun, moon and stars?
  let sky = null;
  if (params.clock) {
    if (params.dayLength > 0) {
      clockHours = (clockHours + dt * 24 / (params.dayLength * 60)) % 24;
      $('timeOfDay').value = clockHours;
      showClock();
    }
    sky = celestial({ hours: clockHours, latitude: params.latitude, dayOfYear: params.dayOfYear,
                      moonPhase: params.moonPhase });
    // The (disabled) sun sliders show where the sun is.
    const { elevation, azimuth } = anglesOf(sky.sunDir);
    $('sunElevation').nextElementSibling.textContent = elevation.toFixed(1);
    $('sunAzimuth').nextElementSibling.textContent = azimuth.toFixed(0);
  }

  // [WEATHER] Transitions, wet ground, snow cover, lightning.
  const blended = weather.update(dt, now / 1000, params);
  if (blended) {
    for (const id of WEATHER_SLIDERS) showValue(id, blended[id]);
    $('snowing').checked = blended.snowing;
    $('lightning').checked = blended.lightning;
    readParams();
    Object.assign(params, blended); // exact values (sliders round to their steps)
  }
  if (Math.abs(weather.wetness - parseFloat($('wetness').value)) > 0.005) showValue('wetness', weather.wetness);
  if (Math.abs(weather.snowCover - parseFloat($('snowCover').value)) > 0.005) showValue('snowCover', weather.snowCover);

  const r = renderer.render({
    viewProj,
    cullViewProj: frozenCullViewProj || viewProj,
    cameraPos: camera.position,
    heightScale: params.heightScale,
    worldSize: camera.worldSize, // [WORLD SIZE] for fog
    drawMode: params.drawMode,
    culling: params.culling,
    tintMode: params.tintMode,
    showBoxes: params.showBoxes,
    showFrustum: !!frozenCullViewProj,
    // [GEOMIPMAPPING]
    lod: params.lod,
    lodCameraPos: frozenCameraPos || camera.position,
    pixelsPerRadian,
    maxPixelError: params.maxPixelError,
    stitch: params.stitch,
    // [CDLOD]
    lodMode: params.lodMode,
    lodDistance: params.lodDistance,
    lodCameraHeight: heightAboveGround(frozenCameraPos || camera.position),
    morph: params.morph,
    normalMap: params.normalMap, // [NORMAL MAP]
    // [DETAIL NOISE]
    detail: params.detail,
    detailLevels: params.detailLevels,
    detailStrength: params.detailStrength,
    // [TEXTURE SPLATTING]
    splat: params.splat,
    texScale: params.texScale,
    triplanar: params.triplanar,
    heightBlend: params.heightBlend,
    // [SHADOWS]
    shadows: params.shadows,
    sunElevation: params.sunElevation,
    sunAzimuth: params.sunAzimuth,
    // [DAY/NIGHT] (undefined without the clock: the sliders are used)
    sunDir: sky?.sunDir,
    moonDir: sky?.moonDir,
    moonIllumination: sky?.moonIllumination,
    starMatrix: sky?.starMatrix,
    shadowSoftness: params.shadowSoftness,
    // [WATER]
    water: params.water,
    seaLevel: params.seaLevel,
    time: now / 1000,
    // [ATMOSPHERE]
    atmosphere: params.atmosphere,
    visibility: params.visibility,
    // [CLOUDS]
    clouds: params.clouds,
    cloudCoverage: params.cloudCoverage,
    cloudBase: params.cloudBase,
    cloudThickness: params.cloudThickness,
    cloudSize: params.cloudSize,
    cloudDensity: params.cloudDensity,
    cloudWind: params.cloudWind,
    cloudResolution: params.cloudResolution,
    weather: weather.frame(params), // [WEATHER]
    // [MATERIALS+LIGHT]
    materialRules: params.materialRules,
    ao: params.ao,
    filmic: params.filmic,
    // [VEGETATION]
    vegetation: params.vegetation,
    trees: params.trees,
    grass: params.grass,
    forestCover: params.forestCover,
    treeLine: params.treeLine,
    treeDistance: params.treeDistance,
    // [PLAYER] The character, drawn inside the scene (same light and fog).
    drawExtras: cachedHeightfield ? (state, vegetation) => character.draw(state, vegetation, player, playerGround) : null,
  });
  if (r.aoRebuilt) aoRebuilds++; // [MATERIALS+LIGHT]
  cpuMs = cpuMs * 0.9 + (performance.now() - c0) * 0.1;
  selectMs = selectMs * 0.9 + r.selectMs * 0.1;
  if (r.shadowRebuilt) shadowRebuilds++; // [SHADOWS]
  if (r.skyRebuilt) skyRebuilds++;       // [ATMOSPHERE]

  const gpu = renderer.timerExt
    ? (renderer.gpuMs === null ? '…' : renderer.gpuMs.toFixed(2) + ' ms')
    : 'n/a in this browser';
  statsEl.textContent =
    `fps        ${fps.toFixed(0)}\n` +
    // [CAMERA STATS] where you are, to share a view: paste this line into the
    // console as terrain.view([...]) to come back to it.
    `camera     [${camera.position.map((v) => v.toFixed(1)).join(', ')}, ${camera.yaw.toFixed(3)}, ${camera.pitch.toFixed(3)}]\n` +
    `above gnd  ${heightAboveGround(camera.position).toFixed(1)} m\n` +
    (playMode // [PLAYER]
      ? `mode       play (P: fly)  ${player.gait}, ${(player.speed * 3.6).toFixed(1)} km/h${player.wading > 0 ? `, ${(100 * player.wading).toFixed(0)}% in water` : ''}\n` +
        `player     [${player.position.map((v) => v.toFixed(1)).join(', ')}]${character.model ? ' (model)' : ' (mannequin)'}\n`
      : `mode       fly (P: play)\n` +
        `speed      ${(fly.speed * fly.keyFactor() * 3.6).toFixed(0)} km/h (slider/wheel, Shift, Ctrl)\n`) + // [SLOW KEY] keys [CAMERA SPEED] no multiplier // [SLOW KEY] keys [CAMERA SPEED] no multiplier
    `gpu frame  ${gpu}\n` +
    `cpu frame  ${cpuMs.toFixed(2)} ms\n` +
    // [CHUNKS] + [FRUSTUM CULLING] stats
    // [CDLOD] In CDLOD mode these are quadtree nodes (or node quarters).
    `${params.lodMode === 'cdlod' ? 'nodes     ' : 'chunks    '} ${r.visibleChunks}` +
      (params.lodMode === 'cdlod' ? ' drawn\n' : ` / ${r.totalChunks} drawn\n`) +
    `draw calls ${r.drawCalls}\n` +
    `tris drawn ${r.trianglesDrawn.toLocaleString()} (${(100 * r.trianglesDrawn / totalTriangles).toFixed(1)}%)\n` +
    // [CDLOD] culling and LOD selection are one tree walk now: one timer
    // (was "cull time" + "lod time").
    `select     ${selectMs.toFixed(2)} ms\n` +
    // [GEOMIPMAPPING] stats: visible chunks/nodes per level, level 0 first
    `levels     ${r.levelCounts.join(' ')}\n` +
    // [SHADOWS] rebuilt only when sun, height or terrain change: watch this
    // number stay still while you fly, and climb while you drag the sun.
    (params.shadows ? `shadow map ${r.shadowSize}², rebuilt ${shadowRebuilds}×\n` : '') +
    (params.atmosphere ? `sky texture 128×64, rebuilt ${skyRebuilds}×\n` : '') + // [ATMOSPHERE]
    (params.ao ? `ao map     ${r.aoSize}², rebuilt ${aoRebuilds}×\n` : '') + // [MATERIALS+LIGHT]
    (r.treeShadows ? `tree shadow 2048² map, drawn every frame\n` : '') + // [TREE SHADOWS]
    (r.vegetation ? `vegetation ${r.vegetation.treeInstances.toLocaleString()} tree + ${(r.vegetation.cardInstances || 0).toLocaleString()} leaf-card + ${r.vegetation.grassInstances.toLocaleString()} grass instances (${(r.vegetation.treeInstances ? 2 : 0) + (r.vegetation.grassInstances ? 1 : 0)} draws)\n` : '') + // [VEGETATION] [LEAF CARDS] leaf-card
    (r.cloudImage ? `clouds     ${r.cloudImage[0]}×${r.cloudImage[1]} image\n` : '') + // [CLOUDS]
    (params.clock ? `light      ${r.lightIsMoon ? 'moon' : 'sun'}\n` : '') + // [DAY/NIGHT]
    (r.particles ? `${params.snowing ? 'snowflakes' : 'raindrops '} ${r.particles.toLocaleString()} (1 draw call)\n` : '') + // [WEATHER]
    `ground     ${(100 * weather.wetness).toFixed(0)}% wet, ${(100 * weather.snowCover).toFixed(0)}% snow\n` +
    genStats;
  requestAnimationFrame(frame);
}

regenerate();
requestAnimationFrame(frame);

// [CAMERA STATS] The camera view as text, into a box (selected) and the clipboard.
$('copyView').addEventListener('click', () => {
  const v = [...camera.position.map((x) => +x.toFixed(1)), +camera.yaw.toFixed(3), +camera.pitch.toFixed(3)];
  const text = `terrain.view(${JSON.stringify(v)})`;
  const box = $('viewText');
  box.style.display = 'block';
  box.value = text;
  box.select();
  navigator.clipboard?.writeText(text).then(() => { $('copyView').textContent = 'Copied: camera view'; }, () => {});
});

// Handy for experiments in the browser console, e.g.
//   terrain.camera.position = [0, 150, 0]
window.terrain = { get camera() { return camera; }, fly, renderer, params, heightAboveGround, weather, // [WEATHER] weather [PLAYER] camera = the one in charge
  player, follow, character, ground, setPlayMode, // [PLAYER]
  loadCharacter, // [PLAYER] terrain.loadCharacter('assets/hero.glb')
  // [CAMERA STATS] terrain.view([x, y, z, yaw, pitch]): jump to a view from the stats
  view([x, y, z, yaw, pitch]) { setPlayMode(false); fly.position = [x, y, z]; fly.yaw = yaw; fly.pitch = pitch; }, // [PLAYER] fly
};

// [PLAYER] The character model: assets/character.glb if it exists, or a .glb
// dropped onto the page. Without one, the mannequin.
async function loadCharacter(source, name = String(source)) {
  try {
    const info = await character.loadGLB(source);
    statusEl.textContent = `Character: ${name}, ${info.triangles.toLocaleString()} triangles` +
      (info.skinned ? `, rigged (rest pose; ${info.animations.length} animations not played yet)` : '');
    console.log('[PLAYER] loaded', name, info);
  } catch (err) {
    console.warn('[PLAYER] could not load character', name, err);
    statusEl.textContent = `Character ${name}: ${err.message}`;
  }
}
fetch('assets/character.glb', { method: 'HEAD' })
  .then((r) => { if (r.ok) loadCharacter('assets/character.glb'); })
  .catch(() => {});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  const file = [...(e.dataTransfer?.files || [])].find((f) => /\.glb$/i.test(f.name));
  if (file) loadCharacter(await file.arrayBuffer(), file.name);
});
