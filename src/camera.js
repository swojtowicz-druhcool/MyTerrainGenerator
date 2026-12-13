// A simple "fly" camera: drag to look, WASD to move, Q/E for down/up.
//
// =============================================================================
// [CAMERA SPEED] What changed in this file
// BEFORE: speed = world size x 0.1 per second (3.3 km/s on the 32 km
//   world), times a multiplier the mouse wheel changed.
// NOW: one speed in m/s, 400 km/h to start, set by the Camera speed slider
//   (main.js); the wheel changes it directly (and the slider follows). It
//   no longer jumps when the world size changes.
// =============================================================================
//
// =============================================================================
// [SLOW KEY] What changed in this file
// BEFORE: Shift = 4x faster, nothing slower except the mouse wheel.
// NOW: holding Ctrl moves 25% slower (x0.75); with Shift too, 4 x 0.75 = 3x.
//   Ctrl + a movement key no longer triggers the browser's shortcut.
// =============================================================================
//
// =============================================================================
// [VEGETATION] What changed in this file
// BEFORE: the near plane was always far / 20000: 6.5 m in a 32 km world.
//   Anything closer than that was cut away, which didn't matter for
//   terrain seen from above, but hid the grass at your feet (and showed
//   the sky through the ground when you stood low).
// NOW: viewProjection() takes the camera's height above the ground, and
//   the near plane is half of it (at least 0.5 m, at most the old value):
//   close to the ground you can see close things. Depth precision far
//   away gets worse, but from low down the far terrain is mostly hidden
//   by nearer hills anyway, and the water pass leaves a gap that grows
//   with distance (renderer.js) for exactly this reason.
// =============================================================================

import { lookAt, perspective, multiply } from './math.js';

const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE']); // [SLOW KEY]
export const MIN_SPEED = 10 / 3.6, MAX_SPEED = 50000 / 3.6; // [CAMERA SPEED] 10 .. 50,000 km/h, in m/s

export class FlyCamera {
  constructor(canvas) {
    this.position = [0, 520, 980];
    this.yaw = 0;       // radians, 0 = looking towards -Z
    this.pitch = -0.5;  // radians, negative = looking down
    // [WORLD SIZE] Speed, near and far planes now depend on the world size
    // (see setWorldSize). Units are metres.
    this.worldSize = 1024;
    this.fovY = 60 * Math.PI / 180; // [GEOMIPMAPPING] LOD selection needs the field of view too
    // [CAMERA SPEED] Set by the Camera speed slider (main.js); the mouse
    // wheel changes it directly. Was 150, then worldSize * 0.1 (3.3 km/s
    // on the 32 km world), times a wheel multiplier.
    this.speed = 400 / 3.6;   // metres per second (400 km/h)
    this.keys = new Set();
    this.enabled = true; // [PLAYER] off while the follow camera is in charge

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement) return;
      this.keys.add(e.code);
      // [SLOW KEY] Ctrl + a movement key would also be a browser shortcut
      // (Ctrl+S save, Ctrl+D bookmark...): stop that. Ctrl+W (close tab)
      // can't be stopped by a page in most browsers: careful with that one.
      if (e.ctrlKey && MOVE_KEYS.has(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());

    // Pointer events cover mouse, pen and touch.
    let dragging = false, lastX = 0, lastY = 0;
    canvas.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return; // [PLAYER]
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });

    // [WORLD SIZE] Mouse wheel: fly faster/slower (big worlds need it).
    canvas.addEventListener('wheel', (e) => {
      if (!this.enabled) return; // [PLAYER]
      e.preventDefault();
      // [CAMERA SPEED] was: this.speedMultiplier *= ... (0.05x .. 50x)
      this.speed *= e.deltaY < 0 ? 1.25 : 0.8;
      this.speed = Math.min(Math.max(this.speed, MIN_SPEED), MAX_SPEED);
    }, { passive: false });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.yaw += (e.clientX - lastX) * 0.004;
      this.pitch -= (e.clientY - lastY) * 0.004;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch));
      lastX = e.clientX; lastY = e.clientY;
    });
  }

  // [WORLD SIZE] Called when the world size changes. Scales the camera's
  // position with the world, so you keep the same view of a bigger terrain.
  setWorldSize(worldSize) {
    const k = worldSize / this.worldSize;
    for (let i = 0; i < 3; i++) this.position[i] *= k;
    this.worldSize = worldSize;
    // [CAMERA SPEED] removed: this.speed = worldSize * 0.1 (the slider sets it)
  }

  // [SLOW KEY] Shift: 4x faster; Ctrl: 25% slower (x0.75).
  keyFactor() {
    const shift = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    const ctrl = this.keys.has('ControlLeft') || this.keys.has('ControlRight');
    return (shift ? 4 : 1) * (ctrl ? 0.75 : 1);
  }

  forward() {
    const cp = Math.cos(this.pitch);
    return [cp * Math.sin(this.yaw), Math.sin(this.pitch), -cp * Math.cos(this.yaw)];
  }

  update(dt) {
    if (!this.enabled) return; // [PLAYER]
    const f = this.forward();
    const right = [Math.cos(this.yaw), 0, Math.sin(this.yaw)];
    let speed = this.speed * this.keyFactor(); // [SLOW KEY] was: * (Shift ? 4 : 1) [CAMERA SPEED] no wheel multiplier
    const move = [0, 0, 0];
    const add = (v, s) => { move[0] += v[0] * s; move[1] += v[1] * s; move[2] += v[2] * s; };

    if (this.keys.has('KeyW')) add(f, 1);
    if (this.keys.has('KeyS')) add(f, -1);
    if (this.keys.has('KeyD')) add(right, 1);
    if (this.keys.has('KeyA')) add(right, -1);
    if (this.keys.has('KeyE')) add([0, 1, 0], 1);
    if (this.keys.has('KeyQ')) add([0, 1, 0], -1);

    for (let i = 0; i < 3; i++) this.position[i] += move[i] * speed * dt;
  }

  viewProjection(aspect, heightAboveGround = Infinity) { // [VEGETATION] heightAboveGround
    const f = this.forward();
    const p = this.position;
    const view = lookAt(p, [p[0] + f[0], p[1] + f[1], p[2] + f[2]], [0, 1, 0]);
    // [FRUSTUM CULLING] The far plane is now part of culling: chunks beyond
    // it are skipped. Was 20000 (effectively "never").
    // [WORLD SIZE] Was a fixed 4000; now 4x the world size, so the whole world
    // fits from nearby. The near plane grows with it: the depth buffer has
    // limited precision, spread between near and far, and a far/near ratio
    // that is too large makes distant hills flicker through each other
    // ("z-fighting").
    const far = this.worldSize * 4;
    // [VEGETATION] was: const near = far / 20000;
    const near = Math.min(far / 20000, Math.max(0.5, heightAboveGround * 0.5));
    const proj = perspective(this.fovY, aspect, near, far);
    return multiply(proj, view);
  }
}
