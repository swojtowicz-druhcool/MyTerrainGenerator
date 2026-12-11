// =============================================================================
// [FRUSTUM CULLING] This whole file is new.
// -----------------------------------------------------------------------------
// The camera sees a truncated pyramid called the "view frustum", bounded by
// 6 planes: left, right, bottom, top, near, far. Anything completely outside
// it can't appear on screen, so we don't even ask the GPU to draw it.
//
//                 far plane
//            +-----------------+
//             \               /
//              \   visible   /      chunk boxes fully outside one of
//               \           /       the 6 planes are skipped ("culled")
//                +---------+
//                near plane
//                    ^ camera
//
// The GPU would also throw those triangles away (it "clips" them), but only
// after running the vertex shader on every one of their vertices. Culling a
// whole chunk on the CPU with one box test is much cheaper.
// =============================================================================

// Extract the 6 frustum planes from a view-projection matrix
// (Gribb & Hartmann method).
//
// A point p is on screen when, after multiplying by the matrix, its clip
// coordinates satisfy  -w <= x <= w,  -w <= y <= w,  -w <= z <= w.
// Each of those 6 inequalities, rewritten in world space, is a plane:
// for example "x >= -w" becomes  (row3 + row0) . p >= 0.
//
// Returns 6 planes as [a, b, c, d], where a point (x, y, z) is INSIDE the plane
// when a*x + b*y + c*z + d >= 0 (the normals point into the frustum).
export function extractFrustumPlanes(m) {
  // m is column-major: row r = (m[r], m[4 + r], m[8 + r], m[12 + r])
  const row = (r) => [m[r], m[4 + r], m[8 + r], m[12 + r]];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]];
  return [
    add(r3, r0), // left
    sub(r3, r0), // right
    add(r3, r1), // bottom
    sub(r3, r1), // top
    add(r3, r2), // near
    sub(r3, r2), // far
  ];
}

// Is an axis-aligned box (min/max corners) at least partly inside the frustum?
//
// For each plane we only check ONE corner of the box: the "positive vertex",
// the corner that lies furthest along the plane's normal. If even that corner
// is outside, the whole box is outside, and we can stop.
//
// This is conservative: a box near a frustum corner can pass all 6 tests
// while being just outside. That's fine; we draw a little extra, never too little.
export function boxInFrustum(planes, min, max) {
  for (const [a, b, c, d] of planes) {
    const px = a >= 0 ? max[0] : min[0];
    const py = b >= 0 ? max[1] : min[1];
    const pz = c >= 0 ? max[2] : min[2];
    if (a * px + b * py + c * pz + d < 0) return false; // fully outside this plane
  }
  return true;
}
