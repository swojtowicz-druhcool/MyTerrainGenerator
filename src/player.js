// =============================================================================
// [PLAYER] This whole file is new.
// -----------------------------------------------------------------------------
// The character you control: a position on the ground, a heading, and a
// velocity. Every frame:
//
//   1. INPUT -> a wish direction, relative to where the CAMERA looks (W is
//      "away from the camera", like most third-person games), not to where
//      the character faces.
//   2. ACCELERATE the horizontal velocity towards wish * speed. Quick on the
//      ground, sluggish in the air (you can steer a jump a little).
//   3. GRAVITY, JUMP, and the GROUND (ground.js: the height as drawn). Below
//      the ground: stand on it. Just above it and walking downhill: stick to
//      it (otherwise you'd skip down slopes in little hops).
//   4. SLOPES: too steep to walk (over MAX_SLOPE) pushes you back down it.
//   5. WATER: wading slows you; deep water floats you at the surface (a
//      very simple "swim" until there's a proper swim animation).
//   6. TURN the character smoothly towards the way it's moving.
//
// Units: metres, seconds, radians. Heading 0 = facing -Z, like the cameras.
// =============================================================================

const GRAVITY = 20;            // m/s² (a bit more than 9.8: snappier jumps)
const JUMP_SPEED = 6.5;        // m/s up: ~1 m high
const MAX_SLOPE = 0.80;        // radians (~46°): steeper is a cliff
const STEP_SNAP = 0.6;         // metres: stay glued to the ground this far down
const SWIM_DEPTH = 1.3;        // water deeper than this: swim

export const SPEEDS = { walk: 1.8, run: 5.0, sprint: 8.5, swim: 1.6 }; // m/s

export class Player {
  constructor(ground) {
    this.ground = ground;
    this.position = [0, 0, 0];   // feet
    this.velocity = [0, 0, 0];
    this.heading = 0;            // radians, which way the character faces
    this.onGround = false;
    this.swimming = false;
    this.wading = 0;             // 0..1 how deep in water (for the stats/anim)
    this.speed = 0;              // horizontal m/s, for the animation
    this.gait = 'idle';          // idle | walk | run | sprint | swim | air
    this.height = 1.8;           // metres, the follow camera aims at this
    this.keys = new Set();
    this.enabled = true;
    this.flyHeight = 0;          // debug: noclip height offset (unused for now)

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      this.keys.add(e.code);
      if (this.enabled && e.code === 'Space') e.preventDefault(); // no page scroll
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  // Put the player on the ground at (x, z).
  spawn(x, z, info, heading = 0) {
    const { ground, water } = this.ground.sample(x, z, info);
    this.position = [x, Math.max(ground, water), z];
    this.velocity = [0, 0, 0];
    this.heading = heading;
  }

  // cameraYaw: where the camera looks (so W moves away from it).
  update(dt, cameraYaw, info) {
    const k = this.keys;
    // 1. Input, in camera space.
    let ix = 0, iz = 0;
    if (this.enabled) {
      if (k.has('KeyW') || k.has('ArrowUp')) iz += 1;
      if (k.has('KeyS') || k.has('ArrowDown')) iz -= 1;
      if (k.has('KeyD') || k.has('ArrowRight')) ix += 1;
      if (k.has('KeyA') || k.has('ArrowLeft')) ix -= 1;
    }
    const len = Math.hypot(ix, iz);
    if (len > 0) { ix /= len; iz /= len; }
    const fwd = [Math.sin(cameraYaw), -Math.cos(cameraYaw)];
    const right = [Math.cos(cameraYaw), Math.sin(cameraYaw)];
    const wish = [fwd[0] * iz + right[0] * ix, fwd[1] * iz + right[1] * ix];

    const sprint = k.has('ShiftLeft') || k.has('ShiftRight');
    const walk = k.has('ControlLeft') || k.has('ControlRight') || k.has('AltLeft');
    let target = this.swimming ? SPEEDS.swim : walk ? SPEEDS.walk : sprint ? SPEEDS.sprint : SPEEDS.run;
    target *= 1 - 0.5 * this.wading; // wading is slow
    if (len === 0) target = 0;

    // 2. Accelerate towards the wish velocity.
    const accel = this.onGround || this.swimming ? 14 : 2.5;
    const blend = 1 - Math.exp(-accel * dt);
    this.velocity[0] += (wish[0] * target - this.velocity[0]) * blend;
    this.velocity[2] += (wish[1] * target - this.velocity[2]) * blend;

    // 3. Gravity and jump.
    if (this.enabled && k.has('Space') && this.onGround && !this.swimming) {
      this.velocity[1] = JUMP_SPEED;
      this.onGround = false;
    }
    if (!this.swimming) this.velocity[1] -= GRAVITY * dt;

    const p = this.position;
    const nx = p[0] + this.velocity[0] * dt, nz = p[2] + this.velocity[2] * dt;

    // 4. Too steep ahead? Don't climb it (slide along instead).
    let moveX = nx, moveZ = nz;
    if (this.onGround && len > 0) {
      const n = this.ground.normal(nx, nz, info);
      const slope = Math.acos(Math.min(n[1], 1));
      const here = this.ground.sample(p[0], p[2], info).ground;
      const there = this.ground.sample(nx, nz, info).ground;
      if (slope > MAX_SLOPE && there > here) {
        // Remove the part of the move that goes up the slope.
        const dn = Math.hypot(n[0], n[2]) || 1;
        const ux = n[0] / dn, uz = n[2] / dn; // downhill direction
        const into = this.velocity[0] * ux + this.velocity[2] * uz;
        if (into < 0) { this.velocity[0] -= into * ux; this.velocity[2] -= into * uz; }
        moveX = p[0] + this.velocity[0] * dt;
        moveZ = p[2] + this.velocity[2] * dt;
      }
    }
    // Stay inside the world.
    const half = this.ground.worldSize / 2 - 1;
    p[0] = Math.min(Math.max(moveX, -half), half);
    p[2] = Math.min(Math.max(moveZ, -half), half);
    p[1] += this.velocity[1] * dt;

    // 3b. The ground.
    const { ground, water } = this.ground.sample(p[0], p[2], info);
    const depth = water - ground;
    this.swimming = depth > SWIM_DEPTH;
    this.wading = Math.min(Math.max(depth / SWIM_DEPTH, 0), 1);

    if (this.swimming) {
      // 5. Float with the chest at the surface.
      const floatY = water - SWIM_DEPTH * 0.9;
      p[1] += (floatY - p[1]) * (1 - Math.exp(-6 * dt));
      this.velocity[1] = 0;
      this.onGround = false;
    } else if (p[1] <= ground) {
      p[1] = ground;
      if (this.velocity[1] < 0) this.velocity[1] = 0;
      this.onGround = true;
    } else if (this.onGround && this.velocity[1] <= 0 && p[1] - ground < STEP_SNAP) {
      p[1] = ground; // walking downhill: stay on it
      this.velocity[1] = 0;
    } else {
      this.onGround = false;
    }

    // Steep ground under the feet: slide down it.
    if (this.onGround) {
      const n = this.ground.normal(p[0], p[2], info);
      if (Math.acos(Math.min(n[1], 1)) > MAX_SLOPE + 0.1) {
        this.velocity[0] += n[0] * GRAVITY * dt;
        this.velocity[2] += n[2] * GRAVITY * dt;
      }
    }

    // 6. Face the way we move.
    this.speed = Math.hypot(this.velocity[0], this.velocity[2]);
    if (this.speed > 0.3 && len > 0) {
      const want = Math.atan2(this.velocity[0], -this.velocity[2]);
      let d = want - this.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d)); // shortest way round
      this.heading += d * (1 - Math.exp(-12 * dt));
    }
    this.gait = this.swimming ? 'swim' : !this.onGround ? 'air'
      : this.speed < 0.2 ? 'idle' : this.speed < 3 ? 'walk' : this.speed < 6.5 ? 'run' : 'sprint';
  }
}
