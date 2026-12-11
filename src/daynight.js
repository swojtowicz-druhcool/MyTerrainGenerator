// =============================================================================
// [DAY/NIGHT] This whole file is new: WHERE the sun, moon and stars are.
// -----------------------------------------------------------------------------
// The sun's position comes from three numbers, like on the real Earth:
//
//   TIME OF DAY -> the HOUR ANGLE: the Earth turns 15 degrees per hour, so
//     the sun goes round its circle once a day (highest at noon, H = 0).
//   SEASON (day of the year) -> the DECLINATION: the Earth's axis is tilted
//     23.44 degrees, so over a year the sun's daily circle moves north and
//     south (high in summer, low in winter).
//   LATITUDE -> how that circle is tilted against your horizon. At the
//     equator the sun rises straight up; near the poles it circles low
//     (or never sets: try latitude 80 in summer).
//
//   sin(elevation) = sin(latitude) sin(declination)
//                  + cos(latitude) cos(declination) cos(hour angle)
//
// (We compute the whole direction, not just the elevation: below.)
//
// THE MOON goes round the same way, but lags behind the sun by its PHASE:
// new moon (0) = next to the sun, invisible; full moon (0.5) = opposite the
// sun: it rises at sunset and shines all night. How much of it is lit
// (illumination) = (1 - cos(phase angle)) / 2.
//
// THE STARS are fixed on the "celestial sphere", which turns around the
// celestial pole (near the Pole Star, `latitude` degrees above the north
// horizon) once a day. starMatrix turns a direction in the world into a
// direction on that sphere, so the sky shader can look the stars up.
//
// World axes here: x = east, y = up, z = south (so north = -z).
// =============================================================================

const RAD = Math.PI / 180;

// A direction in the world from an hour angle and declination at a latitude.
function skyDirection(hourAngle, declination, latitude) {
  const east = -Math.cos(declination) * Math.sin(hourAngle);
  const north = Math.cos(latitude) * Math.sin(declination) -
                Math.sin(latitude) * Math.cos(declination) * Math.cos(hourAngle);
  const up = Math.sin(latitude) * Math.sin(declination) +
             Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle);
  return [east, up, -north];
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// hours: 0..24, latitude: degrees, dayOfYear: 1..365, moonPhase: 0..1
export function celestial({ hours, latitude, dayOfYear, moonPhase }) {
  const lat = latitude * RAD;
  const declination = 23.44 * RAD * Math.sin(2 * Math.PI * (284 + dayOfYear) / 365);
  const hourAngle = (hours - 12) * 15 * RAD;
  const sunDir = skyDirection(hourAngle, declination, lat);

  // The moon lags behind the sun by its phase angle. Its path is roughly
  // the sun's, but a full moon sits on the OTHER side of the sky: high in
  // winter, low in summer (so its declination flips with the phase).
  const lag = moonPhase * 2 * Math.PI;
  const moonDir = skyDirection(hourAngle - lag, declination * Math.cos(lag), lat);
  const moonIllumination = (1 - Math.cos(lag)) / 2;

  // The celestial sphere's axes, in the world: P = the pole, A = the point
  // on the celestial equator that's due south at midnight (it turns with
  // the time), B completes the set. Rows of the matrix = A, B, P; WebGL
  // wants columns, so it's written transposed.
  const P = [0, Math.sin(lat), -Math.cos(lat)];
  const A = skyDirection(hourAngle, 0, lat);
  const B = cross(P, A);
  const starMatrix = [A[0], B[0], P[0], A[1], B[1], P[1], A[2], B[2], P[2]];

  return { sunDir, moonDir, moonIllumination, starMatrix };
}

// The old way ([SHADOWS]): sun direction straight from the two sliders.
export function sunFromAngles(elevationDeg, azimuthDeg) {
  const el = elevationDeg * RAD, az = azimuthDeg * RAD;
  return [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
}

// And back: elevation and azimuth (in the sliders' convention) of a direction.
export function anglesOf(dir) {
  const elevation = Math.asin(Math.max(-1, Math.min(1, dir[1]))) / RAD;
  let azimuth = Math.atan2(dir[2], dir[0]) / RAD;
  if (azimuth < 0) azimuth += 360;
  return { elevation, azimuth };
}

// Which light shines on the terrain: the sun while it's up (or just set),
// the moon once the sun is a degree below the horizon. The switch happens
// while both are (nearly) dark, so nothing pops. nightFade: 0 day .. 1 night,
// how much the moonlight fades in. night: how much the night sky shows.
export function mainLight(sunDir, moonDir) {
  const sunElevation = Math.asin(sunDir[1]) / RAD;
  const smooth = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
  const useMoon = sunElevation < -1 && moonDir[1] > 0;
  return {
    dir: useMoon ? moonDir : sunDir,
    useMoon,
    nightFade: smooth(-1, -6, sunElevation),
    night: smooth(2, -10, sunElevation),
  };
}
