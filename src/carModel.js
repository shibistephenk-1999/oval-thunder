/**
 * carModel.js — Sculpted modern stock-car factory & per-frame visual updater.
 *
 * Conventions (SPEC.md):
 *  - Local axes: +Z forward, +Y up, +X = driver's LEFT.
 *  - Origin at ground contact center (y = 0 at tyre patch, midway between axles).
 *  - Length 5.10 m, width 1.95 m, height 1.30 m, wheelbase 2.79 m, track 1.60 m, wheel radius 0.34 m.
 *  - Original fictional branding only.
 */

import * as THREE from './vendor/three.module.js';

export const CAR_LIVERIES = [
  { color: '#0c1b33', accent: '#ffbe0b', secondary: '#0072ff', highlight: '#dc2626', number: '88', sponsor: 'APEX VOLT' },
  { color: '#111827', accent: '#facc15', secondary: '#dc2626', highlight: '#ffffff', number: '24', sponsor: 'VOLTLINE' },
  { color: '#1d4ed8', accent: '#f8fafc', secondary: '#38bdf8', highlight: '#ef4444', number: '48', sponsor: 'STRATOS OIL' },
  { color: '#ea580c', accent: '#18181b', secondary: '#fbbf24', highlight: '#ffffff', number: '18', sponsor: 'IGNITE FUEL' },
  { color: '#065f46', accent: '#f8fafc', secondary: '#10b981', highlight: '#facc15', number: '12', sponsor: 'APEX BRAKE' },
  { color: '#4c1d95', accent: '#22d3ee', secondary: '#7c3aed', highlight: '#f8fafc', number: '11', sponsor: 'TURBOPULSE' },
  { color: '#eab308', accent: '#111827', secondary: '#dc2626', highlight: '#ffffff', number: '22', sponsor: 'TITAN TOOLS' },
  { color: '#9f1239', accent: '#e2e8f0', secondary: '#f43f5e', highlight: '#facc15', number: '09', sponsor: 'REDLINE TIRES' },
  { color: '#0369a1', accent: '#fbbf24', secondary: '#0ea5e9', highlight: '#ffffff', number: '42', sponsor: 'SUMMIT POWER' },
  { color: '#f1f5f9', accent: '#dc2626', secondary: '#1e293b', highlight: '#0072ff', number: '04', sponsor: 'NORTHSTAR' },
  { color: '#0f766e', accent: '#f8fafc', secondary: '#14b8a6', highlight: '#facc15', number: '19', sponsor: 'VORTEX AERO' },
  { color: '#1e293b', accent: '#84cc16', secondary: '#334155', highlight: '#f8fafc', number: '99', sponsor: 'KINETIC LAB' },
];

const WHEEL_RADIUS = 0.34;
const WHEEL_WIDTH = 0.31;
const HALF_WHEELBASE = 1.395; // 2.79 / 2
const HALF_TRACK = 0.80;      // 1.60 / 2
const MAX_STEER_RAD = 0.35;

// Shared geometries/materials initialized lazily once
let _shared = null;

// ---------------------------------------------------------------------------
// Geometry builder helpers
// ---------------------------------------------------------------------------

function createMeshBuilder() {
  const pos = [];
  const uv = [];
  const idx = [];
  let vCount = 0;

  function addVert(x, y, z, u, v) {
    pos.push(x, y, z);
    uv.push(u, v);
    return vCount++;
  }

  // CCW quad facing (p10 - p00) x (p01 - p00)
  function addQuad(p00, p10, p11, p01, u00, u10, u11, u01) {
    const a = addVert(p00[0], p00[1], p00[2], u00[0], u00[1]);
    const b = addVert(p10[0], p10[1], p10[2], u10[0], u10[1]);
    const c = addVert(p11[0], p11[1], p11[2], u11[0], u11[1]);
    const d = addVert(p01[0], p01[1], p01[2], u01[0], u01[1]);
    idx.push(a, b, c, a, c, d);
  }

  function addTri(p0, p1, p2, u0, u1, u2) {
    const a = addVert(p0[0], p0[1], p0[2], u0[0], u0[1]);
    const b = addVert(p1[0], p1[1], p1[2], u1[0], u1[1]);
    const c = addVert(p2[0], p2[1], p2[2], u2[0], u2[1]);
    idx.push(a, b, c);
  }

  function build() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  }

  return { addQuad, addTri, build };
}

function mergeBufferGeometries(geos) {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geos) {
    const p = g.getAttribute('position');
    totalVerts += p.count;
    totalIdx += g.index ? g.index.count : p.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;
  for (const g of geos) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const u = g.getAttribute('uv');
    positions.set(p.array, vOff * 3);
    normals.set(n.array, vOff * 3);
    if (u) {
      uvs.set(u.array, vOff * 2);
    }
    if (g.index) {
      const src = g.index.array;
      for (let i = 0; i < src.length; i++) indices[iOff + i] = src[i] + vOff;
      iOff += src.length;
    } else {
      for (let i = 0; i < p.count; i++) indices[iOff + i] = vOff + i;
      iOff += p.count;
    }
    vOff += p.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

function transformed(geo, mat4) {
  geo.applyMatrix4(mat4);
  return geo;
}

function makeTubeBetween(a, b, r, segs = 6) {
  const va = new THREE.Vector3(a[0], a[1], a[2]);
  const vb = new THREE.Vector3(b[0], b[1], b[2]);
  const dir = vb.clone().sub(va);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(r, r, len, segs, 1);
  const mid = va.clone().add(vb).multiplyScalar(0.5);
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
  geo.applyMatrix4(m);
  return geo;
}

// ---------------------------------------------------------------------------
// Sculpted Stock-Car Body Geometry
//
// Livery UV Atlas (1024x1024):
//  - Top (Hood + Roof + Rear Deck):  u in [0.00, 0.50], v in [0.50, 1.00]
//  - Front Nose / Grille:            u in [0.50, 0.75], v in [0.50, 0.75]
//  - Rear Fascia / Bumper:           u in [0.75, 1.00], v in [0.50, 0.75]
//  - Accent / Pillar strip:          u in [0.50, 1.00], v in [0.75, 1.00]
//  - Left Side (+X, driver side):    u in [0.00, 1.00], v in [0.25, 0.50]
//  - Right Side (-X, pass side):     u in [0.00, 1.00], v in [0.00, 0.25]
// ---------------------------------------------------------------------------

// Longitudinal profile stations [z, halfW, yBot, yBelt, yDeckMid]
const BODY_STATIONS = [
  [-2.55, 0.85, 0.27, 0.89, 0.90],
  [-2.38, 0.93, 0.21, 0.91, 0.92],
  [-2.05, 0.965, 0.16, 0.91, 0.93],
  [-1.80, 0.975, 0.15, 0.91, 0.93],
  [-1.68, 0.980, 0.44, 0.91, 0.93], // rear arch back edge
  [-1.54, 0.985, 0.67, 0.90, 0.93],
  [-1.395, 0.985, 0.73, 0.90, 0.93], // rear axle center
  [-1.25, 0.980, 0.67, 0.89, 0.92],
  [-1.08, 0.970, 0.44, 0.88, 0.91], // rear arch front edge
  [-0.96, 0.955, 0.14, 0.88, 0.91],
  [-0.45, 0.945, 0.14, 0.86, 0.89], // mid door
  [+0.15, 0.945, 0.14, 0.85, 0.88],
  [+0.68, 0.955, 0.14, 0.83, 0.87],
  [+0.96, 0.968, 0.14, 0.82, 0.86],
  [+1.08, 0.975, 0.44, 0.81, 0.85], // front arch back edge
  [+1.25, 0.982, 0.67, 0.80, 0.84],
  [+1.395, 0.985, 0.73, 0.79, 0.84], // front axle center
  [+1.54, 0.980, 0.67, 0.77, 0.82],
  [+1.68, 0.970, 0.44, 0.75, 0.80], // front arch front edge
  [+1.82, 0.955, 0.13, 0.73, 0.78],
  [+2.12, 0.915, 0.12, 0.65, 0.71],
  [+2.36, 0.855, 0.12, 0.54, 0.60],
  [+2.50, 0.785, 0.13, 0.41, 0.45],
  [+2.55, 0.720, 0.16, 0.30, 0.32],
];

function buildSculptedBodyGeometry() {
  const mb = createMeshBuilder();
  const N = BODY_STATIONS.length;
  const zMin = -2.55;
  const zMax = 2.55;
  const zSpan = zMax - zMin;

  // Helper: map z to [0..1] along length
  const tz = (z) => (z - zMin) / zSpan;

  // 1) Left (+X) & Right (-X) sculpted body sides (3 vertical bands for rounded tumblehome/fender)
  const vBands = [0.0, 0.35, 0.72, 1.0];
  const xBulge = [0.955, 1.0, 0.995, 0.945]; // curved door/fender crown

  for (let i = 0; i < N - 1; i++) {
    const s0 = BODY_STATIONS[i];
    const s1 = BODY_STATIONS[i + 1];
    const u0 = tz(s0[0]);
    const u1 = tz(s1[0]);

    for (let b = 0; b < vBands.length - 1; b++) {
      const f0 = vBands[b];
      const f1 = vBands[b + 1];
      const bx0 = xBulge[b];
      const bx1 = xBulge[b + 1];

      const y00 = s0[2] + (s0[3] - s0[2]) * f0;
      const y01 = s0[2] + (s0[3] - s0[2]) * f1;
      const y10 = s1[2] + (s1[3] - s1[2]) * f0;
      const y11 = s1[2] + (s1[3] - s1[2]) * f1;

      const x00 = s0[1] * bx0;
      const x01 = s0[1] * bx1;
      const x10 = s1[1] * bx0;
      const x11 = s1[1] * bx1;

      // Left side (+X): looking at left side from +X, front (+Z) is on the LEFT, rear (-Z) on RIGHT
      // Map front (+Z, tz=1) to u=0.02 and rear (-Z, tz=0) to u=0.98 so door numbers read left-to-right!
      const lu0 = 0.98 - u0 * 0.96;
      const lu1 = 0.98 - u1 * 0.96;
      const lv0 = 0.25 + (y00 - 0.10) / 0.86 * 0.24;
      const lv1 = 0.25 + (y01 - 0.10) / 0.86 * 0.24;
      const lv10 = 0.25 + (y10 - 0.10) / 0.86 * 0.24;
      const lv11 = 0.25 + (y11 - 0.10) / 0.86 * 0.24;

      // Outward +X normal: p00 -> p01 (+Y) -> p11 -> p10 (+Z)
      mb.addQuad(
        [x00, y00, s0[0]],
        [x01, y01, s0[0]],
        [x11, y11, s1[0]],
        [x10, y10, s1[0]],
        [lu0, lv0],
        [lu0, lv1],
        [lu1, lv11],
        [lu1, lv10]
      );

      // Right side (-X): looking at right side from -X, rear (-Z) is LEFT, front (+Z) is RIGHT
      // Map rear (tz=0) to u=0.02 and front (tz=1) to u=0.98 so door numbers ALSO read left-to-right!
      const ru0 = 0.02 + u0 * 0.96;
      const ru1 = 0.02 + u1 * 0.96;
      const rv0 = 0.00 + (y00 - 0.10) / 0.86 * 0.24;
      const rv1 = 0.00 + (y01 - 0.10) / 0.86 * 0.24;
      const rv10 = 0.00 + (y10 - 0.10) / 0.86 * 0.24;
      const rv11 = 0.00 + (y11 - 0.10) / 0.86 * 0.24;

      // Outward -X normal: p00 -> p10 (+Z) -> p11 -> p01 (+Y)
      mb.addQuad(
        [-x00, y00, s0[0]],
        [-x10, y10, s1[0]],
        [-x11, y11, s1[0]],
        [-x01, y01, s0[0]],
        [ru0, rv0],
        [ru1, rv10],
        [ru1, rv11],
        [ru0, rv1]
      );
    }
  }

  // 2) Sculpted Top Surface (Hood, Belt Shoulders, Rear Trunk Deck)
  // Top UV atlas: u in [0.02, 0.48] (-X right to +X left -> looking from above with front UP: v=1 is front)
  const topCols = [-1.0, -0.65, 0.0, 0.65, 1.0];
  const topCrown = [0.0, 0.65, 1.0, 0.65, 0.0];

  for (let i = 0; i < N - 1; i++) {
    const s0 = BODY_STATIONS[i];
    const s1 = BODY_STATIONS[i + 1];
    const zMid = 0.5 * (s0[0] + s1[0]);
    const inCabin = zMid > -1.25 && zMid < 0.78;

    const v0 = 0.51 + tz(s0[0]) * 0.48;
    const v1 = 0.51 + tz(s1[0]) * 0.48;

    for (let c = 0; c < topCols.length - 1; c++) {
      // Leave center cockpit open where glass & roof sit (only keep thin fender shoulders in cabin)
      if (inCabin && (c === 1 || c === 2)) continue;

      const f0 = topCols[c];
      const f1 = topCols[c + 1];
      const w0 = s0[1] * 0.945;
      const w1 = s1[1] * 0.945;

      const x00 = f0 * w0, x01 = f1 * w0;
      const x10 = f0 * w1, x11 = f1 * w1;

      const y00 = s0[3] + (s0[4] - s0[3]) * topCrown[c];
      const y01 = s0[3] + (s0[4] - s0[3]) * topCrown[c + 1];
      const y10 = s1[3] + (s1[4] - s1[3]) * topCrown[c];
      const y11 = s1[3] + (s1[4] - s1[3]) * topCrown[c + 1];

      // Looking down from +Y with front (+Z) at top of canvas (v=1), driver's left (+X) is on the LEFT (u=0.02)
      const tu00 = 0.25 - (x00 / 1.02) * 0.23;
      const tu01 = 0.25 - (x01 / 1.02) * 0.23;
      const tu10 = 0.25 - (x10 / 1.02) * 0.23;
      const tu11 = 0.25 - (x11 / 1.02) * 0.23;

      // Normal +Y: p00 -> p10 (+Z) -> p11 -> p01 (+X)
      mb.addQuad(
        [x00, y00, s0[0]],
        [x10, y10, s1[0]],
        [x11, y11, s1[0]],
        [x01, y01, s0[0]],
        [tu00, v0],
        [tu10, v1],
        [tu11, v1],
        [tu01, v0]
      );
    }
  }

  // 3) Sculpted Domed Roof Panel (z in [-0.66, +0.34]) — maps right onto Top UV roof region!
  const roofZ = [-0.66, -0.35, -0.05, +0.18, +0.34];
  const roofW = [0.64, 0.63, 0.62, 0.61, 0.60];
  const roofY = [1.26, 1.295, 1.30, 1.285, 1.25];
  const rCols = [-1.0, -0.5, 0.0, 0.5, 1.0];
  const rArch = [-0.035, 0.0, 0.015, 0.0, -0.035];

  for (let i = 0; i < roofZ.length - 1; i++) {
    const v0 = 0.51 + tz(roofZ[i]) * 0.48;
    const v1 = 0.51 + tz(roofZ[i + 1]) * 0.48;
    for (let c = 0; c < rCols.length - 1; c++) {
      const x00 = rCols[c] * roofW[i], x01 = rCols[c + 1] * roofW[i];
      const x10 = rCols[c] * roofW[i + 1], x11 = rCols[c + 1] * roofW[i + 1];
      const y00 = roofY[i] + rArch[c], y01 = roofY[i] + rArch[c + 1];
      const y10 = roofY[i + 1] + rArch[c], y11 = roofY[i + 1] + rArch[c + 1];

      const tu00 = 0.25 - (x00 / 1.02) * 0.23;
      const tu01 = 0.25 - (x01 / 1.02) * 0.23;
      const tu10 = 0.25 - (x10 / 1.02) * 0.23;
      const tu11 = 0.25 - (x11 / 1.02) * 0.23;

      mb.addQuad(
        [x00, y00, roofZ[i]],
        [x10, y10, roofZ[i + 1]],
        [x11, y11, roofZ[i + 1]],
        [x01, y01, roofZ[i]],
        [tu00, v0],
        [tu10, v1],
        [tu11, v1],
        [tu01, v0]
      );
    }
  }

  // 4) Painted A-Pillars & Swept C-Pillars (Sail Panels) connecting Roof to Beltline
  const pUV = [0.60, 0.85];
  const pUV2 = [0.65, 0.85];
  const pUV3 = [0.65, 0.90];
  const pUV4 = [0.60, 0.90];

  for (const side of [1, -1]) {
    // A-pillar outer face
    const aBotOut = [side * 0.82, 0.83, 0.86];
    const aBotIn = [side * 0.74, 0.84, 0.83];
    const aTopOut = [side * 0.60, 1.215, 0.34];
    const aTopIn = [side * 0.54, 1.225, 0.34];
    if (side > 0) {
      mb.addQuad(aBotOut, aTopOut, aTopIn, aBotIn, pUV, pUV2, pUV3, pUV4);
      mb.addQuad(aBotIn, aTopIn, aTopOut, aBotOut, pUV, pUV2, pUV3, pUV4);
    } else {
      mb.addQuad(aBotIn, aTopIn, aTopOut, aBotOut, pUV, pUV2, pUV3, pUV4);
      mb.addQuad(aBotOut, aTopOut, aTopIn, aBotIn, pUV, pUV2, pUV3, pUV4);
    }

    // Swept C-pillar / sail panel (classic stock-car muscular rear pillar)
    const cTopF = [side * 0.63, 1.23, -0.50];
    const cTopR = [side * 0.64, 1.225, -0.66];
    const cBotF = [side * 0.86, 0.87, -0.92];
    const cBotR = [side * 0.86, 0.89, -1.48];
    const cTopIn = [side * 0.57, 1.24, -0.66];
    const cBotIn = [side * 0.72, 0.91, -1.48];

    if (side > 0) {
      mb.addQuad(cBotR, cTopR, cTopF, cBotF, pUV, pUV2, pUV3, pUV4);
      mb.addQuad(cBotR, cBotIn, cTopIn, cTopR, pUV, pUV2, pUV3, pUV4);
    } else {
      mb.addQuad(cBotF, cTopF, cTopR, cBotR, pUV, pUV2, pUV3, pUV4);
      mb.addQuad(cTopR, cTopIn, cBotIn, cBotR, pUV, pUV2, pUV3, pUV4);
    }
  }

  // 5) Front Nose Fascia Cap (z = +2.55, facing +Z) -> Front UV [0.51..0.74, 0.51..0.74]
  const fSt = BODY_STATIONS[N - 1];
  const fPrev = BODY_STATIONS[N - 2];
  const fCols = [-1.0, -0.5, 0.0, 0.5, 1.0];
  const fZPush = [0.0, 0.035, 0.055, 0.035, 0.0]; // slight aerodynamic nose point

  for (let c = 0; c < fCols.length - 1; c++) {
    const x0 = fCols[c] * fSt[1] * 0.95;
    const x1 = fCols[c + 1] * fSt[1] * 0.95;
    const z0 = fSt[0] + fZPush[c];
    const z1 = fSt[0] + fZPush[c + 1];
    const u0 = 0.625 + (fCols[c] * 0.115);
    const u1 = 0.625 + (fCols[c + 1] * 0.115);

    // Lower nose grille face
    mb.addQuad(
      [x0, fSt[2], z0],
      [x1, fSt[2], z1],
      [x1, fSt[3], z1],
      [x0, fSt[3], z0],
      [u0, 0.51],
      [u1, 0.51],
      [u1, 0.64],
      [u0, 0.64]
    );
    // Upper sloped headlight/emblem fascia bridge to station N-2
    const px0 = fCols[c] * fPrev[1] * 0.945;
    const px1 = fCols[c + 1] * fPrev[1] * 0.945;
    mb.addQuad(
      [x0, fSt[3], z0],
      [x1, fSt[3], z1],
      [px1, fPrev[3], fPrev[0]],
      [px0, fPrev[3], fPrev[0]],
      [u0, 0.64],
      [u1, 0.64],
      [u1, 0.74],
      [u0, 0.74]
    );
  }

  // 6) Rear Fascia / Tail Cap (z = -2.55, facing -Z) -> Rear UV [0.76..0.99, 0.51..0.74]
  const rSt = BODY_STATIONS[0];
  for (let c = 0; c < fCols.length - 1; c++) {
    const x0 = fCols[c] * rSt[1] * 0.95;
    const x1 = fCols[c + 1] * rSt[1] * 0.95;
    const z0 = rSt[0] - fZPush[c] * 0.4;
    const z1 = rSt[0] - fZPush[c + 1] * 0.4;
    // Looking at rear from -Z: +X (driver's left) is on the LEFT (u = 0.76), -X on RIGHT (u = 0.99)
    const u0 = 0.875 - (fCols[c] * 0.115);
    const u1 = 0.875 - (fCols[c + 1] * 0.115);

    // Outward -Z normal: p00 -> p01 (+Y) -> p11 -> p10 (+X)
    mb.addQuad(
      [x0, rSt[2], z0],
      [x0, rSt[3], z0],
      [x1, rSt[3], z1],
      [x1, rSt[2], z1],
      [u0, 0.51],
      [u0, 0.74],
      [u1, 0.74],
      [u1, 0.51]
    );
  }

  // 7) Flat Underbody Floor Pan (prevents seeing through car from low angles)
  const uFlat = [0.85, 0.85];
  mb.addQuad(
    [-0.86, 0.13, -2.35],
    [+0.86, 0.13, -2.35],
    [+0.86, 0.13, +2.35],
    [-0.86, 0.13, +2.35],
    uFlat, uFlat, uFlat, uFlat
  );

  return mb.build();
}

// ---------------------------------------------------------------------------
// Greenhouse Glass (Windshield, Rear Fastback Glass, Side Windows)
// ---------------------------------------------------------------------------

function buildGlassGeometry() {
  const mb = createMeshBuilder();
  const u00 = [0, 0], u10 = [1, 0], u11 = [1, 1], u01 = [0, 1];

  // Front windshield (curved slightly across 4 segments)
  const cols = [-1.0, -0.5, 0.0, 0.5, 1.0];
  const arch = [-0.03, 0.0, 0.015, 0.0, -0.03];
  const zPush = [0.0, 0.04, 0.06, 0.04, 0.0];
  for (let c = 0; c < cols.length - 1; c++) {
    const bx0 = cols[c] * 0.76, bx1 = cols[c + 1] * 0.76;
    const tx0 = cols[c] * 0.56, tx1 = cols[c + 1] * 0.56;
    const bz0 = 0.84 + zPush[c], bz1 = 0.84 + zPush[c + 1];
    const tz0 = 0.34 + zPush[c] * 0.5, tz1 = 0.34 + zPush[c + 1] * 0.5;
    const by0 = 0.83 + arch[c] * 0.5, by1 = 0.83 + arch[c + 1] * 0.5;
    const ty0 = 1.235 + arch[c], ty1 = 1.235 + arch[c + 1];

    // Facing +Z / +Y
    mb.addQuad(
      [bx0, by0, bz0],
      [bx1, by1, bz1],
      [tx1, ty1, tz1],
      [tx0, ty0, tz0],
      u00, u10, u11, u01
    );
  }

  // Rear fastback glass (from roof rear z=-0.65 down to rear deck z=-1.52)
  for (let c = 0; c < cols.length - 1; c++) {
    const tx0 = cols[c] * 0.59, tx1 = cols[c + 1] * 0.59;
    const bx0 = cols[c] * 0.74, bx1 = cols[c + 1] * 0.74;
    const ty0 = 1.235 + arch[c], ty1 = 1.235 + arch[c + 1];
    const by0 = 0.91 + arch[c] * 0.4, by1 = 0.91 + arch[c + 1] * 0.4;

    // Facing -Z / +Y
    mb.addQuad(
      [bx0, by0, -1.52],
      [tx0, ty0, -0.65],
      [tx1, ty1, -0.65],
      [bx1, by1, -1.52],
      u00, u01, u11, u10
    );
  }

  // Side windows (quarter window + partial rear vent on both sides; driver side open front half for net)
  for (const side of [1, -1]) {
    const frontZ = side > 0 ? -0.15 : 0.72; // driver side open in front (window net), pass side full lexan
    const bF = [side * 0.84, 0.85, frontZ];
    const bR = [side * 0.85, 0.87, -0.90];
    const tF = [side * 0.61, 1.22, Math.min(0.32, frontZ)];
    const tR = [side * 0.62, 1.225, -0.52];

    if (side > 0) {
      mb.addQuad(bR, tR, tF, bF, u00, u01, u11, u10);
    } else {
      mb.addQuad(bF, tF, tR, bR, u00, u01, u11, u10);
    }
  }

  return mb.build();
}

// ---------------------------------------------------------------------------
// Interior, Roll Cage & Driver Helmet (visible through tinted glass)
// ---------------------------------------------------------------------------

function buildInteriorGeometry() {
  const parts = [];
  const m = new THREE.Matrix4();

  // Dark cockpit tub & dashboard
  parts.push(transformed(new THREE.BoxGeometry(1.36, 0.34, 1.85), m.makeTranslation(0, 0.42, -0.25)));
  parts.push(transformed(new THREE.BoxGeometry(1.42, 0.24, 0.42), m.makeTranslation(0, 0.72, 0.62)));

  // Racing bucket seat (driver sits on +X side = driver's LEFT)
  parts.push(transformed(new THREE.BoxGeometry(0.46, 0.62, 0.14), m.makeTranslation(0.34, 0.72, -0.46)));
  parts.push(transformed(new THREE.BoxGeometry(0.48, 0.14, 0.48), m.makeTranslation(0.34, 0.45, -0.24)));

  // Steering wheel & column
  const sw = new THREE.TorusGeometry(0.14, 0.022, 6, 14);
  sw.rotateX(0.35);
  sw.translate(0.34, 0.82, 0.28);
  parts.push(sw);
  parts.push(makeTubeBetween([0.34, 0.74, 0.60], [0.34, 0.82, 0.28], 0.022, 6));

  // Driver shoulders + helmet (placed behind cockpitAnchor at z = -0.32 so cockpit cam never clips it)
  parts.push(transformed(new THREE.BoxGeometry(0.38, 0.24, 0.20), m.makeTranslation(0.34, 0.77, -0.32)));
  const helmet = new THREE.SphereGeometry(0.145, 12, 10);
  helmet.scale(0.95, 1.0, 1.12);
  helmet.translate(0.34, 0.99, -0.31);
  parts.push(helmet);

  // Tubular steel roll cage (A-pillars, B-hoop, roof halo, rear down-bars, side door bars)
  const r = 0.026;
  for (const s of [1, -1]) {
    // A-pillar cage leg
    parts.push(makeTubeBetween([s * 0.72, 0.62, 0.72], [s * 0.53, 1.19, 0.30], r));
    // Roof side bar
    parts.push(makeTubeBetween([s * 0.53, 1.19, 0.30], [s * 0.55, 1.20, -0.58], r));
    // Main hoop vertical leg
    parts.push(makeTubeBetween([s * 0.55, 1.20, -0.58], [s * 0.68, 0.48, -0.58], r));
    // Rear diagonal down-bar
    parts.push(makeTubeBetween([s * 0.55, 1.20, -0.58], [s * 0.62, 0.65, -1.35], r));
    // Nascar-style side door bars
    parts.push(makeTubeBetween([s * 0.74, 0.66, 0.55], [s * 0.72, 0.66, -0.55], r * 0.85));
  }
  // Overhead crossbars & main hoop diagonal
  parts.push(makeTubeBetween([-0.53, 1.19, 0.30], [0.53, 1.19, 0.30], r));
  parts.push(makeTubeBetween([-0.55, 1.20, -0.58], [0.55, 1.20, -0.58], r));
  parts.push(makeTubeBetween([0.55, 1.20, -0.58], [-0.65, 0.52, -0.58], r * 0.85));

  // Driver-side safety window net (thin crisscrossed straps on +X opening)
  for (let i = 0; i < 4; i++) {
    const z = 0.0 + i * 0.14;
    parts.push(makeTubeBetween([0.78, 0.86, z], [0.63, 1.18, Math.min(0.30, z - 0.04)], 0.008, 4));
  }
  for (let j = 0; j < 3; j++) {
    const y = 0.94 + j * 0.09;
    const x = 0.76 - j * 0.045;
    parts.push(makeTubeBetween([x, y, -0.05], [x, y, 0.45], 0.008, 4));
  }

  return mergeBufferGeometries(parts);
}

// ---------------------------------------------------------------------------
// Carbon-Fiber Aero Trim (Rear Spoiler, Side Skirts, Wheel Wells, Exhaust, Roof Rails)
// ---------------------------------------------------------------------------

function buildAeroTrimGeometry() {
  const parts = [];
  const m = new THREE.Matrix4();

  // Rear blade spoiler + angled clear/carbon lip + vertical mounting struts
  const spoiler = new THREE.BoxGeometry(1.72, 0.17, 0.04);
  spoiler.rotateX(-0.22);
  spoiler.translate(0, 0.985, -2.50);
  parts.push(spoiler);

  for (const sx of [-0.62, -0.22, 0.22, 0.62]) {
    parts.push(transformed(new THREE.BoxGeometry(0.025, 0.14, 0.18), m.makeTranslation(sx, 0.95, -2.42)));
  }

  // Side skirts along lower rockers
  for (const s of [1, -1]) {
    parts.push(transformed(new THREE.BoxGeometry(0.06, 0.06, 1.98), m.makeTranslation(s * 0.945, 0.12, 0.0)));
  }

  // Right-side twin side-exit racing exhaust pipes (-X side, classic stock-car look)
  for (const ez of [-0.28, -0.10]) {
    parts.push(transformed(new THREE.BoxGeometry(0.07, 0.055, 0.13), m.makeTranslation(-0.96, 0.17, ez)));
  }

  // Longitudinal aero roof rails (2 subtle shark-fin strips)
  for (const s of [1, -1]) {
    parts.push(transformed(new THREE.BoxGeometry(0.025, 0.025, 0.96), m.makeTranslation(s * 0.56, 1.29, -0.16)));
  }

  // Rear lower aerodynamic diffuser strakes
  parts.push(transformed(new THREE.BoxGeometry(1.56, 0.14, 0.18), m.makeTranslation(0, 0.20, -2.48)));
  for (const dx of [-0.55, -0.25, 0.0, 0.25, 0.55]) {
    parts.push(transformed(new THREE.BoxGeometry(0.025, 0.15, 0.28), m.makeTranslation(dx, 0.19, -2.46)));
  }

  // Dark wheel-well inner tubs so wheels sit inside solid recessed housings
  for (const sz of [HALF_WHEELBASE, -HALF_WHEELBASE]) {
    for (const sx of [1, -1]) {
      const tub = new THREE.CylinderGeometry(0.41, 0.41, 0.34, 14, 1, false, 0, Math.PI);
      tub.rotateZ(Math.PI / 2);
      tub.rotateX(Math.PI / 2);
      tub.translate(sx * 0.72, 0.34, sz);
      parts.push(tub);
    }
  }

  // Hood pins & subtle front grille louver recess
  parts.push(transformed(new THREE.BoxGeometry(0.92, 0.16, 0.04), m.makeTranslation(0, 0.25, 2.57)));

  return mergeBufferGeometries(parts);
}

// Separate front chin splitter / bumper bar so it can visibly crumple/tilt with damage!
function buildFrontSplitterGeometry() {
  const parts = [];
  const m = new THREE.Matrix4();
  // Low wide carbon front splitter blade
  parts.push(transformed(new THREE.BoxGeometry(1.80, 0.04, 0.34), m.makeTranslation(0, 0.10, 2.48)));
  // Splitter vertical support struts
  for (const sx of [-0.45, 0.0, 0.45]) {
    parts.push(transformed(new THREE.BoxGeometry(0.02, 0.16, 0.02), m.makeTranslation(sx, 0.18, 2.57)));
  }
  return mergeBufferGeometries(parts);
}

// Brake / taillight LED strips on rear fascia
function buildBrakeLightGeometry() {
  const parts = [];
  const m = new THREE.Matrix4();
  // Left & right sleek wraparound LED tail strips
  parts.push(transformed(new THREE.BoxGeometry(0.46, 0.09, 0.03), m.makeTranslation(+0.54, 0.74, -2.56)));
  parts.push(transformed(new THREE.BoxGeometry(0.46, 0.09, 0.03), m.makeTranslation(-0.54, 0.74, -2.56)));
  // Center high-mount brake strip under spoiler
  parts.push(transformed(new THREE.BoxGeometry(0.32, 0.035, 0.03), m.makeTranslation(0.0, 0.87, -2.55)));
  return mergeBufferGeometries(parts);
}

// ---------------------------------------------------------------------------
// Detailed Wheel Geometry + Procedural Sidewall & 5-Spoke Alloy Rim Texture
// Single draw call per wheel (tyre rubber + yellow sidewall lettering + metallic rim)
// ---------------------------------------------------------------------------

function buildWheelGeometry() {
  // Lathe profile revolves around Y, then we rotateZ(PI/2) so axle aligns with local X!
  // Profile points: (radius, half-width-offset along axle)
  const R = WHEEL_RADIUS;     // 0.34
  const hw = WHEEL_WIDTH / 2; // 0.155
  const rimR = 0.21;

  const pts = [
    new THREE.Vector2(0.001, -hw + 0.05),   // inner hub center
    new THREE.Vector2(rimR, -hw + 0.04),    // inner rim edge
    new THREE.Vector2(R - 0.03, -hw),       // inner sidewall
    new THREE.Vector2(R, -hw + 0.025),      // inner tread shoulder
    new THREE.Vector2(R, +hw - 0.025),      // outer tread shoulder
    new THREE.Vector2(R - 0.03, +hw),       // outer sidewall
    new THREE.Vector2(rimR, +hw - 0.01),    // outer rim lip
    new THREE.Vector2(rimR - 0.02, +hw - 0.055), // deep dish barrel
    new THREE.Vector2(0.05, +hw - 0.04),    // lug hub face
    new THREE.Vector2(0.001, +hw - 0.04),   // outer hub center
  ];

  const geo = new THREE.LatheGeometry(pts, 24);
  // Rotate so axle is along X, and outer dish face points toward +X (left wheel default)
  // For Lathe around +Y, rotateZ(-PI/2) maps +Y -> +X!
  geo.rotateZ(-Math.PI / 2);

  // Remap UVs cleanly:
  // Outer face (x > hw - 0.065) & inner face -> polar planar projection onto the wheel disc canvas!
  // Tread (|x| <= hw - 0.02 && r > R - 0.02) -> mapped onto dark rubber tread corner of texture!
  const pos = geo.getAttribute('position');
  const uv = geo.getAttribute('uv');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const r = Math.hypot(y, z);
    if (Math.abs(x) < hw - 0.022 && r > R - 0.025) {
      // Tread surface -> map to outer dark rubber ring near edge (u=0.04, v=0.04)
      uv.setXY(i, 0.04, 0.04);
    } else {
      // Polar face map centered at (0.5, 0.5) with radius 0.48
      const u = 0.5 + (z / R) * 0.48;
      const v = 0.5 + (y / R) * 0.48;
      uv.setXY(i, u, v);
    }
  }
  geo.computeVertexNormals();
  return geo;
}

function createWheelTextures() {
  const size = 512;
  const colCanvas = document.createElement('canvas');
  colCanvas.width = size; colCanvas.height = size;
  const ctx = colCanvas.getContext('2d');

  const metCanvas = document.createElement('canvas');
  metCanvas.width = size; metCanvas.height = size;
  const mctx = metCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size; roughCanvas.height = size;
  const rctx = roughCanvas.getContext('2d');

  const cx = size / 2, cy = size / 2;
  const maxR = size * 0.48;
  const rimR = maxR * (0.21 / WHEEL_RADIUS);

  // Base dark tyre rubber
  ctx.fillStyle = '#18191d';
  ctx.fillRect(0, 0, size, size);
  mctx.fillStyle = '#000000'; // rubber: metalness 0
  mctx.fillRect(0, 0, size, size);
  rctx.fillStyle = '#cfcfcf'; // rubber: roughness ~0.81
  rctx.fillRect(0, 0, size, size);

  // Subtle sidewall concentric molding rings
  ctx.strokeStyle = '#25272d';
  ctx.lineWidth = 4;
  ctx.beginPath(); ctx.arc(cx, cy, maxR * 0.88, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, maxR * 0.72, 0, Math.PI * 2); ctx.stroke();

  // Yellow curved racing tyre sidewall lettering ("REDLINE" & "RACING")
  const drawCurvedText = (text, radius, startAngle, color, fontSize) => {
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = `900 ${fontSize}px Impact, "Arial Black", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const step = 0.135;
    const total = (text.length - 1) * step;
    for (let i = 0; i < text.length; i++) {
      const ang = startAngle - total / 2 + i * step;
      ctx.save();
      ctx.translate(cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius);
      ctx.rotate(ang + Math.PI / 2);
      ctx.fillText(text[i], 0, 0);
      ctx.restore();
    }
    ctx.restore();
  };
  drawCurvedText('REDLINE', maxR * 0.81, -Math.PI / 2, '#facc15', 30);
  drawCurvedText('RACING', maxR * 0.81, Math.PI / 2, '#facc15', 26);

  // Dark brake rotor cavity behind spokes
  ctx.fillStyle = '#24272e';
  ctx.beginPath(); ctx.arc(cx, cy, rimR, 0, Math.PI * 2); ctx.fill();
  // Authentic Next-Gen Cup 18-Inch Satin-Black 10-Spoke Single-Lug Forged Racing Rim!
  ctx.strokeStyle = '#475569';
  ctx.lineWidth = 16;
  ctx.beginPath(); ctx.arc(cx, cy, rimR * 0.72, 0, Math.PI * 2); ctx.stroke();
  // Subtle red brake caliper tucked behind spokes
  ctx.strokeStyle = '#b91c1c';
  ctx.lineWidth = 14;
  ctx.beginPath(); ctx.arc(cx, cy, rimR * 0.74, -0.48, 0.48); ctx.stroke();

  // Satin-black forged outer rim barrel with crisp subtle metallic sheen
  ctx.strokeStyle = '#1e222a';
  ctx.lineWidth = 15;
  ctx.beginPath(); ctx.arc(cx, cy, rimR - 6, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = '#4b5563';
  ctx.lineWidth = 3;
  ctx.beginPath(); ctx.arc(cx, cy, rimR - 3, 0, Math.PI * 2); ctx.stroke();
  mctx.strokeStyle = '#b8b8b8';
  mctx.lineWidth = 16;
  mctx.beginPath(); mctx.arc(cx, cy, rimR - 6, 0, Math.PI * 2); mctx.stroke();
  rctx.strokeStyle = '#5a5a5a';
  rctx.lineWidth = 16;
  rctx.beginPath(); rctx.arc(cx, cy, rimR - 6, 0, Math.PI * 2); rctx.stroke();

  // 10 Thin Sculpted Satin-Black Forged Cup Spokes (exact Next-Gen BBS-style Cup wheel!)
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const drawSpoke = (c2d, col, w) => {
      c2d.save();
      c2d.translate(cx, cy);
      c2d.rotate(a);
      c2d.fillStyle = col;
      c2d.beginPath();
      c2d.moveTo(-w * 0.55, 18);
      c2d.lineTo(w * 0.55, 18);
      c2d.lineTo(w * 0.36, rimR - 8);
      c2d.lineTo(-w * 0.36, rimR - 8);
      c2d.closePath();
      c2d.fill();
      c2d.restore();
    };
    drawSpoke(ctx, '#14171f', 15);
    drawSpoke(ctx, '#374151', 5);
    drawSpoke(mctx, '#a8a8a8', 15);
    drawSpoke(rctx, '#585858', 15);
  }

  // Next-Gen Center-Lock Single Hub Nut (machined gunmetal + silver center nut)
  ctx.fillStyle = '#11141a';
  ctx.beginPath(); ctx.arc(cx, cy, 32, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 4;
  ctx.beginPath(); ctx.arc(cx, cy, 24, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = '#cbd5e1';
  ctx.beginPath(); ctx.arc(cx, cy, 11, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#dc2626';
  ctx.beginPath(); ctx.arc(cx, cy, 5, 0, Math.PI * 2); ctx.fill();
  mctx.fillStyle = '#d4d4d4';
  mctx.beginPath(); mctx.arc(cx, cy, 30, 0, Math.PI * 2); mctx.fill();
  rctx.fillStyle = '#383838';
  rctx.beginPath(); rctx.arc(cx, cy, 30, 0, Math.PI * 2); rctx.fill();

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const metalnessMap = new THREE.CanvasTexture(metCanvas);
  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  return { map, metalnessMap, roughnessMap };
}

// ---------------------------------------------------------------------------
// Procedural Stock-Car Livery Atlas (1024x1024)
// ---------------------------------------------------------------------------

function createLiveryTexture({ color, accent, number, sponsor }) {
  const W = 1024, H = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  const baseCol = color || '#dc2626';
  const accCol = accent || '#facc15';
  const numStr = String(number ?? '24').slice(0, 3);
  const sponStr = String(sponsor || 'VOLTLINE').toUpperCase();

  // Compute readable contrasting text color on baseCol
  const tmpC = new THREE.Color(baseCol);
  const lum = 0.299 * tmpC.r + 0.587 * tmpC.g + 0.114 * tmpC.b;
  const darkBase = lum < 0.48;
  const inkLight = '#ffffff';
  const inkDark = '#0f172a';
  const primaryText = darkBase ? inkLight : inkDark;

  // Fill entire atlas with base paint
  ctx.fillStyle = baseCol;
  ctx.fillRect(0, 0, W, H);

  // Subtle metallic flake/clearcoat sheen variation
  const topGrad = ctx.createLinearGradient(0, 0, 0, H);
  topGrad.addColorStop(0, 'rgba(255,255,255,0.06)');
  topGrad.addColorStop(0.5, 'rgba(0,0,0,0.04)');
  topGrad.addColorStop(1, 'rgba(255,255,255,0.06)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, W, H);

  // Note: Canvas y=0 is TOP, whereas Three.js UV v=1 is TOP (flipY = true by default).
  // So UV v in [0.5, 1.0] corresponds to Canvas y in [0, 512].
  // UV v in [0.25, 0.5] (Left Side) corresponds to Canvas y in [512, 768].
  // UV v in [0.0, 0.25] (Right Side) corresponds to Canvas y in [768, 1024].

  // --- 1. TOP REGION: Authentic Next-Gen Cup Hood + Roof + Decklid ---
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, 512, 512);
  ctx.clip();

  // Deep satin hood with subtle realistic aerodynamic power-bulge shading & hood louvers
  const hoodGrad = ctx.createLinearGradient(0, 0, 512, 0);
  hoodGrad.addColorStop(0, 'rgba(0,0,0,0.16)');
  hoodGrad.addColorStop(0.25, 'rgba(255,255,255,0.06)');
  hoodGrad.addColorStop(0.5, 'rgba(255,255,255,0.11)');
  hoodGrad.addColorStop(0.75, 'rgba(255,255,255,0.06)');
  hoodGrad.addColorStop(1, 'rgba(0,0,0,0.16)');
  ctx.fillStyle = hoodGrad;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle realistic hood & trunk panel shutlines + 4 metallic hood pins
  ctx.strokeStyle = 'rgba(5, 8, 15, 0.55)';
  ctx.lineWidth = 3;
  ctx.strokeRect(58, 4, 396, 174);
  ctx.strokeRect(84, 372, 344, 134);
  for (const [px, py] of [[126, 22], [386, 22], [178, 16], [334, 16]]) {
    ctx.fillStyle = '#cbd5e1';
    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#0f172a'; ctx.lineWidth = 2; ctx.stroke();
  }

  // Authentic Next-Gen recessed dark center hood air extractor louvers
  ctx.fillStyle = '#070a10';
  ctx.fillRect(156, 36, 200, 34);
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 2;
  ctx.strokeRect(156, 36, 200, 34);
  for (let ly = 42; ly < 68; ly += 6) {
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(162, ly, 188, 2);
  }

  // Sweeping bold Cup hood graphic band (gold/accent + crimson highlight under sponsor)
  ctx.fillStyle = accCol;
  ctx.beginPath();
  ctx.moveTo(64, 96);
  ctx.lineTo(448, 96);
  ctx.lineTo(426, 166);
  ctx.lineTo(86, 166);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(92, 102, 328, 56);

  // Crisp bold Cup Hood Sponsor Text
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#090d16';
  ctx.lineWidth = 6;
  ctx.font = 'italic 900 40px Impact, "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeText(sponStr, 256, 132);
  ctx.fillText(sponStr, 256, 132);

  // Authentic Windshield Header Strip (bottom of hood / top of windshield border)
  ctx.fillStyle = '#0a0f1a';
  ctx.fillRect(68, 174, 376, 24);
  ctx.fillStyle = '#f8fafc';
  ctx.font = '900 16px Arial, sans-serif';
  ctx.fillText('NEXT-GEN CUP SERIES', 256, 186);

  // Roof Number Panel (large bold outlined Cup roof number)
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#dc2626';
  ctx.lineWidth = 14;
  ctx.font = 'italic 900 118px Impact, "Arial Black", sans-serif';
  ctx.strokeText(numStr, 256, 278);
  ctx.strokeStyle = '#090d16';
  ctx.lineWidth = 5;
  ctx.strokeText(numStr, 256, 278);
  ctx.fillText(numStr, 256, 278);

  // Rear decklid graphic + sponsor
  ctx.fillStyle = '#0072ff';
  ctx.fillRect(96, 410, 320, 48);
  ctx.fillStyle = '#ffffff';
  ctx.font = '900 24px Impact, "Arial Black", sans-serif';
  ctx.fillText(sponStr, 256, 435);
  ctx.restore();

  // --- 2. FRONT NOSE / GRILLE REGION: UV u [0.50..0.75], v [0.50..0.75] -> Canvas x [512..768], y [256..512] ---
  ctx.save();
  ctx.translate(512, 256);
  // Upper hood-nose curve (y: 0..128)
  ctx.fillStyle = baseCol;
  ctx.fillRect(0, 0, 256, 256);

  // Aggressive original dual-slat mesh grille (lower center)
  ctx.fillStyle = '#0b0e14';
  ctx.fillRect(42, 130, 172, 82);
  ctx.strokeStyle = accCol;
  ctx.lineWidth = 4;
  ctx.strokeRect(42, 130, 172, 82);

  // Fine mesh pattern inside grille
  ctx.strokeStyle = '#272c38';
  ctx.lineWidth = 2;
  for (let gx = 48; gx < 210; gx += 12) {
    ctx.beginPath(); ctx.moveTo(gx, 134); ctx.lineTo(gx, 208); ctx.stroke();
  }
  for (let gy = 138; gy < 208; gy += 10) {
    ctx.beginPath(); ctx.moveTo(46, gy); ctx.lineTo(210, gy); ctx.stroke();
  }

  // Original nose emblem ("OT" badge) & small nose number
  ctx.fillStyle = accCol;
  ctx.font = '900 18px Impact, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('THUNDER GT', 128, 122);

  // Sculpted angular headlight decals (left & right corners)
  const drawHeadlight = (hx, flip) => {
    ctx.save();
    ctx.translate(hx, 82);
    ctx.scale(flip, 1);
    ctx.fillStyle = '#111827';
    ctx.beginPath();
    ctx.moveTo(-40, 22);
    ctx.lineTo(34, 14);
    ctx.lineTo(40, -14);
    ctx.lineTo(-22, -20);
    ctx.closePath();
    ctx.fill();
    // Bright LED DRL strip
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(-34, 14);
    ctx.lineTo(26, 8);
    ctx.lineTo(30, -8);
    ctx.stroke();
    // Projector lens glow
    ctx.fillStyle = '#e0f2fe';
    ctx.beginPath(); ctx.arc(4, 0, 9, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  };
  drawHeadlight(52, 1);
  drawHeadlight(204, -1);

  // Brake cooling ducts
  ctx.fillStyle = '#090b10';
  ctx.fillRect(10, 152, 26, 48);
  ctx.fillRect(220, 152, 26, 48);
  ctx.restore();

  // --- 3. REAR FASCIA REGION: UV u [0.75..1.00], v [0.50..0.75] -> Canvas x [768..1024], y [256..512] ---
  ctx.save();
  ctx.translate(768, 256);
  ctx.fillStyle = baseCol;
  ctx.fillRect(0, 0, 256, 256);

  // Rear dark valance panel & accent band
  ctx.fillStyle = '#111827';
  ctx.fillRect(0, 178, 256, 78);
  ctx.fillStyle = accCol;
  ctx.fillRect(0, 168, 256, 12);

  // Rear sponsor banner + corner car number
  ctx.fillStyle = primaryText;
  ctx.font = '900 26px Impact, "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(sponStr, 128, 128);

  ctx.fillStyle = accCol;
  ctx.font = 'italic 900 28px Impact, "Arial Black", sans-serif';
  ctx.fillText('#' + numStr, 214, 72);
  ctx.restore();

  // --- 4. LEFT & RIGHT SIDE LIVERIES ---
  // Left side:  y in [512..768] (front is LEFT x=0, rear is RIGHT x=1024)
  // Right side: y in [768..1024] (rear is LEFT x=0, front is RIGHT x=1024)
  const drawSideLivery = (yTop, isLeft) => {
    ctx.save();
    ctx.translate(0, yTop);
    ctx.beginPath();
    ctx.rect(0, 0, 1024, 256);
    ctx.clip();

    // Authentic Daytona Next-Gen Cup Side Wrap (electric blue sweep + golden sun disc + crimson charger!)
    const mapX = (px) => (isLeft ? px : 1024 - px);
    const dirX = isLeft ? 1 : -1;

    // Electric cobalt blue lower/rear quarter sweep (Daytona #88 look)
    const blueGrad = ctx.createLinearGradient(mapX(200), 256, mapX(1024), 40);
    blueGrad.addColorStop(0, 'rgba(0, 114, 255, 0)');
    blueGrad.addColorStop(0.35, 'rgba(0, 114, 255, 0.85)');
    blueGrad.addColorStop(1, 'rgba(2, 132, 199, 0.96)');
    ctx.fillStyle = blueGrad;
    ctx.beginPath();
    ctx.moveTo(mapX(220), 256);
    ctx.lineTo(mapX(420), 120);
    ctx.lineTo(mapX(1024), 0);
    ctx.lineTo(mapX(1024), 256);
    ctx.closePath();
    ctx.fill();

    // Iconic bold golden-yellow sun arc + crimson side racing graphic behind the forward-shifted door number!
    ctx.fillStyle = accCol;
    ctx.beginPath();
    ctx.arc(mapX(625), 148, 128, 0, Math.PI * 2);
    ctx.fill();

    // Sweeping dynamic crimson racing emblem burst across the mid-rear door
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.moveTo(mapX(545), 186);
    ctx.lineTo(mapX(690), 82);
    ctx.lineTo(mapX(795), 96);
    ctx.lineTo(mapX(740), 152);
    ctx.lineTo(mapX(840), 192);
    ctx.lineTo(mapX(645), 220);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 4;
    ctx.stroke();

    // Clean black lower side-skirt rocker panel + metallic side-exhaust surround
    ctx.fillStyle = '#090c12';
    ctx.fillRect(0, 224, 1024, 32);

    // Realistic subtle door shutlines & fuel filler ring on left rear quarter
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(mapX(335), 28); ctx.lineTo(mapX(335), 224);
    ctx.moveTo(mapX(640), 28); ctx.lineTo(mapX(640), 224);
    ctx.stroke();
    if (isLeft) {
      ctx.fillStyle = '#facc15';
      ctx.beginPath(); ctx.arc(888, 92, 18, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#111827';
      ctx.beginPath(); ctx.arc(888, 92, 12, 0, Math.PI * 2); ctx.fill();
    }

    // Authentic Next-Gen Cup FORWARD-SHIFTED Bold Slanted Door Number (positioned right behind front wheel!)
    ctx.save();
    ctx.translate(mapX(425), 132);
    ctx.font = 'italic 900 156px Impact, "Arial Black", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 18;
    ctx.strokeStyle = '#ffffff';
    ctx.strokeText(numStr, 0, 0);
    ctx.lineWidth = 6;
    ctx.strokeStyle = '#090d16';
    ctx.strokeText(numStr, 0, 0);
    ctx.fillStyle = '#dc2626';
    ctx.fillText(numStr, 0, 0);
    ctx.restore();

    // Rear quarter-panel clean white Cup sponsor logo
    const qx = mapX(855);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#090d16';
    ctx.lineWidth = 5;
    ctx.font = '900 28px Impact, "Arial Black", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.strokeText(sponStr, qx, 76);
    ctx.fillText(sponStr, qx, 76);

    // Small authentic Cup Series badge behind front fender
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(mapX(295) - (dirX > 0 ? 0 : 42), 54, 42, 24);
    ctx.fillStyle = '#facc15';
    ctx.fillRect(mapX(295) - (dirX > 0 ? 0 : 42), 54, 42, 5);
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 11px Arial, sans-serif';
    ctx.fillText('CUP', mapX(316), 69);

    ctx.restore();
  };

  drawSideLivery(512, true);
  drawSideLivery(768, false);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// Soft radial sprite texture for smoke & sparks
function createSoftParticleTexture(innerCol, outerCol) {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = s; c.height = s;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 2, s / 2, s / 2, s / 2);
  g.addColorStop(0, innerCol);
  g.addColorStop(0.45, outerCol);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Procedural 2027 twill carbon-fiber weave texture for wings, splitter, diffuser & skirts
function createCarbonWeaveTexture() {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = s; c.height = s;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#12151c';
  ctx.fillRect(0, 0, s, s);
  for (let y = 0; y < s; y += 8) {
    for (let x = 0; x < s; x += 8) {
      const alt = ((x + y) / 8) % 2 === 0;
      ctx.fillStyle = alt ? '#232834' : '#181c26';
      ctx.fillRect(x, y, 4, 8);
      ctx.fillStyle = alt ? '#2d3342' : '#1d222e';
      ctx.fillRect(x + 4, y + 4, 4, 4);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(8, 8);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Photorealistic Soft Contact Ambient-Occlusion Shadow under Chassis (eliminates floating look!)
function createContactShadowTexture() {
  const W = 256, H = 512;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  // Deep core shadow under body + soft penumbra around wheels
  const g = ctx.createRadialGradient(W / 2, H / 2, W * 0.14, W / 2, H / 2, H * 0.48);
  g.addColorStop(0.0, 'rgba(0,0,0,0.94)');
  g.addColorStop(0.55, 'rgba(0,0,0,0.72)');
  g.addColorStop(0.82, 'rgba(0,0,0,0.28)');
  g.addColorStop(1.0, 'rgba(0,0,0,0.0)');
  ctx.save();
  ctx.scale(0.56, 1.0);
  ctx.fillStyle = g;
  ctx.fillRect(W * 0.35, 0, W * 1.1, H);
  ctx.restore();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Authentic NASCAR Driver-Side Black Woven Safety Window Net Texture
function createWindowNetTexture() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, S, S);
  ctx.fillStyle = '#0a0c10';
  // Top & bottom mounting rods
  ctx.fillRect(0, 0, S, 10);
  ctx.fillRect(0, S - 10, S, 10);
  // Woven black nylon safety straps
  for (let x = 8; x < S; x += 22) ctx.fillRect(x, 0, 7, S);
  for (let y = 14; y < S - 10; y += 22) ctx.fillRect(0, y, S, 7);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Authentic NASCAR Next-Gen Cup Aero Kit: Roof Rails, Broadcast Camera Pod, Side Exhausts, Spoiler Struts & Undertray Diffuser
function buildNextGenAero2027Geometry() {
  const parts = [];
  const addBox = (w, h, d, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const g = new THREE.BoxGeometry(w, h, d);
    if (rx) g.rotateX(rx);
    if (ry) g.rotateY(ry);
    if (rz) g.rotateZ(rz);
    g.translate(x, y, z);
    parts.push(g);
  };
  // Authentic Next-Gen Roof Aero Rails (left/right strips on roof + rear glass shark rails!)
  addBox(0.032, 0.048, 0.72, -0.52, 1.29, -0.25, 0.02);
  addBox(0.032, 0.048, 0.72,  0.52, 1.29, -0.25, 0.02);
  addBox(0.030, 0.055, 0.62, -0.56, 1.15, -1.12, -0.34);
  addBox(0.030, 0.055, 0.62,  0.56, 1.15, -1.12, -0.34);
  // Center Broadcast Roof Camera Pod + Short Stub Antenna (matches Daytona photo!)
  addBox(0.18, 0.065, 0.24, 0, 1.32, 0.06, 0.04);
  addBox(0.02, 0.14, 0.02, 0.06, 1.37, -0.18, -0.18);
  // Clear Rear Blade Spoiler Base Flange + 4 Aluminum Rear Mounting Struts
  addBox(1.78, 0.04, 0.08, 0, 0.93, -2.47, 0);
  for (const sx of [-0.62, -0.22, 0.22, 0.62]) {
    addBox(0.032, 0.17, 0.035, sx, 1.01, -2.49, -0.22);
  }
  // Twin Metallic Side-Exit Exhaust Pipes right under Left & Right Doors!
  const exL = new THREE.CylinderGeometry(0.055, 0.055, 0.14, 10);
  exL.rotateZ(Math.PI / 2); exL.translate(0.97, 0.17, -0.18);
  parts.push(exL);
  const exR = new THREE.CylinderGeometry(0.055, 0.055, 0.14, 10);
  exR.rotateZ(Math.PI / 2); exR.translate(-0.97, 0.17, -0.18);
  parts.push(exR);
  // Deep Lower Front Splitter Lip + Side Rocker Skirts
  addBox(1.88, 0.045, 0.32, 0, 0.10, 2.44, 0);
  addBox(0.06, 0.08, 2.02,  0.95, 0.12, -0.05, 0);
  addBox(0.06, 0.08, 2.02, -0.95, 0.12, -0.05, 0);
  // 5-Strake Next-Gen Rear Venturi Diffuser Fins
  for (let i = -2; i <= 2; i++) {
    addBox(0.032, 0.20, 0.42, i * 0.30, 0.20, -2.42, -0.14);
  }
  // Merge into 1 clean draw call
  const nonIndexed = parts.map((g) => (g.index ? g.toNonIndexed() : g));
  let totalVerts = 0;
  for (const g of nonIndexed) totalVerts += g.attributes.position.count;
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  let off = 0;
  for (const g of nonIndexed) {
    const p = g.attributes.position.array;
    const n = g.attributes.normal.array;
    const u = g.attributes.uv ? g.attributes.uv.array : null;
    pos.set(p, off * 3);
    norm.set(n, off * 3);
    if (u) uv.set(u, off * 2);
    off += g.attributes.position.count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return merged;
}

// 2027 Angular Cyber-LED Headlight DRLs + Full-Width Rear Lightbar
function buildLedDrlGeometry() {
  const g1 = new THREE.BoxGeometry(0.46, 0.055, 0.08); g1.rotateY(0.22); g1.translate(-0.64, 0.56, 2.49);
  const g2 = new THREE.BoxGeometry(0.46, 0.055, 0.08); g2.rotateY(-0.22); g2.translate(0.64, 0.56, 2.49);
  const g3 = new THREE.BoxGeometry(0.26, 0.04, 0.06); g3.rotateZ(0.55); g3.translate(-0.82, 0.49, 2.46);
  const g4 = new THREE.BoxGeometry(0.26, 0.04, 0.06); g4.rotateZ(-0.55); g4.translate(0.82, 0.49, 2.46);
  const arr = [g1, g2, g3, g4].map((g) => g.toNonIndexed());
  let total = 0;
  for (const g of arr) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const norm = new Float32Array(total * 3);
  let o = 0;
  for (const g of arr) {
    pos.set(g.attributes.position.array, o * 3);
    norm.set(g.attributes.normal.array, o * 3);
    o += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  return out;
}

function getShared() {
  if (_shared) return _shared;
  const wheelTex = createWheelTextures();
  const carbonTex = createCarbonWeaveTexture();
  const contactShadowTex = createContactShadowTexture();
  const windowNetTex = createWindowNetTexture();
  _shared = {
    bodyGeo: buildSculptedBodyGeometry(),
    glassGeo: buildGlassGeometry(),
    interiorGeo: buildInteriorGeometry(),
    aeroGeo: buildAeroTrimGeometry(),
    aero2027Geo: buildNextGenAero2027Geometry(),
    lexanSpoilerGeo: new THREE.BoxGeometry(1.78, 0.19, 0.018),
    windowNetGeo: new THREE.PlaneGeometry(0.76, 0.34),
    splitterGeo: buildFrontSplitterGeometry(),
    brakeGeo: buildBrakeLightGeometry(),
    rearBarGeo: new THREE.BoxGeometry(1.74, 0.055, 0.05),
    drlGeo: buildLedDrlGeometry(),
    contactShadowGeo: new THREE.PlaneGeometry(2.38, 5.45),
    rotorGeo: new THREE.CylinderGeometry(0.22, 0.22, 0.04, 16),
    flameGeo: new THREE.ConeGeometry(0.11, 0.65, 8),
    wheelGeo: buildWheelGeometry(),
    contactShadowMat: new THREE.MeshBasicMaterial({
      map: contactShadowTex,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
    lexanMat: new THREE.MeshPhysicalMaterial({
      color: 0xdbeafe,
      roughness: 0.06,
      metalness: 0.15,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
    }),
    windowNetMat: new THREE.MeshBasicMaterial({
      map: windowNetTex,
      transparent: true,
      alphaTest: 0.35,
      side: THREE.DoubleSide,
    }),
    glassMat: new THREE.MeshPhysicalMaterial({
      color: 0x060b14,
      metalness: 0.35,
      roughness: 0.03,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 2.1,
      transparent: true,
      opacity: 0.78,
    }),
    interiorMat: new THREE.MeshStandardMaterial({
      color: 0x1e222b,
      roughness: 0.8,
      metalness: 0.3,
    }),
    aeroMat: new THREE.MeshPhysicalMaterial({
      map: carbonTex,
      color: 0xffffff,
      roughness: 0.28,
      metalness: 0.42,
      clearcoat: 0.75,
      clearcoatRoughness: 0.12,
      envMapIntensity: 1.5,
    }),
    drlMat: new THREE.MeshStandardMaterial({
      color: 0xe0f7ff,
      emissive: 0xcffafe,
      emissiveIntensity: 3.4,
      roughness: 0.1,
    }),
    flameMat: new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
    wheelMat: new THREE.MeshStandardMaterial({
      map: wheelTex.map,
      metalnessMap: wheelTex.metalnessMap,
      roughnessMap: wheelTex.roughnessMap,
      metalness: 0.92,
      roughness: 0.85,
      envMapIntensity: 1.6,
    }),
    smokeTex: createSoftParticleTexture('rgba(200,205,212,0.75)', 'rgba(90,95,102,0.30)'),
    sparkTex: createSoftParticleTexture('rgba(255,250,210,1.0)', 'rgba(255,140,20,0.75)'),
  };
  _shared.rotorGeo.rotateZ(Math.PI / 2);
  _shared.flameGeo.rotateX(-Math.PI / 2);
  return _shared;
}

// ---------------------------------------------------------------------------
// Particle pool helper (smoke & sparks, zero per-frame allocation)
// ---------------------------------------------------------------------------

function createParticlePool(count, texture, size, additive) {
  const positions = new Float32Array(count * 3);
  const velocities = new Float32Array(count * 3);
  const ages = new Float32Array(count);
  const maxAges = new Float32Array(count);

  // Initialize dead far off-screen / collapsed at origin
  for (let i = 0; i < count; i++) {
    ages[i] = 99;
    maxAges[i] = 1;
    positions[i * 3 + 1] = -999;
  }

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);

  const mat = new THREE.PointsMaterial({
    map: texture,
    size,
    transparent: true,
    depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    color: additive ? 0xffcc55 : 0x6b7280,
    opacity: additive ? 0.95 : 0.48,
  });

  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.visible = false;

  return {
    points,
    posAttr,
    positions,
    velocities,
    ages,
    maxAges,
    count,
    cursor: 0,
    accum: 0,
  };
}

// ---------------------------------------------------------------------------
// Public API: createCarMesh & updateCarMesh
// ---------------------------------------------------------------------------

export function createCarMesh({ color, accent, number, sponsor, driverName } = {}) {
  const shared = getShared();
  const group = new THREE.Group();
  group.name = `car_${number ?? '00'}`;

  // 1) Sculpted Next-Gen Cup Satin-Metallic Clearcoat Body (1 draw call)
  const liveryTex = createLiveryTexture({ color, accent, number, sponsor });
  const bodyMat = new THREE.MeshPhysicalMaterial({
    map: liveryTex,
    color: 0xffffff,
    metalness: 0.36,
    roughness: 0.22,
    clearcoat: 0.92,
    clearcoatRoughness: 0.07,
    envMapIntensity: 1.65,
  });
  const bodyMesh = new THREE.Mesh(shared.bodyGeo, bodyMat);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  group.add(bodyMesh);

  // 2) Tinted Greenhouse Glass (1 draw call)
  const glassMesh = new THREE.Mesh(shared.glassGeo, shared.glassMat);
  group.add(glassMesh);

  // 3) Interior, Roll Cage & Driver Helmet (1 draw call)
  const interiorMesh = new THREE.Mesh(shared.interiorGeo, shared.interiorMat);
  group.add(interiorMesh);

  // 4) Carbon Aero Trim + 2027 Next-Gen Swan-Neck Wing, Canards, Shark Fin & Diffuser
  const aeroMesh = new THREE.Mesh(shared.aeroGeo, shared.aeroMat);
  aeroMesh.castShadow = true;
  group.add(aeroMesh);
  const aero2027Mesh = new THREE.Mesh(shared.aero2027Geo, shared.aeroMat);
  aero2027Mesh.castShadow = true;
  group.add(aero2027Mesh);

  // 5) Deformable Front Splitter / Bumper Trim (crumples with damage)
  const splitterMesh = new THREE.Mesh(shared.splitterGeo, shared.aeroMat);
  splitterMesh.castShadow = true;
  group.add(splitterMesh);

  // 6) 2027 Cyber-LED Full-Width Rear Lightbar + Aggressive Angular DRL Headlights
  const brakeMat = new THREE.MeshStandardMaterial({
    color: 0x7f0000,
    emissive: 0xff1122,
    emissiveIntensity: 1.15,
    roughness: 0.15,
    metalness: 0.1,
  });
  const brakeMesh = new THREE.Mesh(shared.brakeGeo, brakeMat);
  group.add(brakeMesh);
  const rearBarMesh = new THREE.Mesh(shared.rearBarGeo, brakeMat);
  rearBarMesh.position.set(0, 0.72, -2.53);
  group.add(rearBarMesh);

  const drlMesh = new THREE.Mesh(shared.drlGeo, shared.drlMat);
  group.add(drlMesh);

  // Authentic Clear Lexan Rear Blade Spoiler + Driver-Side Black Safety Window Net!
  const lexanSpoiler = new THREE.Mesh(shared.lexanSpoilerGeo, shared.lexanMat);
  lexanSpoiler.position.set(0, 1.02, -2.47);
  lexanSpoiler.rotation.x = -0.22;
  group.add(lexanSpoiler);

  const windowNet = new THREE.Mesh(shared.windowNetGeo, shared.windowNetMat);
  windowNet.position.set(0.745, 1.05, -0.02);
  windowNet.rotation.y = Math.PI / 2;
  windowNet.rotation.x = -0.34;
  group.add(windowNet);

  // Photorealistic Grounded Contact Ambient-Occlusion Shadow under Chassis (eliminates floating look!)
  const contactShadow = new THREE.Mesh(shared.contactShadowGeo, shared.contactShadowMat);
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.set(0, 0.018, 0);
  contactShadow.renderOrder = 1;
  group.add(contactShadow);

  // Dual Rear Exhaust Backfire & Nitro Afterburner Flames (cloned mat so Nitro turns electric-cyan per car!)
  const flameMat = shared.flameMat.clone();
  const flameL = new THREE.Mesh(shared.flameGeo, flameMat);
  flameL.position.set(-0.46, 0.24, -2.75);
  flameL.visible = false;
  const flameR = new THREE.Mesh(shared.flameGeo, flameMat);
  flameR.position.set(0.46, 0.24, -2.75);
  flameR.visible = false;
  group.add(flameL, flameR);

  // Shared glowing red-hot ceramic brake disc material per car (heats up during hard braking!)
  const rotorMat = new THREE.MeshStandardMaterial({
    color: 0x3b3f4a,
    emissive: 0xff4500,
    emissiveIntensity: 0.0,
    metalness: 0.75,
    roughness: 0.35,
  });

  // 7) Four Detailed Wheels named fl / fr / rl / rr + Ceramic Brake Rotors
  const wheelDefs = [
    { name: 'fl', x: +HALF_TRACK, z: +HALF_WHEELBASE, rightSide: false },
    { name: 'fr', x: -HALF_TRACK, z: +HALF_WHEELBASE, rightSide: true },
    { name: 'rl', x: +HALF_TRACK, z: -HALF_WHEELBASE, rightSide: false },
    { name: 'rr', x: -HALF_TRACK, z: -HALF_WHEELBASE, rightSide: true },
  ];
  const wheels = {};
  for (const wd of wheelDefs) {
    const wObj = new THREE.Object3D();
    wObj.name = wd.name;
    wObj.position.set(wd.x, WHEEL_RADIUS, wd.z);
    wObj.rotation.order = 'YXZ';

    const wMesh = new THREE.Mesh(shared.wheelGeo, shared.wheelMat);
    if (wd.rightSide) {
      wMesh.scale.x = -1;
    }
    wMesh.castShadow = true;
    wObj.add(wMesh);

    const rotor = new THREE.Mesh(shared.rotorGeo, rotorMat);
    rotor.position.x = wd.rightSide ? 0.06 : -0.06;
    wObj.add(rotor);

    group.add(wObj);
    wheels[wd.name] = wObj;
  }

  // 8) Damage Smoke & Wall-Scrape Spark Pools (visible only when active)
  const smoke = createParticlePool(24, shared.smokeTex, 0.95, false);
  const sparks = createParticlePool(32, shared.sparkTex, 0.26, true);
  group.add(smoke.points);
  group.add(sparks.points);

  // 9) Camera Anchors per SPEC.md
  // cockpitAnchor: driver's eye (left-hand drive +X, looking forward +Z, clear of helmet)
  const cockpitAnchor = new THREE.Object3D();
  cockpitAnchor.name = 'cockpitAnchor';
  cockpitAnchor.position.set(0.34, 1.03, -0.02);
  group.add(cockpitAnchor);

  // hoodAnchor: mounted on cowl/hood looking forward +Z
  const hoodAnchor = new THREE.Object3D();
  hoodAnchor.name = 'hoodAnchor';
  hoodAnchor.position.set(0.0, 1.03, 0.92);
  group.add(hoodAnchor);

  group.userData = {
    cockpitAnchor,
    hoodAnchor,
    driverName: driverName || '',
    _wheels: wheels,
    _bodyMat: bodyMat,
    _brakeMat: brakeMat,
    _rotorMat: rotorMat,
    _rotorHeat: 0,
    _flameL: flameL,
    _flameR: flameR,
    _flameMat: flameMat,
    _flameTimer: 0,
    _prevThrottle: 0,
    _splitterMesh: splitterMesh,
    _smoke: smoke,
    _sparks: sparks,
    _lastDamage: -1,
    _rng: ((Number(number) || 7) * 9301 + 49297) % 233280,
  };

  return group;
}

function nextRand(ud) {
  ud._rng = (ud._rng * 9301 + 49297) % 233280;
  return ud._rng / 233280;
}

export function updateCarMesh(group, visual, dt) {
  if (!group || !group.userData || !group.userData._wheels) return;
  const ud = group.userData;
  const v = visual || {};
  const stepDt = dt > 0 && dt < 0.25 ? dt : 0.016;

  // 1) Wheel spin & front steering
  const spin = v.wheelSpin || 0;
  const steer = Math.max(-1, Math.min(1, v.steer || 0)) * MAX_STEER_RAD;
  const w = ud._wheels;
  w.fl.rotation.x = spin;
  w.fr.rotation.x = spin;
  w.rl.rotation.x = spin;
  w.rr.rotation.x = spin;
  w.fl.rotation.y = steer;
  w.fr.rotation.y = steer;

  // 2) Cyber-LED Brake Lights + Red-Hot Ceramic Brake Rotors + Exhaust Backfire Flames!
  const brake = Math.max(0, Math.min(1, v.brake || 0));
  const throttle = Math.max(0, Math.min(1, v.throttle || 0));
  const speedAbs = Math.abs(v.speed || 0);
  ud._brakeMat.emissiveIntensity = 1.05 + brake * 4.5;

  // Heat ceramic brake discs when braking at speed, cool gradually in airflow
  if (ud._rotorMat) {
    const heatAdd = brake * Math.min(1, speedAbs / 45) * stepDt * 2.8;
    ud._rotorHeat = Math.max(0, Math.min(1, ud._rotorHeat + heatAdd - stepDt * 0.65));
    ud._rotorMat.emissiveIntensity = ud._rotorHeat * ud._rotorHeat * 3.8;
  }

  // Pulse street-tuner underbody neon electric-cyan during Nitro Boost!
  if (ud._underglowMat) {
    if (v.nitroActive) {
      ud._underglowMat.color.setHex(0x00f0ff);
      ud._underglowMat.opacity = 0.72;
    } else {
      ud._underglowMat.color.copy(ud._underglowBaseColor);
      ud._underglowMat.opacity = v.drifting ? 0.50 : 0.32;
    }
  }

  // Pop blue/amber exhaust flames on throttle lift, or blazing electric-cyan twin jets during Nitro!
  if (ud._flameL && ud._flameR) {
    if (v.nitroActive) {
      if (ud._flameMat) {
        ud._flameMat.color.setHex(0x00e5ff);
        ud._flameMat.opacity = 0.96;
      }
      const sc = 1.35 + nextRand(ud) * 0.75;
      ud._flameL.visible = true;
      ud._flameR.visible = true;
      ud._flameL.scale.set(sc * 1.15, sc * 1.15, sc * 2.35);
      ud._flameR.scale.set(sc * 1.15, sc * 1.15, sc * 2.35);
    } else {
      if (speedAbs > 38 && ud._prevThrottle > 0.7 && throttle < 0.35) {
        ud._flameTimer = 0.16;
      } else if (speedAbs > 74 && throttle > 0.92 && nextRand(ud) < stepDt * 2.2) {
        ud._flameTimer = 0.09;
      }
      if (ud._flameTimer > 0) {
        ud._flameTimer -= stepDt;
        if (ud._flameMat) {
          ud._flameMat.color.setHex(0x60d8ff);
          ud._flameMat.opacity = 0.88;
        }
        const sc = 0.75 + nextRand(ud) * 0.65;
        ud._flameL.visible = true;
        ud._flameR.visible = true;
        ud._flameL.scale.set(sc * 0.9, sc * 0.9, sc * 1.25);
        ud._flameR.scale.set(sc * 0.9, sc * 0.9, sc * 1.25);
      } else {
        ud._flameL.visible = false;
        ud._flameR.visible = false;
      }
    }
    ud._prevThrottle = throttle;
  }

  // 3) Damage visual (dull scuffed paint + crumpled front splitter)
  const damage = Math.max(0, Math.min(1, v.damage || 0));
  if (Math.abs(damage - ud._lastDamage) > 0.005) {
    ud._lastDamage = damage;
    const bm = ud._bodyMat;
    bm.roughness = 0.14 + damage * 0.54;
    bm.clearcoat = Math.max(0.12, 1.0 - damage * 0.84);
    const shade = 1.0 - damage * 0.30;
    bm.color.setRGB(shade, shade * (1.0 - damage * 0.04), shade * (1.0 - damage * 0.06));

    // Subtle crumpled front splitter / bumper offset
    const sp = ud._splitterMesh;
    sp.position.z = -damage * 0.09;
    sp.position.y = damage * 0.025;
    sp.rotation.z = damage * 0.06;
    sp.rotation.x = -damage * 0.08;
  }

  // 4) Engine-bay damage smoke + Rear-tyre Asphalt drift smoke!
  const speed = Math.abs(v.speed || 0);
  const sm = ud._smoke;
  let smokeAlive = false;
  if (damage > 0.25) {
    sm.accum += stepDt * (6 + damage * 14);
    while (sm.accum >= 1) {
      sm.accum -= 1;
      const idx = sm.cursor;
      sm.cursor = (sm.cursor + 1) % sm.count;
      sm.ages[idx] = 0;
      sm.maxAges[idx] = 0.45 + nextRand(ud) * 0.40;
      sm.positions[idx * 3] = (nextRand(ud) - 0.5) * 0.55;
      sm.positions[idx * 3 + 1] = 0.80 + nextRand(ud) * 0.08;
      sm.positions[idx * 3 + 2] = 1.45 + (nextRand(ud) - 0.5) * 0.4;
      sm.velocities[idx * 3] = (nextRand(ud) - 0.5) * 0.8;
      sm.velocities[idx * 3 + 1] = 1.4 + nextRand(ud) * 1.1;
      sm.velocities[idx * 3 + 2] = -Math.max(4.0, speed * 0.42);
    }
  } else if (v.drifting && speed > 14) {
    sm.accum += stepDt * 22;
    while (sm.accum >= 1) {
      sm.accum -= 1;
      const idx = sm.cursor;
      sm.cursor = (sm.cursor + 1) % sm.count;
      const side = (idx & 1) ? HALF_TRACK : -HALF_TRACK;
      sm.ages[idx] = 0;
      sm.maxAges[idx] = 0.30 + nextRand(ud) * 0.24;
      sm.positions[idx * 3] = side + (nextRand(ud) - 0.5) * 0.24;
      sm.positions[idx * 3 + 1] = 0.16 + nextRand(ud) * 0.12;
      sm.positions[idx * 3 + 2] = -HALF_WHEELBASE - 0.2;
      sm.velocities[idx * 3] = (nextRand(ud) - 0.5) * 1.2;
      sm.velocities[idx * 3 + 1] = 0.9 + nextRand(ud) * 0.9;
      sm.velocities[idx * 3 + 2] = -Math.max(5.0, speed * 0.35);
    }
  }
  for (let i = 0; i < sm.count; i++) {
    if (sm.ages[i] < sm.maxAges[i]) {
      sm.ages[i] += stepDt;
      if (sm.ages[i] >= sm.maxAges[i]) {
        sm.positions[i * 3 + 1] = -999;
      } else {
        sm.positions[i * 3] += sm.velocities[i * 3] * stepDt;
        sm.positions[i * 3 + 1] += sm.velocities[i * 3 + 1] * stepDt;
        sm.positions[i * 3 + 2] += sm.velocities[i * 3 + 2] * stepDt;
        smokeAlive = true;
      }
    }
  }
  sm.points.visible = smokeAlive;
  if (smokeAlive) sm.posAttr.needsUpdate = true;

  // 5) Wall-scrape / contact sparks
  const sparkLvl = Math.max(0, Math.min(1, v.sparks || 0));
  const spk = ud._sparks;
  let sparksAlive = false;
  if (sparkLvl > 0.02) {
    spk.accum += stepDt * (25 + sparkLvl * 75);
    while (spk.accum >= 1) {
      spk.accum -= 1;
      const idx = spk.cursor;
      spk.cursor = (spk.cursor + 1) % spk.count;
      spk.ages[idx] = 0;
      spk.maxAges[idx] = 0.14 + nextRand(ud) * 0.22;
      // Right-side (-X, outside wall side on an oval) fender/splitter spark emission
      spk.positions[idx * 3] = -0.94 + (nextRand(ud) - 0.5) * 0.14;
      spk.positions[idx * 3 + 1] = 0.28 + nextRand(ud) * 0.40;
      spk.positions[idx * 3 + 2] = 0.3 + (nextRand(ud) - 0.5) * 2.6;
      spk.velocities[idx * 3] = 0.6 + nextRand(ud) * 2.5;
      spk.velocities[idx * 3 + 1] = 1.2 + nextRand(ud) * 3.0;
      spk.velocities[idx * 3 + 2] = -Math.max(8.0, speed * 0.55) - nextRand(ud) * 6.0;
    }
  }
  for (let i = 0; i < spk.count; i++) {
    if (spk.ages[i] < spk.maxAges[i]) {
      spk.ages[i] += stepDt;
      if (spk.ages[i] >= spk.maxAges[i]) {
        spk.positions[i * 3 + 1] = -999;
      } else {
        spk.velocities[i * 3 + 1] -= 11.0 * stepDt;
        spk.positions[i * 3] += spk.velocities[i * 3] * stepDt;
        spk.positions[i * 3 + 1] += spk.velocities[i * 3 + 1] * stepDt;
        spk.positions[i * 3 + 2] += spk.velocities[i * 3 + 2] * stepDt;
        sparksAlive = true;
      }
    }
  }
  spk.points.visible = sparksAlive;
  if (sparksAlive) spk.posAttr.needsUpdate = true;
}
