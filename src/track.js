/**
 * track.js — Shared analytic track model for Oval Thunder (single source of truth).
 *
 * A 2-mile-class "stadium" superspeedway: two long straights + two 180° banked turns.
 * Every module (world mesh, physics, AI, minimap, netcode) uses ONLY these functions,
 * so geometry, collision and racing lines can never drift apart.
 *
 * Coordinates (Three.js): +Y up. The track lies around the origin in the XZ plane.
 *   - Frontstretch is the straight at z = +R, cars drive toward +X there.
 *   - Cars run counter-clockwise seen from above => the infield is always on the driver's LEFT.
 *   - s = arc length along the centerline in metres, 0 at the start/finish line (x = 0, z = +R),
 *     increasing in the direction of travel, wrapping at TRACK.length.
 *   - d = lateral offset from the centerline in metres, POSITIVE = toward the outside wall,
 *     NEGATIVE = toward the infield. Racing surface spans d ∈ [-width/2, +width/2].
 *
 * Elevation: the INNER edge of the racing surface (d = -width/2) is at y = 0 everywhere.
 * The surface rises toward the outside wall by tan(bank). The apron (inside the racing
 * surface) and the infield grass are flat at y = 0.
 */

const DEG = Math.PI / 180;

export const TRACK = (() => {
  const halfStraight = 400;      // a: straights are 2a = 800 m long
  const radius = 250;            // R: centerline radius of each 180° turn
  const width = 20;              // racing surface width (m)
  const apronWidth = 10;         // flat apron inside the racing surface (m)
  const wallHeight = 1.25;       // SAFER barrier height above the outer edge (m)
  const fenceHeight = 6.5;       // catch fence above the wall (m)
  const bankTurn = 24 * DEG;     // banking in the middle of the turns
  const bankStraight = 5 * DEG;  // banking on the straights
  const transition = 140;        // metres over which banking ramps straight <-> turn
  const a = halfStraight, R = radius;
  const turnLen = Math.PI * R;
  const length = 4 * a + 2 * turnLen;
  // Segment boundaries along s (the four straight/turn junctions)
  const j1 = a;                  // end of frontstretch (part A) -> start of Turn 1-2
  const j2 = a + turnLen;        // end of Turn 1-2 -> start of backstretch
  const j3 = 3 * a + turnLen;    // end of backstretch -> start of Turn 3-4
  const j4 = 3 * a + 2 * turnLen;// end of Turn 3-4 -> start of frontstretch (part B)
  return {
    halfStraight, radius, width, apronWidth, wallHeight, fenceHeight,
    bankTurn, bankStraight, transition, turnLen, length,
    junctions: [j1, j2, j3, j4],
    innerEdge: -width / 2,
    outerEdge: width / 2,
    // Pit road / start line marker helpers
    startS: 0,
  };
})();

export function wrapS(s) {
  const L = TRACK.length;
  s %= L;
  return s < 0 ? s + L : s;
}

/** Signed distance (forward-positive) from s1 to s2 along the loop, in (-L/2, L/2]. */
export function deltaS(s1, s2) {
  const L = TRACK.length;
  let ds = wrapS(s2) - wrapS(s1);
  if (ds > L / 2) ds -= L;
  if (ds <= -L / 2) ds += L;
  return ds;
}

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** 0 on straights, 1 in turns, smooth transition across each junction. */
export function turnWeight(s) {
  s = wrapS(s);
  const [j1, j2, j3, j4] = TRACK.junctions;
  // u = signed distance INTO the nearest turn (positive inside a turn)
  let u;
  if (s >= j1 && s <= j2) u = Math.min(s - j1, j2 - s);
  else if (s >= j3 && s <= j4) u = Math.min(s - j3, j4 - s);
  else {
    const dists = [Math.abs(s - j1), Math.abs(s - j2), Math.abs(s - j3), Math.abs(s - j4),
      Math.abs(s + TRACK.length - j4), Math.abs(s - TRACK.length - j1)];
    u = -Math.min(...dists);
  }
  const T = TRACK.transition;
  return smoothstep(-T / 2, T / 2, u);
}

export function bankAt(s) {
  const w = turnWeight(s);
  return TRACK.bankStraight + (TRACK.bankTurn - TRACK.bankStraight) * w;
}

/** Centerline curvature (1/m, positive = turning left). 0 on straights, 1/R in turns (geometric, unsmoothed). */
export function curvatureAt(s) {
  s = wrapS(s);
  const [j1, j2, j3, j4] = TRACK.junctions;
  return (s >= j1 && s < j2) || (s >= j3 && s < j4) ? 1 / TRACK.radius : 0;
}

/**
 * Centerline frame at arc length s (horizontal plane, y not included).
 * Returns { x, z, tx, tz, nx, nz, seg } where (tx,tz) is the unit direction of travel and
 * (nx,nz) is the unit horizontal normal pointing OUTWARD (toward the wall).
 * seg: 0 frontstretch, 1 turn 1-2, 2 backstretch, 3 turn 3-4.
 */
export function centerAt(s, out = {}) {
  s = wrapS(s);
  const a = TRACK.halfStraight, R = TRACK.radius;
  const [j1, j2, j3, j4] = TRACK.junctions;
  if (s < j1 || s >= j4) {
    const x = s < j1 ? s : -a + (s - j4);
    out.x = x; out.z = R; out.tx = 1; out.tz = 0; out.nx = 0; out.nz = 1; out.seg = 0;
  } else if (s < j2) {
    const p = (s - j1) / R;
    const sp = Math.sin(p), cp = Math.cos(p);
    out.x = a + R * sp; out.z = R * cp; out.tx = cp; out.tz = -sp; out.nx = sp; out.nz = cp; out.seg = 1;
  } else if (s < j3) {
    out.x = a - (s - j2); out.z = -R; out.tx = -1; out.tz = 0; out.nx = 0; out.nz = -1; out.seg = 2;
  } else {
    const p = (s - j3) / R;
    const sp = Math.sin(p), cp = Math.cos(p);
    out.x = -a - R * sp; out.z = -R * cp; out.tx = -cp; out.tz = sp; out.nx = -sp; out.nz = -cp; out.seg = 3;
  }
  return out;
}

/**
 * Exact O(1) projection of a world XZ point onto the track.
 * Returns { s, d } — d is the signed lateral offset from the centerline (+ = outside).
 */
export function project(x, z, out = {}) {
  const a = TRACK.halfStraight, R = TRACK.radius, L = TRACK.length;
  const [j1, j2, j3] = TRACK.junctions;
  if (x >= -a && x <= a) {
    if (z >= 0) { out.s = x >= 0 ? x : L + x; out.d = z - R; }
    else { out.s = j2 + (a - x); out.d = -z - R; }
  } else if (x > a) {
    const vx = x - a, vz = z;
    out.d = Math.hypot(vx, vz) - R;
    out.s = j1 + R * Math.atan2(vx, vz);           // atan2 ∈ [0, π] since vx > 0
  } else {
    const vx = x + a, vz = z;
    out.d = Math.hypot(vx, vz) - R;
    out.s = j3 + R * Math.atan2(-vx, -vz);          // atan2 ∈ [0, π] since -vx > 0
  }
  out.s = wrapS(out.s);
  return out;
}

/** Height of the ground at track coords (s, d). Racing surface is banked; apron/infield flat. */
export function surfaceHeight(s, d) {
  const inner = TRACK.innerEdge;
  if (d <= inner) return 0;
  const dd = Math.min(d, TRACK.outerEdge);
  return (dd - inner) * Math.tan(bankAt(s));
}

/** World position of track coords (s, d) on the driving surface. */
export function worldFromTrack(s, d, out = {}) {
  const c = centerAt(s, _c);
  out.x = c.x + c.nx * d;
  out.z = c.z + c.nz * d;
  out.y = surfaceHeight(s, d);
  return out;
}

/** Height of the ground under an arbitrary world XZ point (convenience for physics/camera). */
export function groundHeightAt(x, z) {
  const p = project(x, z, _p);
  return surfaceHeight(p.s, p.d);
}

/**
 * Unit surface normal at (s, d) as { x, y, z }.
 * Includes lateral banking slope and the small longitudinal slope from banking transitions.
 */
export function surfaceNormal(s, d, out = {}) {
  const c = centerAt(s, _c);
  if (d <= TRACK.innerEdge || d > TRACK.outerEdge) {
    out.x = 0; out.y = 1; out.z = 0; return out;
  }
  const lat = Math.tan(bankAt(s));                         // dh/dd
  const eps = 1.0;
  const lon = (surfaceHeight(s + eps, d) - surfaceHeight(s - eps, d)) / (2 * eps); // dh/ds
  // In turns, 1 m of s at offset d is (R + d)/R metres of real arc length
  const k = curvatureAt(s);
  const lonScale = k > 0 ? 1 / (1 + d * k) : 1;
  const gx = c.nx * lat + c.tx * lon * lonScale;
  const gz = c.nz * lat + c.tz * lon * lonScale;
  const inv = 1 / Math.hypot(gx, 1, gz);
  out.x = -gx * inv; out.y = inv; out.z = -gz * inv;
  return out;
}

/**
 * Starting grid slot i (0 = pole). Two-wide rows behind the start/finish line.
 * Returns { s, d, x, y, z, yaw } — yaw follows the car convention in SPEC.md
 * (forward = (sin yaw, 0, cos yaw)), so on the frontstretch yaw = π/2.
 */
export function gridSlot(i) {
  const row = Math.floor(i / 2);
  const col = i % 2;
  const s = wrapS(-12 - row * 11);
  const d = col === 0 ? -3.2 : 3.2;           // inside lane / outside lane
  const p = worldFromTrack(s, d, {});
  const c = centerAt(s, {});
  return { s, d, x: p.x, y: p.y, z: p.z, yaw: Math.atan2(c.tx, c.tz) };
}

/** Sample the centerline as an array of {s,x,z} points (for minimaps / meshes). */
export function sampleCenterline(step = 5) {
  const pts = [];
  for (let s = 0; s < TRACK.length; s += step) {
    const c = centerAt(s, {});
    pts.push({ s, x: c.x, z: c.z });
  }
  return pts;
}

const _c = {};
const _p = {};
