// Wires everything together: UI -> heightfield -> mesh -> GPU -> screen.

import { generateHeightfield } from './heightfield.js';
import { buildTerrainMesh } from './mesh.js';
import { TerrainRenderer } from './renderer.js';
import { FlyCamera } from './camera.js';

const WORLD_SIZE = 1024; // the terrain is always 1024 x 1024 world units wide

const canvas = document.getElementById('gl');
const statsEl = document.getElementById('stats');

const renderer = new TerrainRenderer(canvas);
const camera = new FlyCamera(canvas);

// ---- UI ----
const $ = (id) => document.getElementById(id);
const params = {};
let genStats = '';

function readParams() {
  params.size = parseInt($('size').value, 10);
  params.seed = parseInt($('seed').value, 10) || 0;
  params.frequency = parseFloat($('frequency').value);
  params.octaves = parseInt($('octaves').value, 10);
  params.persistence = parseFloat($('persistence').value);
  params.lacunarity = parseFloat($('lacunarity').value);
  params.exponent = parseFloat($('exponent').value);
  params.heightScale = parseFloat($('heightScale').value);
  params.drawMode = $('drawMode').value;

  // Show slider values next to the sliders.
  for (const input of document.querySelectorAll('#panel input[type=range]')) {
    input.nextElementSibling.textContent = input.value;
  }
}

function regenerate() {
  readParams();

  const t0 = performance.now();
  const heightfield = generateHeightfield(params);
  const t1 = performance.now();
  const mesh = buildTerrainMesh(heightfield, WORLD_SIZE, params.heightScale);
  const t2 = performance.now();
  renderer.uploadMesh(mesh);
  const t3 = performance.now();

  genStats =
    `vertices   ${mesh.vertexCount.toLocaleString()}\n` +
    `triangles  ${mesh.triangleCount.toLocaleString()}\n` +
    `noise      ${(t1 - t0).toFixed(1)} ms\n` +
    `mesh       ${(t2 - t1).toFixed(1)} ms\n` +
    `upload     ${(t3 - t2).toFixed(1)} ms`;
}

for (const input of document.querySelectorAll('#panel input, #panel select')) {
  if (input.id === 'drawMode') {
    input.addEventListener('input', readParams); // no need to rebuild for this
  } else {
    input.addEventListener('input', regenerate);
  }
}
$('randomSeed').addEventListener('click', () => {
  $('seed').value = Math.floor(Math.random() * 100000);
  regenerate();
});

// ---- Main loop ----
let last = performance.now();
let frames = 0, fpsTime = 0, fps = 0;

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;

  frames++; fpsTime += dt;
  if (fpsTime >= 0.5) { fps = frames / fpsTime; frames = 0; fpsTime = 0; }

  camera.update(dt);
  const aspect = renderer.resize();
  renderer.render({
    viewProj: camera.viewProjection(aspect),
    cameraPos: camera.position,
    heightScale: params.heightScale,
    drawMode: params.drawMode,
  });

  statsEl.textContent = `fps        ${fps.toFixed(0)}\n` + genStats;
  requestAnimationFrame(frame);
}

regenerate();
requestAnimationFrame(frame);
