// =============================================================================
// [ATMOSPHERE] This whole file is new.
// -----------------------------------------------------------------------------
// Why is the sky blue, the sunset red, and are distant mountains bluish and
// faded? Sunlight SCATTERS off the air on its way to your eye:
//
//   RAYLEIGH scattering: by air molecules. Much stronger for short
//     wavelengths (about 1/wavelength^4), so blue light is scattered all over
//     the sky (blue sky), and sunlight that crosses a lot of air (low sun)
//     has lost its blue (orange/red sunset). The air gets thinner with
//     height: density ~ exp(-height / 8 km).
//
//   MIE scattering: by haze, dust, droplets ("aerosols"). Same for all
//     colours (white/grey haze), and mostly FORWARD: the bright glow around
//     the sun. Concentrated near the ground: density ~ exp(-height / 1.2 km).
//     How much there is varies a lot with weather: the "Visibility" slider
//     (the distance at which a dark object fades into the haze:
//     visibility = 3.912 / extinction, a standard meteorological definition).
//
//   OZONE absorbs (doesn't scatter) some orange-green. You'd never notice
//     at noon, but at sunset the light that lights the sky overhead crosses
//     the ozone layer (10-40 km up) sideways, for hundreds of km: without
//     ozone the zenith turns grey-yellow instead of deep blue.
//
// Three uses, from cheap to expensive:
//
//   1. SUN COLOUR (CPU, once per frame): how much sunlight survives the path
//      through the atmosphere to the ground: transmittance = exp(-optical depth),
//      per colour channel. Lights the terrain: white-ish at noon, orange at sunset.
//
//   2. THE SKY (GPU, into a small texture, only when the sun or haze changes):
//      for every direction of the upper hemisphere, march along the view ray
//      through the atmosphere. At each step, light from the sun arrives
//      (dimmed on the way in: a second, shorter march towards the sun),
//      scatters towards us (the "phase function" says how much at this angle),
//      and is dimmed again on its way to the eye. Sum the steps. That's
//      "single scattering", the classic Nishita (1993) / O'Neil (2005) model.
//      The result is a 128x64 SKY TEXTURE (azimuth x elevation). The visible
//      sky, the water's reflections and the terrain's ambient light all read it.
//
//   3. AERIAL PERSPECTIVE (per pixel, terrain and water; replaces the fog):
//      between the eye and a far mountain there's air too. It DIMS the
//      mountain (extinction) and ADDS the sky's light (in-scattering):
//
//          seen = colour * T + skyAtTheHorizon(direction) * (1 - T)
//          T    = exp(-(betaRayleigh * airR + betaMie * airM))   (per channel)
//
//      airR and airM = how much air (density x distance) lies on the segment.
//      Density falls off exponentially with height, so this integral has an
//      exact formula, no marching: valleys are hazier than peaks, and looking
//      down from high up there's less haze than looking along the ground.
//      Blue (strongly scattered) fades first: distant mountains turn blue.
//      And because the colour it fades to IS the horizon sky, the terrain
//      blends into the sky at the horizon.
//
// Units: metres. Sea level is y = 0; the planet's centre is 6371 km below.
// =============================================================================

export const PLANET_RADIUS = 6371e3;
export const ATMOSPHERE_RADIUS = 6471e3;           // 100 km of atmosphere
export const RAYLEIGH_BETA = [5.8e-6, 13.5e-6, 33.1e-6]; // per metre at sea level (red, green, blue)
export const RAYLEIGH_HEIGHT = 8000;
export const MIE_HEIGHT = 1200;
export const MIE_G = 0.76;                         // how forward the haze scatters (0 = evenly)
export const OZONE_BETA = [0.65e-6, 1.881e-6, 0.085e-6]; // absorption at its densest, per metre
export const OZONE_CENTER = 25000, OZONE_WIDTH = 15000; // a "tent": densest at 25 km, none below 10 or above 40
export function ozoneDensity(h) { return Math.max(0, 1 - Math.abs(h - OZONE_CENTER) / OZONE_WIDTH); }
export const SUN_INTENSITY = 22;
const SKY_LUT_WIDTH = 128, SKY_LUT_HEIGHT = 64;

// Mie extinction (per metre at sea level) from visibility in km.
export function mieFromVisibility(km) { return 3.912 / (km * 1000); }

// ---- GLSL shared by the sky texture pass ------------------------------------------
const SCATTERING_GLSL = `
const float PLANET_RADIUS = ${PLANET_RADIUS.toFixed(1)};
const float ATMOSPHERE_RADIUS = ${ATMOSPHERE_RADIUS.toFixed(1)};
const float RAYLEIGH_HEIGHT = ${RAYLEIGH_HEIGHT.toFixed(1)};
const float MIE_HEIGHT = ${MIE_HEIGHT.toFixed(1)};
const float MIE_G = ${MIE_G};
const float PI = 3.14159265;

uniform vec3 uBetaR;      // Rayleigh scattering = extinction (per metre, per channel)
uniform float uBetaM;     // Mie extinction (per metre); scattering is 90% of it
const vec3 OZONE_BETA = vec3(${OZONE_BETA.map((v) => v.toExponential(3)).join(', ')});
float ozone(float h) { return max(0.0, 1.0 - abs(h - ${OZONE_CENTER.toFixed(1)}) / ${OZONE_WIDTH.toFixed(1)}); }

// Where does the ray origin + t * dir enter/leave a sphere of radius r around
// the planet's centre (the origin of these coordinates)? (near, far);
// a miss returns (-1, -1), so "near > 0" means "hits it in front of us".
vec2 raySphere(vec3 origin, vec3 dir, float r) {
  float b = dot(origin, dir);
  float c = dot(origin, origin) - r * r;
  float d = b * b - c;
  if (d < 0.0) return vec2(-1.0);
  d = sqrt(d);
  return vec2(-b - d, -b + d);
}

// Light scattered towards the eye along the ray (eye inside the atmosphere).
// Samples are spaced QUADRATICALLY (t = length * u^2): close together near
// the eye, where the air is thickest and matters most, far apart at the end
// of a ray that can be 1000 km long. Evenly spaced samples skip the first
// tens of km entirely and the horizon comes out dark and banded.
vec3 scatter(vec3 eye, vec3 dir, vec3 sunDir) {
  vec2 hit = raySphere(eye, dir, ATMOSPHERE_RADIUS);
  float rayLength = hit.y;
  vec2 ground = raySphere(eye, dir, PLANET_RADIUS);
  if (ground.x > 0.0) rayLength = min(rayLength, ground.x); // ray hits the planet
  const int STEPS = 32, SUN_STEPS = 12;

  vec3 sumR = vec3(0.0), sumM = vec3(0.0);
  float airR = 0.0, airM = 0.0, airO = 0.0;               // air between eye and sample
  for (int i = 0; i < STEPS; i++) {
    float u0 = float(i) / float(STEPS), u1 = float(i + 1) / float(STEPS);
    float t0 = rayLength * u0 * u0, t1 = rayLength * u1 * u1;
    float stepLength = t1 - t0;
    vec3 p = eye + dir * (0.5 * (t0 + t1));
    float height = length(p) - PLANET_RADIUS;
    float dR = exp(-height / RAYLEIGH_HEIGHT) * stepLength;
    float dM = exp(-height / MIE_HEIGHT) * stepLength;
    float dO = ozone(height) * stepLength;
    // Air up to the middle of this step: the previous steps + half of this one.
    float midR = airR + 0.5 * dR, midM = airM + 0.5 * dM, midO = airO + 0.5 * dO;
    airR += dR; airM += dM; airO += dO;

    // Second march: from the sample towards the sun, to the top of the air.
    // If the planet is in the way, the sun has set for this point: no light.
    if (raySphere(p, sunDir, PLANET_RADIUS).x > 0.0) continue;
    float sunLength = raySphere(p, sunDir, ATMOSPHERE_RADIUS).y;
    float sunR = 0.0, sunM = 0.0, sunO = 0.0;
    for (int j = 0; j < SUN_STEPS; j++) {
      float v0 = float(j) / float(SUN_STEPS), v1 = float(j + 1) / float(SUN_STEPS);
      float s0 = sunLength * v0 * v0, s1 = sunLength * v1 * v1;
      vec3 q = p + sunDir * (0.5 * (s0 + s1));
      float h = length(q) - PLANET_RADIUS;
      sunR += exp(-h / RAYLEIGH_HEIGHT) * (s1 - s0);
      sunM += exp(-h / MIE_HEIGHT) * (s1 - s0);
      sunO += ozone(h) * (s1 - s0);
    }
    // Dimmed on the way in (sun -> p) and on the way out (p -> eye).
    vec3 transmittance = exp(-(uBetaR * (midR + sunR) + uBetaM * (midM + sunM) + OZONE_BETA * (midO + sunO)));
    sumR += dR * transmittance;
    sumM += dM * transmittance;
  }

  // Phase functions: how much light scatters by the angle between view and sun.
  float mu = dot(dir, sunDir);
  float phaseR = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  float g2 = MIE_G * MIE_G;
  float phaseM = 3.0 / (8.0 * PI) * ((1.0 - g2) * (1.0 + mu * mu)) /
                 ((2.0 + g2) * pow(1.0 + g2 - 2.0 * MIE_G * mu, 1.5));
  return ${SUN_INTENSITY.toFixed(1)} * (phaseR * uBetaR * sumR + phaseM * 0.9 * uBetaM * sumM);
}
`;

// ---- GLSL for the terrain, water and sky shaders: read the sky texture ---------------
// Uniforms they need: uSkyLut, uBetaR, uBetaM, uCameraPos.
export const ATMOSPHERE_GLSL = `
uniform bool uAtmosphere;          // false = the old flat fog and colours
uniform sampler2D uSkyLut;         // 128x64: azimuth x elevation, already tone-mapped
uniform vec3 uBetaR;
uniform float uBetaM;
uniform vec3 uSunColor;            // sunlight after the trip through the air (CPU)

// Sky colour in a direction (upper hemisphere; below the horizon -> horizon).
// v = sqrt(elevation / 90deg): more texture rows near the horizon, where the
// colour changes fastest.
vec3 skyColor(vec3 dir) {
  float azimuth = atan(dir.z, dir.x);
  float elevation = asin(clamp(dir.y, 0.0, 1.0));
  vec2 uv = vec2(azimuth / 6.2831853 + 0.5, sqrt(elevation / 1.5707963));
  return textureLod(uSkyLut, uv, 0.0).rgb;
}

// The average sky: the smallest mip level of the sky texture. Ambient light.
vec3 skyAmbient() {
  return textureLod(uSkyLut, vec2(0.5, 0.5), 10.0).rgb;
}

// Air (density x metres) on a straight segment between heights h0 and h1 of
// length d, for density exp(-h / H). Exact integral of the exponential.
float airAlong(float h0, float h1, float d, float H) {
  float dh = h1 - h0;
  float a = exp(-max(h0, 0.0) / H);
  if (abs(dh) < 1.0) return d * a;
  return d * H * (a - exp(-max(h1, 0.0) / H)) / dh;
}

// Aerial perspective: what a surface of this colour at 'pos' looks like
// from 'eye' through the air in between.
vec3 aerialPerspective(vec3 color, vec3 eye, vec3 pos) {
  float d = length(pos - eye);
  float airR = airAlong(eye.y, pos.y, d, ${RAYLEIGH_HEIGHT.toFixed(1)});
  float airM = airAlong(eye.y, pos.y, d, ${MIE_HEIGHT.toFixed(1)});
  vec3 transmittance = exp(-(uBetaR * airR + uBetaM * airM));
  vec3 dir = normalize(pos - eye);
  vec3 haze = skyColor(normalize(vec3(dir.x, 0.0, dir.z))); // the horizon that way
  return color * transmittance + haze * (1.0 - transmittance);
}
`;

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) * 4 - 1), float((gl_VertexID >> 1) * 4 - 1));
  gl_Position = vec4(p, 0.999999, 1.0);  // at the far plane: behind everything
}
`;

// Fills the sky texture: one texel = one direction.
const SKY_LUT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform vec3 uSunDir;
uniform float uCameraHeight;
uniform float uExposure;
${SCATTERING_GLSL}
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(${SKY_LUT_WIDTH}.0, ${SKY_LUT_HEIGHT}.0);
  float azimuth = (uv.x - 0.5) * 6.2831853;
  float elevation = uv.y * uv.y * 1.5707963;
  vec3 dir = vec3(cos(elevation) * cos(azimuth), sin(elevation), cos(elevation) * sin(azimuth));
  vec3 eye = vec3(0.0, PLANET_RADIUS + max(uCameraHeight, 1.0), 0.0);
  vec3 light = scatter(eye, dir, uSunDir) * uExposure;
  // Tone mapping: physical light can be any brightness; the screen goes to
  // 1. This curve keeps dark values as they are and squeezes bright ones.
  outColor = vec4(1.0 - exp(-light), 1.0);
}
`;

// Draws the sky behind everything: each pixel looks up its direction.
const SKY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform mat4 uInverseViewProj;   // screen -> world, to get each pixel's direction
uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform vec2 uViewport;
${ATMOSPHERE_GLSL}
out vec4 outColor;
void main() {
  vec2 ndc = gl_FragCoord.xy / uViewport * 2.0 - 1.0;
  vec4 far = uInverseViewProj * vec4(ndc, 1.0, 1.0);
  vec3 dir = normalize(far.xyz / far.w - uCameraPos);
  vec3 color = skyColor(dir);
  // The sun's disc (about 0.5 degrees across; a bit bigger so you can see it),
  // with a soft edge.
  float sun = smoothstep(0.99990, 0.99997, dot(dir, uSunDir));
  color += sun * uSunColor * 4.0;
  outColor = vec4(min(color, vec3(1.0)), 1.0);
}
`;

function compile(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Atmosphere shader:\n' + gl.getShaderInfoLog(s));
  return s;
}
function program(gl, vs, fs, names) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  for (const n of names) u[n] = gl.getUniformLocation(p, n);
  return { p, u };
}

// ---- CPU: sunlight colour ----------------------------------------------------------
// Transmittance from the top of the atmosphere down to height h along the
// sun direction: the same optical-depth march as the shader's sun march.
export function sunTransmittance(sunDir, height, betaM) {
  const R = PLANET_RADIUS + Math.max(height, 1);
  // Distance to the top of the atmosphere from (0, R, 0) along sunDir.
  const b = R * sunDir[1], c = R * R - ATMOSPHERE_RADIUS * ATMOSPHERE_RADIUS;
  const far = -b + Math.sqrt(b * b - c);
  // Below the horizon: through the planet. No direct sunlight.
  const groundB = b, groundC = R * R - PLANET_RADIUS * PLANET_RADIUS;
  if (groundB < 0 && groundB * groundB - groundC > 0) return [0, 0, 0];
  const STEPS = 32, step = far / STEPS;
  let airR = 0, airM = 0, airO = 0;
  for (let i = 0; i < STEPS; i++) {
    const t = (i + 0.5) * step;
    const x = sunDir[0] * t, y = R + sunDir[1] * t, z = sunDir[2] * t;
    const h = Math.hypot(x, y, z) - PLANET_RADIUS;
    airR += Math.exp(-h / RAYLEIGH_HEIGHT) * step;
    airM += Math.exp(-h / MIE_HEIGHT) * step;
    airO += ozoneDensity(h) * step;
  }
  return RAYLEIGH_BETA.map((beta, i) => Math.exp(-(beta * airR + betaM * airM + OZONE_BETA[i] * airO)));
}

export class Atmosphere {
  constructor(gl) {
    this.gl = gl;
    this.lutProgram = program(gl, FULLSCREEN_VERTEX_SHADER, SKY_LUT_FRAGMENT_SHADER,
      ['uSunDir', 'uCameraHeight', 'uBetaR', 'uBetaM', 'uExposure']);
    this.skyProgram = program(gl, FULLSCREEN_VERTEX_SHADER, SKY_FRAGMENT_SHADER,
      ['uInverseViewProj', 'uCameraPos', 'uSunDir', 'uViewport', 'uSkyLut', 'uBetaR', 'uBetaM',
       'uSunColor', 'uAtmosphere']);
    this.vao = gl.createVertexArray();

    // The sky texture: RGBA8 (already tone-mapped to 0..1), mipmapped (the
    // smallest mip = average sky = ambient light), wraps around in azimuth.
    this.lut = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    const levels = Math.floor(Math.log2(SKY_LUT_WIDTH)) + 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, SKY_LUT_WIDTH, SKY_LUT_HEIGHT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.lut, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.key = '';
    this.rebuilds = 0;
  }

  // Everything the frame needs: coefficients, sun colour; rebuilds the sky
  // texture if the sun, haze or camera height (in 250 m steps) changed.
  update({ sunDir, cameraHeight, visibilityKm }) {
    const gl = this.gl;
    const betaM = mieFromVisibility(visibilityKm);
    const sun = sunTransmittance(sunDir, cameraHeight, betaM);
    // AUTO EXPOSURE (like a camera, or your eyes): at sunset there's much
    // less light, so turn the brightness up, up to 4x. Applied to the sky
    // AND the sunlight, so they stay consistent.
    const brightness = 0.3 * sun[0] + 0.6 * sun[1] + 0.1 * sun[2];
    const exposure = Math.min(4, Math.max(1, 1 / Math.sqrt(Math.max(brightness, 1e-3) / 0.85)));
    this.params = { betaR: RAYLEIGH_BETA, betaM, sunColor: sun.map((t) => t * 1.2 * exposure) };

    const key = [...sunDir.map((v) => v.toFixed(4)), Math.round(cameraHeight / 250), visibilityKm].join();
    cameraHeight = Math.round(cameraHeight / 250) * 250; // the height the texture is made for
    if (key === this.key) return false;
    this.key = key;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, SKY_LUT_WIDTH, SKY_LUT_HEIGHT);
    gl.disable(gl.DEPTH_TEST);
    const { p, u } = this.lutProgram;
    gl.useProgram(p);
    gl.uniform3fv(u.uSunDir, sunDir);
    gl.uniform1f(u.uCameraHeight, cameraHeight);
    gl.uniform3fv(u.uBetaR, RAYLEIGH_BETA);
    gl.uniform1f(u.uBetaM, betaM);
    gl.uniform1f(u.uExposure, exposure);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.rebuilds++;
    return true;
  }

  // Set the shared uniforms (ATMOSPHERE_GLSL) of a program; the sky texture
  // goes on texture unit 6.
  setUniforms(u, enabled) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uSkyLut, 6);
    gl.uniform1i(u.uAtmosphere, enabled ? 1 : 0);
    gl.uniform3fv(u.uBetaR, this.params.betaR);
    gl.uniform1f(u.uBetaM, this.params.betaM);
    gl.uniform3fv(u.uSunColor, this.params.sunColor);
  }

  // Draw the sky behind everything (call first, depth test off).
  drawSky(inverseViewProj, cameraPos, sunDir) {
    const gl = this.gl;
    const { p, u } = this.skyProgram;
    gl.useProgram(p);
    this.setUniforms(u, true);
    gl.uniformMatrix4fv(u.uInverseViewProj, false, inverseViewProj);
    gl.uniform3fv(u.uCameraPos, cameraPos);
    gl.uniform3fv(u.uSunDir, sunDir);
    gl.uniform2f(u.uViewport, gl.canvas.width, gl.canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }
}
