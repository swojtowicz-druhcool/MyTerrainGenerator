// =============================================================================
// [PLAYER] This whole file is new.
// -----------------------------------------------------------------------------
// Draws the player character.
//
// Two kinds of body:
//
//   1. THE MANNEQUIN (default): a figure made of boxes and a sphere, one
//      draw per body part, each with its own matrix. The matrices come from
//      a tiny hand-written skeleton (hip -> knee -> ankle, shoulder ->
//      elbow), and a procedural walk/run cycle swings the joints: legs
//      opposite each other, arms opposite the legs, a bob at each step, a
//      lean when running. No animation files, so it works right away.
//
//   2. A GLB MODEL (glTF binary), e.g. the character you're generating.
//      Put it at assets/character.glb, or drop a .glb file onto the page.
//      It's drawn STATIC for now (its rest pose): scaled to 1.8 m, feet on
//      the ground, turned to face where you walk, with a small bob. Playing
//      its skeleton's animations (skinning) is the next step.
//
// Lighting is the trees' recipe (vegetation.js): sun (or moon) x the
// terrain's shadow map x cloud shadow x tree shadows, plus sky ambient, then
// aerial perspective / fog. So the character sits in the same light as the
// world around it.
//
// And a BLOB SHADOW under the feet: a soft dark disc on the ground. It isn't
// a real shadow (the terrain's shadow map is far too coarse to show a
// person), but without it a character looks like it floats.
// =============================================================================

import { ATMOSPHERE_GLSL } from './atmosphere.js';
import { CLOUD_GLSL, CLOUD_UNIFORMS } from './clouds.js';
import { TREE_SHADOW_GLSL } from './vegetation.js';
import { multiply } from './math.js';

const VS = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUV;
uniform mat4 uViewProj;
uniform mat4 uModel;
out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUV;
void main() {
  vec4 w = uModel * vec4(aPos, 1.0);
  vWorldPos = w.xyz;
  // (The models' scales are uniform or nearly so: the model matrix is fine
  // for normals, renormalised in the fragment shader.)
  vNormal = mat3(uModel) * aNormal;
  vUV = aUV;
  gl_Position = uViewProj * w;
}`;

const FS = `#version 300 es
precision highp float;
uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform float uHalfWorld;
uniform float uCellSize;
uniform bool uShadows;
uniform sampler2D uShadowMap;
uniform float uShadowScale;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uDaylight;
uniform bool uFilmic;
uniform vec4 uColor;
uniform bool uUseTexture;
uniform sampler2D uTexture;
uniform int uMode;          // 0 = lit body, 1 = blob shadow
${ATMOSPHERE_GLSL}
${CLOUD_GLSL}
${TREE_SHADOW_GLSL}
in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUV;
out vec4 outColor;

vec3 filmic(vec3 c) {
  vec3 over = max(c - 0.7, 0.0);
  return min(c, 0.7) + 0.3 * (1.0 - exp(-over / 0.3));
}

void main() {
  if (uMode == 1) {
    // Blob shadow: the disc's UV is -1..1 across it.
    float r2 = dot(vUV, vUV);
    float a = uColor.a * pow(max(1.0 - r2, 0.0), 1.5);
    outColor = vec4(0.0, 0.0, 0.0, a);  // premultiplied: black * a
    return;
  }
  vec4 base = uColor;
  if (uUseTexture) base *= texture(uTexture, vUV);
  if (base.a < 0.5) discard;  // alpha-masked hair, cloth edges...
  vec3 albedo = base.rgb;

  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 toEye = normalize(uCameraPos - vWorldPos);
  vec2 texel = (vWorldPos.xz + uHalfWorld) / uCellSize;
  float sunVisible = 1.0;
  if (uShadows) sunVisible = texture(uShadowMap, (texel * uShadowScale + 0.5) / vec2(textureSize(uShadowMap, 0))).r;
  sunVisible *= cloudShadow(vWorldPos, uSunDir);
  sunVisible *= treeShadow(vWorldPos, 0.6);
  float diffuse = max(dot(n, uSunDir), 0.0) * sunVisible;
  float ambient = 0.55 + 0.45 * n.y;
  // A rim of light around the silhouette: reads well against dark ground.
  float rim = pow(1.0 - max(dot(n, toEye), 0.0), 3.0) * 0.25;

  vec3 lit;
  if (uAtmosphere) lit = albedo * (uSunColor * diffuse + skyAmbient() * 0.8 * (ambient + rim));
  else lit = albedo * (vec3(1.0, 0.95, 0.85) * diffuse * uDaylight
                       + vec3(0.25, 0.30, 0.40) * mix(0.1, 1.0, uDaylight) * (ambient + rim) + uFlash * 0.5);

  vec3 color;
  if (uAtmosphere) color = aerialPerspective(lit, uCameraPos, vWorldPos);
  else {
    float fog = 1.0 - exp(-pow(length(vWorldPos - uCameraPos) * uFogDensity, 2.0));
    color = mix(lit, uFogColor, fog);
  }
  outColor = vec4(uFilmic ? filmic(color) : color, 1.0);
}`;

const UNIFORMS = ['uViewProj', 'uModel', 'uCameraPos', 'uSunDir', 'uHalfWorld', 'uCellSize',
  'uShadows', 'uShadowMap', 'uShadowScale', 'uFogColor', 'uFogDensity', 'uDaylight', 'uFilmic',
  'uColor', 'uUseTexture', 'uTexture', 'uMode',
  'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky', 'uOvercast', 'uFlash',
  'uTreeShadows', 'uTreeShadowMap', 'uTreeShadowMatrix', 'uTreeShadowDepth', ...CLOUD_UNIFORMS];

const TEXTURE_UNIT = 12; // 0-9 are the terrain's and the trees'

// ---- Small matrix helpers (column-major, like math.js) ----------------------
const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const translate = (x, y, z) => { const m = identity(); m[12] = x; m[13] = y; m[14] = z; return m; };
const scale = (x, y, z) => { const m = identity(); m[0] = x; m[5] = y; m[10] = z; return m; };
function rotX(a) { const m = identity(), c = Math.cos(a), s = Math.sin(a); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; }
function rotY(a) { const m = identity(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; }
function rotZ(a) { const m = identity(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; }
const chain = (...ms) => ms.reduce((a, b) => multiply(a, b));

// ---- Meshes: interleaved position(3) normal(3) uv(2), Uint32 indices --------
function boxMesh() {
  const v = [], idx = [];
  const faces = [ // normal, u axis, v axis
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, w] of faces) {
    const b = v.length / 8;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      v.push(0.5 * (n[0] + u[0] * su + w[0] * sv), 0.5 * (n[1] + u[1] * su + w[1] * sv),
             0.5 * (n[2] + u[2] * su + w[2] * sv), ...n, (su + 1) / 2, (sv + 1) / 2);
    }
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  return { v, idx };
}

function sphereMesh(rings = 10, segments = 14) {
  const v = [], idx = [];
  for (let r = 0; r <= rings; r++) {
    const phi = Math.PI * r / rings;
    for (let s = 0; s <= segments; s++) {
      const th = 2 * Math.PI * s / segments;
      const n = [Math.sin(phi) * Math.cos(th), Math.cos(phi), Math.sin(phi) * Math.sin(th)];
      v.push(0.5 * n[0], 0.5 * n[1], 0.5 * n[2], ...n, s / segments, r / rings);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const a = r * (segments + 1) + s, b = a + segments + 1;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  return { v, idx };
}

// A flat disc in xz, radius 1, UV = position (for the blob shadow).
function discMesh(segments = 24) {
  const v = [0, 0, 0, 0, 1, 0, 0, 0], idx = [];
  for (let s = 0; s <= segments; s++) {
    const a = 2 * Math.PI * s / segments, x = Math.cos(a), z = Math.sin(a);
    v.push(x, 0, z, 0, 1, 0, x, z);
    if (s > 0) idx.push(0, s + 1, s);
  }
  return { v, idx };
}

// Mannequin colours (linear-ish, like the terrain's albedos).
const SKIN = [0.62, 0.45, 0.36, 1], TUNIC = [0.20, 0.30, 0.42, 1], BELT = [0.25, 0.17, 0.10, 1];
const PANTS = [0.30, 0.26, 0.20, 1], BOOTS = [0.16, 0.11, 0.07, 1], HAIR = [0.18, 0.12, 0.08, 1];

export class CharacterRenderer {
  constructor(gl) {
    this.gl = gl;
    this.program = createProgram(gl, VS, FS);
    this.u = {};
    for (const name of UNIFORMS) this.u[name] = gl.getUniformLocation(this.program, name);

    // One buffer for the mannequin: box, sphere, disc, one after another.
    const parts = [boxMesh(), sphereMesh(), discMesh()];
    const verts = [], idx = [];
    this.ranges = [];
    for (const p of parts) {
      const base = verts.length / 8;
      this.ranges.push({ offset: idx.length, count: p.idx.length });
      verts.push(...p.v);
      for (const i of p.idx) idx.push(i + base);
    }
    [this.box, this.sphere, this.disc] = this.ranges;
    this.builtin = this.makeVao(new Float32Array(verts), new Uint32Array(idx));

    this.model = null;      // a loaded GLB: { vao, primitives: [{offset, count, color, texture}] }
    this.yawOffset = Math.PI; // glTF models face +Z; we walk towards -Z at heading 0
    this.phase = 0;         // walk cycle, radians
    this.time = 0;
  }

  makeVao(vertices, indices) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, vb, ib };
  }

  // Advance the animation clock. player: { speed, gait } from player.js.
  animate(dt, player) {
    this.time += dt;
    // One cycle (2 pi) = two steps. Longer strides when running.
    const stride = player.gait === 'sprint' ? 1.5 : player.gait === 'run' ? 1.15 : 0.75;
    if (player.gait === 'swim') this.phase += dt * 4;
    else if (player.speed > 0.05 && player.gait !== 'air') this.phase += dt * player.speed / (2 * stride) * 2 * Math.PI;
    this.phase %= 2 * Math.PI * 1000;
  }

  // The mannequin's parts for this frame: [matrix, range, colour].
  mannequinParts(root, player) {
    const ph = this.phase;
    const run = Math.min(Math.max((player.speed - 1.5) / 5, 0), 1);   // 0 walk .. 1 sprint
    const moving = Math.min(player.speed / 1.2, 1);
    const air = player.gait === 'air', swim = player.gait === 'swim';
    const s = Math.sin(ph), c = Math.cos(ph);

    // Joint angles (radians). Positive X rotation swings a limb forward.
    const swing = (0.45 + 0.35 * run) * moving;
    let thighL = swing * s, thighR = -swing * s;
    let kneeL = -(0.25 + 0.9 * run) * moving * Math.max(0, c) - 0.1 * moving;
    let kneeR = -(0.25 + 0.9 * run) * moving * Math.max(0, -c) - 0.1 * moving;
    let armL = -swing * 0.8 * s, armR = swing * 0.8 * s;
    let elbow = 0.25 + 0.9 * run * moving;
    let lean = 0.06 * moving + 0.18 * run;
    let bob = -(0.02 + 0.05 * run) * moving * Math.abs(c);
    const breathe = 0.008 * Math.sin(this.time * 1.8) * (1 - moving);

    if (air) { thighL = 0.6; thighR = -0.1; kneeL = -1.0; kneeR = -0.5; armL = armR = -0.3; elbow = 0.8; lean = 0.1; bob = 0; }
    let pitch = 0;
    if (swim) {
      pitch = 1.2; lean = 0; bob = 0.02 * Math.sin(this.time * 3);
      thighL = 0.25 * Math.sin(ph * 2); thighR = -thighL; kneeL = kneeR = -0.2;
      armL = 2.2 + 0.8 * s; armR = 2.2 - 0.8 * s; elbow = 0.3;
    }

    const parts = [];
    const box = (m, sx, sy, sz, col) => parts.push([chain(m, scale(sx, sy, sz)), this.box, col]);
    const ball = (m, d, col) => parts.push([chain(m, scale(d, d, d)), this.sphere, col]);

    // Pelvis at 0.95 m, leaning forward (rotate about the hip).
    const pelvis = chain(root, translate(0, 0.95 + bob, 0), rotX(-pitch), rotX(-lean));
    box(chain(pelvis, translate(0, 0.02, 0)), 0.32, 0.16, 0.2, PANTS);
    box(chain(pelvis, translate(0, 0.11, 0)), 0.34, 0.06, 0.22, BELT);
    const chest = chain(pelvis, translate(0, 0.14 + breathe, 0), rotX(-0.03 * run));
    box(chain(chest, translate(0, 0.2, 0)), 0.38, 0.40, 0.22, TUNIC);
    box(chain(chest, translate(0, 0.43, 0)), 0.1, 0.06, 0.1, SKIN);  // neck
    const head = chain(chest, translate(0, 0.56, 0), rotX(lean * 0.6 + (swim ? -0.9 : 0)));
    ball(head, 0.23, SKIN);
    ball(chain(head, translate(0, 0.03, 0.02), scale(1.04, 0.95, 1.04)), 0.235, HAIR); // hair (back of the head)
    box(chain(head, translate(0, -0.005, -0.112)), 0.035, 0.045, 0.03, SKIN);          // nose: shows which way is forward

    // Legs: hip -> knee -> ankle.
    for (const [side, thigh, knee] of [[-1, thighL, kneeL], [1, thighR, kneeR]]) {
      const hip = chain(pelvis, translate(side * 0.1, -0.02, 0), rotX(thigh), rotZ(side * 0.03));
      box(chain(hip, translate(0, -0.22, 0)), 0.15, 0.46, 0.16, PANTS);
      const kneeM = chain(hip, translate(0, -0.44, 0), rotX(knee));
      box(chain(kneeM, translate(0, -0.2, 0)), 0.12, 0.42, 0.13, BOOTS);
      const ankle = chain(kneeM, translate(0, -0.44, 0), rotX(-thigh - knee) /* keep the foot level */);
      box(chain(ankle, translate(0, 0.03, -0.05)), 0.12, 0.08, 0.26, BOOTS);
    }
    // Arms: shoulder -> elbow.
    for (const [side, arm] of [[-1, armL], [1, armR]]) {
      const shoulder = chain(chest, translate(side * 0.24, 0.36, 0), rotX(arm), rotZ(side * 0.08));
      box(chain(shoulder, translate(0, -0.14, 0)), 0.11, 0.3, 0.12, TUNIC);
      const elbowM = chain(shoulder, translate(0, -0.29, 0), rotX(elbow));
      box(chain(elbowM, translate(0, -0.13, 0)), 0.09, 0.26, 0.09, SKIN);
      ball(chain(elbowM, translate(0, -0.29, 0)), 0.1, SKIN); // hand
    }
    return parts;
  }

  // Called from inside renderer.render() (so it lands in the same frame
  // buffer as the terrain, before the clouds): s = the renderer's state for
  // this frame (vegState: light, fog, shadows...), vegetation for tree
  // shadows, player from player.js.
  draw(s, vegetation, player, groundY) {
    const gl = this.gl, u = this.u;
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(u.uViewProj, false, s.viewProj);
    gl.uniform3fv(u.uCameraPos, s.cameraPos);
    gl.uniform3fv(u.uSunDir, s.lightDir);
    gl.uniform1f(u.uHalfWorld, s.halfWorld);
    gl.uniform1f(u.uCellSize, s.cellSize);
    gl.uniform1i(u.uShadows, s.shadows ? 1 : 0);
    gl.uniform1i(u.uShadowMap, s.units.shadowMap);
    gl.uniform1f(u.uShadowScale, s.shadowScale);
    gl.uniform3fv(u.uFogColor, s.fog);
    gl.uniform1f(u.uFogDensity, s.fogDensity);
    gl.uniform1f(u.uDaylight, s.daylight);
    gl.uniform1i(u.uFilmic, s.filmic ? 1 : 0);
    gl.uniform1i(u.uTexture, TEXTURE_UNIT);
    s.setAtmosphere(u);
    s.setClouds(u);
    vegetation.setShadowUniforms(u);

    const p = player.position;
    const root = chain(translate(p[0], p[1], p[2]), rotY(-player.heading));
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.uniform1i(u.uMode, 0);

    if (this.model) {
      const m = this.model;
      gl.bindVertexArray(m.vao.vao);
      const bob = player.onGround ? -0.015 * Math.min(player.speed / 3, 1) * Math.abs(Math.cos(this.phase)) : 0;
      const lean = 0.05 * Math.min(player.speed / 5, 1);
      const model = chain(root, translate(0, bob, 0), rotX(-lean), rotY(this.yawOffset), m.fit);
      gl.uniformMatrix4fv(u.uModel, false, model);
      for (const prim of m.primitives) {
        gl.uniform4fv(u.uColor, prim.color);
        gl.uniform1i(u.uUseTexture, prim.texture ? 1 : 0);
        if (prim.texture) {
          gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT);
          gl.bindTexture(gl.TEXTURE_2D, prim.texture);
          gl.activeTexture(gl.TEXTURE0);
        }
        gl.drawElements(gl.TRIANGLES, prim.count, gl.UNSIGNED_INT, prim.offset * 4);
      }
    } else {
      gl.bindVertexArray(this.builtin.vao);
      gl.uniform1i(u.uUseTexture, 0);
      for (const [m, range, color] of this.mannequinParts(root, player)) {
        gl.uniformMatrix4fv(u.uModel, false, m);
        gl.uniform4fv(u.uColor, color);
        gl.drawElements(gl.TRIANGLES, range.count, gl.UNSIGNED_INT, range.offset * 4);
      }
    }

    // Blob shadow: on the ground under the feet, fainter as you jump.
    gl.bindVertexArray(this.builtin.vao);
    const lift = Math.max(p[1] - groundY, 0);
    if (!player.swimming && lift < 4) {
      const r = 0.45 + lift * 0.1;
      gl.uniform1i(u.uMode, 1);
      gl.uniform4fv(u.uColor, [0, 0, 0, 0.5 * (1 - lift / 4)]);
      gl.uniformMatrix4fv(u.uModel, false, chain(translate(p[0], groundY + 0.04, p[2]), scale(r, 1, r)));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(-2, -4);
      gl.drawElements(gl.TRIANGLES, this.disc.count, gl.UNSIGNED_INT, this.disc.offset * 4);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(null);
  }

  // ---- GLB loading ----------------------------------------------------------
  // A small glTF 2.0 binary reader: meshes (positions, normals, UV 0,
  // indices), the node transforms, base colour factor and texture. Enough
  // to show a character model in its rest pose. No skinning or animation
  // yet: a skinned mesh is drawn in its bind pose.
  async loadGLB(source) {
    const buffer = source instanceof ArrayBuffer ? source : await (await fetch(source)).arrayBuffer();
    const gl = this.gl;
    const dv = new DataView(buffer);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a .glb file');
    let json = null, bin = null;
    for (let off = 12; off < buffer.byteLength;) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, off + 8, len)));
      if (type === 0x004e4942) bin = new Uint8Array(buffer, off + 8, len);
      off += 8 + len;
    }
    if (!json || !bin) throw new Error('GLB without JSON or binary chunk');

    const COUNTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
    const accessor = (i) => {
      const a = json.accessors[i], view = json.bufferViews[a.bufferView];
      const n = COUNTS[a.type], start = (view.byteOffset || 0) + (a.byteOffset || 0);
      const Type = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array,
                     5125: Uint32Array, 5126: Float32Array }[a.componentType];
      const stride = view.byteStride || n * Type.BYTES_PER_ELEMENT;
      const out = new Float32Array(a.count * n);
      const norm = a.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType] || 1 : 1;
      const src = new DataView(bin.buffer, bin.byteOffset + start);
      const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16',
                    5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
      for (let e = 0; e < a.count; e++) {
        for (let k = 0; k < n; k++) {
          out[e * n + k] = src[get](e * stride + k * Type.BYTES_PER_ELEMENT, true) / norm;
        }
      }
      return out;
    };

    // Textures: images are PNG/JPEG bytes in a buffer view.
    const textures = new Map();
    const texture = async (index) => {
      if (textures.has(index)) return textures.get(index);
      const t = json.textures[index], img = json.images[t.source];
      if (img.bufferView === undefined) return null; // external files: not supported
      const view = json.bufferViews[img.bufferView];
      const bytes = bin.slice(view.byteOffset || 0, (view.byteOffset || 0) + view.byteLength);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: img.mimeType }), { imageOrientation: 'none' });
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      textures.set(index, tex);
      return tex;
    };

    // Walk the scene's nodes, baking each node's transform into its mesh.
    const verts = [], idx = [], primitives = [];
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const nodeMatrix = (node) => {
      if (node.matrix) return new Float32Array(node.matrix);
      const [x, y, z, w] = node.rotation || [0, 0, 0, 1];
      const [sx, sy, sz] = node.scale || [1, 1, 1];
      const [tx, ty, tz] = node.translation || [0, 0, 0];
      return new Float32Array([
        (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
        2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
        2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
        tx, ty, tz, 1]);
    };
    // Every node's world matrix first (skins need their joints').
    const worldOf = [];
    const walk = (ni, parent) => {
      worldOf[ni] = multiply(parent, nodeMatrix(json.nodes[ni]));
      for (const child of json.nodes[ni].children || []) walk(child, worldOf[ni]);
    };
    const scene = json.scenes[json.scene || 0];
    for (const ni of scene.nodes) walk(ni, identity());

    const visit = async (ni) => {
      const node = json.nodes[ni];
      const world = worldOf[ni];
      if (node.mesh !== undefined) {
        // Skinned meshes ignore their node's transform (glTF rule): each
        // vertex goes through its joints instead, weighted:
        //   v' = sum of weight_j * jointWorld_j * inverseBind_j * v
        // With the joints at rest this is the rest pose. (Animating means
        // moving the joints and doing this every frame, on the GPU.)
        let jointMats = null;
        if (node.skin !== undefined) {
          const skin = json.skins[node.skin];
          const ibm = skin.inverseBindMatrices !== undefined ? accessor(skin.inverseBindMatrices) : null;
          jointMats = skin.joints.map((j, k) => multiply(worldOf[j], ibm ? ibm.subarray(k * 16, k * 16 + 16) : identity()));
        }
        for (const prim of json.meshes[node.mesh].primitives) {
          if (prim.mode !== undefined && prim.mode !== 4) continue; // triangles only
          const pos = accessor(prim.attributes.POSITION);
          const count = pos.length / 3;
          const nor = prim.attributes.NORMAL !== undefined ? accessor(prim.attributes.NORMAL) : null;
          const uv = prim.attributes.TEXCOORD_0 !== undefined ? accessor(prim.attributes.TEXCOORD_0) : null;
          const skinned = jointMats && prim.attributes.JOINTS_0 !== undefined && prim.attributes.WEIGHTS_0 !== undefined;
          const joints = skinned ? accessor(prim.attributes.JOINTS_0) : null;
          const weights = skinned ? accessor(prim.attributes.WEIGHTS_0) : null;
          const ind = prim.indices !== undefined ? accessor(prim.indices) : Float32Array.from({ length: count }, (_, i) => i);
          const base = verts.length / 8;
          const blended = new Float32Array(16);
          for (let i = 0; i < count; i++) {
            let m = world;
            if (skinned) {
              blended.fill(0);
              for (let k = 0; k < 4; k++) {
                const w = weights[i * 4 + k];
                if (w === 0) continue;
                const jm = jointMats[joints[i * 4 + k]];
                for (let e = 0; e < 16; e++) blended[e] += w * jm[e];
              }
              m = blended;
            }
            const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
            const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
            const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
            const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
            let nx = 0, ny = 1, nz = 0;
            if (nor) {
              const a = nor[i * 3], b = nor[i * 3 + 1], c = nor[i * 3 + 2];
              nx = m[0] * a + m[4] * b + m[8] * c; ny = m[1] * a + m[5] * b + m[9] * c; nz = m[2] * a + m[6] * b + m[10] * c;
              const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
            }
            verts.push(wx, wy, wz, nx, ny, nz, uv ? uv[i * 2] : 0, uv ? uv[i * 2 + 1] : 0);
            min[0] = Math.min(min[0], wx); min[1] = Math.min(min[1], wy); min[2] = Math.min(min[2], wz);
            max[0] = Math.max(max[0], wx); max[1] = Math.max(max[1], wy); max[2] = Math.max(max[2], wz);
          }
          if (!nor) computeNormals(verts, base, count, ind);
          const offset = idx.length;
          for (const i of ind) idx.push(i + base);
          const mat = prim.material !== undefined ? json.materials[prim.material] : {};
          const pbr = mat.pbrMetallicRoughness || {};
          primitives.push({
            offset, count: ind.length,
            color: pbr.baseColorFactor || [1, 1, 1, 1],
            texture: pbr.baseColorTexture ? await texture(pbr.baseColorTexture.index) : null,
          });
        }
      }
      for (const child of node.children || []) await visit(child);
    };
    for (const ni of scene.nodes) await visit(ni);
    if (!primitives.length) throw new Error('no triangle meshes in the file');

    // Fit: 1.8 m tall, feet at y = 0, centred on x/z.
    const k = 1.8 / Math.max(max[1] - min[1], 1e-6);
    const fit = chain(scale(k, k, k), translate(-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2));
    if (this.model) this.deleteModel();
    this.model = { vao: this.makeVao(new Float32Array(verts), new Uint32Array(idx)), primitives, fit, textures: [...textures.values()] };
    return { triangles: idx.length / 3, primitives: primitives.length, skinned: !!json.skins?.length,
             animations: (json.animations || []).map((a) => a.name) };
  }

  deleteModel() {
    const gl = this.gl, m = this.model;
    gl.deleteVertexArray(m.vao.vao); gl.deleteBuffer(m.vao.vb); gl.deleteBuffer(m.vao.ib);
    for (const t of m.textures) gl.deleteTexture(t);
    this.model = null;
  }
}

function computeNormals(verts, base, count, ind) {
  const n = new Float32Array(count * 3);
  for (let t = 0; t < ind.length; t += 3) {
    const [a, b, c] = [ind[t], ind[t + 1], ind[t + 2]].map((i) => (base + i) * 8);
    const e1 = [verts[b] - verts[a], verts[b + 1] - verts[a + 1], verts[b + 2] - verts[a + 2]];
    const e2 = [verts[c] - verts[a], verts[c + 1] - verts[a + 1], verts[c + 2] - verts[a + 2]];
    const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (const i of [ind[t], ind[t + 1], ind[t + 2]]) for (let k = 0; k < 3; k++) n[i * 3 + k] += f[k];
  }
  for (let i = 0; i < count; i++) {
    const l = Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]) || 1;
    for (let k = 0; k < 3; k++) verts[(base + i) * 8 + 3 + k] = n[i * 3 + k] / l;
  }
}

function createProgram(gl, vs, fs) {
  const make = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('character shader: ' + gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, make(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, make(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('character program: ' + gl.getProgramInfoLog(p));
  return p;
}
