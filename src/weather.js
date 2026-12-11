// =============================================================================
// [WEATHER] Weather: presets, rain and snow, wet ground, snow cover, lightning.
// =============================================================================
//
// Weather in a game is mostly NOT a simulation. It's a handful of numbers
// that many parts of the renderer listen to, plus a few visual effects that
// sell them. This file holds those numbers and the effects that are new:
//
// 1. PRESETS AND TRANSITIONS
//    A preset (Clear, Fair, Overcast, Rain, Thunderstorm, Snow, Fog) is just
//    a set of values for sliders we already have: cloud coverage, density,
//    base and wind ([CLOUDS]), visibility ([ATMOSPHERE]), plus the new
//    precipitation slider. Weather.update() blends from the current values to
//    the preset's over "Change over" seconds (with an ease in/out curve), so
//    a storm rolls in instead of popping in. The sliders move while it
//    happens, so you can watch what a preset actually changes.
//
// 2. DERIVED VALUES (computed every frame, not stored)
//    overcast  = how grey the sky is. From cloud coverage: nothing below 50%,
//                90% grey at 100%. Used by ATMOSPHERE_GLSL (skyColor,
//                skyAmbient), which every shader with sky light shares, so
//                the sky, the haze, reflections and ambient light all grey
//                out together. It also hides the sun's disc and dims sunlight.
//    waves     = from the cloud wind: stronger wind, bigger waves on water.
//
// 3. STATE THAT BUILDS UP OVER TIME
//    Real ground doesn't get wet the instant rain starts, or dry the instant
//    it stops. So two values ACCUMULATE:
//      wetness    rises while it rains (soaked in ~15 s at full rain), dries
//                 slowly (~45 s) when it stops. Melting snow wets it too.
//      snowCover  rises while it snows (~40 s), melts (~60 s, faster in rain).
//    (Much faster than reality, so you can see it happen.) Both have
//    sliders: they move by themselves, but you can drag them.
//    The terrain shader uses them (renderer.js):
//      - wet ground is darker (water fills the pores, less light scatters
//        back out) and a little shiny (a sky reflection, with Fresnel),
//      - PUDDLES on flat ground (noise + flatness + where water flows in the
//        erosion map) are flat mirrors with rain ripples,
//      - snow cover pushes the material weights towards snow on surfaces
//        flat enough to hold it, from the top down: a snow line that
//        descends as the cover grows, broken up by noise.
//
// 4. LIGHTNING
//    A strike is 2-4 flashes a few tens of milliseconds apart, each fading
//    in ~60 ms (that flicker is what makes it read as lightning). The sum is
//    one number, uFlash, added to the sky and ambient light in
//    ATMOSPHERE_GLSL: the clouds, sky and terrain light up together.
//
// 5. RAIN AND SNOW PARTICLES (class Precipitation)
//    Thousands of drops or flakes with NO vertex buffer at all. One
//    instanced draw call: 6 vertices (a quad) x N instances. Each instance
//    makes its own random start position from gl_InstanceID with a hash,
//    then moves: position = start + velocity * time. Then the trick that
//    makes it infinite: mod() wraps every particle into a box (30 m for
//    rain) centred on the camera. A drop that falls out of the bottom of
//    the box comes back at the top, so wherever you fly it's raining around
//    you, and the GPU never stores a single particle.
//      - RAIN is drawn as a STREAK: a thin quad from where the drop is to
//        where it was 60 ms ago (motion blur: that's what a camera or eye
//        sees), at least 1 pixel wide. Wind tilts it.
//      - SNOW is a soft round dot, slower, fluttering sideways.
//    They're lit by the same light colour and sky light as everything else,
//    fade near the edges of the box and above the cloud base, and are hidden
//    by terrain in front of them (the depth test; with clouds on, the scene
//    is in a texture by then, so the shader compares depths itself).
//
// Weather costs very little: the particles are one draw call, and the rest
// is a few uniforms read by shaders that already existed.
// =============================================================================

// ----------------------------------------------------------------------------
// 1. Presets
// ----------------------------------------------------------------------------
// Slider ids that presets blend between (their values live in index.html).
export const WEATHER_SLIDERS = ['cloudCoverage', 'cloudDensity', 'cloudBase', 'cloudWind', 'visibility', 'precipitation'];

export const WEATHER_PRESETS = {
  clear:    { cloudCoverage: 0.12, cloudDensity: 0.02, cloudBase: 1800, cloudWind: 5,  visibility: 80, precipitation: 0,    snowing: false, lightning: false },
  fair:     { cloudCoverage: 0.45, cloudDensity: 0.03, cloudBase: 1500, cloudWind: 10, visibility: 40, precipitation: 0,    snowing: false, lightning: false },
  overcast: { cloudCoverage: 0.85, cloudDensity: 0.05, cloudBase: 900,  cloudWind: 12, visibility: 25, precipitation: 0,    snowing: false, lightning: false },
  rain:     { cloudCoverage: 0.95, cloudDensity: 0.07, cloudBase: 700,  cloudWind: 15, visibility: 12, precipitation: 0.7,  snowing: false, lightning: false },
  storm:    { cloudCoverage: 1.0,  cloudDensity: 0.1,  cloudBase: 600,  cloudWind: 30, visibility: 8,  precipitation: 1.0,  snowing: false, lightning: true },
  snow:     { cloudCoverage: 0.9,  cloudDensity: 0.05, cloudBase: 800,  cloudWind: 6,  visibility: 6,  precipitation: 0.6,  snowing: true,  lightning: false },
  fog:      { cloudCoverage: 0.3,  cloudDensity: 0.03, cloudBase: 1500, cloudWind: 2,  visibility: 2,  precipitation: 0,    snowing: false, lightning: false },
};

const smooth = (t) => t * t * (3 - 2 * t);
const clamp01 = (v) => Math.min(Math.max(v, 0), 1);

// ----------------------------------------------------------------------------
// 2-4. The weather's state
// ----------------------------------------------------------------------------
export class Weather {
  constructor() {
    this.wetness = 0;
    this.snowCover = 0;
    this.flash = 0;
    this.forceFlash = null;   // set a number from the console to hold a flash (for screenshots)
    this.strikes = [];        // pending/fading lightning flashes: { at, strength }
    this.nextStrike = 1;
    this.transition = null;
  }

  // Blend from `current` (values of WEATHER_SLIDERS + snowing, lightning) to
  // a preset over `seconds`.
  startTransition(current, presetName, seconds) {
    const to = WEATHER_PRESETS[presetName];
    if (!to) return;
    this.transition = { from: { ...current }, to, t: 0, seconds: Math.max(seconds, 0) };
  }

  // Once per frame. `w` = the current settings (precipitation, snowing,
  // lightning). Returns the blended settings while a transition runs (the
  // caller writes them into the sliders), else null.
  update(dt, time, w) {
    let blended = null;
    if (this.transition) {
      const tr = this.transition;
      tr.t = tr.seconds > 0 ? Math.min(tr.t + dt / tr.seconds, 1) : 1;
      const k = smooth(tr.t);
      blended = {};
      for (const id of WEATHER_SLIDERS) blended[id] = tr.from[id] + (tr.to[id] - tr.from[id]) * k;
      // On/off things switch halfway (lightning: as soon as the storm starts).
      blended.snowing = k < 0.5 ? tr.from.snowing : tr.to.snowing;
      blended.lightning = tr.to.lightning ? tr.t > 0.3 : k < 0.5 && tr.from.lightning;
      // Rain or snow, not both: when switching type, stop first, then start.
      if (tr.from.snowing !== tr.to.snowing && tr.from.precipitation > 0 && tr.to.precipitation > 0) {
        blended.precipitation = k < 0.5 ? tr.from.precipitation * (1 - 2 * k) : tr.to.precipitation * (2 * k - 1);
      }
      if (tr.t >= 1) this.transition = null;
      w = { ...w, ...blended };
    }

    // 3. Wet ground and snow cover build up and go away over time.
    const rain = w.snowing ? 0 : w.precipitation;
    const snowfall = w.snowing ? w.precipitation : 0;
    const melt = snowfall > 0 ? 0 : (1 / 60 + rain / 15) * dt;
    const melted = Math.min(melt, this.snowCover);
    this.snowCover = clamp01(this.snowCover + snowfall * dt / 40 - melted);
    this.wetness = clamp01(this.wetness + rain * dt / 15 + melted * 0.8 - (rain > 0 ? 0 : dt / 45));

    // 4. Lightning: now and then a strike of 2-4 quick flashes.
    if (w.lightning) {
      this.nextStrike -= dt;
      if (this.nextStrike <= 0) this.strike(time);
    }
    this.flash = 0;
    for (const s of this.strikes) {
      if (time >= s.at) this.flash += s.strength * Math.exp(-(time - s.at) / 0.06);
    }
    this.strikes = this.strikes.filter((s) => time - s.at < 1);
    this.flash = Math.min(this.flash, 1.5);
    if (this.forceFlash !== null) this.flash = this.forceFlash;
    return blended;
  }

  strike(time) {
    const flashes = 2 + Math.floor(Math.random() * 3);
    let t = 0;
    for (let i = 0; i < flashes; i++) {
      this.strikes.push({ at: time + t, strength: 0.5 + 0.7 * Math.random() });
      t += 0.04 + Math.random() * 0.14;
    }
    this.nextStrike = 2 + Math.random() * 8;
  }

  // What the renderer needs this frame. `s` = the settings.
  frame(s) {
    return {
      overcast: 0.9 * clamp01((s.cloudCoverage - 0.5) / 0.5) * (s.clouds ? 1 : 0.6),
      precipitation: s.precipitation,
      snowing: s.snowing,
      wetness: this.wetness,
      snowCover: this.snowCover,
      flash: this.flash,
      waves: clamp01(s.cloudWind / 30),
      wind: s.cloudWind,
    };
  }
}

// ----------------------------------------------------------------------------
// GLSL shared by the terrain and water shaders (renderer.js).
// ----------------------------------------------------------------------------
export const WEATHER_GLSL = `
uniform float uWetness;      // [WEATHER] 0 dry .. 1 soaked
uniform float uSnowCover;    // [WEATHER] 0 none .. 1 every flat-ish surface is white
uniform float uRain;         // [WEATHER] rain falling right now (0..1), for ripples
uniform float uWaves;        // [WEATHER] wind: 0 calm .. 1 storm (bigger waves)
uniform float uWeatherTime;  // [WEATHER] seconds

float weatherHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Rain ripples: the slope (x, z) of rings spreading from raindrops. The
// ground is cut into cells of 1/3 m; each cell gets a drop at a random
// spot and time, once every ~0.8 s, whose ring grows and fades. Three
// shifted layers so the rings overlap. Fewer drops in light rain. Fades out
// where a cell is smaller than a few pixels (it would just flicker).
vec2 rainRipples(vec2 p, float footprint) {
  float fade = (1.0 - smoothstep(0.02, 0.08, footprint)) * min(uRain * 3.0, 1.0);
  if (fade <= 0.0) return vec2(0.0);
  vec2 slope = vec2(0.0);
  for (int layer = 0; layer < 3; layer++) {
    vec2 q = p * 3.0 + float(layer) * vec2(0.37, 0.71);
    vec2 cell = floor(q) + float(layer) * 57.0;
    if (weatherHash(cell + 1.7) > 0.3 + 0.7 * uRain) continue;     // no drop here
    vec2 center = vec2(weatherHash(cell + 5.3), weatherHash(cell + 9.1)) * 0.5 + 0.25;
    vec2 d = fract(q) - center;                                    // in cells
    float r = length(d);
    float age = fract(uWeatherTime * 1.25 + weatherHash(cell + 2.9)); // 0 = just landed
    float x = (r - age * 0.45) * 40.0;                             // distance from the ring
    float ring = sin(x) * exp(-x * x * 0.08) * (1.0 - age) * (1.0 - age);
    slope += d / max(r, 1e-3) * ring * (1.0 - smoothstep(0.3, 0.5, r));
  }
  return slope * 0.5 * fade;
}
`;

// ----------------------------------------------------------------------------
// 5. Rain and snow particles
// ----------------------------------------------------------------------------
const PARTICLE_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform mat4 uViewProj;
uniform vec3 uCameraPos;
uniform float uTime;
uniform vec3 uWind;            // metres per second
uniform float uSnow;           // 0 = rain, 1 = snow
uniform float uBox;            // size of the box of particles around the camera (metres)
uniform float uPixelsPerRadian;
uniform vec2 uViewport;
uniform float uCloudBase;

out vec2 vCorner;              // rain: (side -1..1, along 0 tail..1 head); snow: -1..1 quad
out float vAlpha;

// Integer hash -> 3 random numbers 0..1 (pcg3d).
vec3 hash3(int i) {
  uvec3 v = uvec3(i, i * 7 + 1, i * 13 + 2) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return vec3(v) / 4294967295.0;
}

const vec2 CORNERS[6] = vec2[6](vec2(-1.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
                                vec2(-1.0, 0.0), vec2(1.0, 1.0), vec2(-1.0, 1.0));

void main() {
  vec2 c = CORNERS[gl_VertexID];
  vec3 start = hash3(gl_InstanceID);
  vec3 r = hash3(gl_InstanceID + 1000003);

  // Falling: rain ~7-10 m/s, snow ~1 m/s; the wind pushes both sideways.
  float fall = uSnow > 0.5 ? 0.8 + 0.5 * r.x : 7.0 + 3.0 * r.x;
  vec3 velocity = vec3(uWind.x, -fall, uWind.z) * (uSnow > 0.5 ? vec3(0.6, 1.0, 0.6) : vec3(1.0));
  vec3 pos = start * uBox + velocity * uTime;
  if (uSnow > 0.5) // flakes flutter
    pos.xz += 0.5 * vec2(sin(uTime * 1.3 + r.y * 6.28), cos(uTime * 1.1 + r.z * 6.28));

  // THE TRICK: wrap into a box centred on the camera. Falls out of the
  // bottom -> comes back at the top. Infinite rain, nothing stored.
  pos = uCameraPos + mod(pos - uCameraPos, uBox) - 0.5 * uBox;

  // Fade near the box's edges (no popping), very close to the eye, and
  // above the cloud base (it doesn't rain above the clouds).
  float dist = length(pos - uCameraPos);
  vAlpha = (1.0 - smoothstep(0.3 * uBox, 0.5 * uBox, dist)) * smoothstep(0.3, 1.2, dist);
  vAlpha *= 1.0 - smoothstep(uCloudBase - 50.0, uCloudBase + 50.0, pos.y);

  vec2 halfViewport = 0.5 * uViewport;
  if (uSnow < 0.5) {
    // RAIN: a streak from where the drop was 60 ms ago to where it is.
    vec4 a = uViewProj * vec4(pos - velocity * 0.06, 1.0);
    vec4 b = uViewProj * vec4(pos, 1.0);
    if (a.w < 0.2 || b.w < 0.2) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; } // behind us: clipped away
    vec2 pa = a.xy / a.w * halfViewport, pb = b.xy / b.w * halfViewport;      // pixels
    vec2 axis = pb - pa;
    vec2 dir = length(axis) > 1e-3 ? normalize(axis) : vec2(0.0, 1.0);
    vec2 side = vec2(-dir.y, dir.x);
    // ~1 cm wide in pixels: wider than a real drop (2-5 mm), as most games
    // do; real rain is mostly seen as a blur of many drops.
    float width = 0.01 * uPixelsPerRadian / b.w;
    vAlpha *= clamp(width, 0.5, 1.0);                  // thinner than a pixel: fainter
    vec4 p = mix(a, b, c.y);
    vec2 px = p.xy / p.w * halfViewport + side * c.x * 0.5 * max(width, 1.0);
    gl_Position = vec4(px / halfViewport * p.w, p.z, p.w);
    vCorner = c;
  } else {
    // SNOW: a round dot ~3 cm across (a flake), at least 1.5 pixels.
    vec4 p = uViewProj * vec4(pos, 1.0);
    if (p.w < 0.2) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
    float size = 0.03 * uPixelsPerRadian / p.w;
    vAlpha *= clamp(size / 1.5, 0.5, 1.0);
    vec2 q = vec2(c.x, c.y * 2.0 - 1.0);
    p.xy += q * 0.5 * max(size, 1.5) / halfViewport * p.w;
    gl_Position = p;
    vCorner = q;
  }
}
`;

const PARTICLE_FRAGMENT_SHADER = (ATMOSPHERE_GLSL) => `#version 300 es
precision highp float;
${ATMOSPHERE_GLSL}
uniform float uSnow;
uniform vec3 uPlainLight;           // atmosphere off: a plain light colour
uniform bool uManualDepth;          // clouds on: the scene is a texture by now
uniform highp sampler2D uSceneDepth;
in vec2 vCorner;
in float vAlpha;
out vec4 outColor;

void main() {
  // Hidden behind terrain? (Clouds off: the normal depth test does this.)
  if (uManualDepth && gl_FragCoord.z > texelFetch(uSceneDepth, ivec2(gl_FragCoord.xy), 0).r) discard;
  // Lit by the sky (all around) and a bit of direct light.
  vec3 light = uAtmosphere ? skyAmbient() * 1.3 + uSunColor * 0.3 : uPlainLight;
  float a;
  if (uSnow > 0.5) a = 0.9 * (1.0 - smoothstep(0.3, 1.0, length(vCorner)));       // soft dot
  else a = 0.4 * (1.0 - vCorner.x * vCorner.x) * smoothstep(0.0, 0.4, vCorner.y); // streak, faint tail
  a *= vAlpha;
  outColor = vec4(light * a, a);   // premultiplied alpha
}
`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export class Precipitation {
  constructor(gl, ATMOSPHERE_GLSL) {
    this.gl = gl;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, PARTICLE_VERTEX_SHADER));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, PARTICLE_FRAGMENT_SHADER(ATMOSPHERE_GLSL)));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.program = p;
    this.u = {};
    for (const name of ['uViewProj', 'uCameraPos', 'uTime', 'uWind', 'uSnow', 'uBox', 'uPixelsPerRadian',
                        'uViewport', 'uCloudBase', 'uPlainLight', 'uManualDepth', 'uSceneDepth',
                        'uAtmosphere', 'uSkyLut', 'uBetaR', 'uBetaM', 'uSunColor', 'uNightSky', 'uOvercast', 'uFlash']) {
      this.u[name] = gl.getUniformLocation(p, name);
    }
    this.vao = gl.createVertexArray(); // no attributes: everything comes from gl_VertexID / gl_InstanceID
    this.count = 0;
  }

  // weather: Weather.frame(); sceneDepth: a depth texture to test against
  // by hand (clouds on), or null (use the normal depth test).
  draw({ viewProj, cameraPos, time, weather, pixelsPerRadian, cloudBase, atmosphere, plainLight, sceneDepth }) {
    const gl = this.gl;
    const snow = weather.snowing;
    const box = snow ? 35 : 30;
    this.count = Math.round(weather.precipitation * (snow ? 20000 : 20000));
    if (this.count <= 0) return;
    const { u } = this;
    gl.useProgram(this.program);
    if (atmosphere.enabled) atmosphere.object.setUniforms(u, true);
    else gl.uniform1i(u.uAtmosphere, 0);
    gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
    gl.uniform3fv(u.uCameraPos, cameraPos);
    gl.uniform1f(u.uTime, time % 10000); // wraps every ~3 hours: keeps the maths precise
    // Ground wind: a quarter of the cloud wind, same direction as the clouds drift.
    gl.uniform3f(u.uWind, 0.8 * weather.wind * 0.25, 0, 0.6 * weather.wind * 0.25);
    gl.uniform1f(u.uSnow, snow ? 1 : 0);
    gl.uniform1f(u.uBox, box);
    gl.uniform1f(u.uPixelsPerRadian, pixelsPerRadian);
    gl.uniform2f(u.uViewport, gl.canvas.width, gl.canvas.height);
    gl.uniform1f(u.uCloudBase, cloudBase);
    gl.uniform3fv(u.uPlainLight, plainLight);
    gl.uniform1i(u.uManualDepth, sceneDepth ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    if (sceneDepth) gl.bindTexture(gl.TEXTURE_2D, sceneDepth);
    gl.uniform1i(u.uSceneDepth, 0);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    if (sceneDepth) gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.vao);
    // ======================================================
    //  ALL the rain: one draw call, 6 vertices x count copies.
    // ======================================================
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.count);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }
}
