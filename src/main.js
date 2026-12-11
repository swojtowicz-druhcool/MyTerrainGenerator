// Wires everything together: UI -> heightfield -> mesh -> GPU -> screen.

import { generateHeightfield } from './heightfield.js';
import { buildTerrainMesh, buildLineIndices } from './mesh.js';
import { TerrainRenderer } from './renderer.js';
import { FlyCamera } from './camera.js';

const WORLD_SIZE = 1024; // the terrain is always 1024 x 1024 world units wide

// Above this grid size a rebuild takes seconds, so sliders only rebuild when
// you let go of them instead of on every tick of the drag.
const LIVE_UPDATE_MAX_SIZE = 1025;

const canvas = document.getElementById('gl');
const statsEl = document.getElementById('stats');
const statusEl = document.getElementById('status');

const renderer = new TerrainRenderer(canvas);
const camera = new FlyCamera(canvas);

// ---- UI ----
const $ = (id) => document.getElementById(id);
const params = {};
let genStats = '';
let builtSize = 0;       // grid size of the mesh currently on the GPU
let linesBuiltFor = 0;   // grid size the wireframe index buffer was built for
let busy = false, pending = false;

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
    const heightfield = generateHeightfield(params);
    const t1 = performance.now();
    const mesh = buildTerrainMesh(heightfield, WORLD_SIZE, params.heightScale);
    const t2 = performance.now();
    renderer.uploadMesh(mesh);
    gpuFinish();
    const t3 = performance.now();

    builtSize = params.size;
    linesBuiltFor = 0;
    const gpuBytes = mesh.vertexData.byteLength + mesh.triangleIndices.byteLength;
    genStats =
      `vertices   ${mesh.vertexCount.toLocaleString()}\n` +
      `triangles  ${mesh.triangleCount.toLocaleString()}\n` +
      `gpu memory ${mb(gpuBytes)}\n` +
      `noise      ${(t1 - t0).toFixed(0)} ms\n` +
      `mesh       ${(t2 - t1).toFixed(0)} ms\n` +
      `upload     ${(t3 - t2).toFixed(0)} ms`;
    statusEl.textContent = '';
    // `mesh` and `heightfield` go out of scope here, so the browser can free
    // the CPU copies: the GPU has its own copy now.
    ensureLines();
  } catch (e) {
    genStats = '';
    statusEl.textContent = e.message + ' Try a smaller size.';
    console.error(e);
  }

  busy = false;
  if (pending) { pending = false; regenerate(); }
}

// Build the wireframe index buffer only when a wireframe mode is selected.
function ensureLines() {
  if (params.drawMode === 'solid' || linesBuiltFor === builtSize || !builtSize) return;
  try {
    const lines = buildLineIndices(builtSize);
    renderer.uploadLines(lines);
    linesBuiltFor = builtSize;
  } catch (e) {
    statusEl.textContent = 'Wireframe: ' + e.message;
    $('drawMode').value = params.drawMode = 'solid';
  }
}

// Make the upload time honest: bufferData returns before the GPU has
// actually finished copying. gl.finish() waits for it.
function gpuFinish() { renderer.gl.finish(); }

for (const input of document.querySelectorAll('#panel input, #panel select')) {
  if (input.id === 'drawMode') {
    // No need to rebuild the terrain for this, maybe just the line buffer.
    input.addEventListener('input', async () => {
      readParams();
      if (params.drawMode !== 'solid' && linesBuiltFor !== builtSize) {
        statusEl.textContent = 'Building wireframe…';
        await nextFrame();
        statusEl.textContent = '';
        ensureLines();
      }
    });
    continue;
  }
  // 'input' fires continuously while dragging; 'change' fires on release.
  input.addEventListener('input', () => {
    if (parseInt($('size').value, 10) <= LIVE_UPDATE_MAX_SIZE) regenerate();
    else readParams(); // just update the number labels
  });
  input.addEventListener('change', () => {
    if (input.id === 'size' || parseInt($('size').value, 10) > LIVE_UPDATE_MAX_SIZE) regenerate();
  });
}
$('randomSeed').addEventListener('click', () => {
  $('seed').value = Math.floor(Math.random() * 100000);
  regenerate();
});

// ---- Main loop ----
let last = performance.now();
let frames = 0, fpsTime = 0, fps = 0, cpuMs = 0;

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;

  frames++; fpsTime += dt;
  if (fpsTime >= 0.5) { fps = frames / fpsTime; frames = 0; fpsTime = 0; }

  const c0 = performance.now();
  camera.update(dt);
  const aspect = renderer.resize();
  renderer.render({
    viewProj: camera.viewProjection(aspect),
    cameraPos: camera.position,
    heightScale: params.heightScale,
    drawMode: params.drawMode,
  });
  cpuMs = cpuMs * 0.9 + (performance.now() - c0) * 0.1;

  const gpu = renderer.timerExt
    ? (renderer.gpuMs === null ? '…' : renderer.gpuMs.toFixed(2) + ' ms')
    : 'n/a in this browser';
  statsEl.textContent =
    `fps        ${fps.toFixed(0)}\n` +
    `gpu frame  ${gpu}\n` +
    `cpu frame  ${cpuMs.toFixed(2)} ms\n` +
    genStats;
  requestAnimationFrame(frame);
}

regenerate();
requestAnimationFrame(frame);
