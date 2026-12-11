// Everything that talks to WebGL lives here.
//
// The life of a triangle in WebGL:
//   1. Put vertex data in a GPU buffer               (gl.bufferData)
//   2. Describe its layout to the vertex shader      (gl.vertexAttribPointer)
//   3. Put the triangle indices in another buffer    (ELEMENT_ARRAY_BUFFER)
//   4. Each frame: pick a shader, set uniforms, and  (gl.drawElements)
//      the GPU runs the vertex shader once per vertex and the fragment
//      shader once per pixel each triangle covers.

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

  // --- Simple lighting: Lambert diffuse + sky ambient ---
  float diffuse = max(dot(n, uSunDir), 0.0);
  vec3 lit = albedo * (vec3(1.0, 0.95, 0.85) * diffuse + vec3(0.25, 0.30, 0.40));

  // --- Distance fog ---
  float dist = length(vWorldPos - uCameraPos);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
  outColor = vec4(mix(lit, uFogColor, fog), 1.0);
}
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
                        'uFogColor', 'uFogDensity', 'uWireframe']) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    // A Vertex Array Object remembers our buffer + attribute setup,
    // so drawing later is just "bind VAO, draw".
    this.vao = gl.createVertexArray();
    this.vertexBuffer = gl.createBuffer();
    this.triangleIndexBuffer = gl.createBuffer();
    this.lineIndexBuffer = gl.createBuffer();

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    const stride = 6 * 4; // 6 floats per vertex, 4 bytes each
    // attribute 0 = position: 3 floats starting at byte 0
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    // attribute 1 = normal: 3 floats starting at byte 12
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.bindVertexArray(null);

    this.triangleIndexCount = 0;
    this.lineIndexCount = 0;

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

  // Upload a mesh from mesh.js to the GPU. Called whenever the terrain changes.
  // Throws if the GPU ran out of memory.
  uploadMesh(mesh) {
    const gl = this.gl;
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertexData, gl.STATIC_DRAW);

    // The ELEMENT_ARRAY_BUFFER binding is part of the VAO's state. We swap
    // between the triangle and line index buffers while drawing (see render),
    // so here we upload through the plain binding point with no VAO bound.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.triangleIndices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);

    this.triangleIndexCount = mesh.triangleIndices.length;
    this.lineIndexCount = 0; // stale: the caller re-uploads lines if needed
    this.checkOutOfMemory();
  }

  uploadLines(lineIndices) {
    const gl = this.gl;
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.lineIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lineIndices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    this.lineIndexCount = lineIndices.length;
    this.checkOutOfMemory();
  }

  // WebGL doesn't throw on errors: you have to ask. bufferData reports
  // OUT_OF_MEMORY when the GPU can't fit a buffer.
  checkOutOfMemory() {
    const gl = this.gl;
    let err, oom = false;
    while ((err = gl.getError()) !== gl.NO_ERROR) if (err === gl.OUT_OF_MEMORY) oom = true;
    if (oom || gl.isContextLost()) {
      this.triangleIndexCount = 0;
      this.lineIndexCount = 0;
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

  render({ viewProj, cameraPos, heightScale, drawMode }) {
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

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uniforms.uViewProj, false, viewProj);
    gl.uniform3fv(this.uniforms.uCameraPos, cameraPos);
    gl.uniform1f(this.uniforms.uHeightScale, heightScale);
    gl.uniform3fv(this.uniforms.uSunDir, normalize([0.5, 0.6, 0.3]));
    gl.uniform3fv(this.uniforms.uFogColor, fog);
    gl.uniform1f(this.uniforms.uFogDensity, 0.0006);

    gl.bindVertexArray(this.vao);

    if (drawMode === 'solid' || drawMode === 'both') {
      // Push filled triangles slightly back in depth so the wireframe
      // drawn on top of them isn't hidden ("z-fighting").
      if (drawMode === 'both') {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1, 1);
      }
      gl.uniform1i(this.uniforms.uWireframe, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleIndexBuffer);

      // ======================================================
      //  THIS is the line that draws the terrain's triangles.
      // ======================================================
      gl.drawElements(gl.TRIANGLES, this.triangleIndexCount, gl.UNSIGNED_INT, 0);

      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    if (drawMode === 'wire' || drawMode === 'both') {
      gl.uniform1i(this.uniforms.uWireframe, 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.lineIndexBuffer);
      gl.drawElements(gl.LINES, this.lineIndexCount, gl.UNSIGNED_INT, 0);
    }

    gl.bindVertexArray(null);

    if (query) {
      gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this.pendingQueries.push(query);
    }
    this.collectTimerResults();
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

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}
