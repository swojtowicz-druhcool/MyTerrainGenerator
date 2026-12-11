// Everything that talks to WebGL lives here.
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
// The life of a triangle in WebGL:
//   1. Put vertex data in a GPU buffer               (gl.bufferData)
//   2. Describe its layout to the vertex shader      (gl.vertexAttribPointer)
//   3. Put the triangle indices in another buffer    (ELEMENT_ARRAY_BUFFER)
//   4. Each frame: pick a shader, set uniforms, and  (gl.drawElements)
//      the GPU runs the vertex shader once per vertex and the fragment
//      shader once per pixel each triangle covers.

import { extractFrustumPlanes, boxInFrustum } from './frustum.js'; // [FRUSTUM CULLING]
import { invert, transformPoint } from './math.js';
import { selectLevels } from './lod.js'; // [GEOMIPMAPPING]

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;

uniform mat4 uViewProj;   // world space -> clip space

out vec3 vWorldPos;
out vec3 vNormal;

void main() {
  vWorldPos = aPosition;
  vNormal = aNormal;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;

uniform vec3 uCameraPos;
uniform float uHeightScale;
uniform vec3 uSunDir;      // direction TO the sun, normalised
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform bool uWireframe;
uniform vec3 uChunkTint;   // [CHUNKS] debug: a colour per chunk (0,0,0 = off)

out vec4 outColor;

void main() {
  if (uWireframe) {
    outColor = vec4(0.05, 0.05, 0.05, 1.0);
    return;
  }

  // Interpolation between vertices makes normals slightly shorter: re-normalise.
  vec3 n = normalize(vNormal);

  // --- Colour by height and slope ---
  float h = vWorldPos.y / max(uHeightScale, 0.0001);  // 0..1
  float slope = 1.0 - n.y;                            // 0 = flat, 1 = vertical

  vec3 sand  = vec3(0.76, 0.70, 0.50);
  vec3 grass = vec3(0.25, 0.45, 0.18);
  vec3 rock  = vec3(0.42, 0.38, 0.34);
  vec3 snow  = vec3(0.95, 0.96, 0.98);

  vec3 albedo = mix(sand, grass, smoothstep(0.02, 0.08, h));
  albedo = mix(albedo, rock, smoothstep(0.35, 0.55, h));
  albedo = mix(albedo, snow, smoothstep(0.70, 0.80, h));
  albedo = mix(albedo, rock, smoothstep(0.25, 0.45, slope)); // steep = rock

  // [CHUNKS] Debug tint so you can see where one chunk ends and the next starts.
  // [GEOMIPMAPPING] Stronger tint, and no fog with a debug tint, so the
  // colours stay readable when you fly far out to inspect the LOD rings.
  if (uChunkTint != vec3(0.0)) albedo = mix(albedo, uChunkTint, 0.6);

  // --- Simple lighting: Lambert diffuse + sky ambient ---
  float diffuse = max(dot(n, uSunDir), 0.0);
  vec3 lit = albedo * (vec3(1.0, 0.95, 0.85) * diffuse + vec3(0.25, 0.30, 0.40));

  // --- Distance fog ---
  float dist = length(vWorldPos - uCameraPos);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  if (uChunkTint != vec3(0.0)) fog = 0.0; // [GEOMIPMAPPING] debug views: no fog
  outColor = vec4(mix(lit, uFogColor, fog), 1.0);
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
                        'uFogColor', 'uFogDensity', 'uWireframe', 'uChunkTint']) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    // [CHUNKS] BEFORE: one VAO + one vertex buffer created here for the whole
    // terrain. NOW: each chunk gets its own (see uploadTerrain). Only the
    // shared index buffers are created once, here.
    this.chunks = [];
    this.triangleIndexBuffer = gl.createBuffer();
    this.lineIndexBuffer = gl.createBuffer();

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
  uploadTerrain(terrain) {
    const gl = this.gl;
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

    // [CHUNKS] One vertex buffer + one VAO per chunk. This is the same setup
    // the brute-force version did once, now done once per chunk.
    const stride = 6 * 4; // 6 floats per vertex, 4 bytes each
    for (const chunk of terrain.chunks) {
      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, chunk.vertexData, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); // position: 3 floats at byte 0
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(1); // normal: 3 floats at byte 12
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
      gl.bindVertexArray(null);

      // Keep only what rendering needs: GPU handles + bounding box. The CPU
      // copy of the vertices (chunk.vertexData) can now be garbage collected.
      this.chunks.push({
        vao, vbo, min: chunk.min, max: chunk.max,
        tint: debugTint(chunk.cx, chunk.cz),
        errors: chunk.errors,      // [GEOMIPMAPPING] metres of error per level
        level: 0, stitchMask: 0,   // [GEOMIPMAPPING] chosen every frame
      });
    }
    this.checkOutOfMemory();
  }

  deleteChunks() {
    const gl = this.gl;
    for (const c of this.chunks) { gl.deleteVertexArray(c.vao); gl.deleteBuffer(c.vbo); }
    this.chunks = [];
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
  // [GEOMIPMAPPING] new options:
  //   lod:             false = everything at level 0 (like before)
  //   lodCameraPos:    where distances are measured from (frozen camera when
  //                    "freeze" is on, so you can fly out and look at the rings)
  //   pixelsPerRadian: converts "metres of error at distance d" into pixels
  //   maxPixelError:   how much error (in pixels) is acceptable
  //   stitch:          false = don't fix cracks (to see them)
  //   tintMode:        'none' | 'chunks' | 'lod'
  render({ viewProj, cullViewProj, cameraPos, heightScale, worldSize, drawMode,
           culling, tintMode, showBoxes, showFrustum,
           lod, lodCameraPos, pixelsPerRadian, maxPixelError, stitch }) {
    const gl = this.gl;
    const fog = [0.62, 0.74, 0.86];

    gl.clearColor(fog[0], fog[1], fog[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Start timing the GPU work (results arrive a few frames later).
    let query = null;
    if (this.timerExt && this.pendingQueries.length < 4) {
      query = gl.createQuery();
      gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, query);
    }

    // =========================================================================
    // [FRUSTUM CULLING] Decide which chunks are visible, BEFORE drawing.
    // 6 planes from the matrix, then one box-vs-planes test per chunk.
    // =========================================================================
    const cullStart = performance.now();
    const planes = extractFrustumPlanes(cullViewProj);
    const visible = [];
    for (const chunk of this.chunks) {
      chunk.visible = !culling || boxInFrustum(planes, chunk.min, chunk.max);
      if (chunk.visible) visible.push(chunk);
    }
    const cullMs = performance.now() - cullStart;

    // =========================================================================
    // [GEOMIPMAPPING] Choose a level + stitching variant for every chunk.
    // (All chunks, not only visible ones: a culled chunk's level still
    // decides how its visible neighbour stitches its edge.)
    // =========================================================================
    const lodStart = performance.now();
    if (lod) {
      selectLevels(this.chunks, this.chunksPerSide, lodCameraPos, pixelsPerRadian, maxPixelError, stitch);
    } else {
      for (const chunk of this.chunks) { chunk.level = 0; chunk.stitchMask = 0; }
    }
    const lodMs = performance.now() - lodStart;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uniforms.uViewProj, false, viewProj);
    gl.uniform3fv(this.uniforms.uCameraPos, cameraPos);
    gl.uniform1f(this.uniforms.uHeightScale, heightScale);
    gl.uniform3fv(this.uniforms.uSunDir, normalize([0.5, 0.6, 0.3]));
    gl.uniform3fv(this.uniforms.uFogColor, fog);
    // [WORLD SIZE] Was a fixed 0.0006 (tuned for 1024 m). Scaling it with the
    // world keeps the far edge hazy at any size. Haze with distance is also
    // what makes big landscapes READ as big ("aerial perspective").
    gl.uniform1f(this.uniforms.uFogDensity, 1.0 / worldSize);

    let drawCalls = 0;

    // [GEOMIPMAPPING] Stats: triangles and chunks per level actually drawn.
    let trianglesDrawn = 0;
    const levelCounts = new Array(this.lod ? this.lod.levelCount : 0).fill(0);
    for (const chunk of visible) {
      trianglesDrawn += this.lod.variants[chunk.level][chunk.stitchMask].triCount / 3;
      levelCounts[chunk.level]++;
    }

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
      // =======================================================================
      for (const chunk of visible) {
        const tint = tintMode === 'chunks' ? chunk.tint
                   : tintMode === 'lod' ? LOD_COLORS[chunk.level % LOD_COLORS.length] // [GEOMIPMAPPING]
                   : NO_TINT;
        gl.uniform3fv(this.uniforms.uChunkTint, tint);
        gl.bindVertexArray(chunk.vao);                                   // this chunk's vertices
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleIndexBuffer); // shared indices

        // [GEOMIPMAPPING] Which slice of the shared index buffer to draw.
        const variant = this.lod.variants[chunk.level][chunk.stitchMask];

        // ======================================================
        //  THIS is the line that draws the terrain's triangles,
        //  once per chunk. Uint16 indices (UNSIGNED_SHORT).
        //  [GEOMIPMAPPING] BEFORE: (..., allIndices, ..., 0)
        //                  NOW:    (..., variant count, ..., variant byte offset)
        // ======================================================
        gl.drawElements(gl.TRIANGLES, variant.triCount, gl.UNSIGNED_SHORT, variant.triOffset * 2);
        drawCalls++;
      }

      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    if (drawMode === 'wire' || drawMode === 'both') {
      gl.uniform1i(this.uniforms.uWireframe, 1);
      // [CHUNKS] Same loop for the wireframe, with the shared line indices.
      for (const chunk of visible) {
        gl.bindVertexArray(chunk.vao);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.lineIndexBuffer);
        // [GEOMIPMAPPING] Same idea: this chunk's variant of the line indices.
        const variant = this.lod.variants[chunk.level][chunk.stitchMask];
        gl.drawElements(gl.LINES, variant.lineCount, gl.UNSIGNED_SHORT, variant.lineOffset * 2);
        drawCalls++;
      }
    }

    gl.bindVertexArray(null);

    // [FRUSTUM CULLING] Debug overlay: chunk boxes and the culling frustum.
    if (showBoxes || showFrustum) {
      this.drawDebugLines(viewProj, showBoxes, showFrustum ? cullViewProj : null);
    }

    if (query) {
      gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this.pendingQueries.push(query);
    }
    this.collectTimerResults();

    return {
      totalChunks: this.chunks.length,
      visibleChunks: visible.length,
      drawCalls,
      trianglesDrawn,  // [GEOMIPMAPPING] now depends on each chunk's level
      levelCounts,     // [GEOMIPMAPPING] how many visible chunks at each level
      cullMs,
      lodMs,           // [GEOMIPMAPPING]
    };
  }

  // [FRUSTUM CULLING] Draw every chunk's bounding box (green = drawn,
  // red = culled) and the outline of the culling frustum (yellow).
  drawDebugLines(viewProj, showBoxes, frustumViewProj) {
    const gl = this.gl;
    const verts = [];
    const line = (p, q, color) => verts.push(...p, ...color, ...q, ...color);

    if (showBoxes) {
      for (const c of this.chunks) {
        const color = c.visible ? [0.1, 0.9, 0.2] : [0.95, 0.15, 0.1];
        const corners = boxCorners(c.min, c.max);
        for (const [i, j] of BOX_EDGES) line(corners[i], corners[j], color);
      }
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

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}
