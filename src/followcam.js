// =============================================================================
// [PLAYER] This whole file is new.
// -----------------------------------------------------------------------------
// An over-the-shoulder follow camera.
//
// The mouse turns the CAMERA (yaw, pitch) around the character; the
// character turns to face where it walks (player.js). The camera sits
//
//     pivot  = feet + up * shoulderHeight           (a point near the neck)
//     eye    = pivot - forward * distance + right * shoulderOffset
//
// so the character stands a little left of the centre of the screen and you
// look past its right shoulder. The pivot FOLLOWS the feet with a short lag
// (smoothing), so steps and small bumps don't shake the view.
//
// Two things keep the camera out of the ground:
//   - the eye is never below the ground under it (+ a margin): on a hillside
//     behind you it slides up;
//   - a few samples along the pivot -> eye line: if a hill is in between,
//     the camera moves in, in front of it (a "spring arm").
//
// Click the canvas to lock the mouse (Esc to free it); dragging also works.
// Mouse wheel: zoom in/out. Same interface as FlyCamera (position, yaw,
// pitch, fovY, viewProjection) so the renderer doesn't know the difference.
// =============================================================================

import { lookAt, perspective, multiply } from './math.js';

export class FollowCamera {
  constructor(canvas) {
    this.canvas = canvas;
    this.position = [0, 0, 0];
    this.yaw = 0;
    this.pitch = -0.15;
    this.fovY = 60 * Math.PI / 180;
    this.worldSize = 1024;
    this.enabled = false;

    this.distance = 4.0;        // metres behind the pivot (wheel changes it)
    this.minDistance = 1.2;
    this.maxDistance = 14;
    this.shoulderHeight = 1.6;  // pivot above the feet
    this.shoulderOffset = 0.55; // to the right: over the right shoulder
    this.sensitivity = 0.0025;
    this.pivot = null;          // smoothed pivot
    this.currentDistance = this.distance; // after the spring arm

    let dragging = false, lastX = 0, lastY = 0;
    const look = (dx, dy) => {
      this.yaw += dx * this.sensitivity;
      this.pitch -= dy * this.sensitivity;
      this.pitch = Math.max(-1.2, Math.min(0.9, this.pitch));
    };
    canvas.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return;
      if (document.pointerLockElement !== canvas && canvas.requestPointerLock) {
        // Some browsers return a promise that rejects (e.g. right after Esc).
        try { canvas.requestPointerLock()?.catch?.(() => {}); } catch { /* ignore */ }
      }
      dragging = true; lastX = e.clientX; lastY = e.clientY;
    });
    window.addEventListener('pointerup', () => { dragging = false; });
    window.addEventListener('mousemove', (e) => {
      if (!this.enabled) return;
      if (document.pointerLockElement === canvas) { look(e.movementX, e.movementY); return; }
      if (!dragging) return;
      look(e.clientX - lastX, e.clientY - lastY);
      lastX = e.clientX; lastY = e.clientY;
    });
    canvas.addEventListener('wheel', (e) => {
      if (!this.enabled) return;
      e.preventDefault();
      this.distance *= e.deltaY < 0 ? 0.88 : 1.14;
      this.distance = Math.min(Math.max(this.distance, this.minDistance), this.maxDistance);
    }, { passive: false });
  }

  setWorldSize(worldSize) { this.worldSize = worldSize; }

  forward() {
    const cp = Math.cos(this.pitch);
    return [cp * Math.sin(this.yaw), Math.sin(this.pitch), -cp * Math.cos(this.yaw)];
  }

  // Jump straight to the player (after a spawn), no smoothing.
  snap(player) {
    this.pivot = null;
    this.yaw = player.heading;
    this.pitch = -0.15;
  }

  // groundAt(x, z) -> metres. Runs after the player moved.
  update(dt, player, groundAt) {
    const p = player.position;
    const target = [p[0], p[1] + this.shoulderHeight, p[2]];
    if (!this.pivot) this.pivot = [...target];
    // Horizontal: tight (no lag sideways when you strafe); vertical: softer.
    const kh = 1 - Math.exp(-25 * dt), kv = 1 - Math.exp(-10 * dt);
    this.pivot[0] += (target[0] - this.pivot[0]) * kh;
    this.pivot[1] += (target[1] - this.pivot[1]) * kv;
    this.pivot[2] += (target[2] - this.pivot[2]) * kh;

    const f = this.forward();
    const right = [Math.cos(this.yaw), 0, Math.sin(this.yaw)];
    // Zoomed in close, the shoulder offset shrinks a little, else the
    // character slides off screen.
    const offset = this.shoulderOffset * Math.min(1, 0.4 + this.distance / 6);
    const base = [this.pivot[0] + right[0] * offset, this.pivot[1], this.pivot[2] + right[2] * offset];

    // Spring arm: walk back from the pivot; stop before the ground.
    const margin = 0.35;
    let want = this.distance;
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const d = this.distance * i / steps;
      const x = base[0] - f[0] * d, y = base[1] - f[1] * d, z = base[2] - f[2] * d;
      if (y < groundAt(x, z) + margin) { want = Math.max(this.minDistance * 0.5, d - this.distance / steps); break; }
    }
    // Move in fast, out slowly (no popping when you pass a bump).
    const k = want < this.currentDistance ? 1 - Math.exp(-30 * dt) : 1 - Math.exp(-4 * dt);
    this.currentDistance += (want - this.currentDistance) * k;

    const d = this.currentDistance;
    const eye = [base[0] - f[0] * d, base[1] - f[1] * d, base[2] - f[2] * d];
    eye[1] = Math.max(eye[1], groundAt(eye[0], eye[2]) + margin);
    this.position = eye;
  }

  viewProjection(aspect, heightAboveGround = Infinity) {
    const f = this.forward();
    const p = this.position;
    const view = lookAt(p, [p[0] + f[0], p[1] + f[1], p[2] + f[2]], [0, 1, 0]);
    const far = this.worldSize * 4;
    // Close to the character: a small near plane (the camera can be 1 m from
    // its shoulder). Smaller costs depth precision far away (see FlyCamera).
    const near = Math.min(far / 20000, 0.3);
    return multiply(perspective(this.fovY, aspect, near, far), view);
  }
}
