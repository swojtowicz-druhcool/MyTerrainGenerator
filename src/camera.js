// A simple "fly" camera: drag to look, WASD to move, Q/E for down/up.

import { lookAt, perspective, multiply } from './math.js';

export class FlyCamera {
  constructor(canvas) {
    this.position = [0, 520, 980];
    this.yaw = 0;       // radians, 0 = looking towards -Z
    this.pitch = -0.5;  // radians, negative = looking down
    this.speed = 150;   // world units per second
    this.keys = new Set();

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement) return;
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());

    // Pointer events cover mouse, pen and touch.
    let dragging = false, lastX = 0, lastY = 0;
    canvas.addEventListener('pointerdown', (e) => {
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.yaw += (e.clientX - lastX) * 0.004;
      this.pitch -= (e.clientY - lastY) * 0.004;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch));
      lastX = e.clientX; lastY = e.clientY;
    });
  }

  forward() {
    const cp = Math.cos(this.pitch);
    return [cp * Math.sin(this.yaw), Math.sin(this.pitch), -cp * Math.cos(this.yaw)];
  }

  update(dt) {
    const f = this.forward();
    const right = [Math.cos(this.yaw), 0, Math.sin(this.yaw)];
    let speed = this.speed * (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 4 : 1);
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

  viewProjection(aspect) {
    const f = this.forward();
    const p = this.position;
    const view = lookAt(p, [p[0] + f[0], p[1] + f[1], p[2] + f[2]], [0, 1, 0]);
    // [FRUSTUM CULLING] The far plane is now part of culling: chunks beyond
    // it are skipped. Was 20000 (effectively "never"); 4000 still covers the
    // whole 1024-wide terrain from nearby, and makes the frozen frustum a
    // sensible size to look at.
    const proj = perspective(60 * Math.PI / 180, aspect, 1, 4000);
    return multiply(proj, view);
  }
}
